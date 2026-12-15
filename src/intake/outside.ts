/**
 * Runs started outside intake (NM-3933). A BB thread started over BB's MCP endpoint, in BB itself or by
 * another plugin carries no record of this plugin's start gate: no ledger row, no route, no Discord
 * thread. Nothing can stop such a start; this log counts how often the door is bypassed.
 *
 * A root thread this plugin hears created whose origin is not this plugin is logged once, by its id,
 * with when, its origin plugin, its machine, provider and model. A start made in Discord or through
 * the `start` command is this plugin's own (`spawnRequest`), so it is never logged. A child thread is
 * part of its root's run, and is not logged either. No title, request or other text is kept.
 */
import type { Db } from '../db.ts';
import { PLUGIN_ID } from '../bot/starts.ts';

/** Appended after every other list in `db.ts`. */
export const OUTSIDE_MIGRATIONS: string[] = [
  `CREATE TABLE IF NOT EXISTS intake_outside (thread_id TEXT PRIMARY KEY, created_at INTEGER NOT NULL, origin TEXT,
    host_id TEXT, provider TEXT, model TEXT)`,
];

/** What BB says of a created thread that this log reads. */
export interface CreatedThread {
  id: string;
  createdAt: number;
  parentThreadId: string | null;
  originPluginId: string | null;
  providerId: string;
}

/** A root thread whose start did not pass this plugin's start gate. */
export const startedOutside = (t: Pick<CreatedThread, 'parentThreadId' | 'originPluginId'>): boolean =>
  t.parentThreadId === null && t.originPluginId !== PLUGIN_ID;

/** Ids and names as BB issues them; anything else is not kept. */
const shape = (value: string | null | undefined): string | null => (typeof value === 'string' && /^[A-Za-z0-9._:/@-]{1,120}$/.test(value) ? value : null);

export function createOutsideLog(db: Db) {
  return {
    /** Logs a root thread started outside intake. True the first time only; any other thread is not logged. */
    record(t: CreatedThread): boolean {
      if (!startedOutside(t)) return false;
      return db.prepare('INSERT INTO intake_outside(thread_id, created_at, origin, provider) VALUES(?,?,?,?) ON CONFLICT(thread_id) DO NOTHING')
        .run(t.id, t.createdAt, shape(t.originPluginId), shape(t.providerId)).changes === 1;
    },
    /** Whether a logged thread still lacks its machine or model. */
    missing(threadId: string): boolean {
      return !!db.prepare('SELECT 1 FROM intake_outside WHERE thread_id=? AND (host_id IS NULL OR model IS NULL)').get(threadId);
    },
    /** Fills in what was read since: only what is still unknown, so a later read never changes a known value. */
    fill(threadId: string, read: { hostId: string | null; model: string | null }) {
      db.prepare('UPDATE intake_outside SET host_id=coalesce(host_id, ?), model=coalesce(model, ?) WHERE thread_id=?').run(shape(read.hostId), shape(read.model), threadId);
    },
    /** How many were logged, in all and since `since`. */
    counts(since: number): { total: number; since: number } {
      const row = db.prepare('SELECT count(*) AS total, coalesce(sum(created_at>=?), 0) AS since FROM intake_outside').get(since) as { total: number; since: number };
      return { total: row.total, since: row.since };
    },
    /** The latest, newest first. */
    recent(limit: number): { threadId: string; createdAt: number; origin: string | null; hostId: string | null; provider: string | null; model: string | null }[] {
      return (db.prepare('SELECT thread_id, created_at, origin, host_id, provider, model FROM intake_outside ORDER BY created_at DESC, thread_id DESC LIMIT ?').all(limit) as
        { thread_id: string; created_at: number; origin: string | null; host_id: string | null; provider: string | null; model: string | null }[])
        .map(r => ({ threadId: r.thread_id, createdAt: r.created_at, origin: r.origin, hostId: r.host_id, provider: r.provider, model: r.model }));
    },
  };
}
export type OutsideLog = ReturnType<typeof createOutsideLog>;
