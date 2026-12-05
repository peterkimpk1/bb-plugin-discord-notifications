/**
 * What comes back from a run this plugin started (FV-20, NM-3472). When the run's thread ends its
 * turn, its closing reply goes into the Discord thread the request came from, with how it ended and
 * its pull request; a question the run asks in BB is relayed with a pointer to answer it there. Every
 * message goes through the one formatter and the one seal (`seam.ts`), as a row in the outbox that
 * meets `sendable` again when it is sent. Nothing here sends into a BB thread: steering, Stop and
 * buttons are NM-3459.
 *
 * Each run has one status card in that thread, created when it starts and edited in place as it
 * asks, ends or opens a pull request (`seam.ts`).
 *
 * Three rules keep what a run says true and in order:
 *
 * - BB is the record, an event is only a prompt to read it. A turn's end is taken from the thread's
 *   own state and events, by the handler of `thread.idle` and again by the sweep, so an event that
 *   never arrived, or whose handling a reload cut off, loses nothing: the sweep finds the turn over
 *   and writes the same result under the same key.
 * - Everything a run says is a report row (`starts.ts`), written in the order its events came (one
 *   run's events are handled one at a time) and queued for Discord in that order, each only after
 *   the request's own reply is committed. So a question never goes out before the thread it is
 *   asked in exists, and the card always shows the newest event.
 * - No run waits on another, and no stop waits on a report. Every call out is bounded, each run has
 *   its own line, and the sweep's stops and lookups do not wait for reports to be queued.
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
import type { TaskSource } from '../intake/tasks.ts';
import { bounded } from '../lifecycle.ts';
import type { Interaction, Thread } from '../notification.ts';
import { questionDetail } from '../notification.ts';
import * as say from './replies.ts';
import { safeReason } from './rest.ts';
import { BOT, replyLane, runCard, runEventId, runPayloads } from './seam.ts';
import { findRun, PLUGIN_ID, type PendingResult, type StartRecord, type StartStore } from './starts.ts';

type Threads = Pick<BbPluginApi['sdk']['threads'], 'list' | 'getPluginMetadata' | 'stop' | 'output'> & {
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
  /** The plugin database's transaction: a report is marked queued and queued in one. */
  transaction<T>(fn: () => T): T;
  seal: Sealer;
  /** The plugin's life: nothing here waits on BB past it, and a report not yet queued then is queued by the next load. */
  signal: AbortSignal;
  queued?: () => void;
  log: { info(text: string): void; warn(text: string): void };
  now?: () => number;
}

/** The longest one call to the host may take. Its calls take no signal. */
const HOST_MS = 10_000;
/** The longest a result waits for its screenshots. Past it, the result goes out without them and says which it could not read. */
const SHOTS_MS = 30_000;
/** A start this young may still be waiting on its own spawn call: the sweep leaves it to that pass. */
const SETTLE_MS = 30_000;
const PAGE = 100;
const PAGES = 20;
/** A thread in one of these states has no turn going. */
const AT_REST = new Set(['idle', 'error']);
const listedSchema = z.array(z.object({ id: z.string(), status: z.string(), updatedAt: z.number() }).passthrough());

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
  const signal = d.signal;
  const line = (text: string) => d.seal.text(text);

  /**
   * One line per key: work given the same key runs one piece at a time, in the order it was given.
   * A BB thread's events share a line, so their reports are written in the order the events came;
   * a request's reports share another, so they are queued in the order written. Different runs
   * never share one.
   */
  const lines = new Map<string, Promise<void>>();
  function inLine(key: string, work: () => Promise<void>): Promise<void> {
    const next = (lines.get(key) ?? Promise.resolve()).then(work).catch(error => { d.log.warn(line(`discord runs: ${key} failed: ${safeReason(error)}`)); });
    lines.set(key, next);
    void next.then(() => { if (lines.get(key) === next) lines.delete(key); });
    return next;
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
    // Told "not confirmed", or cleared it since: either way the owner hears it started after all.
    if (before.state !== 'sent') { d.starts.report(requestId, 'started-late', { kind: 'late' }, now()); pump(requestId); }
    return d.starts.get(requestId);
  }

  /**
   * The start record for a BB thread: the one already confirmed for it, or, for a thread this plugin
   * started, the one its plugin metadata names. Other threads are not runs from Discord.
   */
  async function runOf(thread: Pick<Thread, 'id' | 'originPluginId' | 'environmentId' | 'title'>): Promise<StartRecord | null> {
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

  /**
   * The newest turn of a thread: the event that names it, whether it was interrupted, and whether
   * BB's events show it over (completed or interrupted, with nothing asked for since). Number 0
   * when BB's events show no turn at all; null when they cannot be read.
   */
  async function lastTurn(threadId: string): Promise<{ seq: number; interrupted: boolean; over: boolean } | null> {
    try {
      // A turn completes once, so the newest event that is not a completion is among the first two.
      const events = await bounded(d.threads.events.list({
        threadId, order: 'desc', limit: '3', types: ['client/turn/requested', 'turn/started', 'turn/completed', 'system/thread/interrupted'],
      }), signal, HOST_MS);
      const named = events.find(e => e.type !== 'turn/completed');
      if (!named || !events[0]) return { seq: 0, interrupted: false, over: false };
      return { seq: named.seq, interrupted: named.type === 'system/thread/interrupted', over: events[0].type === 'turn/completed' || events[0].type === 'system/thread/interrupted' };
    } catch { return null; }
  }

  /** A source with nothing in it: the collector then names every attested file as one it could not read. */
  const NO_IMAGES: TaskImageSource = { list: async () => [], read: async () => { throw new Error('no image'); } };

  /**
   * Screenshots only when they are certainly this run's: the request named a task in the run's
   * project, and each image was added by a comment the run's own thread wrote, since the run started
   * or since its last result. Another thread on the same task never lends it one.
   *
   * Every file the run says its `visual-render` check attested is either attached and labelled, or
   * named as one that could not be read. That note comes from the collector, and the collector runs
   * whatever happened before it: no task, a thread not on its task, a listing that failed or took too long.
   */
  async function shotsFor(run: StartRecord, since: number, attested: readonly string[]) {
    const collect = (source: TaskImageSource) => collectScreenshots(source, { taskKey: run.task ?? '', attestedSha256: attested, maxFileBytes: LIMITS.fileBytes, limit: 4 }, signal);
    const task = run.task;
    const thread = run.runThreadId;
    const images = d.screenshots;
    if (!images || !task || !thread) return collect(NO_IMAGES);
    try {
      return await bounded((async () => {
        const facts = await images.tasks.facts(task, signal);
        if (!facts || facts.bbProjectId !== run.projectId || !facts.threadIds.includes(thread)) return collect(NO_IMAGES);
        return collect({
          list: async (key, s) => (await images.images.list(key, s)).filter(a => a.threadId === thread && Date.parse(a.createdAt) >= since),
          read: (id, s) => images.images.read(id, s),
        });
      })(), signal, SHOTS_MS);
    } catch {
      return collect(NO_IMAGES);
    }
  }

  /**
   * Reads from BB whether the run's newest turn is over, and writes its result once. `how` is what
   * told of it: BB's own event (`said`), or the thread found at rest by the sweep, which then needs
   * BB's events to show the turn over as well, since a thread also rests before a turn it was asked
   * for has begun. Anything BB would not say (an open question, the turn itself) leaves the turn for
   * the sweep to read again: nothing is written on a guess. True when the thread's newest turn is
   * over and has its result; false when the thread has to be read again.
   */
  async function turnOver(run: StartRecord, threadId: string, how: { said: boolean; failed: boolean; reply: () => Promise<string | null> }): Promise<boolean> {
    if (!how.failed) {
      let open: Awaited<ReturnType<Threads['interactions']['list']>>;
      try { open = await bounded(d.threads.interactions.list({ threadId }), signal, HOST_MS); } catch { return false; }
      // A turn waiting on a question has not ended: the question was relayed and the result comes after.
      if (open.some(i => i.status === 'pending' || i.status === 'resolving')) return false;
    }
    const turn = await lastTurn(threadId);
    if (!turn || signal.aborted) return false;
    // A thread that failed before any turn began has still failed. Otherwise no turn, or one not shown over, is not an end.
    if (!how.failed && (turn.seq === 0 || (!how.said && !turn.over))) return false;
    const key = `turn-${turn.seq}`;
    if (d.starts.reported(run.requestId, key)) return true;
    let reply: string | null;
    try { reply = await how.reply(); } catch { return false; }
    if (signal.aborted) return false;
    // The first turn's end ends the run for every cap, whatever happens after.
    d.starts.end(run.requestId, now());
    const end: say.RunEnd = how.failed ? 'failed' : !turn.interrupted ? 'done' : !run.stopRequestedAt ? 'stopped' : run.maxRunMs === 0 ? 'cleared' : 'timed-out';
    const result: PendingResult = { end, reply, environmentId: run.environmentId, attested: attestedIn(reply) };
    if (d.starts.report(run.requestId, key, { kind: 'turn', result }, now())) d.log.info(line(`discord run ${run.requestId}: ${end} result written for ${threadId}`));
    pump(run.requestId);
    return true;
  }

  /** The run's turn ended, by BB's event. Handled in the thread's line, after whatever came before it. */
  function ended(thread: Thread, failed: boolean, reply: string | null): Promise<void> {
    return inLine(thread.id, async () => {
      const run = await runOf(thread);
      if (run) await turnOver(run, thread.id, { said: true, failed, reply: async () => reply });
    });
  }

  /** The run asked a question in BB. Relayed once per question, with where to answer it, in the order it came. */
  function asked(thread: Thread, interaction: Interaction): Promise<void> {
    return inLine(thread.id, async () => {
      const run = await runOf(thread);
      const detail = questionDetail(interaction);
      if (!run || detail === null) return;
      d.starts.report(run.requestId, `ask-${interaction.id}`, { kind: 'ask', detail }, now());
      pump(run.requestId);
    });
  }

  /**
   * Queues one report: its message, then the card as that event leaves it, and the record of both, in
   * one transaction. Each is queued in both forms, and which form goes is decided when it is sent; the
   * summary form has no screenshots, whose file names and pixels are output.
   */
  async function queue(next: NonNullable<ReturnType<StartStore['next']>>) {
    const { record: run, key, report } = next;
    const at = now();
    const thread = run.discordThreadId;
    let reply: say.Reply;
    let status: RunStatus;
    let shots: Awaited<ReturnType<typeof shotsFor>> = { shots: [], images: new Map() };
    let extra: { pullRequest?: say.PullRequestNote | null; summary?: string | null } = {};
    if (report.kind === 'turn') {
      const result = report.result;
      const [pullRequest, found] = await Promise.all([
        result.environmentId ? bounded(d.pullRequest(result.environmentId, signal), signal, HOST_MS).catch(() => null) : Promise.resolve(null),
        shotsFor(run, next.since, result.attested),
      ]);
      if (signal.aborted) return;
      shots = found;
      const maxRunMinutes = Math.round(run.maxRunMs / 60_000);
      reply = say.runResult({ end: result.end, reply: result.reply, maxRunMinutes, pullRequest, task: run.task });
      status = result.end === 'done' ? 'done' : result.end === 'failed' ? 'failed' : 'stopped';
      extra = { pullRequest, summary: result.end === 'timed-out' ? `Stopped after its longest run time, ${maxRunMinutes} minutes.` : pullRequest?.checks ? `Checks: ${pullRequest.checks}.` : null };
    } else if (report.kind === 'ask') {
      reply = say.runAsks(report.detail);
      status = 'needs_input';
    } else {
      reply = say.startedLate(run.title, run.hostName);
      status = 'started';
    }
    const message = runEventId(run.requestId, key);
    const card = runCard(run, status, key, at, d.seal, extra);
    d.transaction(() => {
      if (!d.starts.queued(next.id, [message, card.eventId])) return;
      d.delivery.postPayloads(message, replyLane(thread), BOT, runPayloads(reply, shots.shots, at, thread, d.seal), shots.images);
      d.delivery.postPayloads(card.eventId, card.lane, BOT, card.payloads, new Map());
    });
    d.queued?.();
  }

  /**
   * Queues a request's pending reports, oldest first, in its own line. Reports are queued whether or
   * not starting runs is on: each row meets `sendable` when it is sent, and a refused one is recorded
   * as failed with the reason.
   */
  function pump(requestId: string): Promise<void> {
    return inLine(`request:${requestId}`, async () => {
      for (;;) {
        if (signal.aborted) return;
        const next = d.starts.next(requestId);
        if (!next) return;
        await queue(next);
        // Still pending: the plugin is stopping. The next load queues it.
        if (d.starts.next(requestId)?.id === next.id) return;
      }
    });
  }

  /** Starts a line for every request with a report to queue. Resolves when all of them are through; nothing has to wait for it. */
  function flush(): Promise<void> {
    return Promise.all(d.starts.waiting().map(pump)).then(() => undefined);
  }

  /**
   * Every thread this plugin started that BB has, archived or not, with its state. `complete` is
   * false when there were more than this reads, so a thread missing from it may only be unread.
   * Null when BB cannot be read.
   */
  async function listed(): Promise<{ threads: Map<string, { status: string; updatedAt: number }>; complete: boolean } | null> {
    const threads = new Map<string, { status: string; updatedAt: number }>();
    let complete = true;
    try {
      for (const archived of [false, true]) {
        for (let page = 0; ; page++) {
          if (page === PAGES) { complete = false; break; }
          const rows = listedSchema.parse(await bounded(d.threads.list({ originPluginId: PLUGIN_ID, includeHidden: true, archived, limit: PAGE, offset: page * PAGE }), signal, HOST_MS));
          for (const t of rows) threads.set(t.id, { status: t.status, updatedAt: t.updatedAt });
          if (rows.length < PAGE) break;
        }
      }
      return { threads, complete };
    } catch { return null; }
  }

  /** How many sweeps in a row a run's thread was missing from a complete listing. */
  const missing = new Map<string, number>();
  /** The thread state at which each run's newest turn was found reported, so a thread nothing has happened in since is not read again every half minute. */
  const read = new Map<string, number>();

  /**
   * BB no longer has the run's thread: it was deleted there, and a deleted thread is not running.
   * The run is over for every cap, and its Discord thread is told.
   */
  function gone(run: StartRecord) {
    if (!d.starts.end(run.requestId, now())) return;
    d.starts.report(run.requestId, 'gone', { kind: 'turn', result: { end: 'gone', reply: null, environmentId: null, attested: [] } }, now());
    d.log.info(line(`discord run ${run.requestId}: BB no longer has its thread ${run.runThreadId}; it is over`));
    pump(run.requestId);
  }

  /**
   * Run every half minute, and never held up by a report: reports are started here and not waited
   * for. A run past its longest run time, counted from when it was sent, is asked to stop, and asked
   * again each `STOP_RETRY_MS` until BB reports its turn over. A start BB has not shown is looked for
   * in BB, however old. A run whose thread BB shows at rest, with a turn that has no result yet, gets
   * that result now: its event was missed, or its handling was cut off. A run whose thread two
   * complete listings in a row do not show is over: BB deleted it.
   */
  async function sweep(stopped: AbortSignal) {
    const at = now();
    for (const run of d.starts.overdue(at)) {
      if (stopped.aborted) return;
      if (!run.runThreadId || !d.starts.requestStop(run.requestId, at)) continue;
      try {
        await bounded(d.threads.stop({ threadId: run.runThreadId }), stopped, HOST_MS);
        d.log.info(line(`discord run ${run.requestId}: asked to stop${run.maxRunMs === 0 ? ': its start had been cleared' : ' after its longest run time'}`));
      } catch (error) {
        d.log.warn(line(`discord run ${run.requestId}: the stop failed, and is asked again: ${safeReason(error)}`));
      }
    }
    for (const run of d.starts.unsettled()) {
      if (stopped.aborted) return;
      if (at - run.sentAt < SETTLE_MS) continue;
      const found = await findRun(d.threads, run, stopped, id => d.starts.byRun(id) !== null);
      if (found.kind === 'found') confirmed(run.requestId, { threadId: found.threadId, environmentId: found.environmentId, title: found.title });
    }
    const bb = await listed();
    if (stopped.aborted) return;
    for (const run of bb ? d.starts.confirmed() : []) {
      const threadId = run.runThreadId!;
      const t = bb!.threads.get(threadId);
      if (!t) {
        // Twice in a row, half a minute apart: a thread confirmed while the first listing was being read is in the second.
        const times = bb!.complete && run.endedAt === null ? (missing.get(run.requestId) ?? 0) + 1 : 0;
        if (times >= 2) gone(run);
        if (times > 0 && times < 2) missing.set(run.requestId, times); else missing.delete(run.requestId);
        continue;
      }
      missing.delete(run.requestId);
      // Still going, or nothing has happened in it since its last result was written or since its newest turn was found reported.
      if (!AT_REST.has(t.status) || (run.endedAt !== null && run.resultAt !== null && t.updatedAt <= run.resultAt) || read.get(run.requestId) === t.updatedAt) continue;
      void inLine(threadId, async () => {
        const fresh = d.starts.get(run.requestId);
        if (!fresh) return;
        const reported = await turnOver(fresh, threadId, { said: false, failed: t.status === 'error', reply: async () => (await bounded(d.threads.output({ threadId }), signal, HOST_MS)).output });
        if (reported) read.set(run.requestId, t.updatedAt);
      });
    }
    void flush();
    d.starts.prune(at);
  }

  return {
    created: (thread: Thread) => thread.originPluginId === PLUGIN_ID ? inLine(thread.id, async () => { await runOf(thread); }) : Promise.resolve(),
    ended, asked, sweep, flush,
  };
}
export type Runs = ReturnType<typeof createRuns>;
