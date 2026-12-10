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
 * the feed uses (`RunSummary` and `checkIns.decisions` in bb-plugin-factory `src/contract.ts`), so a
 * run it cannot read is left out without hiding the others.
 */
import { z } from 'zod';
import { gitHubPullUrl } from '../discord/safety.ts';
import type { FormatEvent, RunRef } from '../discord/types.ts';

export const FEED_STATUSES = ['started', 'needs_input', 'pr_ready', 'merged', 'failed'] as const;
export type FeedStatus = (typeof FEED_STATUSES)[number];

/** What `runs_list` has to answer for the feed to read it at all. Each run and decision is read on its own. */
export const runsListSchema = z.object({ now: z.number().optional(), runs: z.array(z.unknown()), checkIns: z.unknown().optional() });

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
  outcome: z.string().nullable(),
  pr: prSchema.nullable(),
  /** A standing coordinator, such as the merge queue thread, has a count; its work items are the runs. */
  workItems: z.number().nullable().catch(null),
  seats: z.array(z.object({ model: z.string().nullable(), reasoning: z.string().nullable() })).catch([]),
});
export type FeedRun = z.infer<typeof runSchema>;
const decisionSchema = z.object({ runRootId: z.string().min(1).nullable() });

export interface FactoryRuns {
  /** False when the answer is not a `runs_list` answer at all: nothing may be decided from it. */
  ok: boolean;
  /** Factory's clock when it answered, which is the clock its `startedAt` is on. */
  now: number | null;
  runs: FeedRun[];
  /** Runs that an open decision task names. */
  waiting: Set<string>;
}

export function readRuns(output: unknown): FactoryRuns {
  const top = runsListSchema.safeParse(output);
  if (!top.success) return { ok: false, now: null, runs: [], waiting: new Set() };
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
  for (const raw of decisions.success ? decisions.data.decisions : []) {
    const d = decisionSchema.safeParse(raw);
    if (d.success && d.data.runRootId) waiting.add(d.data.runRootId);
  }
  return { ok: true, now: top.data.now ?? null, runs, waiting };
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
  /** Events queued for it, which numbers the next one. */
  events: number;
}

/** One event to queue. `create`: it makes the run's forum post. `reply`: it also replies in the post. */
export interface Emit { status: FeedStatus; create: boolean; reply: boolean; seq: number }

/**
 * The run read again. `prev` is null for a run not seen before; `fresh` then says it started after
 * the feed's baseline, so its first event creates its post. A run that was already there when the
 * feed came on posts nothing until it moves to another event.
 */
export function transition(prev: FeedState | null, run: FeedRun, next: FeedStatus | null, fresh: boolean): { state: FeedState; emit: Emit | null } {
  const readyUrl = next === 'pr_ready' ? run.pr?.url ?? null : null;
  if (!prev) {
    if (!fresh || next === null) return { state: { status: next, shown: null, prUrl: readyUrl, events: 0 }, emit: null };
    return { state: { status: next, shown: next, prUrl: readyUrl, events: 1 }, emit: { status: next, create: true, reply: false, seq: 1 } };
  }
  const moved: FeedState = { ...prev, status: next };
  // Back at work: the card follows when the run has one, but no post is made for it.
  if (next === prev.status || next === null || next === prev.shown || (next === 'started' && prev.shown === null)) {
    return { state: moved, emit: null };
  }
  const create = prev.shown === null;
  const announced = next === 'pr_ready' && readyUrl !== null && readyUrl === prev.prUrl;
  const seq = prev.events + 1;
  return {
    state: { status: next, shown: next, prUrl: readyUrl ?? prev.prUrl, events: seq },
    emit: { status: next, create, reply: !create && next !== 'started' && !announced, seq },
  };
}

/** The run's key in the Discord queue and `discord_runs`, apart from every other destination's runs. */
export const feedRunId = (rootId: string) => `team-feed:${rootId}`;

const SUMMARY: Record<FeedStatus, string> = {
  started: 'In progress.',
  needs_input: 'Waiting on a decision.',
  pr_ready: 'The pull request is ready for review.',
  merged: 'The pull request was merged.',
  failed: 'The run failed.',
};

function runRef(run: FeedRun): RunRef {
  const seat = [run.seats[0]?.model, run.seats[0]?.reasoning].filter(Boolean).join(' · ');
  return { id: feedRunId(run.rootId), title: run.title, taskKey: run.taskKey, seat: seat || null };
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
export function feedEvents(run: FeedRun, emit: Emit, at: number): { card: Extract<FormatEvent, { kind: 'run.status' }>; reply: FormatEvent | null } {
  const ref = runRef(run);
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
