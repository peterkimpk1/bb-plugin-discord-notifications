/**
 * Discord's rate limits, kept in the plugin database so every sender shares them and a reload does
 * not forget them. A scope is one identity Discord limits: `bot:<token hash>` for everything the bot
 * token sends, `webhook:<id>` for one webhook and `discord:public` for unauthenticated API reads.
 * Each scope has its route buckets and one global bucket.
 *
 * Nothing here sleeps. A sender asks `waitMs` before a request and, when the answer is not zero,
 * sends nothing and reports how long to hold; the outbox retries then.
 */
import type { Db } from '../db.ts';

export const LIMITER_MIGRATIONS = [
  `CREATE TABLE discord_limits (scope TEXT NOT NULL, bucket TEXT NOT NULL, blocked_until INTEGER NOT NULL, PRIMARY KEY(scope, bucket))`,
];

/** The bucket that holds every route of its scope. */
export const GLOBAL_BUCKET = '*';

/** Discord limits unauthenticated API traffic by IP, independently of the configured bot. */
export const PUBLIC_DISCORD_SCOPE = 'discord:public';

export interface Limiter {
  /** How long `scope` must hold a request on `route`: the later of its global bucket and that route's. Zero means go. */
  waitMs(scope: string, route: string | null, now?: number): number;
  /** Reserve the scope for a live lookup, including its retry waits. */
  live(scope: string): () => void;
  backgroundWaitMs(scope: string): number;
  block(scope: string, bucket: string, ms: number, now?: number): void;
  /**
   * Reads a response's rate-limit headers and, for a 429, its body. Returns how long a 429 asks to
   * wait, or null for any other status. A global 429 holds the whole scope; any other holds the route.
   */
  note(scope: string, route: string, response: { status: number; headers: Headers }, json: unknown, now?: number): number | null;
}

export function createLimiter(db: Db): Limiter {
  const active = new Map<string, number>();
  const limiter: Limiter = {
    live(scope) {
      active.set(scope, (active.get(scope) ?? 0) + 1);
      return () => {
        const remaining = (active.get(scope) ?? 1) - 1;
        if (remaining) active.set(scope, remaining);
        else active.delete(scope);
      };
    },
    backgroundWaitMs(scope) {
      const until = db.prepare('SELECT max(blocked_until) FROM discord_limits WHERE scope=?').pluck().get(scope);
      return Math.max(active.has(scope) ? 250 : 0, Number(until) - Date.now());
    },
    waitMs(scope, route, now = Date.now()) {
      const row = db.prepare('SELECT max(blocked_until) AS until FROM discord_limits WHERE scope=? AND bucket IN (?,?)')
        .get(scope, GLOBAL_BUCKET, route ?? GLOBAL_BUCKET) as { until: number | null };
      return Math.max(0, (row.until ?? 0) - now);
    },
    block(scope, bucket, ms, now = Date.now()) {
      if (!(ms > 0)) return;
      db.prepare(`INSERT INTO discord_limits(scope,bucket,blocked_until) VALUES(?,?,?)
        ON CONFLICT(scope,bucket) DO UPDATE SET blocked_until=max(blocked_until, excluded.blocked_until)`).run(scope, bucket, Math.ceil(now + ms));
      db.prepare('DELETE FROM discord_limits WHERE blocked_until<?').run(now - 24 * 60 * 60 * 1000);
    },
    note(scope, route, response, json, now = Date.now()) {
      const headers = response.headers;
      const resetAfter = Number(headers.get('x-ratelimit-reset-after'));
      if (headers.get('x-ratelimit-remaining') === '1' && Number.isFinite(resetAfter))
        limiter.block(scope, 'background-reserve', resetAfter * 1000, now);
      if (headers.get('x-ratelimit-remaining') === '0' && Number.isFinite(resetAfter) && resetAfter > 0) limiter.block(scope, route, resetAfter * 1000, now);
      if (response.status !== 429) return null;
      const body = (json ?? {}) as { retry_after?: unknown; global?: unknown };
      const header = Number(headers.get('retry-after'));
      const seconds = typeof body.retry_after === 'number' && Number.isFinite(body.retry_after) && body.retry_after >= 0 ? body.retry_after : header;
      const retryMs = Math.max(1000, Number.isFinite(seconds) && seconds > 0 ? seconds * 1000 : 15_000);
      const global = body.global === true || headers.get('x-ratelimit-global') === 'true' || headers.get('x-ratelimit-scope') === 'global';
      limiter.block(scope, global ? GLOBAL_BUCKET : route, retryMs, now);
      return retryMs;
    },
  };
  return limiter;
}
