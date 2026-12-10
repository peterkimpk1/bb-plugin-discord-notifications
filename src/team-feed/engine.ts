/**
 * The team feed's rules (FV-4, NM-3433), with no database, Discord or BB in them: which of the five
 * events a Factory run is at, and what a change between two reads of Factory posts.
 *
 * The five events, and nothing else, are `started`, `needs_input` (needs a decision), `pr_ready`,
 * `merged` and `failed`. A run's first event creates its one forum post, whose status card each later
 * event edits in place. A later event also replies once in that post, so the people following it see
 * it; going back to work after a decision only edits the card. Work in progress, stage changes, draft
 * pull requests, failing checks and endings without a merge post nothing.
 *
 * Factory is the factory-views plugin. Its `runs_list` answer is read run by run against the fields
 * the feed uses (`RunSummary`, `checkIns.decisions` and `sources` in bb-plugin-factory
 * `src/contract.ts`), so a run it cannot read is left out without hiding the others.
 *
 * Factory's answer can be incomplete, and the feed never reads that as a change. Before its first
 * index pass finishes (`sources.indexedAt` null) the answer is not used. When it cannot read Tasks,
 * Trail or Pull requests (`sources.unavailable`), it drops what that source told it, so a run must
 * not leave a status that source decided for a lower one until the source answers again
 * (`DECIDED_BY`). A source whose plugin is stopped is not listed as unavailable, only emptied, so a
 * decision is also announced once per decision task (`asked`), and a pull request once per URL.
 */
import { z } from 'zod';
import { gitHubPullUrl } from '../discord/safety.ts';
import type { FormatEvent, RunRef } from '../discord/types.ts';

export const FEED_STATUSES = ['started', 'needs_input', 'pr_ready', 'merged', 'failed'] as const;
export type FeedStatus = (typeof FEED_STATUSES)[number];

/** What `runs_list` has to answer for the feed to read it at all. Each run and decision is read on its own. */
export const runsListSchema = z.object({ now: z.number().optional(), runs: z.array(z.unknown()), checkIns: z.unknown().optional(), sources: z.unknown().optional() });

/** Factory's sources whose facts decide a status, and which it clears when it cannot read them. */
export const DECIDED_BY: Record<FeedStatus, readonly string[]> = {
  started: [],
  needs_input: ['Tasks', 'Trail'],
  pr_ready: ['Pull requests'],
  merged: ['Pull requests'],
  failed: [],
};
export const DECIDING_SOURCES = [...new Set(Object.values(DECIDED_BY).flat())].sort();

/** Which status wins when several are true (`feedStatus`). Leaving one for a lower one is a downgrade. */
const RANK: Record<FeedStatus, number> = { started: 1, pr_ready: 2, needs_input: 3, merged: 4, failed: 5 };
const rank = (status: FeedStatus | null) => (status === null ? 0 : RANK[status]);

const prSchema = z.object({
  number: z.number(),
  url: z.string(),
  title: z.string().nullable().catch(null),
  state: z.enum(['draft', 'open', 'merged', 'closed']),
  checks: z.object({ passed: z.number(), failed: z.number(), pending: z.number() }).nullable().catch(null),
});
const runSchema = z.object({
  rootId: z.string().min(1),
  title: z.string(),
  taskKey: z.string().nullable().catch(null),
  startedAt: z.number(),
  status: z.string(),
  /** Factory's one line on why, such as `Decision NM-9001: Pick a direction`. Read, never posted. */
  statusReason: z.string().nullable().catch(null),
  outcome: z.string().nullable(),
  pr: prSchema.nullable(),
  /** A standing coordinator, such as the merge queue thread, has a count; its work items are the runs. */
  workItems: z.number().nullable().catch(null),
  seats: z.array(z.object({ model: z.string().nullable(), reasoning: z.string().nullable() })).catch([]),
});
export type FeedRun = z.infer<typeof runSchema>;
const decisionSchema = z.object({ key: z.string().catch(''), runRootId: z.string().min(1).nullable() });
const sourcesSchema = z.object({ indexedAt: z.number().nullable(), unavailable: z.array(z.string()).catch([]) });

export interface FactoryRuns {
  /** False when the answer is not a `runs_list` answer at all: nothing may be decided from it. */
  ok: boolean;
  /** True before Factory's first index pass finished: its runs are not all read yet. */
  loading: boolean;
  /** The sources Factory could not read on its last pass. */
  unavailable: Set<string>;
  /** Factory's clock when it answered, which is the clock its `startedAt` is on. */
  now: number | null;
  runs: FeedRun[];
  /** Runs that an open decision task names. */
  waiting: Set<string>;
  /** The keys of the open decision tasks that name each run. */
  decisions: Map<string, string[]>;
}

export function readRuns(output: unknown): FactoryRuns {
  const top = runsListSchema.safeParse(output);
  if (!top.success) return { ok: false, loading: false, unavailable: new Set(), now: null, runs: [], waiting: new Set(), decisions: new Map() };
  const seen = new Set<string>();
  const runs: FeedRun[] = [];
  for (const raw of top.data.runs) {
    const run = runSchema.safeParse(raw);
    if (!run.success || run.data.workItems !== null || seen.has(run.data.rootId)) continue;
    seen.add(run.data.rootId);
    runs.push(run.data);
  }
  const decisions = z.object({ decisions: z.array(z.unknown()) }).safeParse(top.data.checkIns);
  const waiting = new Set<string>();
  const keys = new Map<string, string[]>();
  for (const raw of decisions.success ? decisions.data.decisions : []) {
    const d = decisionSchema.safeParse(raw);
    if (!d.success || !d.data.runRootId) continue;
    waiting.add(d.data.runRootId);
    if (d.data.key) keys.set(d.data.runRootId, [...(keys.get(d.data.runRootId) ?? []), d.data.key]);
  }
  // An older Factory without `sources` reads as complete.
  const sources = sourcesSchema.safeParse(top.data.sources);
  return {
    ok: true, loading: sources.success && sources.data.indexedAt === null, unavailable: new Set(sources.success ? sources.data.unavailable : []),
    now: top.data.now ?? null, runs, waiting, decisions: keys,
  };
}

/**
 * The decision tasks a waiting run asks: the ones that name it, and the one Factory gives as its
 * reason. Empty for a question, which no source outage takes away.
 */
export function asksOf(run: FeedRun, decisions: ReadonlyMap<string, readonly string[]>): string[] {
  const reason = run.status === 'waiting' ? /^Decision ([A-Z][A-Z0-9]{0,9}-\d{1,7}):/.exec(run.statusReason ?? '')?.[1] : undefined;
  return [...new Set([...(decisions.get(run.rootId) ?? []), ...(reason ? [reason] : [])])].sort();
}

/** Which of the five events the run is at, or null for none of them. */
export function feedStatus(run: FeedRun, waiting: ReadonlySet<string>): FeedStatus | null {
  if (run.status === 'failed' || run.outcome === 'failed') return 'failed';
  if (run.outcome === 'merged' || run.pr?.state === 'merged') return 'merged';
  if (run.outcome === 'closed' || run.outcome === 'abandoned') return null;
  if (run.status === 'waiting' || waiting.has(run.rootId)) return 'needs_input';
  if (run.pr?.state === 'open') return 'pr_ready';
  if (run.status === 'running' || run.status === 'blocked') return 'started';
  return null;
}

/** What the feed remembers of a run between reads. */
export interface FeedState {
  /** The event the run was at when last read. */
  status: FeedStatus | null;
  /** What its status card shows; null while it has no forum post. */
  shown: FeedStatus | null;
  /** The pull request its card last showed ready, so the same one is announced once. */
  prUrl: string | null;
  /** The decision tasks already announced for it, so the same decision is announced once. */
  asked: string[];
  /** Events queued for it, which numbers the next one. */
  events: number;
}

/** One event to queue. `create`: it makes the run's forum post. `reply`: it also replies in the post. */
export interface Emit { status: FeedStatus; create: boolean; reply: boolean; seq: number }

/** How a run is seen on this read of Factory. */
export interface Sight {
  /** It started after the feed's baseline, so its first event creates its post. */
  fresh: boolean;
  /** This read is the baseline: it records and posts nothing. */
  quiet: boolean;
  /** The sources Factory could not read on this answer. */
  unavailable: ReadonlySet<string>;
  /** The decision tasks the run asks (`asksOf`). */
  asks: readonly string[];
}

/** The most decisions remembered per run. */
const ASKED_KEPT = 50;

/**
 * Whether a move from `prev` to `next` may only come from a source Factory could not read: a
 * downgrade from a status that source decided. Such a read changes nothing for the run.
 */
export function heldBack(prev: FeedStatus | null, next: FeedStatus | null, unavailable: ReadonlySet<string>): boolean {
  return prev !== null && rank(next) < rank(prev) && DECIDED_BY[prev].some(source => unavailable.has(source));
}

/**
 * The run read again. `prev` is null for a run not seen before. A run that was already there when the
 * feed came on posts nothing until it moves to another event; one that started after posts from its
 * first event.
 */
export function transition(prev: FeedState | null, run: FeedRun, next: FeedStatus | null, sight: Sight): { state: FeedState; emit: Emit | null } {
  const readyUrl = next === 'pr_ready' ? run.pr?.url ?? null : null;
  const asked = next === 'needs_input' ? [...sight.asks] : [];
  if (!prev) {
    const state: FeedState = { status: next, shown: null, prUrl: readyUrl, asked, events: 0 };
    if (sight.quiet || !sight.fresh || next === null) return { state, emit: null };
    return { state: { ...state, shown: next, events: 1 }, emit: { status: next, create: true, reply: false, seq: 1 } };
  }
  if (heldBack(prev.status, next, sight.unavailable)) return { state: prev, emit: null };
  const moved: FeedState = { ...prev, status: next };
  // Back at work: the card follows when the run has one, but no post is made for it.
  if (sight.quiet || next === prev.status || next === null || next === prev.shown || (next === 'started' && prev.shown === null)) {
    return { state: moved, emit: null };
  }
  // The same decision or the same pull request again, after a read that lost it: never announced twice.
  const known = (next === 'needs_input' && asked.length > 0 && asked.every(key => prev.asked.includes(key)))
    || (next === 'pr_ready' && readyUrl !== null && readyUrl === prev.prUrl);
  if (known && prev.shown === null) return { state: moved, emit: null };
  const create = prev.shown === null;
  const seq = prev.events + 1;
  return {
    state: {
      status: next, shown: next, prUrl: readyUrl ?? prev.prUrl, events: seq,
      asked: next === 'needs_input' ? [...new Set([...prev.asked, ...asked])].slice(-ASKED_KEPT) : prev.asked,
    },
    emit: { status: next, create, reply: !create && next !== 'started' && !known, seq },
  };
}

/**
 * The run's key in the Discord queue and `discord_runs` for one webhook, apart from every other
 * destination's runs and from the same run under another webhook, which cannot edit this one's post.
 */
export const feedRunId = (webhookId: string, rootId: string) => `team-feed:${webhookId}:${rootId}`;

const SUMMARY: Record<FeedStatus, string> = {
  started: 'In progress.',
  needs_input: 'Waiting on a decision.',
  pr_ready: 'The pull request is ready for review.',
  merged: 'The pull request was merged.',
  failed: 'The run failed.',
};

function runRef(run: FeedRun, webhookId: string): RunRef {
  const seat = [run.seats[0]?.model, run.seats[0]?.reasoning].filter(Boolean).join(' · ');
  return { id: feedRunId(webhookId, run.rootId), title: run.title, taskKey: run.taskKey, seat: seat || null };
}

/** The pull request a card shows: an open, merged or closed one, never a draft. */
const shownPr = (run: FeedRun) => (run.pr && run.pr.state !== 'draft' ? run.pr : null);

function replyText(run: FeedRun, status: FeedStatus): string {
  const pr = shownPr(run);
  const url = pr ? gitHubPullUrl(pr.url) : null;
  const ref = pr ? (url ? `[#${Math.trunc(pr.number)}](${url})` : `#${Math.trunc(pr.number)}`) : null;
  switch (status) {
    case 'needs_input': return 'Needs a decision.';
    case 'pr_ready': return ref ? `Pull request ready: ${ref}` : 'Pull request ready.';
    case 'merged': return ref ? `Merged: ${ref}` : 'Merged.';
    case 'failed': return 'The run failed.';
    case 'started': return 'Started.';
  }
}

/**
 * The event's status card, and its reply when it has one. Neither carries a BB link: the only link is
 * the pull request on GitHub, which the formatter keeps only in its canonical form.
 */
export function feedEvents(run: FeedRun, emit: Emit, at: number, webhookId: string): { card: Extract<FormatEvent, { kind: 'run.status' }>; reply: FormatEvent | null } {
  const ref = runRef(run, webhookId);
  const pr = shownPr(run);
  return {
    card: {
      kind: 'run.status', run: ref, status: emit.status,
      pullRequest: pr ? { number: pr.number, url: pr.url, title: pr.title } : null,
      checks: pr?.checks ? { passed: pr.checks.passed, failed: pr.checks.failed, pending: pr.checks.pending } : null,
      summary: SUMMARY[emit.status], at,
    },
    reply: emit.reply ? { kind: 'run.message', run: ref, markdown: replyText(run, emit.status), screenshots: [], at } : null,
  };
}
