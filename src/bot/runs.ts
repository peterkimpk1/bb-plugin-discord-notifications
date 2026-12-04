/**
 * What comes back from a run this plugin started (FV-20, NM-3472). When the run's thread ends its
 * turn, its closing reply goes into the Discord thread the request came from, with how it ended and
 * its pull request; a question the run asks in BB is relayed with a pointer to answer it there. Every
 * message goes through the one formatter and the one seal (`seam.ts`), as a row in the outbox that
 * meets `refusal` again when it is sent. Nothing here sends into a BB thread: steering, Stop and
 * buttons are NM-3459.
 *
 * Each run has one status card in that thread, created when it starts and edited in place as it
 * asks, ends or opens a pull request (`seam.ts`).
 *
 * A turn's result is written as a pending row when the turn ends, and queued later in the
 * transaction that marks it queued: once the request's own reply is committed, so the result never
 * goes out before the thread it answers in, and a reload in between loses nothing.
 *
 * It also keeps the start records true: a start whose answer never came is confirmed when BB shows
 * its thread, and a run past its longest run time is asked to stop until its turn is over.
 */
import { z } from 'zod';
import type { BbPluginApi } from '@get-bb/plugin-sdk';
import type { DiscordDelivery } from '../discord/delivery.ts';
import type { RunStatus } from '../discord/types.ts';
import { LIMITS } from '../discord/limits.ts';
import { collectScreenshots, type TaskImageSource } from '../discord/screenshots.ts';
import type { Sealer } from '../egress.ts';
import type { Level } from '../intake/channels.ts';
import type { TaskSource } from '../intake/tasks.ts';
import { bounded } from '../lifecycle.ts';
import type { Interaction, Thread } from '../notification.ts';
import { questionDetail } from '../notification.ts';
import * as say from './replies.ts';
import { safeReason } from './rest.ts';
import { BOT, replyLane, runCard, runEventId, runPayloads } from './seam.ts';
import { findRun, PLUGIN_ID, type PendingResult, type StartRecord, type StartStore } from './starts.ts';

type Threads = Pick<BbPluginApi['sdk']['threads'], 'list' | 'getPluginMetadata' | 'stop'> & {
  events: Pick<BbPluginApi['sdk']['threads']['events'], 'list'>;
  interactions: Pick<BbPluginApi['sdk']['threads']['interactions'], 'list'>;
};

export interface RunsDeps {
  starts: StartStore;
  threads: Threads;
  /** The pull request of the run's environment, or null when it has none or it cannot be read. */
  pullRequest(environmentId: string, signal: AbortSignal): Promise<say.PullRequestNote | null>;
  /** Where screenshots come from. Without it, results carry none. */
  screenshots?: { tasks: TaskSource; images: TaskImageSource };
  delivery: Pick<DiscordDelivery, 'postPayloads'>;
  /** The plugin database's transaction: a result is marked queued and queued in one. */
  transaction<T>(fn: () => T): T;
  seal: Sealer;
  /** Whether starting runs from Discord is on. Off, nothing is queued; what is queued meets `refusal` anyway. */
  live(): boolean;
  /** What a channel may show, read when a report is queued. A channel no longer found shows a summary. */
  levelOf(channelId: string): Level;
  queued?: () => void;
  log: { info(text: string): void; warn(text: string): void };
  now?: () => number;
}

/** The longest one call to the host may take. Its calls take no signal. */
const HOST_MS = 10_000;
/** A start this young may still be waiting on its own spawn call: the sweep leaves it to that pass. */
const SETTLE_MS = 30_000;

/**
 * The files a run says its `visual-render` check attested, by SHA-256: a line such as
 * `visual-render sha256: <64 hex>` in its closing reply, as the brief asks. Only labels an image the
 * run itself attached, or says one could not be found; it never picks an image.
 */
export function attestedIn(reply: string | null): string[] {
  const shas = [...(reply ?? '').matchAll(/visual-render[^\n]*?\b([0-9a-f]{64})\b/gi)].map(m => m[1]!.toLowerCase());
  return [...new Set(shas)].slice(0, 4);
}

const prSchema = z.record(z.string(), z.union([
  z.object({ outcome: z.literal('available'), pullRequest: z.object({ number: z.number(), url: z.string(), state: z.string(), checks: z.object({ state: z.string() }).passthrough().optional() }).passthrough() }).passthrough(),
  z.object({ outcome: z.string() }).passthrough(),
]));

/** Reads an environment's pull request through the GitHub PR status plugin, as other plugins do. */
export function prStatusSource(bb: Pick<BbPluginApi, 'sdk'>): RunsDeps['pullRequest'] {
  return async (environmentId, signal) => {
    try {
      const rows = await bounded(bb.sdk.plugins.callRpc({ pluginId: 'bb--github-pr-status', method: 'pullRequests', input: { keys: [environmentId] } as never, outputSchema: prSchema, signal }), signal, HOST_MS);
      const row = rows[environmentId];
      if (!row || row.outcome !== 'available' || !('pullRequest' in row)) return null;
      const pr = row.pullRequest as { number: number; url: string; state: string; checks?: { state: string } };
      return { number: pr.number, url: pr.url, state: pr.state, checks: pr.checks?.state ?? null };
    } catch { return null; }
  };
}

export function createRuns(d: RunsDeps) {
  const now = d.now ?? (() => Date.now());
  const line = (text: string) => d.seal.text(text);

  /**
   * Queues one message about a run into its Discord thread. `what` makes it once per event. A summary
   * channel gets the reply's summary lines and no screenshots, whose file names and pixels are output.
   */
  function post(run: StartRecord, what: string, reply: say.Reply, shots: Parameters<typeof runPayloads>[1] = [], images: ReadonlyMap<string, Uint8Array> = new Map()) {
    const level = d.levelOf(run.channel);
    const full = level === 'full';
    d.delivery.postPayloads(runEventId(run.requestId, what), replyLane(run.discordThreadId), BOT,
      runPayloads(say.render(reply, level), full ? shots : [], now(), run.discordThreadId, d.seal), full ? images : new Map());
  }

  /**
   * Creates or edits the run's status card. `what` makes it once per event. A summary channel's card
   * names the pull request by number only: its link is a repository path.
   */
  function card(run: StartRecord, status: RunStatus, what: string, extra: { pullRequest?: say.PullRequestNote | null; summary?: string | null } = {}) {
    const pullRequest = extra.pullRequest && d.levelOf(run.channel) === 'summary' ? { ...extra.pullRequest, url: '' } : extra.pullRequest;
    const c = runCard(run, status, what, now(), d.seal, { ...extra, ...(pullRequest === undefined ? {} : { pullRequest }) });
    d.delivery.postPayloads(c.eventId, c.lane, BOT, c.payloads, new Map());
  }

  /**
   * BB shows the thread a start created. The record is confirmed once; an owner who was told the
   * start was not confirmed hears that it started after all, and the run gets its card.
   */
  function confirmed(requestId: string, run: { threadId: string; environmentId: string | null; title: string | null }): StartRecord | null {
    const before = d.starts.get(requestId);
    if (!before) return null;
    if (before.state === 'confirmed') return before.runThreadId === run.threadId ? before : null;
    if (!d.starts.confirm(requestId, run, now())) return null;
    const after = d.starts.get(requestId)!;
    if (before.state === 'unknown' && d.live()) {
      d.transaction(() => { post(after, 'started-late', say.startedLate(after.title, after.hostName)); card(after, 'started', 'started'); });
      d.queued?.();
    }
    return after;
  }

  /**
   * The start record for a BB thread: the one already confirmed for it, or, for a thread this plugin
   * started, the one its plugin metadata names. Other threads are not runs from Discord.
   */
  async function runOf(thread: Thread, signal: AbortSignal): Promise<StartRecord | null> {
    const known = d.starts.byRun(thread.id);
    if (known) return known;
    if (thread.originPluginId !== PLUGIN_ID) return null;
    let requestId: string | null = null;
    try {
      const meta = await bounded(d.threads.getPluginMetadata({ threadId: thread.id }), signal, HOST_MS);
      requestId = typeof meta?.discordRequest === 'string' ? meta.discordRequest : null;
    } catch { return null; }
    return requestId ? confirmed(requestId, { threadId: thread.id, environmentId: thread.environmentId ?? null, title: thread.title ?? null }) : null;
  }

  /** The turn that just ended, and whether it was interrupted. Null when BB's events cannot be read. */
  async function lastTurn(threadId: string, signal: AbortSignal): Promise<{ seq: number; interrupted: boolean } | null> {
    try {
      const events = await bounded(d.threads.events.list({
        threadId, order: 'desc', limit: '1', types: ['client/turn/requested', 'turn/started', 'system/thread/interrupted'],
      }), signal, HOST_MS);
      const latest = events[0];
      return latest ? { seq: latest.seq, interrupted: latest.type === 'system/thread/interrupted' } : null;
    } catch { return null; }
  }

  /**
   * Screenshots only when they are certainly this run's: the request named a task in the run's
   * project, and each image was added by a comment the run's own thread wrote, since the run started
   * or since its last result. Another thread on the same task never lends it one. Files the run says
   * its `visual-render` check attested are labelled as such, or named as unavailable.
   */
  async function shotsFor(run: StartRecord, since: number, attested: readonly string[], signal: AbortSignal) {
    const empty = { shots: [], images: new Map<string, Uint8Array>() };
    if (!d.screenshots || !run.task || !run.runThreadId) return empty;
    try {
      const facts = await bounded(d.screenshots.tasks.facts(run.task, signal), signal, HOST_MS);
      if (!facts || facts.bbProjectId !== run.projectId || !facts.threadIds.includes(run.runThreadId)) return empty;
      const source: TaskImageSource = {
        list: async (key, s) => (await d.screenshots!.images.list(key, s)).filter(a => a.threadId === run.runThreadId && Date.parse(a.createdAt) >= since),
        read: (id, s) => d.screenshots!.images.read(id, s),
      };
      return await collectScreenshots(source, { taskKey: run.task, attestedSha256: attested, maxFileBytes: LIMITS.fileBytes, limit: 4 }, signal);
    } catch { return empty; }
  }

  /** The run's turn ended. Its result is written once per turn, then queued by `flush`. */
  async function ended(thread: Thread, failed: boolean, reply: string | null, signal: AbortSignal) {
    const run = await runOf(thread, signal);
    if (!run) return;
    if (!failed) {
      try {
        // A turn waiting on a question has not ended: the question was relayed and the result comes after.
        const open = await bounded(d.threads.interactions.list({ threadId: thread.id }), signal, HOST_MS);
        if (open.some(i => i.status === 'pending' || i.status === 'resolving')) return;
      } catch { /* the result still goes out; it may arrive before the question is answered */ }
    }
    const turn = await lastTurn(thread.id, signal);
    if (signal.aborted) return;
    const key = `turn-${turn?.seq ?? thread.updatedAt}`;
    // The first turn's end ends the run for every cap, whatever happens after.
    d.starts.end(run.requestId, now());
    const end: say.RunEnd = failed ? 'failed' : turn?.interrupted ? (run.stopRequestedAt ? 'timed-out' : 'stopped') : 'done';
    const result: PendingResult = { end, reply, environmentId: run.environmentId ?? thread.environmentId ?? null, attested: attestedIn(reply) };
    if (d.starts.turn(run.requestId, key, result, now())) d.log.info(line(`discord run ${run.requestId}: ${end} result written for ${thread.id}`));
    await flush(signal);
  }

  /**
   * Queues each pending result whose request has its reply committed, with its pull request and
   * screenshots, and edits the run's card. The row is marked queued in the same transaction that
   * queues it. Results are queued whether or not starting runs is on: each row meets `refusal` when
   * it is sent, and a refused one is recorded as failed with the reason.
   */
  let flushing: Promise<void> = Promise.resolve();
  function flush(signal: AbortSignal): Promise<void> {
    flushing = flushing.then(async () => {
      for (const { record: run, turn, result, since } of d.starts.ready()) {
        if (signal.aborted) return;
        const [pullRequest, shots] = await Promise.all([
          result.environmentId ? d.pullRequest(result.environmentId, signal) : Promise.resolve(null),
          shotsFor(run, since, result.attested, signal),
        ]);
        if (signal.aborted) return;
        const maxRunMinutes = Math.round(run.maxRunMs / 60_000);
        const status: RunStatus = result.end === 'done' ? 'done' : result.end === 'failed' ? 'failed' : 'stopped';
        const summary = result.end === 'timed-out' ? `Stopped after its longest run time, ${maxRunMinutes} minutes.` : pullRequest?.checks ? `Checks: ${pullRequest.checks}.` : null;
        d.transaction(() => {
          if (!d.starts.queued(run.requestId, turn)) return;
          post(run, turn, say.runResult({ end: result.end, reply: result.reply, maxRunMinutes, pullRequest, task: run.task }), shots.shots, shots.images);
          card(run, status, turn, { pullRequest, summary });
        });
        d.queued?.();
      }
    }).catch(error => { d.log.warn(line(`discord runs: queueing results failed: ${safeReason(error)}`)); });
    return flushing;
  }

  /** The run asked a question in BB. Relayed once per question, with where to answer it. */
  async function asked(thread: Thread, interaction: Interaction, signal: AbortSignal) {
    const run = await runOf(thread, signal);
    if (!run || !d.live()) return;
    const detail = questionDetail(interaction);
    if (detail === null) return;
    d.transaction(() => { post(run, `ask-${interaction.id}`, say.runAsks(detail)); card(run, 'needs_input', `ask-${interaction.id}`); });
    d.queued?.();
  }

  /**
   * Run every half minute. A run past its longest run time, counted from when it was sent, is asked
   * to stop, and asked again each `STOP_RETRY_MS` until BB reports its turn over. A start BB has not
   * shown, and that still counts, is looked for in BB. Pending results are queued.
   */
  async function sweep(signal: AbortSignal) {
    const at = now();
    for (const run of d.starts.overdue(at)) {
      if (signal.aborted) return;
      if (!run.runThreadId || !d.starts.requestStop(run.requestId, at)) continue;
      try {
        await bounded(d.threads.stop({ threadId: run.runThreadId }), signal, HOST_MS);
        d.log.info(line(`discord run ${run.requestId}: asked to stop after its longest run time`));
      } catch (error) {
        d.log.warn(line(`discord run ${run.requestId}: the stop after its longest run time failed, and is asked again: ${safeReason(error)}`));
      }
    }
    for (const run of d.starts.unsettled(at)) {
      if (signal.aborted) return;
      if (at - run.sentAt < SETTLE_MS) continue;
      const found = await findRun(d.threads, run, signal);
      if (found.kind === 'found') confirmed(run.requestId, { threadId: found.threadId, environmentId: found.environmentId, title: found.title });
    }
    await flush(signal);
    d.starts.prune(at);
  }

  return {
    created: (thread: Thread, signal: AbortSignal) => thread.originPluginId === PLUGIN_ID ? runOf(thread, signal).then(() => undefined) : Promise.resolve(),
    ended, asked, sweep, flush,
  };
}
export type Runs = ReturnType<typeof createRuns>;
