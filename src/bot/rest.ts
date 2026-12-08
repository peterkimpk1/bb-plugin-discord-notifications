/**
 * What is left of the bot's own HTTP: the one lookup the gateway needs. Everything the bot says goes
 * through the outbox and `botTransport` (`src/discord/webhook.ts`), like every other Discord send.
 */
import { PUBLIC_DISCORD_SCOPE, type Limiter } from '../discord/limiter.ts';
import { clockProbe, botScope, botGateway, type BotRequestOptions } from '../discord/webhook.ts';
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
export async function discordTime(o: BotRequestOptions, signal: AbortSignal): Promise<number | null> {
  const deadline = AbortSignal.any([signal, AbortSignal.timeout(10_000)]);
  const release = o.limiter.live(PUBLIC_DISCORD_SCOPE);
  try {
    let result = await bounded(clockProbe(o, deadline, 'live'), deadline, 10_000);
    if (!result.ok && (result.held || result.status === 429) && !deadline.aborted) {
      const releaseBot = o.limiter.live(botScope(o.token));
      try { result = await bounded(clockProbe(o, deadline, 'live-bot'), deadline, 10_000); }
      finally { releaseBot(); }
    }
    return result.ok && result.originAt !== null ? result.originAt + 1000 : null;
  } catch (error) {
    if (signal.aborted) throw error;
    return null;
  } finally { release(); }
}

export interface DiscordRest {
  enrollmentTime(signal: AbortSignal): Promise<number | null>;
  gatewayBot(signal: AbortSignal): Promise<{ url: string; remaining: number; resetAfterMs: number }>;
}

/** Enrollment clock traffic stays on the public IP quota, independent of the bot's gateway lookup. */
export function createRest(o: { token: string; limiter: Limiter; fetch?: typeof fetch }): DiscordRest {
  return {
    async enrollmentTime(signal) {
      const deadline = AbortSignal.any([signal, AbortSignal.timeout(10_000)]);
      const result = await bounded(clockProbe(o, deadline, 'enrollment'), deadline, 10_000).catch(() => null);
      return result?.ok ? result.originAt : null;
    },
    async gatewayBot(signal) {
      const r = await botGateway(o, signal);
      if (!r.ok) throw new DiscordHttpError(r.status, r.error, r.retryMs);
      return { url: r.url, remaining: r.remaining, resetAfterMs: r.resetAfterMs };
    },
  };
}
