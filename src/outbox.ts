import { z } from 'zod';
import type { BbPluginApi } from '@get-bb/plugin-sdk';
import type { Notice } from './notification.ts';
import { openDatabase } from './db.ts';
import { INTERRUPTED, MAX_ATTEMPTS, type SendOutcome } from './discord/outcome.ts';
import { open, type Sealer } from './egress.ts';

export { outcomeOf, type SendOutcome, type SendResult } from './discord/outcome.ts';

const WEEK = 7 * 24 * 60 * 60 * 1000;

const rowSchema = z.object({ id: z.string(), notice: z.string(), attempts: z.number() });
const noticeSchema = z.object({
  kind: z.enum(['question', 'approval', 'completed', 'stopped', 'failed', 'test']),
  threadId: z.string(), projectId: z.string(), title: z.string(), detail: z.string(), occurredAt: z.number(),
});

export function createOutbox(bb: Pick<BbPluginApi, 'storage'>, seal: Sealer) {
  const db = openDatabase(bb);
  /** Rows this load has taken and not yet settled. Any other `sending` row has no sender left. */
  const mine = new Set<string>();
  return {
    /** Queues an alert. Every string in it is sealed before it is stored, and sealed again when it is sent. */
    enqueue(id: string, notice: Notice, now = Date.now()): boolean {
      const stored = open(seal.data(notice));
      return db.prepare('INSERT OR IGNORE INTO notices(id,notice,next_at,created_at) VALUES(?,?,?,?)')
        .run(id, JSON.stringify(stored), now, now).changes > 0;
    },
    /** The oldest due alert. It is not taken until `claim`. */
    next(now = Date.now()) {
      db.prepare('DELETE FROM notices WHERE created_at<?').run(now - WEEK);
      const raw = db.prepare("SELECT id,notice,attempts FROM notices WHERE lane IS NULL AND status='pending' AND next_at<=? ORDER BY created_at,id LIMIT 1").get(now);
      if (!raw) return null;
      const row = rowSchema.parse(raw);
      return { id: row.id, attempts: row.attempts, notice: noticeSchema.parse(JSON.parse(row.notice)) };
    },
    /**
     * Takes a pending row to send it, and counts the attempt. False when it is no longer pending, so
     * two senders never send the same row. Call it right before the request, and `record` after.
     */
    claim(id: string): boolean {
      const taken = db.prepare("UPDATE notices SET status='sending', attempts=attempts+1, error=NULL WHERE id=? AND status='pending'").run(id).changes === 1;
      if (taken) mine.add(id);
      return taken;
    },
    /** Whether this load is sending the row right now. */
    holds(id: string): boolean { return mine.has(id); },
    /** Settles a claimed row. A confirmation also settles a row that a restart had marked `unknown`. */
    record(id: string, outcome: SendOutcome, now = Date.now()) {
      mine.delete(id);
      if (outcome.kind === 'sent') {
        db.prepare("UPDATE notices SET status='sent', error=NULL WHERE id=? AND status IN ('sending','unknown')").run(id);
      } else if (outcome.kind === 'skipped') {
        db.prepare("UPDATE notices SET status='skipped', error=? WHERE id=? AND status='sending'").run(outcome.reason, id);
      } else if (outcome.kind === 'unknown') {
        db.prepare("UPDATE notices SET status='unknown', error=? WHERE id=? AND status='sending'").run(outcome.error, id);
      } else if (outcome.kind === 'rejected') {
        db.prepare("UPDATE notices SET status='failed', error=? WHERE id=? AND status='sending'").run(outcome.error, id);
      } else if (outcome.held) {
        // No request was made: give the attempt back and wait exactly as long as asked.
        db.prepare("UPDATE notices SET status='pending', attempts=max(attempts-1,0), next_at=?, error=? WHERE id=? AND status='sending'")
          .run(now + outcome.retryMs, outcome.error, id);
      } else {
        const row = db.prepare("SELECT attempts FROM notices WHERE id=? AND status='sending'").get(id) as { attempts: number } | undefined;
        if (!row) return;
        if (row.attempts >= MAX_ATTEMPTS) db.prepare("UPDATE notices SET status='failed', error=? WHERE id=?").run(outcome.error, id);
        else {
          db.prepare("UPDATE notices SET status='pending', next_at=?, error=? WHERE id=?")
            .run(now + Math.max(outcome.retryMs, 1000 * 2 ** row.attempts), outcome.error, id);
        }
      }
      db.prepare('DELETE FROM notices WHERE created_at<?').run(now - WEEK);
    },
    /**
     * Run when the plugin loads and whenever delivery is idle. An alert left `sending` that this load
     * is not sending was cut off by a stop or a crash with its request possibly out, so it becomes
     * `unknown`. Returns how many.
     */
    recover(): number {
      const rows = db.prepare("SELECT id FROM notices WHERE lane IS NULL AND status='sending'").all() as { id: string }[];
      let unknown = 0;
      for (const r of rows) {
        if (mine.has(r.id)) continue;
        unknown += db.prepare("UPDATE notices SET status='unknown', error=? WHERE id=? AND status='sending'").run(INTERRUPTED, r.id).changes;
      }
      return unknown;
    },
    stats() {
      return z.array(z.object({ status: z.string(), count: z.number() }))
        .parse(db.prepare('SELECT status,count(*) AS count FROM notices GROUP BY status').all());
    },
    status(id: string) {
      return z.object({ status: z.string(), error: z.string().nullable() })
        .parse(db.prepare('SELECT status,error FROM notices WHERE id=?').get(id));
    },
  };
}
export type Outbox = ReturnType<typeof createOutbox>;
