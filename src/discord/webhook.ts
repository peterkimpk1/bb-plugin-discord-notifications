import { z } from 'zod';
import { open } from '../egress.ts';
import type { Sealed } from '../egress.ts';
import type { DeliveryCapabilities, DiscordTransport, ResolvedFile, TransportResult, WebhookBody } from './types.ts';

/** A generic client name; Discord asks for one, and it names nothing about the user. */
const USER_AGENT = 'DiscordBot (https://getbb.app, 0.1.0)';

export type HttpOutcome =
  | { ok: true; json: unknown; pauseMs: number }
  | { ok: false; retryMs: number | null; error: string; code: number | null; pauseMs: number; ambiguous?: boolean };

/** Failures that happen before a request is written, so Discord cannot have received it. */
const NOT_SENT = new Set(['ENOTFOUND', 'EAI_AGAIN', 'ECONNREFUSED', 'ENETUNREACH', 'EHOSTUNREACH', 'UND_ERR_CONNECT_TIMEOUT']);

function neverSent(error: unknown): boolean {
  const cause = (error as { cause?: { code?: unknown; errors?: unknown } } | null)?.cause;
  const codes = Array.isArray(cause?.errors) ? cause.errors.map(e => (e as { code?: unknown }).code) : [cause?.code];
  return codes.length > 0 && codes.every(code => typeof code === 'string' && NOT_SENT.has(code));
}

/**
 * The webhook's API base on v10. An unversioned webhook URL reaches Discord's
 * default version, which the API Versioning table marks deprecated.
 */
export function webhookBase(url: string): { base: string; threadId: string | null } | null {
  try {
    const parsed = new URL(url);
    const m = /^\/api(?:\/v\d+)?\/webhooks\/(\d+)\/([A-Za-z0-9_-]+)\/?$/.exec(parsed.pathname);
    if (!m || parsed.protocol !== 'https:') return null;
    const thread = parsed.searchParams.get('thread_id');
    return { base: `https://${parsed.hostname}/api/v10/webhooks/${m[1]}/${m[2]}`, threadId: thread && /^\d+$/.test(thread) ? thread : null };
  } catch { return null; }
}

/** How long Discord says to hold the next request when this bucket is empty. */
function bucketPause(headers: Headers): number {
  if (headers.get('x-ratelimit-remaining') !== '0') return 0;
  const after = Number(headers.get('x-ratelimit-reset-after'));
  return Number.isFinite(after) && after > 0 ? Math.ceil(after * 1000) : 0;
}

function requestBody(body: WebhookBody, files: ResolvedFile[]): { body: BodyInit; headers: Record<string, string> } {
  if (files.length === 0) return { body: JSON.stringify(body), headers: { 'content-type': 'application/json' } };
  const form = new FormData();
  form.append('payload_json', new Blob([JSON.stringify(body)], { type: 'application/json' }));
  for (const file of files) {
    form.append(`files[${file.index}]`, new Blob([new Uint8Array(file.data)], { type: file.contentType }), file.filename);
  }
  return { body: form, headers: {} };
}

/**
 * One Discord request. Errors never carry the URL, which holds the webhook
 * token, or a header. A 429 honours `retry_after`, then `Retry-After`; a 5xx
 * retries. A throw or timeout after the request may have left is `ambiguous`.
 * `auth` is the bot's Authorization header and its fetch; a webhook sends none.
 *
 * Not exported: the only ways to reach it are this file's transports and `sendWebhook`, and each of
 * those takes a `Sealed` request.
 */
async function discordRequest(url: URL, method: 'POST' | 'PATCH', body: WebhookBody, files: ResolvedFile[], signal: AbortSignal,
  auth: { headers: Record<string, string>; fetch?: typeof fetch } = { headers: {} }): Promise<HttpOutcome> {
  if (signal.aborted) return { ok: false, retryMs: 15_000, error: 'Delivery canceled', code: null, pauseMs: 0 };
  const request = requestBody(body, files);
  const timeout = files.length > 0 ? 60_000 : 10_000;
  try {
    const response = await (auth.fetch ?? fetch)(url, {
      method, headers: { 'user-agent': USER_AGENT, ...auth.headers, ...request.headers }, body: request.body, redirect: 'error',
      signal: AbortSignal.any([signal, AbortSignal.timeout(timeout)]),
    });
    const pauseMs = bucketPause(response.headers);
    let json: unknown = null;
    try { json = (response.headers.get('content-type') ?? '').includes('json') || response.status === 429 || response.ok ? await response.json() : null; }
    catch { json = null; }
    finally { await response.body?.cancel().catch(() => undefined); }
    if (response.ok) return { ok: true, json, pauseMs };
    const code = z.object({ code: z.number().int() }).safeParse(json);
    if (response.status === 429) {
      const parsed = z.object({ retry_after: z.number().finite().nonnegative() }).safeParse(json);
      const header = Number(response.headers.get('retry-after'));
      const seconds = parsed.success ? parsed.data.retry_after : header;
      const retryMs = Math.max(1000, Number.isFinite(seconds) && seconds > 0 ? seconds * 1000 : 15_000);
      return { ok: false, retryMs, error: 'Discord HTTP 429', code: code.success ? code.data.code : null, pauseMs };
    }
    return {
      ok: false, retryMs: response.status >= 500 ? 15_000 : null,
      error: `Discord HTTP ${response.status}${code.success ? ` (code ${code.data.code})` : ''}`,
      code: code.success ? code.data.code : null, pauseMs,
    };
  } catch (error) {
    return {
      ok: false, retryMs: 15_000, error: signal.aborted ? 'Delivery canceled' : 'Discord connection failed or timed out', code: null, pauseMs: 0,
      ...(neverSent(error) ? {} : { ambiguous: true }),
    };
  }
}

const messageSchema = z.object({ id: z.string().regex(/^\d+$/), channel_id: z.string().regex(/^\d+$/) });

export function sent(outcome: HttpOutcome): TransportResult {
  if (!outcome.ok) return outcome;
  const message = messageSchema.safeParse(outcome.json);
  // Discord accepted the request, so the message exists, but its id is unknown.
  if (!message.success) return { ok: false, retryMs: null, error: 'Discord did not return the message', code: null, pauseMs: outcome.pauseMs, ambiguous: true };
  return { ok: true, message: { id: message.data.id, channelId: message.data.channel_id }, pauseMs: outcome.pauseMs };
}

/**
 * A webhook destination. It posts (with `wait=true`, so Discord returns the
 * message id), uploads files, posts into a thread, creates a forum post and
 * edits its own messages. It cannot react or start a thread on a message.
 */
export function webhookTransport(url: string, capabilities: DeliveryCapabilities): DiscordTransport | null {
  const target = webhookBase(url);
  if (!target) return null;
  return {
    capabilities,
    async create(request, signal) {
      const { body, files, threadId, threadName } = open(request);
      const endpoint = new URL(target.base);
      endpoint.searchParams.set('wait', 'true');
      const json: WebhookBody & { thread_name?: string } = { ...body };
      // Discord rejects a forum post that also names a thread (error 220002).
      if (threadName && capabilities.runRoot === 'forum-post') json.thread_name = threadName;
      else if (threadId ?? target.threadId) endpoint.searchParams.set('thread_id', (threadId ?? target.threadId)!);
      return sent(await discordRequest(endpoint, 'POST', json, files, signal));
    },
    async edit(request, signal) {
      const { messageId, threadId, body } = open(request);
      if (!/^\d+$/.test(messageId)) return { ok: false, retryMs: null, error: 'Stored message id is invalid', code: null };
      const endpoint = new URL(`${target.base}/messages/${messageId}`);
      if (threadId ?? target.threadId) endpoint.searchParams.set('thread_id', (threadId ?? target.threadId)!);
      // Edit Webhook Message takes no username, and leaving out `attachments` keeps the files already on the message.
      const { username: _username, attachments: _attachments, ...rest } = body;
      return sent(await discordRequest(endpoint, 'PATCH', rest, [], signal));
    },
  };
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

export type Delivery = { ok: true } | { ok: false; retryMs: number | null; error: string };

/** Sends one alert to the plugin's webhook. The body is sealed by `makePayload`. */
export async function sendWebhook(url: string, payload: Sealed<WebhookBody>, signal: AbortSignal): Promise<Delivery> {
  const body = open(payload);
  if (!validateWebhook(url)) return { ok: false, retryMs: null, error: 'Webhook URL is missing or invalid' };
  const target = webhookBase(url)!;
  const endpoint = new URL(target.base);
  endpoint.searchParams.set('wait', 'true');
  if (target.threadId) endpoint.searchParams.set('thread_id', target.threadId);
  const result = await discordRequest(endpoint, 'POST', body, [], signal);
  return result.ok ? { ok: true } : { ok: false, retryMs: result.retryMs, error: result.error };
}
