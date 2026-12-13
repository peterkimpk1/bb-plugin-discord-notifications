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
 * Everything sent is for one webhook, named by its id (never its URL or token): the destination
 * `team-feed:<id>`, and each run's key and lane `team-feed:<id>:<root>`. A run's row records the
 * webhook its post is under. A webhook edits only its own messages, so when the webhook is replaced,
 * what was queued for the old one is refused, and each run starts over under the new one: its next
 * event creates its one post there. Finished runs have no next event, so nothing old is posted again.
 *
 * A run has a post when Discord confirmed its create, or may have it when the create's outcome is
 * unknown; the queue keeps a `discord_runs` row for both. A create that definitely posted nothing
 * leaves no row, so once nothing else is queued for the run it has no post, and its next event
 * creates one. Card writes after a confirmed create are edit-only, so a post the queue later forgets
 * (it prunes `discord_runs` after 30 days) is never made twice.
 */
import { z } from 'zod';
import type { Db } from '../db.ts';
import type { Sealer } from '../egress.ts';
import { TEAM_FEED, teamFeedDestination, type DiscordDelivery } from '../discord/delivery.ts';
import { formatEvent, webhookCapabilities } from '../discord/format.ts';
import type { Limiter } from '../discord/limiter.ts';
import { laneFor, type Answer } from '../discord/queue.ts';
import type { DiscordPayload, FormatEvent } from '../discord/types.ts';
import { validateWebhook, webhookId, webhookTransport } from '../discord/webhook.ts';
import {
  asksOf, DECIDING_SOURCES, FEED_STATUSES, feedEvents, feedRunId, feedStatus, readRuns, transition,
  type Emit, type FeedRun, type FeedState,
} from './engine.ts';

/**
 * Appended last in `db.ts`. Each statement can run again and change nothing. A run's row is kept
 * for good: a run forgotten and listed again must not read as new and get a second post. `shown`,
 * `pr_url`, `seen` and `posted` are about the run's post under the webhook `webhook_id`, and
 * `posted` records that Discord confirmed it. `seen` holds keys only (`FeedState.seen`), never
 * Factory's words.
 */
export const TEAM_FEED_MIGRATIONS: string[] = [
  `CREATE TABLE IF NOT EXISTS team_feed_runs (root_id TEXT PRIMARY KEY, webhook_id TEXT NOT NULL, status TEXT, shown TEXT,
     pr_url TEXT, seen TEXT NOT NULL DEFAULT '[]', posted INTEGER NOT NULL DEFAULT 0, events INTEGER NOT NULL DEFAULT 0);
   CREATE TABLE IF NOT EXISTS team_feed_baseline (id INTEGER PRIMARY KEY CHECK(id=1), at INTEGER NOT NULL)`,
];

const statusSchema = z.enum(FEED_STATUSES).nullable().catch(null);
const rowSchema = z.object({
  webhook_id: z.string(), status: statusSchema, shown: statusSchema, pr_url: z.string().nullable(), events: z.number(), posted: z.number(),
  seen: z.string().transform(text => { try { return z.array(z.string()).parse(JSON.parse(text)); } catch { return []; } }),
});
const LANES = 'run:team-feed:%';

/**
 * Where a team feed row goes: the forum webhook it was queued for, while that is still the webhook
 * set and the feed is on; otherwise it is refused, never kept, so turning the feed on again or a new
 * webhook starts clean. Null for a destination that is not the team feed's.
 */
export function teamFeedTarget(name: string, current: { enabled: boolean; url: string | undefined }, limiter: Limiter): Answer | null {
  if (name !== TEAM_FEED && !name.startsWith(`${TEAM_FEED}:`)) return null;
  if (!current.enabled) return { refuse: 'Not sent: the team feed is off' };
  const url = current.url && validateWebhook(current.url) ? current.url : null;
  const id = url ? webhookId(url) : null;
  const transport = url ? webhookTransport(url, webhookCapabilities('forum-post'), limiter) : null;
  if (!id || !transport) return { refuse: 'Not sent: the team feed webhook is not set' };
  if (name !== teamFeedDestination(id)) return { refuse: 'Not sent: the team feed webhook was replaced after this was queued' };
  return transport;
}

export interface Observed {
  /** False when nothing was recorded: no webhook, an answer the feed cannot read, or Factory still loading. */
  ok: boolean;
  reason: 'no-webhook' | 'unreadable' | 'loading' | null;
  /** Events added to the outbox. */
  queued: number;
  /** The sources that decide events and that Factory could not read on this answer. */
  unavailable: string[];
}

export function createTeamFeed(d: { db: Db; seal: Sealer; delivery: Pick<DiscordDelivery, 'postPayloads'>; webhookId: () => string | null }) {
  const { db } = d;
  const options = { capabilities: webhookCapabilities('forum-post'), seal: d.seal };

  /**
   * The run's state under webhook `hook`. Under another webhook it keeps only what Factory said: it
   * has no post under this one, and nothing was announced there.
   */
  function load(rootId: string, hook: string): { state: FeedState; posted: boolean; moved: boolean } | null {
    const raw = db.prepare('SELECT webhook_id, status, shown, pr_url, seen, posted, events FROM team_feed_runs WHERE root_id=?').get(rootId);
    if (!raw) return null;
    const r = rowSchema.parse(raw);
    if (r.webhook_id !== hook) return { state: { status: r.status, shown: null, prUrl: null, seen: [], events: r.events }, posted: false, moved: true };
    return { state: { status: r.status, shown: r.shown, prUrl: r.pr_url, seen: r.seen, events: r.events }, posted: r.posted === 1, moved: false };
  }

  /** Writes the run's state when it is new or changed; a read that changes nothing writes nothing. */
  function save(rootId: string, hook: string, prev: { state: FeedState; moved: boolean } | null, s: FeedState) {
    const p = prev?.state;
    if (p && !prev.moved && p.status === s.status && p.shown === s.shown && p.prUrl === s.prUrl && p.events === s.events
      && p.seen.join('\n') === s.seen.join('\n')) return;
    db.prepare(`INSERT INTO team_feed_runs(root_id, webhook_id, status, shown, pr_url, seen, posted, events) VALUES(?,?,?,?,?,?,0,?)
      ON CONFLICT(root_id) DO UPDATE SET webhook_id=excluded.webhook_id, status=excluded.status, shown=excluded.shown,
      pr_url=excluded.pr_url, seen=excluded.seen, events=excluded.events,
      posted=CASE WHEN team_feed_runs.webhook_id=excluded.webhook_id THEN team_feed_runs.posted ELSE 0 END`)
      .run(rootId, hook, s.status, s.shown, s.prUrl, JSON.stringify(s.seen), s.events);
  }

  /**
   * Brings each run's post up to date with the queue for webhook `hook`. A confirmed create makes
   * later card writes edit-only. A create that definitely posted nothing, with nothing else queued
   * for the run, means it has no post: nothing it announced reached anyone, and its next event
   * creates the post.
   */
  function settle(hook: string) {
    const key = feedRunId(hook, '');
    db.prepare(`UPDATE team_feed_runs SET posted=1 WHERE webhook_id=? AND posted=0 AND shown IS NOT NULL
      AND EXISTS (SELECT 1 FROM discord_runs r WHERE r.run_id = ? || team_feed_runs.root_id AND r.message_id <> '')`).run(hook, key);
    db.prepare(`UPDATE team_feed_runs SET shown=NULL, pr_url=NULL, seen='[]' WHERE webhook_id=? AND posted=0 AND shown IS NOT NULL
      AND NOT EXISTS (SELECT 1 FROM discord_runs r WHERE r.run_id = ? || team_feed_runs.root_id)
      AND NOT EXISTS (SELECT 1 FROM notices n WHERE n.lane = ? || team_feed_runs.root_id AND n.status IN ('pending','sending'))`).run(hook, key, `run:${key}`);
  }

  /** Queues the event's card, edit-only once its post was confirmed, and its reply. How many were added. */
  function enqueue(run: FeedRun, emit: Emit, at: number, hook: string, posted: boolean): number {
    const { card, reply } = feedEvents(run, emit, at, hook);
    const eventId = `${feedRunId(hook, run.rootId)}:${emit.seq}`;
    const destination = teamFeedDestination(hook);
    const queue = (id: string, event: FormatEvent, payloads: DiscordPayload[]) =>
      d.delivery.postPayloads(id, laneFor(event, id), destination, payloads, new Map());
    const cardPayloads = formatEvent(card, options)
      .map(p => (posted && p.write.kind === 'run-root' ? { ...p, write: { ...p.write, editOnly: true } } : p));
    let added = queue(eventId, card, cardPayloads) ? 1 : 0;
    if (reply && queue(`${eventId}:reply`, reply, formatEvent(reply, options))) added++;
    return added;
  }

  return {
    /** Applies one `runs_list` answer. */
    observe(output: unknown, now = Date.now()): Observed {
      const hook = d.webhookId();
      if (!hook) return { ok: false, reason: 'no-webhook', queued: 0, unavailable: [] };
      const read = readRuns(output);
      const unavailable = DECIDING_SOURCES.filter(source => read.unavailable.has(source));
      if (!read.ok) return { ok: false, reason: 'unreadable', queued: 0, unavailable };
      if (read.loading) return { ok: false, reason: 'loading', queued: 0, unavailable };
      const at = read.now ?? now;
      return db.transaction((): Observed => {
        const baseline = db.prepare('SELECT at FROM team_feed_baseline WHERE id=1').get() as { at: number } | undefined;
        settle(hook);
        let queued = 0;
        for (const run of read.runs) {
          const prev = load(run.rootId, hook);
          const sight = { fresh: !!baseline && run.startedAt >= baseline.at, quiet: !baseline, unavailable: read.unavailable, asks: asksOf(run, read.decisions) };
          const { state, emit } = transition(prev?.state ?? null, run, feedStatus(run, read.waiting), sight);
          save(run.rootId, hook, prev, state);
          if (emit) queued += enqueue(run, emit, at, hook, prev?.posted ?? false);
        }
        if (!baseline) db.prepare('INSERT INTO team_feed_baseline(id, at) VALUES(1, ?)').run(at);
        return { ok: true, reason: null, queued, unavailable };
      })();
    },
    /** The feed is off or has no webhook: the next read after it comes back is a baseline again. */
    disarm() {
      db.prepare('DELETE FROM team_feed_baseline').run();
    },
    /** Counts only: no run, title or destination is named. `posts` counts runs with a post Discord confirmed under the current webhook. */
    status() {
      const count = (sql: string, ...args: unknown[]) => (db.prepare(sql).get(...args) as { n: number }).n;
      const hook = d.webhookId();
      return {
        baselined: count('SELECT count(*) AS n FROM team_feed_baseline') > 0,
        trackedRuns: count('SELECT count(*) AS n FROM team_feed_runs'),
        posts: count(`SELECT count(*) AS n FROM team_feed_runs t WHERE t.webhook_id=? AND (t.posted=1
          OR EXISTS (SELECT 1 FROM discord_runs r WHERE r.run_id = ? || t.root_id AND r.message_id <> ''))`, hook ?? '', hook ? feedRunId(hook, '') : ''),
        deliveries: z.array(z.object({ status: z.string(), count: z.number() }))
          .parse(db.prepare('SELECT status, count(*) AS count FROM notices WHERE lane LIKE ? GROUP BY status ORDER BY status').all(LANES)),
      };
    },
  };
}
export type TeamFeed = ReturnType<typeof createTeamFeed>;
