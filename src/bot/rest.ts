/**
 * What is left of the bot's own HTTP: the one lookup the gateway needs. Everything the bot says goes
 * through the outbox and `botTransport` (`src/discord/webhook.ts`), like every other Discord send.
 */
import { randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import type { Limiter } from '../discord/limiter.ts';
import { originDate } from './discord.ts';
import { botEnrollmentTime, botGateway } from '../discord/webhook.ts';
import { bounded, Stopped } from '../lifecycle.ts';

/**
 * A Discord failure whose message is fixed text: the status and Discord's numeric code. Never
 * Discord's own message or the runtime's, which can quote request headers. `retryMs` is how long
 * Discord asked the bot to hold, when it did.
 */
export class DiscordHttpError extends Error {
  override name = 'DiscordHttpError';
  readonly status: number | null;
  readonly retryMs: number | null;
  constructor(status: number | null, message: string, retryMs: number | null = null) {
    super(message);
    this.status = status;
    this.retryMs = retryMs;
  }
}

/**
 * What an error may say outside this process: in status, logs, the ledger or a Discord reply. A
 * Discord error keeps its fixed text; anything else keeps only its kind and a plain code, because a
 * runtime error can quote its inputs.
 */
export function safeReason(error: unknown): string {
  if (error instanceof DiscordHttpError) return error.message;
  if (error instanceof Stopped) return error.message;
  if (!(error instanceof Error)) return 'an unknown error';
  if (error.name === 'AbortError' || error.name === 'TimeoutError') return 'cancelled';
  const code = (error as { code?: unknown }).code;
  return typeof code === 'string' && /^[A-Za-z0-9_.-]{1,40}$/.test(code) ? `${error.name} (${code})` : error.name;
}

/**
 * Request a new cache key for each window reading. Require a CDN-confirmed origin response
 * with no Age header before using Date. Its whole second must overlap the local request.
 */
export async function discordTime(fetcher: typeof fetch, signal: AbortSignal): Promise<number | null> {
  try {
    const requested = Date.now();
    const response = await fetcher(`https://discord.com/api/v10/gateway?clock_probe=${randomUUID()}`, {
      method: 'GET', redirect: 'error', cache: 'no-store', headers: { 'Cache-Control': 'no-cache' },
      signal: AbortSignal.any([signal, AbortSignal.timeout(10_000)]),
    });
    await response.body?.cancel().catch(() => undefined);
    const at = originDate(response, requested, Date.now());
    return at === null ? null : at + 1000;
  } catch (error) {
    if (signal.aborted) throw error;
    return null;
  }
}

export interface DiscordRest {
  enrollmentTime(signal: AbortSignal): Promise<number | null>;
  gatewayBot(signal: AbortSignal): Promise<{ url: string; remaining: number; resetAfterMs: number }>;
}

const ENROLLMENT_BUDGET_MS = 30_000;
export function createRest(o: { token: string; limiter: Limiter; fetch?: typeof fetch }): DiscordRest {
  return {
    async enrollmentTime(signal) {
      const end = performance.now() + ENROLLMENT_BUDGET_MS;
      const deadline = AbortSignal.any([signal, AbortSignal.timeout(ENROLLMENT_BUDGET_MS)]);
      try {
        while (!deadline.aborted && performance.now() < end) {
          const attempt = AbortSignal.any([deadline, AbortSignal.timeout(10_000)]);
          const result = await bounded(botEnrollmentTime(o, attempt), attempt, 10_000);
          if (attempt.aborted || performance.now() >= end) return null;
          if (result.ok) return result.originAt;
          if (!result.held && result.status !== 429) return null;
          if (result.retryMs === null || result.retryMs >= end - performance.now()) return null;
          await sleep(Math.max(1, result.retryMs), undefined, { signal: deadline });
        }
      } catch { /* The enrollment stays open for the next verified sample. */ }
      return null;
    },
    async gatewayBot(signal) {
      const r = await botGateway(o, signal);
      if (!r.ok) throw new DiscordHttpError(r.status, r.error, r.retryMs);
      return { url: r.url, remaining: r.remaining, resetAfterMs: r.resetAfterMs };
    },
  };
}
