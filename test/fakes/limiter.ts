/** A limiter on its own in-memory database, for tests that drive a transport without a plugin host. */
import Database from 'better-sqlite3';
import { BOT_QUOTA_MIGRATION, createLimiter, LIMITER_MIGRATIONS, type Limiter } from '../../src/discord/limiter.ts';

export function freshLimiter(): Limiter {
  const db = new Database(':memory:');
  for (const sql of LIMITER_MIGRATIONS) db.exec(sql);
  db.exec(BOT_QUOTA_MIGRATION);
  return createLimiter(db);
}
