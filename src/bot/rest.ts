import { setTimeout as sleep } from 'node:timers/promises';
import {
  API, errorBodySchema, gatewayBotSchema, rateLimitBodySchema, THREAD_ALREADY_EXISTS, THREAD_ARCHIVE_MINUTES,
} from './discord.ts';

/**
 * A Discord failure whose message is fixed text: status, method, route and Discord's numeric code.
 * Never Discord's own message or the runtime's, which can quote request headers. `ambiguous` marks a
 * request that may have reached Discord without an answer.
 */
export class DiscordHttpError extends Error {
  readonly status: number;
  readonly code: number | null;
  readonly ambiguous: boolean;
  constructor(status: number, code: number | null, message: string, ambiguous = false) {
    super(message);
    this.name = 'DiscordHttpError';
    this.status = status;
    this.code = code;
    this.ambiguous = ambiguous;
  }
}

/**
 * What an error may say outside this process: in status, logs, the ledger or a Discord reply. A
 * Discord error keeps its fixed text; anything else keeps only its kind and a plain code, because a
 * runtime error can quote its inputs.
 */
export function safeReason(error: unknown): string {
  if (error instanceof DiscordHttpError) return error.message;
  if (!(error instanceof Error)) return 'an unknown error';
  if (error.name === 'AbortError' || error.name === 'TimeoutError') return 'cancelled';
  const code = (error as { code?: unknown }).code;
  return typeof code === 'string' && /^[A-Za-z0-9_.-]{1,40}$/.test(code) ? `${error.name} (${code})` : error.name;
}

/** A message body the bot may send. Mentions are always off; the formatter decides the rest. */
export interface MessageBody {
  content?: string;
  embeds?: unknown[];
  allowed_mentions: { parse: []; users?: string[] };
  flags?: number;
  attachments?: { id: number; filename: string; description?: string }[];
}
export interface TextFile { index: number; filename: string; contentType: string; text: string }

export interface DiscordRest {
  gatewayBot(signal?: AbortSignal): Promise<{ url: string; remaining: number; resetAfterMs: number }>;
  /** Starts a public thread on a channel message, or returns the one it already has. */
  startThread(channelId: string, messageId: string, name: string, signal?: AbortSignal): Promise<{ id: string }>;
  createMessage(channelId: string, body: MessageBody, files?: TextFile[], signal?: AbortSignal): Promise<{ id: string }>;
}

export interface RestOptions {
  token: string;
  userAgent: string;
  fetch?: typeof fetch;
  now?: () => number;
  wait?: (ms: number, signal?: AbortSignal) => Promise<void>;
}

const MAX_RETRIES = 3;

/**
 * Discord REST over the runtime's fetch. Per-route buckets: when a response says the bucket is
 * empty, the next call on that route waits for its reset. A 429 waits `retry_after` (route or
 * global) and retries a few times. Limits are read from headers, never hardcoded.
 */
export function createRest(o: RestOptions): DiscordRest {
  const doFetch = o.fetch ?? fetch;
  const now = o.now ?? Date.now;
  const wait = o.wait ?? ((ms, signal) => sleep(ms, undefined, { signal }));
  const blockedUntil = new Map<string, number>();
  let globalUntil = 0;

  async function request(method: string, path: string, route: string, body?: unknown, files?: TextFile[], signal?: AbortSignal): Promise<unknown> {
    for (let attempt = 0; ; attempt++) {
      const pause = Math.max(globalUntil, blockedUntil.get(route) ?? 0) - now();
      if (pause > 0) await wait(pause, signal);
      const headers: Record<string, string> = { Authorization: `Bot ${o.token}`, 'User-Agent': o.userAgent };
      let payload: string | FormData | undefined;
      if (files?.length) {
        const form = new FormData();
        form.append('payload_json', JSON.stringify(body));
        for (const f of files) form.append(`files[${f.index}]`, new Blob([f.text], { type: f.contentType }), f.filename);
        payload = form;
      } else if (body !== undefined) {
        headers['Content-Type'] = 'application/json';
        payload = JSON.stringify(body);
      }
      let res: Response;
      try {
        res = await doFetch(`${API}${path}`, { method, headers, body: payload, signal });
      } catch (error) {
        if (signal?.aborted) throw error;
        // A POST that failed in flight may still have reached Discord.
        throw new DiscordHttpError(0, null, `Could not reach Discord on ${method} ${route}`, method !== 'GET');
      }
      const remaining = res.headers.get('x-ratelimit-remaining');
      const resetAfter = Number(res.headers.get('x-ratelimit-reset-after'));
      if (remaining === '0' && Number.isFinite(resetAfter)) blockedUntil.set(route, now() + resetAfter * 1000);

      if (res.status === 429) {
        const limit = rateLimitBodySchema.safeParse(await res.json().catch(() => ({})));
        const seconds = (limit.success ? limit.data.retry_after : undefined) ?? Number(res.headers.get('retry-after') ?? 1);
        const until = now() + Math.max(0, seconds) * 1000;
        if ((limit.success && limit.data.global) || res.headers.get('x-ratelimit-global')) globalUntil = until;
        else blockedUntil.set(route, until);
        if (attempt >= MAX_RETRIES) throw new DiscordHttpError(429, null, `Discord kept rate limiting ${method} ${route}`);
        continue;
      }
      if (!res.ok) {
        const err = errorBodySchema.safeParse(await res.json().catch(() => ({})));
        const code = err.success ? err.data.code ?? null : null;
        throw new DiscordHttpError(res.status, code, `Discord ${res.status} on ${method} ${route}${code ? ` (code ${code})` : ''}`);
      }
      return res.status === 204 ? null : res.json();
    }
  }

  const idOf = (value: unknown) => {
    const id = (value as { id?: unknown } | null)?.id;
    if (typeof id !== 'string') throw new DiscordHttpError(0, null, 'Discord returned no id');
    return { id };
  };

  return {
    async gatewayBot(signal) {
      const r = gatewayBotSchema.parse(await request('GET', '/gateway/bot', 'gateway/bot', undefined, undefined, signal));
      return { url: r.url, remaining: r.session_start_limit.remaining, resetAfterMs: r.session_start_limit.reset_after };
    },
    async startThread(channelId, messageId, name, signal) {
      try {
        return idOf(await request('POST', `/channels/${channelId}/messages/${messageId}/threads`, `threads:${channelId}`,
          { name, auto_archive_duration: THREAD_ARCHIVE_MINUTES }, undefined, signal));
      } catch (error) {
        // A message has at most one thread, and its id is the message id.
        if (error instanceof DiscordHttpError && error.code === THREAD_ALREADY_EXISTS) return { id: messageId };
        throw error;
      }
    },
    async createMessage(channelId, body, files, signal) {
      return idOf(await request('POST', `/channels/${channelId}/messages`, `messages:${channelId}`, body, files, signal));
    },
  };
}
