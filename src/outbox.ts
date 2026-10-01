import { z } from 'zod';
import type { BbPluginApi } from '@get-bb/plugin-sdk';
import type { Delivery, Notice } from './notification.ts';

const rowSchema = z.object({ id: z.string(), notice: z.string(), attempts: z.number() });
const noticeSchema = z.object({
  kind: z.enum(['question', 'completed', 'stopped', 'failed', 'test']),
  threadId: z.string(), projectId: z.string(), title: z.string(), detail: z.string(), occurredAt: z.number(),
});

export function createOutbox(bb: Pick<BbPluginApi, 'storage'>) {
  const db = bb.storage.database();
  bb.storage.migrate(db, [
    `CREATE TABLE notices (id TEXT PRIMARY KEY, notice TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'pending',
      attempts INTEGER NOT NULL DEFAULT 0, next_at INTEGER NOT NULL, created_at INTEGER NOT NULL, error TEXT)`,
    `CREATE INDEX notices_due ON notices(status, next_at)`,
    `CREATE TABLE delivery_state (id INTEGER PRIMARY KEY CHECK(id=1), blocked_until INTEGER NOT NULL);
     INSERT INTO delivery_state VALUES(1,0)`,
  ]);
  return {
    enqueue(id: string, notice: Notice, now = Date.now()): boolean {
      return db.prepare('INSERT OR IGNORE INTO notices(id,notice,next_at,created_at) VALUES(?,?,?,?)')
        .run(id, JSON.stringify(notice), now, now).changes > 0;
    },
    next(now = Date.now()) {
      db.prepare('DELETE FROM notices WHERE created_at<?').run(now - 7 * 24 * 60 * 60 * 1000);
      const state = z.object({ blocked_until: z.number() }).parse(db.prepare('SELECT blocked_until FROM delivery_state WHERE id=1').get());
      if (now < state.blocked_until) return null;
      const raw = db.prepare("SELECT id,notice,attempts FROM notices WHERE status='pending' AND next_at<=? ORDER BY created_at,id LIMIT 1").get(now);
      if (!raw) return null;
      const row = rowSchema.parse(raw);
      return { id: row.id, attempts: row.attempts, notice: noticeSchema.parse(JSON.parse(row.notice)) };
    },
    record(id: string, attempts: number, result: Delivery, now = Date.now()) {
      const attempt = attempts + 1;
      if (!result.ok && result.error === 'Discord HTTP 429' && result.retryMs !== null) {
        db.prepare('UPDATE delivery_state SET blocked_until=max(blocked_until,?) WHERE id=1').run(now + result.retryMs);
      }
      if (result.ok) {
        db.prepare("UPDATE notices SET status='sent',attempts=?,error=NULL WHERE id=?").run(attempt, id);
      } else if (result.retryMs !== null && attempt < 5) {
        const retryAt = now + Math.max(result.retryMs, 1000 * 2 ** attempt);
        db.prepare('UPDATE notices SET attempts=?,next_at=?,error=? WHERE id=?').run(attempt, retryAt, result.error, id);
      } else {
        db.prepare("UPDATE notices SET status='failed',attempts=?,error=? WHERE id=?").run(attempt, result.error, id);
      }
      db.prepare('DELETE FROM notices WHERE created_at<?').run(now - 7 * 24 * 60 * 60 * 1000);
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
