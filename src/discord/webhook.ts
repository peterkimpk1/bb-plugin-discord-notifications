import { createHash, randomUUID } from 'node:crypto';
import { z } from 'zod';
import { open } from '../egress.ts';
import type { Sealed } from '../egress.ts';
import { workNamed } from '../bot/role-names.ts';
import { API, messageSchema as intakeMessageSchema, gatewayBotSchema, originDate, sentAt, THREAD_ALREADY_EXISTS, THREAD_ARCHIVE_MINUTES } from '../bot/discord.ts';
import { PUBLIC_DISCORD_SCOPE, type Limiter, type RequestPriority } from './limiter.ts';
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
export function webhookBase(url: string): { base: string; threadId: string | null; scope: string } | null {
  try {
    const parsed = new URL(url);
    const m = /^\/api(?:\/v\d+)?\/webhooks\/(\d+)\/([A-Za-z0-9_-]+)\/?$/.exec(parsed.pathname);
    if (!m || parsed.protocol !== 'https:') return null;
    const thread = parsed.searchParams.get('thread_id');
    // The limiter's scope is the webhook's id, which is not a secret; its token never leaves this function's `base`.
    return { base: `https://${parsed.hostname}/api/v10/webhooks/${m[1]}/${m[2]}`, threadId: thread && /^\d+$/.test(thread) ? thread : null, scope: `webhook:${m[1]}` };
  } catch { return null; }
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
  priority?: RequestPriority;
  clockOnly?: boolean;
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
  const hold = sender.limiter.admit(sender.scope, sender.route, sender.priority ?? 'live');
  if (hold > 0) return { ok: false, retryMs: hold, error: 'Waiting for Discord\'s rate limit', code: null, pauseMs: hold, held: true };
  const request = requestBody(body, files);
  // Longer than the runtime's own ten-second connect timeout, so a connection that never opened is
  // reported as that (nothing was sent) and not as this deadline (something may have been).
  const timeout = files.length > 0 ? 60_000 : REQUEST_MS;
  try {
    const requested = Date.now();
    const response = await (sender.fetch ?? fetch)(url, {
      method, cache: sender.clockOnly ? 'no-store' : undefined, headers: { 'user-agent': USER_AGENT, ...sender.headers, ...request.headers }, ...(request.body === undefined ? {} : { body: request.body }), redirect: 'error',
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
 * The bot as a destination. It posts into a thread, starts the thread on a channel message, and puts
 * its own reaction on a message or takes it off; it edits nothing and never pings. Every request
 * shares the bot's limiter scope with the gateway lookup, so a limit Discord puts on the bot holds all
 * of them, and a 429's `retry_after` holds the route it names.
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
}): DiscordTransport {
  const scope = botScope(options.token);
  const sender = (route: string): Sender => ({
    limiter: options.limiter, scope, route, priority: 'normal', headers: { Authorization: `Bot ${options.token}` }, ...(options.fetch ? { fetch: options.fetch } : {}),
  });
  return {
    capabilities: options.capabilities,
    blockedMs: () => options.limiter.backgroundWaitMs(scope, null),
    async create(request, signal) {
      const { body, files, threadId } = open(request);
      if (!threadId || !SNOWFLAKE.test(threadId)) return { ok: false, retryMs: null, error: 'The bot posts only into a thread it was given', code: null };
      if (options.isChannel?.(threadId)) return { ok: false, retryMs: null, error: 'Not sent: the bot posts only in a thread, and this id is a channel', code: null };
      // `username` is a webhook field. No intake reply may mention anyone.
      const { username: _webhookOnly, ...rest } = body;
      const json = { ...rest, allowed_mentions: { parse: [], users: [] } };
      return sent(await discordRequest(new URL(`${API}/channels/${threadId}/messages`), 'POST', json, files, signal, sender(`messages:${threadId}`)));
    },
    async edit() {
      return { ok: false, retryMs: null, error: 'The bot edits no message', code: null };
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
    react: (request, signal) => reaction('PUT', request, signal),
    unreact: (request, signal) => reaction('DELETE', request, signal),
    async place(write, channelId, signal) {
      if (!options.kinds || (write === 'reaction' && options.opened?.(channelId))) return null;
      return notAChannel(await options.kinds.of(channelId, signal));
    },
  };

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
export async function botChannel(options: { token: string; limiter: Limiter; fetch?: typeof fetch }, channelId: string, signal: AbortSignal, priority: RequestPriority = 'live'): Promise<ChannelLookup> {
  if (!SNOWFLAKE.test(channelId)) return { ok: false, status: null, retryMs: null, error: 'The channel id is not a Discord id' };
  const outcome = await discordRequest(new URL(`${API}/channels/${channelId}`), 'GET', null, [], signal, {
    limiter: options.limiter, scope: botScope(options.token), route: `channel:${channelId}`, priority,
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
    limiter: o.limiter, scope: botScope(o.token), route: `messages:${place}`, priority: 'background', fetch: o.fetch,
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
  const sender: Sender = {
    limiter: options.limiter, fetch: options.fetch, scope: botScope(options.token), priority: 'background', headers: { Authorization: `Bot ${options.token}` }, route: `channel:${id}`,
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

/** Enrollment can only use the public quota. A live clock may also read the bot's own
 * identity when a public probe receives a 429 or finds its route already held. */
export async function clockProbe(o: BotRequestOptions, signal: AbortSignal, purpose: 'enrollment' | 'live' | 'live-bot') {
  const bot = purpose === 'live-bot';
  const route = bot ? 'users/@me' : 'gateway';
  const url = new URL(`${API}/${route}`);
  url.searchParams.set('clock_probe', randomUUID());
  return discordRequest(url, 'GET', null, [], signal, {
    limiter: o.limiter, scope: bot ? botScope(o.token) : PUBLIC_DISCORD_SCOPE, route,
    priority: purpose === 'enrollment' ? 'background' : 'live', clockOnly: true, fetch: o.fetch,
    headers: { 'Cache-Control': 'no-cache', ...(bot ? { Authorization: `Bot ${o.token}` } : {}) },
  });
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
    limiter: options.limiter, scope: botScope(options.token), route: 'gateway/bot', priority: 'normal',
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
    limiter: o.limiter, scope: botScope(o.token), route, priority: 'background',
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
