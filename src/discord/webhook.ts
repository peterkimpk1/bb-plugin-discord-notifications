import { createHash, randomUUID } from 'node:crypto';
import { z } from 'zod';
import { open } from '../egress.ts';
import type { Sealed } from '../egress.ts';
import { workNamed } from '../bot/role-names.ts';
import { API, messageSchema as intakeMessageSchema, gatewayBotSchema, originDate, sentAt, THREAD_ALREADY_EXISTS, THREAD_ARCHIVE_MINUTES } from '../bot/discord.ts';
import { GLOBAL_BUCKET, PUBLIC_DISCORD_SCOPE, type Limiter } from './limiter.ts';
import { LIMITS } from './limits.ts';
import type { DeliveryCapabilities, DiscordTransport, ReactionRequest, ResolvedFile, TransportResult, WebhookBody } from './types.ts';

/** A generic client name; Discord asks for one, and it names nothing about the user. */
const USER_AGENT = 'DiscordBot (https://getbb.app, 0.1.0)';

export type HttpOutcome =
  | { ok: true; json: unknown; pauseMs: number; originAt: number | null }
  | { ok: false; retryMs: number | null; error: string; code: number | null; pauseMs: number; ambiguous?: boolean; held?: boolean; status?: number };

/**
 * Failures that happen before a request is written, so Discord cannot have received it: no address,
 * no route, a refused or timed-out connect. `ETIMEDOUT` and `ECONNRESET` are deliberately absent:
 * the system also reports them on a connection that had already carried the request.
 */
const NOT_SENT = new Set(['ENOTFOUND', 'EAI_AGAIN', 'ECONNREFUSED', 'ENETUNREACH', 'ENETDOWN', 'EHOSTUNREACH', 'EHOSTDOWN', 'EADDRNOTAVAIL', 'UND_ERR_CONNECT_TIMEOUT']);

function neverSent(error: unknown): boolean {
  const cause = (error as { cause?: { code?: unknown; errors?: unknown } } | null)?.cause;
  const codes = Array.isArray(cause?.errors) ? cause.errors.map(e => (e as { code?: unknown }).code) : [cause?.code];
  return codes.length > 0 && codes.every(code => typeof code === 'string' && NOT_SENT.has(code));
}

/**
 * The webhook's API base on v10. An unversioned webhook URL reaches Discord's
 * default version, which the API Versioning table marks deprecated.
 */
export function webhookBase(url: string): { base: string; threadId: string | null; scope: string; id: string } | null {
  try {
    const parsed = new URL(url);
    const m = /^\/api(?:\/v\d+)?\/webhooks\/(\d+)\/([A-Za-z0-9_-]+)\/?$/.exec(parsed.pathname);
    if (!m || parsed.protocol !== 'https:') return null;
    const thread = parsed.searchParams.get('thread_id');
    // The limiter's scope is the webhook's id, which is not a secret; its token never leaves this function's `base`.
    return { base: `https://${parsed.hostname}/api/v10/webhooks/${m[1]}/${m[2]}`, threadId: thread && /^\d+$/.test(thread) ? thread : null, scope: `webhook:${m[1]}`, id: m[1]! };
  } catch { return null; }
}

/**
 * The webhook's id, which names its destination: a new webhook has a new id. The id is not a secret
 * (the token is), so it may key stored rows; the URL and token never leave `webhookBase`'s `base`.
 */
export function webhookId(url: string): string | null {
  return webhookBase(url)?.id ?? null;
}

/** How long Discord says to hold the next request when this bucket is empty. */
function bucketPause(headers: Headers): number {
  if (headers.get('x-ratelimit-remaining') !== '0') return 0;
  const after = Number(headers.get('x-ratelimit-reset-after'));
  return Number.isFinite(after) && after > 0 ? Math.ceil(after * 1000) : 0;
}

function requestBody(body: object | null, files: ResolvedFile[]): { body?: BodyInit; headers: Record<string, string> } {
  if (body === null) return { headers: {} };
  if (files.length === 0) return { body: JSON.stringify(body), headers: { 'content-type': 'application/json' } };
  const form = new FormData();
  form.append('payload_json', new Blob([JSON.stringify(body)], { type: 'application/json' }));
  for (const file of files) {
    form.append(`files[${file.index}]`, new Blob([new Uint8Array(file.data)], { type: file.contentType }), file.filename);
  }
  return { body: form, headers: {} };
}

/** Who is sending: the scope and route the limiter keys on, and the bot's own header and fetch. */
interface Sender {
  limiter: Limiter;
  scope: string;
  route: string;
  headers?: Record<string, string>;
  fetch?: typeof fetch;
}

/**
 * One Discord request, and the only place this plugin writes to Discord. Errors never carry the URL,
 * which holds the webhook token, or a header.
 *
 * What a failure means decides whether it may ever be repeated:
 * - `held`: nothing was sent. The scope's rate limit is still running, or the sender was stopping.
 * - a 429: Discord refused it unprocessed. It names the wait, and the limiter remembers it.
 * - another 4xx: a definite answer. `retryMs` is null.
 * - `ambiguous`: a 5xx, a timeout or a dropped connection after the request may have left. Discord
 *   may have accepted it, so a create is never repeated on this.
 *
 * Not exported: the only ways to reach it are this file's transports and `sendWebhook`, and each of
 * those takes a `Sealed` request.
 */
/** The deadline of a request with no files (`discordRequest`): a role create is out for no longer. */
export const REQUEST_MS = 15_000;

async function discordRequest(url: URL, method: 'GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE', body: object | null, files: ResolvedFile[], signal: AbortSignal, sender: Sender): Promise<HttpOutcome> {
  if (signal.aborted) return { ok: false, retryMs: 1000, error: 'Delivery canceled', code: null, pauseMs: 0, held: true };
  const hold = sender.limiter.waitMs(sender.scope, sender.route);
  if (hold > 0) return { ok: false, retryMs: hold, error: 'Waiting for Discord\'s rate limit', code: null, pauseMs: hold, held: true };
  const request = requestBody(body, files);
  // Longer than the runtime's own ten-second connect timeout, so a connection that never opened is
  // reported as that (nothing was sent) and not as this deadline (something may have been).
  const timeout = files.length > 0 ? 60_000 : REQUEST_MS;
  try {
    const requested = Date.now();
    const response = await (sender.fetch ?? fetch)(url, {
      method, headers: { 'user-agent': USER_AGENT, ...sender.headers, ...request.headers }, ...(request.body === undefined ? {} : { body: request.body }), redirect: 'error',
      signal: AbortSignal.any([signal, AbortSignal.timeout(timeout)]),
    });
    const originAt = originDate(response, requested, Date.now());
    const pauseMs = bucketPause(response.headers);
    let json: unknown = null;
    try { json = (response.headers.get('content-type') ?? '').includes('json') || response.status === 429 || response.ok ? await response.json() : null; }
    catch { json = null; }
    finally { await response.body?.cancel().catch(() => undefined); }
    // A canceled read may still finish in its transport after the owning connection retired.
    if (method === 'GET') signal.throwIfAborted();
    const retryMs = sender.limiter.note(sender.scope, sender.route, response, json);
    if (response.ok) return { ok: true, json, pauseMs, originAt };
    const code = z.object({ code: z.number().int() }).safeParse(json);
    if (retryMs !== null) return { ok: false, retryMs, error: 'Discord HTTP 429', code: code.success ? code.data.code : null, pauseMs, status: 429 };
    return {
      ok: false, retryMs: response.status >= 500 ? 15_000 : null,
      error: `Discord HTTP ${response.status}${code.success ? ` (code ${code.data.code})` : ''}`,
      code: code.success ? code.data.code : null, pauseMs, status: response.status,
      // An intermediary can answer 502 or 504 after Discord accepted the request.
      ...(response.status >= 500 ? { ambiguous: true } : {}),
    };
  } catch (error) {
    return {
      ok: false, retryMs: 15_000, error: signal.aborted ? 'Delivery canceled' : 'Discord connection failed or timed out', code: null, pauseMs: 0,
      ...(neverSent(error) ? {} : { ambiguous: true }),
    };
  }
}

const messageSchema = z.object({ id: z.string().regex(/^\d+$/), channel_id: z.string().regex(/^\d+$/) });

/** A failed request as a transport reports it. The HTTP status stays in this file; the error text already names it. */
function failed(outcome: Extract<HttpOutcome, { ok: false }>): TransportResult {
  const { status: _status, ...result } = outcome;
  return result;
}

export function sent(outcome: HttpOutcome): TransportResult {
  if (!outcome.ok) return failed(outcome);
  const message = messageSchema.safeParse(outcome.json);
  // Discord accepted the request, so the message exists, but its id is unknown.
  if (!message.success) return { ok: false, retryMs: null, error: 'Discord did not return the message', code: null, pauseMs: outcome.pauseMs, ambiguous: true };
  return { ok: true, message: { id: message.data.id, channelId: message.data.channel_id }, pauseMs: outcome.pauseMs };
}

/** A webhook has one bucket of its own. */
const WEBHOOK_ROUTE = 'webhook';

/**
 * A webhook destination. It posts (with `wait=true`, so Discord returns the
 * message id), uploads files, posts into a thread, creates a forum post and
 * edits its own messages. It cannot react or start a thread on a message.
 */
export function webhookTransport(url: string, capabilities: DeliveryCapabilities, limiter: Limiter): DiscordTransport | null {
  const target = webhookBase(url);
  if (!target) return null;
  const sender: Sender = { limiter, scope: target.scope, route: WEBHOOK_ROUTE };
  return {
    capabilities,
    blockedMs: () => limiter.waitMs(target.scope, WEBHOOK_ROUTE),
    async create(request, signal) {
      const { body, files, threadId, threadName } = open(request);
      const endpoint = new URL(target.base);
      endpoint.searchParams.set('wait', 'true');
      const json: WebhookBody & { thread_name?: string } = { ...body };
      // Discord rejects a forum post that also names a thread (error 220002).
      if (threadName && capabilities.runRoot === 'forum-post') json.thread_name = threadName;
      else if (threadId ?? target.threadId) endpoint.searchParams.set('thread_id', (threadId ?? target.threadId)!);
      return sent(await discordRequest(endpoint, 'POST', json, files, signal, sender));
    },
    async edit(request, signal) {
      const { messageId, threadId, body } = open(request);
      if (!/^\d+$/.test(messageId)) return { ok: false, retryMs: null, error: 'Stored message id is invalid', code: null };
      const endpoint = new URL(`${target.base}/messages/${messageId}`);
      if (threadId ?? target.threadId) endpoint.searchParams.set('thread_id', (threadId ?? target.threadId)!);
      // Edit Webhook Message takes no username, and leaving out `attachments` keeps the files already on the message.
      const { username: _username, attachments: _attachments, ...rest } = body;
      return sent(await discordRequest(endpoint, 'PATCH', rest, [], signal, sender));
    },
  };
}

/** The limiter scope of everything one bot token sends. The hash names the token without holding it. */
export const botScope = (token: string) => `bot:${createHash('sha256').update(token).digest('hex').slice(0, 16)}`;

const SNOWFLAKE = /^\d{1,20}$/;

/**
 * The bot's buttons: rows of at most five. A button that acts names something of this plugin's
 * (`bbsteer:`). A link button carries an https link and nothing else: the card makes one only for a
 * GitHub pull request or the BB thread from settings (`card.ts`). A message carrying anything else
 * is not sent.
 */
const componentsSchema = z.array(z.object({
  type: z.literal(1),
  components: z.array(z.union([
    z.object({
      type: z.literal(2), style: z.union([z.literal(1), z.literal(3), z.literal(4)]), label: z.string().min(1).max(80),
      custom_id: z.string().max(100).regex(/^bbsteer:/), disabled: z.boolean().optional(),
    }).strict(),
    z.object({ type: z.literal(2), style: z.literal(5), label: z.string().min(1).max(80), url: z.string().max(512).regex(/^https:\/\/[^\s@]+$/) }).strict(),
  ])).min(1).max(5),
}).strict()).max(5);
const OWN_COMPONENTS = 'Not sent: the message carries a button the bot does not make';

/**
 * The bot as a destination. It posts into a thread, starts the thread on a channel message, puts its
 * own reaction on a message or takes it off, and edits its own message in a thread it opened (a run's
 * card). Nothing it sends can ping anyone but `trustedPing`, the owner in settings at that moment,
 * and only a message that names the owner itself. Every request shares the bot's limiter scope with
 * the gateway lookup, so a limit Discord puts on the bot holds all of them, and a 429's
 * `retry_after` holds the route it names.
 */
export function botTransport(options: {
  token: string; capabilities: DeliveryCapabilities; limiter: Limiter; fetch?: typeof fetch;
  /**
   * What kind of Discord channel an id is. `of` asks Discord unless it has already said (`botChannel`):
   * `unseen` when Discord answers that the bot may not see such a channel, null when Discord has not
   * said. `known` is what Discord has already said, read without asking. With it, a thread is started
   * and a reaction made only on a message in a channel that can hold a thread: never on a message in
   * a thread the bot did not open, and never before the kind is known.
   */
  kinds?: { known(channelId: string): ChannelKind | null; of(channelId: string, signal: AbortSignal): Promise<ChannelKind | 'unseen' | null> };
  /**
   * Whether an id is a thread the bot itself opened under a message. A reaction goes on a message in
   * such a thread, or on one in a channel `kind` says can hold a thread, and nowhere else.
   */
  opened?: (channelId: string) => boolean;
  /** Called only for a confirmed creation, never for an existing thread under the same message. */
  onCreated?: (threadId: string) => void;
  /**
   * Whether an id is known to be a channel and not a thread: a channel record points at it, or
   * Discord has said so. The bot posts in threads only, so a message bound for such an id is not
   * sent, whatever queued it.
   */
  isChannel?: (id: string) => boolean;
  /**
   * The one user a message may ping, read when it is sent: the owner in settings. A message whose
   * `allowed_mentions.users` names anyone else pings no one. Without it nothing pings.
   */
  trustedPing?: () => string | null;
}): DiscordTransport {
  const scope = botScope(options.token);
  const sender = (route: string): Sender => ({
    limiter: options.limiter, scope, route, headers: { Authorization: `Bot ${options.token}` }, ...(options.fetch ? { fetch: options.fetch } : {}),
  });
  return {
    capabilities: options.capabilities,
    blockedMs: () => options.limiter.waitMs(scope, GLOBAL_BUCKET),
    async create(request, signal) {
      const { body, files, threadId } = open(request);
      if (!threadId || !SNOWFLAKE.test(threadId)) return { ok: false, retryMs: null, error: 'The bot posts only into a thread it was given', code: null };
      if (options.isChannel?.(threadId)) return { ok: false, retryMs: null, error: 'Not sent: the bot posts only in a thread, and this id is a channel', code: null };
      if (body.components !== undefined && !componentsSchema.safeParse(body.components).success) return { ok: false, retryMs: null, error: OWN_COMPONENTS, code: null };
      // `username` is a webhook field. Only the owner, named by settings now, may be pinged.
      const { username: _webhookOnly, ...rest } = body;
      const json = { ...rest, allowed_mentions: { parse: [], users: pingable(body) } };
      return sent(await discordRequest(new URL(`${API}/channels/${threadId}/messages`), 'POST', json, files, signal, sender(`messages:${threadId}`)));
    },
    /**
     * Edit Message: `PATCH /channels/{thread}/messages/{message}`, the bot's own message in a thread
     * it opened. An edit pings no one. Leaving out `attachments` keeps what is on the message.
     */
    async edit(request, signal) {
      const { messageId, threadId, body } = open(request);
      if (!threadId || !SNOWFLAKE.test(threadId) || !SNOWFLAKE.test(messageId)) return { ok: false, retryMs: null, error: 'Stored message id is invalid', code: null };
      if (options.isChannel?.(threadId) || !options.opened?.(threadId)) return { ok: false, retryMs: null, error: 'Not sent: the bot edits only its own messages in a thread it opened', code: null };
      if (body.components !== undefined && !componentsSchema.safeParse(body.components).success) return { ok: false, retryMs: null, error: OWN_COMPONENTS, code: null };
      const { username: _username, attachments: _attachments, ...rest } = body;
      const json = { ...rest, allowed_mentions: { parse: [], users: [] } };
      return sent(await discordRequest(new URL(`${API}/channels/${threadId}/messages/${messageId}`), 'PATCH', json, [], signal, sender(`edits:${threadId}`)));
    },
    async startThread(request, signal) {
      const { channelId, messageId, name } = open(request);
      if (!SNOWFLAKE.test(channelId) || !SNOWFLAKE.test(messageId)) return { ok: false, retryMs: null, error: 'Stored message id is invalid', code: null };
      // Nothing is awaited from here to the request: the kind was learned in `place`, before this was allowed.
      const no = notAChannel(options.kinds ? options.kinds.known(channelId) : 'channel');
      if (no) return no;
      const outcome = await discordRequest(new URL(`${API}/channels/${channelId}/messages/${messageId}/threads`), 'POST',
        { name, auto_archive_duration: THREAD_ARCHIVE_MINUTES }, [], signal, sender(`threads:${channelId}`));
      if (outcome.ok) {
        const created = channelSchema.safeParse(outcome.json);
        if (created.success && created.data.id === messageId && channelKind(created.data.type) === 'thread') options.onCreated?.(messageId);
      }
      // A message has at most one thread and its id is the message's id, so "already exists" is success.
      if (outcome.ok || outcome.code === THREAD_ALREADY_EXISTS) return { ok: true, message: { id: messageId, channelId: messageId }, pauseMs: outcome.pauseMs };
      return failed(outcome);
    },
    /**
     * Modify Channel: `PATCH /channels/{thread}` with a new `name`, for a thread the bot opened. The
     * thread's creator may rename it without Manage Threads.
     */
    async renameThread(request, signal) {
      const { threadId, name } = open(request);
      const clean = name.replace(/\s+/g, ' ').trim().slice(0, LIMITS.threadName);
      if (!SNOWFLAKE.test(threadId) || !clean) return { ok: false, retryMs: null, error: 'Stored thread rename is invalid', code: null };
      if (options.isChannel?.(threadId) || !options.opened?.(threadId)) return { ok: false, retryMs: null, error: 'Not sent: the bot renames only a thread it opened', code: null };
      const outcome = await discordRequest(new URL(`${API}/channels/${threadId}`), 'PATCH', { name: clean }, [], signal, sender(`rename:${threadId}`));
      if (outcome.ok) return { ok: true, message: { id: threadId, channelId: threadId }, pauseMs: outcome.pauseMs };
      return failed(outcome);
    },
    react: (request, signal) => reaction('PUT', request, signal),
    unreact: (request, signal) => reaction('DELETE', request, signal),
    async place(write, channelId, signal) {
      if (!options.kinds || (write === 'reaction' && options.opened?.(channelId))) return null;
      return notAChannel(await options.kinds.of(channelId, signal));
    },
  };

  /** The users a message may ping: the owner in settings now, and only when the message names the owner. */
  function pingable(body: WebhookBody): string[] {
    const owner = options.trustedPing?.() ?? null;
    if (!owner || !OWNER_ID.test(owner)) return [];
    return body.allowed_mentions?.users?.includes(owner) ? [owner] : [];
  }

  /**
   * The one check every write to a message in a channel needs: Discord's word that the id is a text
   * or announcement channel. Null when it is. Not known yet: no request is made, and the row is tried
   * again like any failed send. Known not to be such a channel, or not shown to the bot: it is not
   * tried again.
   */
  function notAChannel(kind: ChannelKind | 'unseen' | null): TransportResult | null {
    if (kind === null) return { ok: false, retryMs: KIND_RETRY_MS, error: 'Discord has not said what kind of channel this is, so nothing is written to its message yet', code: null };
    if (kind === 'unseen') return { ok: false, retryMs: null, error: 'Not sent: Discord does not show the bot this channel', code: null };
    if (kind !== 'channel') return { ok: false, retryMs: null, error: 'Not sent: the Discord channel is a thread or holds no threads, and the bot writes nothing to a message there', code: null };
    return null;
  }

  /**
   * Create Reaction and Delete Own Reaction (Message resource): `PUT` or `DELETE`
   * `/channels/{channel}/messages/{message}/reactions/{emoji}/@me`, the emoji URL-encoded, answered
   * with 204. Adding needs Read Message History, and Add Reactions when nobody else has reacted with
   * that emoji. Reactions on a channel share one route, so its limit holds them all.
   */
  async function reaction(method: 'PUT' | 'DELETE', request: Sealed<ReactionRequest>, signal: AbortSignal): Promise<TransportResult> {
    const { channelId, messageId, emoji } = open(request);
    if (!SNOWFLAKE.test(channelId) || !SNOWFLAKE.test(messageId) || !REACTION_EMOJI.test(emoji)) return { ok: false, retryMs: null, error: 'Stored reaction is invalid', code: null };
    // The same word from Discord a thread under the message waits for: a reaction is a write to the
    // message too. Learned in `place`, before this was allowed; nothing is awaited from here to the request.
    if (options.kinds && !options.opened?.(channelId)) {
      const no = notAChannel(options.kinds.known(channelId));
      if (no) return no;
    }
    const outcome = await discordRequest(new URL(`${API}/channels/${channelId}/messages/${messageId}/reactions/${encodeURIComponent(emoji)}/@me`), method, null, [], signal, sender(`reactions:${channelId}`));
    if (outcome.ok) return { ok: true, message: { id: messageId, channelId }, pauseMs: outcome.pauseMs };
    return failed(outcome);
  }
}

/** A Discord user id as settings hold one. */
const OWNER_ID = /^\d{17,20}$/;

/** A Unicode emoji: a few code points, no ASCII. A custom emoji (`name:id`) is never sent. */
const REACTION_EMOJI = /^[^\x00-\x7f]{1,8}$/u;

/** Where the bot connects, and how many session starts Discord still allows it today. */
/** Where a thread can be started under a message: in a text or announcement channel. Not in a thread, and not in any other kind. */
export type ChannelKind = 'channel' | 'thread' | 'other';
/** Discord's channel types: 0 text and 5 announcement; 10, 11 and 12 are threads. */
export const channelKind = (type: number): ChannelKind => (type === 0 || type === 5 ? 'channel' : type === 10 || type === 11 || type === 12 ? 'thread' : 'other');
/** How long a reply waits, at least, before Discord is asked again what kind of channel its message is in. */
const KIND_RETRY_MS = 15_000;
const channelSchema = z.object({ id: z.string(), type: z.number().int() }).passthrough();
export type ChannelLookup = { ok: true; kind: ChannelKind } | { ok: false; status: number | null; retryMs: number | null; error: string; held?: boolean };

/**
 * `GET /channels/{id}`: what kind of channel an id is, as Discord has it. A read with no body, on
 * the bot's own limiter scope. It never sleeps and never retries.
 */
export async function botChannel(options: { token: string; limiter: Limiter; fetch?: typeof fetch }, channelId: string, signal: AbortSignal): Promise<ChannelLookup> {
  if (!SNOWFLAKE.test(channelId)) return { ok: false, status: null, retryMs: null, error: 'The channel id is not a Discord id' };
  const outcome = await discordRequest(new URL(`${API}/channels/${channelId}`), 'GET', null, [], signal, {
    limiter: options.limiter, scope: botScope(options.token), route: `channel:${channelId}`,
    headers: { Authorization: `Bot ${options.token}` }, ...(options.fetch ? { fetch: options.fetch } : {}),
  });
  if (!outcome.ok) return { ok: false, status: outcome.status ?? null, retryMs: outcome.retryMs, error: outcome.error, held: outcome.held === true };
  const parsed = channelSchema.safeParse(outcome.json);
  if (!parsed.success || parsed.data.id !== channelId) return { ok: false, status: null, retryMs: null, error: 'Discord returned no channel' };
  return { ok: true, kind: channelKind(parsed.data.type) };
}

export interface BotRequestOptions { token: string; limiter: Limiter; fetch?: typeof fetch }

/** One backward history page, on the same rate-limit route as the archive read. */
export async function botHistory(o: BotRequestOptions, place: string, before: string | null, signal: AbortSignal) {
  if (!SNOWFLAKE.test(place) || (before !== null && !SNOWFLAKE.test(before))) throw new Error('Invalid history cursor');
  const url = new URL(`${API}/channels/${place}/messages?limit=100`);
  if (before !== null) url.searchParams.set('before', before);
  const r = await discordRequest(url, 'GET', null, [], signal, {
    limiter: o.limiter, scope: botScope(o.token), route: `messages:${place}`, fetch: o.fetch,
    headers: { Authorization: `Bot ${o.token}`, 'Cache-Control': 'no-cache' },
  });
  if (!r.ok) return { ok: false as const, reason: r.error, held: r.held === true, retryMs: r.held || r.status === 429 ? r.retryMs : null };
  const page = z.array(intakeMessageSchema).max(100).safeParse(r.json);
  if (!page.success || page.data.some(m => m.channel_id !== place))
    return { ok: false as const, reason: 'Invalid message history', held: false, retryMs: null };
  return { ok: true as const, messages: page.data };
}

const archiveThreadSchema = channelSchema.extend({ thread_metadata: z.object({ archived: z.boolean() }) });
const guildChannelSchema = channelSchema.extend({ guild_id: z.string().regex(SNOWFLAKE) });
const boundThreadSchema = archiveThreadSchema.extend({ parent_id: z.string().regex(SNOWFLAKE), guild_id: guildChannelSchema.shape.guild_id });
const lastMessageSchema = z.tuple([messageSchema.extend({ id: z.string().regex(/^[1-9]\d{0,19}$/).refine(id => id.length < 20 || id <= '18446744073709551615') })]);

interface ArchiveCandidate {
  id: string;
  parentId: string;
  inScope(): boolean;
  atRest(): Promise<boolean>;
}

// The sweep visits candidates sequentially. Keep one validated guild (or a failed read)
// per parent for this pass, including when Discord holds the parent's route.
async function archiveParentGuild(parentId: string, signal: AbortSignal, sender: Sender, cache: Map<string, string | null>) {
  const cached = cache.get(parentId);
  if (cached !== undefined) return cached;
  const parent = await discordRequest(new URL(`${API}/channels/${parentId}`), 'GET', null, [], signal, { ...sender, route: `channel:${parentId}` });
  const place = parent.ok ? guildChannelSchema.safeParse(parent.json) : null;
  const guild = place?.success && place.data.id === parentId && channelKind(place.data.type) === 'channel' ? place.data.guild_id : null;
  cache.set(parentId, guild);
  return guild;
}

export async function archiveQuietThread(options: BotRequestOptions, candidate: ArchiveCandidate, signal: AbortSignal, parentGuilds: Map<string, string | null>) {
  const { id, parentId } = candidate;
  if (!SNOWFLAKE.test(id) || !SNOWFLAKE.test(parentId)) return null;
  const url = new URL(`${API}/channels/${id}`);
  const sender = {
    limiter: options.limiter, fetch: options.fetch, scope: botScope(options.token), headers: { Authorization: `Bot ${options.token}` }, route: `channel:${id}`,
  };
  const channel = await discordRequest(url, 'GET', null, [], signal, sender);
  if (!channel.ok) return channel.status === 404 ? 'gone' : null;
  const thread = boundThreadSchema.safeParse(channel.json);
  if (!thread.success || thread.data.id !== id || channelKind(thread.data.type) !== 'thread' || thread.data.parent_id !== parentId) return null;

  const guild = await archiveParentGuild(parentId, signal, sender, parentGuilds);
  if (guild !== thread.data.guild_id) return null;
  if (thread.data.thread_metadata.archived) return 'archived';

  if (signal.aborted || !await candidate.atRest()) return null;
  const history = new URL(url.href + '/messages?limit=1');
  history.searchParams.set('clock_probe', randomUUID());
  const messages = await discordRequest(history, 'GET', null, [], signal, {
    ...sender, route: `messages:${id}`, headers: { ...sender.headers, 'Cache-Control': 'no-cache' },
  });
  if (!messages.ok) return messages.status === 404 ? 'gone' : null;
  const latest = lastMessageSchema.safeParse(messages.json);
  if (!latest.success || latest.data[0].channel_id !== id || messages.originAt === null) return null;
  if (messages.originAt - sentAt(latest.data[0].id) < THREAD_ARCHIVE_MINUTES * 60_000 || !candidate.inScope()) return null;
  const result = await discordRequest(url, 'PATCH', { archived: true }, [], signal, sender);
  if (!result.ok) return result.status === 404 ? 'gone' : null;
  const updated = archiveThreadSchema.safeParse(result.json);
  return updated.success && updated.data.id === id && updated.data.thread_metadata.archived ? 'archived' : null;
}

/** Verified Discord time for history enrollment from the public gateway endpoint. */
export async function botEnrollmentTime(o: Pick<BotRequestOptions, 'limiter' | 'fetch'>, signal: AbortSignal): Promise<number | null> {
  const url = new URL(`${API}/gateway`);
  url.searchParams.set('clock_probe', randomUUID());
  const outcome = await discordRequest(url, 'GET', null, [], signal, {
    limiter: o.limiter, scope: PUBLIC_DISCORD_SCOPE, route: 'gateway', fetch: o.fetch,
    headers: { 'Cache-Control': 'no-cache' },
  });
  return outcome.ok ? outcome.originAt : null;
}

export type GatewayLookup =
  | { ok: true; url: string; remaining: number; resetAfterMs: number }
  | { ok: false; status: number | null; retryMs: number | null; error: string };

/**
 * `GET /gateway/bot`. A read with no body, on the bot's own limiter scope: a limit Discord put on
 * the bot's sends holds this too, and the other way round. It never sleeps and never retries.
 */
export async function botGateway(options: { token: string; limiter: Limiter; fetch?: typeof fetch }, signal: AbortSignal): Promise<GatewayLookup> {
  const outcome = await discordRequest(new URL(`${API}/gateway/bot`), 'GET', null, [], signal, {
    limiter: options.limiter, scope: botScope(options.token), route: 'gateway/bot',
    headers: { Authorization: `Bot ${options.token}` }, ...(options.fetch ? { fetch: options.fetch } : {}),
  });
  if (!outcome.ok) return { ok: false, status: outcome.status ?? null, retryMs: outcome.retryMs, error: outcome.error };
  const parsed = gatewayBotSchema.safeParse(outcome.json);
  if (!parsed.success) return { ok: false, status: null, retryMs: null, error: 'Discord returned no gateway address' };
  return { ok: true, url: parsed.data.url, remaining: parsed.data.session_start_limit.remaining, resetAfterMs: parsed.data.session_start_limit.reset_after };
}

/** The bot's token, its limiter and, in tests, the fake HTTP side: what every bot request is made with. */
export interface BotHttp { token: string; limiter: Limiter; fetch?: typeof fetch }
/**
 * A role as Discord lists it (Permissions > Role Object): only what the role keeper reads. Its name is
 * never kept: it is reduced as it is parsed to `work`, the work key it equals exactly, or null
 * (`workNamed`). `permissions` is Discord's bit set as a decimal string: `'0'` is none.
 */
export interface GuildRole { id: string; work: string | null; permissions: string }
const guildRoleSchema = (keys: Iterable<string>) => z.object({ id: z.string().regex(SNOWFLAKE), name: z.string(), permissions: z.string().regex(/^\d{1,40}$/) })
  .transform((r): GuildRole => ({ id: r.id, work: workNamed(r.name, keys), permissions: BigInt(r.permissions).toString() }));
/**
 * The answer to one role request. A failure keeps Discord's numeric code (50013 Missing Permissions)
 * and whether the request may have been carried out all the same.
 */
export type RoleCall<T> = { ok: true; value: T } | { ok: false; status: number | null; code: number | null; retryMs: number | null; error: string; ambiguous: boolean };
/** What Discord's audit log says made a change: the plugin, never a person or a message. */
const ROLE_REASON = 'BB Discord plugin: work-type roles';

async function roleRequest<T>(o: BotHttp, path: string, method: 'GET' | 'POST', body: object | null, route: string, signal: AbortSignal, read: (json: unknown) => { value: T } | null): Promise<RoleCall<T>> {
  const outcome = await discordRequest(new URL(`${API}${path}`), method, body, [], signal, {
    limiter: o.limiter, scope: botScope(o.token), route,
    headers: { Authorization: `Bot ${o.token}`, ...(method === 'GET' ? {} : { 'X-Audit-Log-Reason': ROLE_REASON }) }, ...(o.fetch ? { fetch: o.fetch } : {}),
  });
  if (!outcome.ok) return { ok: false, status: outcome.status ?? null, code: outcome.code, retryMs: outcome.retryMs, error: outcome.error, ambiguous: outcome.ambiguous === true };
  const got = read(outcome.json);
  return got === null ? { ok: false, status: null, code: null, retryMs: null, error: 'Discord returned no role', ambiguous: method !== 'GET' } : { ok: true, value: got.value };
}
const bad = <T>(error: string): RoleCall<T> => ({ ok: false, status: null, code: null, retryMs: null, error, ambiguous: false });
const ids = (...values: string[]) => values.every(v => SNOWFLAKE.test(v));
/** `GET /guilds/{id}/roles`: every role in a server, with the work key its name equals (of `keys`) and its permissions. A read; it never retries. */
export function botRoles(o: BotHttp, guildId: string, keys: Iterable<string>, signal: AbortSignal): Promise<RoleCall<GuildRole[]>> {
  if (!ids(guildId)) return Promise.resolve(bad('The server id is not a Discord id'));
  return roleRequest(o, `/guilds/${guildId}/roles`, 'GET', null, `guild-roles:${guildId}`, signal, json => {
    const r = z.array(guildRoleSchema(keys)).safeParse(json);
    return r.success ? { value: r.data } : null;
  });
}

/**
 * `POST /guilds/{id}/roles`: a new role named after a work type, mentionable, with no permissions and
 * not shown apart. Never repeated by the caller on an ambiguous failure: it may have been made.
 */
export function botCreateRole(o: BotHttp, guildId: string, work: string, signal: AbortSignal): Promise<RoleCall<GuildRole>> {
  if (!ids(guildId)) return Promise.resolve(bad('The server id is not a Discord id'));
  return roleRequest(o, `/guilds/${guildId}/roles`, 'POST', { name: work, permissions: '0', mentionable: true, hoist: false }, `guild-roles:${guildId}`, signal, json => {
    const r = guildRoleSchema([work]).safeParse(json);
    return r.success ? { value: r.data } : null;
  });
}

export function validateWebhook(value: string): boolean {
  try {
    const url = new URL(value);
    return url.href === value && url.protocol === 'https:' && ['discord.com', 'discordapp.com'].includes(url.hostname)
      && !url.username && !url.password && !url.port && !url.hash
      && /^\/api(?:\/v\d+)?\/webhooks\/\d+\/[A-Za-z0-9_-]+\/?$/.test(url.pathname)
      && [...url.searchParams.keys()].every(k => ['thread_id', 'wait'].includes(k))
      && (!url.searchParams.has('thread_id') || /^\d+$/.test(url.searchParams.get('thread_id')!));
  } catch { return false; }
}

/**
 * The answer to a button press (Create Interaction Response): `6` acknowledges it and changes
 * nothing yet; `4` with flag 64 is a line only the presser sees. Neither can ping anyone.
 */
export type InteractionAnswer =
  | { type: 6 }
  /** Edits the message the pressed button is on: with no components, every button comes off it. */
  | { type: 7; data: { components: [] } }
  | { type: 4; data: { content: string; flags: 64; allowed_mentions: { parse: [] } } };
/** Discord drops a press that has no answer within three seconds; this one is sent in less. */
export const INTERACTION_ANSWER_MS = 2500;
const INTERACTION_TOKEN = /^[A-Za-z0-9._-]{1,512}$/;

/**
 * Answers one button press: `POST /interactions/{id}/{token}/callback`, answered 204. The token is the
 * press's own, good for one answer, and never leaves this function or reaches a log. Discord does not
 * count these against the bot's global limit, so they have a limiter scope of their own beside the
 * bot's; a 429 holds every press after it until its `retry_after` is over, and a press held so gets
 * no request. True only when Discord took the answer.
 */
export async function botInteractionAnswer(o: BotHttp, interaction: { id: string; token: string }, answer: Sealed<InteractionAnswer>, signal: AbortSignal): Promise<boolean> {
  const body = open(answer);
  if (!SNOWFLAKE.test(interaction.id) || !INTERACTION_TOKEN.test(interaction.token)) return false;
  const outcome = await discordRequest(new URL(`${API}/interactions/${interaction.id}/${interaction.token}/callback`), 'POST', body, [],
    AbortSignal.any([signal, AbortSignal.timeout(INTERACTION_ANSWER_MS)]),
    { limiter: o.limiter, scope: `${botScope(o.token)}:interactions`, route: 'callback', ...(o.fetch ? { fetch: o.fetch } : {}) });
  return outcome.ok;
}

/**
 * What opening a thread with no message under it came to: opened, with Discord's id for it and its
 * server's; `refused` when Discord made none (nothing was sent, or Discord answered with a 4xx); and
 * `unknown` when it may have made one (a 5xx, a timeout, a dropped connection or an answer that does
 * not name a public thread in that channel). Only `refused` may be tried again.
 */
export type OpenedThread = { kind: 'opened'; id: string; guildId: string } | { kind: 'refused'; error: string } | { kind: 'unknown'; error: string };
const openedSchema = z.object({ id: z.string().regex(SNOWFLAKE), type: z.number().int(), parent_id: z.string(), guild_id: z.string().regex(SNOWFLAKE) }).passthrough();

/**
 * Start Thread without Message: `POST /channels/{channel}/threads`, a public thread (type 11) in a text
 * channel, for a run spawned from another run's thread (`spawn.ts`). Its name is a summary line made
 * by the caller; the thread has an id of its own, which only Discord's answer gives. It shares the
 * route of threads started under a message in that channel.
 */
export async function botOpenThread(o: BotHttp, channelId: string, name: string, signal: AbortSignal): Promise<OpenedThread> {
  if (!SNOWFLAKE.test(channelId)) return { kind: 'refused', error: 'The channel id is invalid' };
  const outcome = await discordRequest(new URL(`${API}/channels/${channelId}/threads`), 'POST',
    { name, type: 11, auto_archive_duration: THREAD_ARCHIVE_MINUTES }, [], signal,
    { limiter: o.limiter, scope: botScope(o.token), route: `threads:${channelId}`, headers: { Authorization: `Bot ${o.token}` }, ...(o.fetch ? { fetch: o.fetch } : {}) });
  if (!outcome.ok) return outcome.ambiguous ? { kind: 'unknown', error: outcome.error } : { kind: 'refused', error: outcome.error };
  const thread = openedSchema.safeParse(outcome.json);
  if (!thread.success || thread.data.parent_id !== channelId || thread.data.type !== 11) return { kind: 'unknown', error: 'Discord did not answer with a thread in that channel' };
  return { kind: 'opened', id: thread.data.id, guildId: thread.data.guild_id };
}

/** What posting the bot's own channel message came to, read as `OpenedThread` is: only `refused` is known to have posted nothing. */
export type PostedMessage = { kind: 'posted'; id: string } | { kind: 'refused'; error: string } | { kind: 'unknown'; error: string };
const postedSchema = z.object({ id: z.string().regex(SNOWFLAKE), channel_id: z.string() }).passthrough();

/**
 * Create Message: `POST /channels/{channel}/messages`, the bot's own message in a text channel, which
 * mentions no one. It carries a request made through the `start` command (NM-3933): the thread and the
 * run's card then open under it, as under a request typed in the channel.
 */
export async function botPostMessage(o: BotHttp, channelId: string, content: Sealed<string>, signal: AbortSignal): Promise<PostedMessage> {
  if (!SNOWFLAKE.test(channelId)) return { kind: 'refused', error: 'The channel id is invalid' };
  const outcome = await discordRequest(new URL(`${API}/channels/${channelId}/messages`), 'POST',
    { content: open(content), allowed_mentions: { parse: [], users: [] } }, [], signal,
    { limiter: o.limiter, scope: botScope(o.token), route: `messages:${channelId}`, headers: { Authorization: `Bot ${o.token}` }, ...(o.fetch ? { fetch: o.fetch } : {}) });
  if (!outcome.ok) return outcome.ambiguous ? { kind: 'unknown', error: outcome.error } : { kind: 'refused', error: outcome.error };
  const message = postedSchema.safeParse(outcome.json);
  if (!message.success || message.data.channel_id !== channelId) return { kind: 'unknown', error: 'Discord did not answer with a message in that channel' };
  return { kind: 'posted', id: message.data.id };
}

/** `ambiguous` and `held` mean what they mean on a `TransportResult`. */
export type Delivery = { ok: true } | { ok: false; retryMs: number | null; error: string; ambiguous?: boolean; held?: boolean };

/** Sends one alert to the plugin's webhook. The body is sealed by `makePayload`. */
export async function sendWebhook(url: string, payload: Sealed<WebhookBody>, signal: AbortSignal, limiter: Limiter): Promise<Delivery> {
  const body = open(payload);
  if (!validateWebhook(url)) return { ok: false, retryMs: null, error: 'Webhook URL is missing or invalid' };
  const target = webhookBase(url)!;
  const endpoint = new URL(target.base);
  endpoint.searchParams.set('wait', 'true');
  if (target.threadId) endpoint.searchParams.set('thread_id', target.threadId);
  const result = await discordRequest(endpoint, 'POST', body, [], signal, { limiter, scope: target.scope, route: WEBHOOK_ROUTE });
  if (result.ok) return { ok: true };
  return { ok: false, retryMs: result.retryMs, error: result.error, ...(result.ambiguous ? { ambiguous: true } : {}), ...(result.held ? { held: true } : {}) };
}
