/**
 * The team feed's memory and its way out (FV-4, NM-3433). Each read of Factory is applied in one
 * transaction: every run's state is written together with the outbox rows its events queue, so a
 * repeated read, a restart or a crash never queues an event twice.
 *
 * The first read after the feed comes on is a baseline: it records every run Factory lists and
 * posts nothing. Later, a run that started after the baseline is posted from its first event, and a
 * run that was already there is posted from its next change. Turning the feed off (`disarm`) drops
 * the baseline, so turning it on again baselines again instead of posting what changed meanwhile.
 *
 * Events go to the `team-feed` destination as ordinary outbox rows, through the run's lane
 * (`run:team-feed:<root>`), so they reach Discord in order and at most once. A run's card is created
 * once: every later card write is edit-only, so even a root Discord refused, or one the queue
 * forgot, never becomes a second forum post.
 */
import { z } from 'zod';
import type { Db } from '../db.ts';
import type { Sealer } from '../egress.ts';
import { TEAM_FEED, type DiscordDelivery } from '../discord/delivery.ts';
import { formatEvent, webhookCapabilities } from '../discord/format.ts';
import { laneFor } from '../discord/queue.ts';
import type { DiscordPayload, FormatEvent } from '../discord/types.ts';
import { FEED_STATUSES, feedEvents, feedRunId, feedStatus, readRuns, transition, type Emit, type FeedRun, type FeedState } from './engine.ts';

/**
 * Appended last in `db.ts`. Each statement can run again and change nothing. A run's row is kept
 * for good: a run forgotten and listed again must not read as new and get a second post.
 */
export const TEAM_FEED_MIGRATIONS: string[] = [
  `CREATE TABLE IF NOT EXISTS team_feed_runs (root_id TEXT PRIMARY KEY, status TEXT, shown TEXT, pr_url TEXT,
     events INTEGER NOT NULL DEFAULT 0);
   CREATE TABLE IF NOT EXISTS team_feed_baseline (id INTEGER PRIMARY KEY CHECK(id=1), at INTEGER NOT NULL)`,
];

const statusSchema = z.enum(FEED_STATUSES).nullable().catch(null);
const rowSchema = z.object({ status: statusSchema, shown: statusSchema, pr_url: z.string().nullable(), events: z.number() });
const LANES = 'run:team-feed:%';

export function createTeamFeed(d: { db: Db; seal: Sealer; delivery: Pick<DiscordDelivery, 'postPayloads'> }) {
  const { db } = d;
  const options = { capabilities: webhookCapabilities('forum-post'), seal: d.seal };

  function load(rootId: string): FeedState | null {
    const raw = db.prepare('SELECT status, shown, pr_url, events FROM team_feed_runs WHERE root_id=?').get(rootId);
    if (!raw) return null;
    const r = rowSchema.parse(raw);
    return { status: r.status, shown: r.shown, prUrl: r.pr_url, events: r.events };
  }

  /** Writes the run's state when it is new or changed; a read that changes nothing writes nothing. */
  function save(rootId: string, prev: FeedState | null, s: FeedState) {
    if (prev && prev.status === s.status && prev.shown === s.shown && prev.prUrl === s.prUrl && prev.events === s.events) return;
    db.prepare(`INSERT INTO team_feed_runs(root_id, status, shown, pr_url, events) VALUES(?,?,?,?,?)
      ON CONFLICT(root_id) DO UPDATE SET status=excluded.status, shown=excluded.shown, pr_url=excluded.pr_url,
      events=excluded.events`).run(rootId, s.status, s.shown, s.prUrl, s.events);
  }

  const queue = (eventId: string, event: FormatEvent, payloads: DiscordPayload[]) =>
    d.delivery.postPayloads(eventId, laneFor(event, eventId), TEAM_FEED, payloads, new Map());

  /** Queues the event's card, edit-only unless it creates the post, and its reply. How many were added. */
  function enqueue(run: FeedRun, emit: Emit, at: number): number {
    const { card, reply } = feedEvents(run, emit, at);
    const eventId = `${feedRunId(run.rootId)}:${emit.seq}`;
    const cardPayloads = formatEvent(card, options)
      .map(p => (emit.create || p.write.kind !== 'run-root' ? p : { ...p, write: { ...p.write, editOnly: true } }));
    let added = queue(eventId, card, cardPayloads) ? 1 : 0;
    if (reply && queue(`${eventId}:reply`, reply, formatEvent(reply, options))) added++;
    return added;
  }

  return {
    /**
     * Applies one `runs_list` answer. `ok` is false when the answer cannot be read, and then nothing
     * is recorded. `queued` counts the events added to the outbox.
     */
    observe(output: unknown, now = Date.now()): { ok: boolean; queued: number } {
      const read = readRuns(output);
      if (!read.ok) return { ok: false, queued: 0 };
      const at = read.now ?? now;
      return db.transaction(() => {
        const baseline = (db.prepare('SELECT at FROM team_feed_baseline WHERE id=1').get() as { at: number } | undefined)?.at ?? null;
        let queued = 0;
        for (const run of read.runs) {
          const next = feedStatus(run, read.waiting);
          const prev = load(run.rootId);
          if (baseline === null) {
            save(run.rootId, prev, prev ? { ...prev, status: next } : transition(null, run, next, false).state);
            continue;
          }
          const { state, emit } = transition(prev, run, next, run.startedAt >= baseline);
          save(run.rootId, prev, state);
          if (emit) queued += enqueue(run, emit, at);
        }
        if (baseline === null) db.prepare('INSERT INTO team_feed_baseline(id, at) VALUES(1, ?)').run(at);
        return { ok: true, queued };
      })();
    },
    /** The feed is off or has no webhook: the next read after it comes back is a baseline again. */
    disarm() {
      db.prepare('DELETE FROM team_feed_baseline').run();
    },
    /** Counts only: no run, title or destination is named. */
    status() {
      const count = (sql: string) => (db.prepare(sql).get() as { n: number }).n;
      return {
        baselined: count('SELECT count(*) AS n FROM team_feed_baseline') > 0,
        trackedRuns: count('SELECT count(*) AS n FROM team_feed_runs'),
        posts: count('SELECT count(*) AS n FROM team_feed_runs WHERE shown IS NOT NULL'),
        deliveries: z.array(z.object({ status: z.string(), count: z.number() }))
          .parse(db.prepare('SELECT status, count(*) AS count FROM notices WHERE lane LIKE ? GROUP BY status ORDER BY status').all(LANES)),
      };
    },
  };
}
export type TeamFeed = ReturnType<typeof createTeamFeed>;
