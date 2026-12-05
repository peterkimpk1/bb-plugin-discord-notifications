/**
 * The Discord bot's lifecycle. With no token it stays off and the plugin behaves as before. With a
 * token it keeps one gateway connection and reads only MESSAGE_CREATE. Each message goes through the
 * gate as it arrives (`intake.ts`, `gate.ts`); admitted ones are handled one at a time and answered
 * through the outbox. With starting runs off (the default) every answer is the route a message would
 * take, and the bot starts no BB thread. With it on, the owner's own message can start one
 * (`starts.ts`), and that run's results come back into its Discord thread (`runs.ts`). The bot never
 * sends into a BB thread. A token change restarts the gateway; a fatal close stops it until the token
 * changes.
 *
 * Stopping never waits on work in progress. `start` returns as soon as its signal aborts: the
 * gateway closes its socket, and a message being handled is left exactly as it was (nothing is done
 * before its commit) and is handled on the next start.
 */
import { setTimeout as delay } from 'node:timers/promises';
import type { BbPluginApi } from '@get-bb/plugin-sdk';
import type { DiscordDelivery } from '../discord/delivery.ts';
import type { Limiter } from '../discord/limiter.ts';
import type { DiscordTransport } from '../discord/types.ts';
import { botTransport } from '../discord/webhook.ts';
import type { Intake } from '../intake/service.ts';
import { INTENTS, isBotToken, messageSchema, type BotUser } from './discord.ts';
import { runGateway, type SocketFactory, type SocketLike } from './gateway.ts';
import { DOWNLOAD_MS, fetchImage } from './attachments.ts';
import { createBotIntake, type StartDeps } from './intake.ts';
import type { LoginSource } from './logins.ts';
import type { TaskSource } from '../intake/tasks.ts';
import type { TaskImageSource } from '../discord/screenshots.ts';
import { createRuns, type RunsDeps } from './runs.ts';
import { createStartStore, startOfDay, type StartSettings } from './starts.ts';
import { createRest, safeReason } from './rest.ts';
import { BOT_CAPABILITIES, replyEventId, runEventId } from './seam.ts';
import { createBotStore } from './store.ts';

export interface BotSettings {
  token: string | undefined; paused: boolean; owner: string; appUrl: string;
  /** The largest image intake keeps, in MiB (`intakeImageMaxMiB`). */
  imageMaxMiB: number;
  starts: StartSettings;
}

/**
 * What starting runs and bringing their results back need from BB. Every member reads BB only when
 * called: the host's SDK is not ready while the plugin loads.
 */
export interface LiveDeps {
  threads: StartDeps['threads'] & RunsDeps['threads'];
  hosts: StartDeps['hosts'];
  /** Which providers are signed in on a machine: every reply naming a seat says the login it needs. */
  logins: LoginSource;
  tasks: TaskSource;
  pullRequest: RunsDeps['pullRequest'];
  screenshots?: RunsDeps['screenshots'];
  /** The plugin's lifecycle: event handlers stop waiting on BB when it aborts. */
  signal: AbortSignal;
}

/** How often runs past their longest run time are stopped and unconfirmed starts are looked for. */
export const SWEEP_MS = 30_000;

/** Test seams: a fake gateway socket and a fake HTTP transport. Production uses the runtime's own. */
export interface BotDeps {
  socket?: SocketFactory;
  fetch?: typeof fetch;
  random?: () => number;
  backoff?: { min: number; max: number };
  /** How long the classifier gets for one message. */
  classifyMs?: number;
  /** How long BB gets to answer a spawn call. */
  spawnMs?: number;
  /** Where a run's task screenshots are read from. Production reads them with `bb tasks attachment get`. */
  taskImages?: TaskImageSource;
  /** How long one message's image downloads get together. */
  imagesMs?: number;
}

export type BotState =
  | { kind: 'off' }
  | { kind: 'connecting' }
  | { kind: 'ready'; user: BotUser }
  | { kind: 'waiting'; reason: string; until: number }
  | { kind: 'stopped'; reason: string };

const runtimeSocket: SocketFactory = url => {
  if (typeof WebSocket === 'undefined') throw new Error('This runtime has no WebSocket');
  return new WebSocket(url) as unknown as SocketLike;
};

const startOfToday = () => { const d = new Date(); d.setHours(0, 0, 0, 0); return d.getTime(); };

export function createBot(
  bb: Pick<BbPluginApi, 'background' | 'log' | 'events'>,
  intake: Intake,
  outbox: { delivery: Pick<DiscordDelivery, 'postPayloads'>; limiter: Limiter; wake?: () => void },
  settings: { current(): BotSettings },
  deps: BotDeps = {},
  live: LiveDeps | null = null,
) {
  const store = createBotStore(intake.db, intake.seal);
  const starts = createStartStore(intake.db, intake.seal);
  const runs = live ? createRuns({
    starts, threads: live.threads, pullRequest: live.pullRequest, ...(live.screenshots ? { screenshots: live.screenshots } : {}),
    delivery: outbox.delivery, transaction: fn => store.transaction(fn), seal: intake.seal, signal: live.signal,
    queued: () => outbox.wake?.(), log: bb.log,
  }) : null;
  const handler = createBotIntake({
    intake, store, delivery: outbox.delivery, ...(deps.classifyMs ? { classifyMs: deps.classifyMs } : {}), ...(deps.imagesMs ? { imagesMs: deps.imagesMs } : {}),
    // A committed message may be the reply a run's pending result waits behind.
    queued: () => { outbox.wake?.(); if (runs) void runs.flush(); },
    ...(deps.spawnMs ? { spawnMs: deps.spawnMs } : {}),
    ...(live ? { logins: live.logins } : {}),
    current: () => {
      const s = settings.current();
      return { owner: s.owner || null, paused: s.paused, imageMaxBytes: s.imageMaxMiB * 1024 * 1024 };
    },
    ...(live ? { starts: { store: starts, settings: () => settings.current().starts, threads: live.threads, hosts: live.hosts, tasks: live.tasks } } : {}),
    // No bot token and no header of the bot's goes with it: an attachment link is signed on its own.
    download: (source, maxBytes, signal, timeoutMs) => fetchImage(source, { fetch: deps.fetch ?? globalThis.fetch, maxBytes, signal, timeoutMs: Math.min(timeoutMs, DOWNLOAD_MS) }),
  });
  if (live && runs) {
    // Handlers are told after the change; each waits on BB for ten seconds at most, and none past the plugin's life.
    bb.events.on('thread.created', ({ thread }) => runs.created(thread));
    bb.events.on('thread.idle', ({ thread, lastAssistantText }) => runs.ended(thread, false, lastAssistantText));
    bb.events.on('thread.failed', ({ thread, error }) => runs.ended(thread, true, error));
    bb.events.on('interaction.pending', ({ thread, interaction }) => runs.asked(thread, interaction));
    bb.background.service('discord-runs', {
      async start(signal) {
        while (!signal.aborted) {
          await runs.sweep(signal).catch(error => { if (!signal.aborted) bb.log.warn(intake.seal.text(`discord runs sweep failed: ${safeReason(error)}`)); });
          await delay(SWEEP_MS, undefined, { signal }).catch(() => undefined);
        }
      },
    });
  }
  /** Nothing a log line says may carry a secret, so each goes through the sealer like any other exit. */
  const line = (text: string) => intake.seal.text(text);
  let state: BotState = { kind: 'off' };
  let restart: AbortController | null = null;
  const waiters = new Set<() => void>();

  store.pauses.sync(settings.current().paused);
  // A start window opens only while starting is on and intake is not paused, and never spans a load.
  const startsOpen = (s: BotSettings) => s.starts.on && !s.paused;
  store.windows.load(startsOpen(settings.current()));
  // A message whose handling an earlier load left unfinished did nothing yet: it is handled again.
  const requeued = store.recover();
  if (requeued) bb.log.info(`discord: ${requeued} message(s) were cut off before they were handled and are handled again`);
  intake.images.tidy();

  function tokenChanged(signal: AbortSignal): Promise<void> {
    return new Promise(resolve => {
      const done = () => { waiters.delete(done); signal.removeEventListener('abort', done); resolve(); };
      waiters.add(done);
      signal.addEventListener('abort', done, { once: true });
    });
  }

  /** The running service's stop signal; null while the service is not running. */
  let running: AbortSignal | null = null;
  let working = false;

  /**
   * Starts the one worker when none is running. It handles queued messages oldest first until none
   * are left or the service stops. Nothing awaits it: a stop is seen by every wait inside `handle`.
   */
  function kick() {
    const signal = running;
    if (working || !signal || signal.aborted) return;
    working = true;
    // This load is handling nothing, so a message still marked `handling` has no holder: one cut off
    // without the chance to give it back. It did nothing; it is queued again.
    store.recover();
    void (async () => {
      try {
        for (;;) {
          if (signal.aborted) return;
          const next = store.queued(Date.now(), 1, 'ready')[0];
          if (!next) return;
          const taken = store.begin(next.id);
          if (taken === null) continue;
          if (taken === 'gave-up') { bb.log.warn(`discord message ${next.id}: failed (handling was cut off too many times)`); continue; }
          // Given back in the same turn the stop arrives, while the database is certainly still open.
          const giveBack = () => { try { store.release(next.id, taken.claim); } catch { /* the next load requeues it */ } };
          signal.addEventListener('abort', giveBack, { once: true });
          try {
            const h = await handler.handle(next, taken.claim, signal);
            bb.log.info(line(`discord message ${next.id}: ${h.action} (${h.why})`));
          } catch (error) {
            if (signal.aborted) return;
            // Nothing was done. It is not tried again: a failure here is a defect, not a busy service.
            store.settle(next.id, taken.claim, 'failed', safeReason(error));
            bb.log.warn(line(`discord message ${next.id} failed: ${safeReason(error)}`));
          } finally {
            signal.removeEventListener('abort', giveBack);
          }
        }
      } catch (error) {
        bb.log.warn(line(`discord worker stopped: ${safeReason(error)}`));
      } finally {
        working = false;
        // The service restarted while this worker was finishing: the new run's messages still need one.
        if (running && running !== signal) { kick(); fetchMore(); }
      }
      // Nothing awaits the worker, so nothing it throws may go unhandled: after a reload even the log can fail.
    })().catch(() => undefined);
  }

  /** Messages whose images are being downloaded now, each with the run of the service downloading them. */
  const fetching = new Map<string, AbortSignal>();
  /** Messages whose images download at once. */
  const FETCHES_AT_ONCE = 2;

  /**
   * Downloads the images of queued messages, apart from the worker, so a slow download holds up
   * only its own message. When a message's last image settles, the worker is woken to handle it.
   */
  function fetchMore() {
    const signal = running;
    if (!signal || signal.aborted) return;
    const mine = () => [...fetching.values()].filter(s => s === signal).length;
    for (const next of store.queued(Date.now(), FETCHES_AT_ONCE + fetching.size, 'fetching')) {
      if (mine() >= FETCHES_AT_ONCE) return;
      if (fetching.get(next.id) === signal) continue;
      fetching.set(next.id, signal);
      void handler.fetch(next, signal)
        .catch(error => { if (!signal.aborted) bb.log.warn(line(`discord message ${next.id}: images not downloaded: ${safeReason(error)}`)); })
        .finally(() => {
          if (fetching.get(next.id) === signal) fetching.delete(next.id);
          if (signal.aborted) return;
          kick();
          fetchMore();
        })
        // Nothing awaits a download, so nothing it throws may go unhandled: after a reload even the log can fail.
        .catch(() => undefined);
    }
  }

  /**
   * Called for each gateway event before the gateway saves its sequence number. The gate's answer is
   * stored here, synchronously, so a message the cursor has passed is either queued or settled for
   * good. A duplicate delivery or a resume replay finds its record and adds nothing.
   */
  function dispatch(type: string, data: unknown) {
    // Only new messages. MESSAGE_UPDATE is an edit, and an edited message is not read.
    if (type !== 'MESSAGE_CREATE') return;
    const parsed = messageSchema.safeParse(data);
    if (!parsed.success) return;
    const result = handler.admit(parsed.data);
    if (result.kind === 'admitted') { fetchMore(); kick(); }
    else if (result.kind === 'settled') bb.log.info(line(`discord message ${parsed.data.id}: ${result.state} (${result.why})`));
  }

  bb.background.service('discord-bot', {
    async start(signal) {
      running = signal;
      signal.addEventListener('abort', () => { if (running === signal) running = null; }, { once: true });
      kick();
      fetchMore();
      while (!signal.aborted) {
        const token = settings.current().token;
        if (!token) {
          state = { kind: 'off' };
          await tokenChanged(signal);
          continue;
        }
        if (!isBotToken(token)) {
          state = { kind: 'stopped', reason: 'The bot token is not in the shape Discord issues. Paste it again in plugin settings.' };
          await tokenChanged(signal);
          continue;
        }
        const run = new AbortController();
        const stop = () => run.abort();
        signal.addEventListener('abort', stop, { once: true });
        restart = run;
        const rest = createRest({ token, limiter: outbox.limiter, ...(deps.fetch ? { fetch: deps.fetch } : {}) });
        const reason = await runGateway({
          token, intents: INTENTS, socket: deps.socket ?? runtimeSocket,
          gatewayBot: s => rest.gatewayBot(s), session: store.session(token), identified: store.identified,
          onDispatch: dispatch,
          onState: s => { state = s; },
          ...(deps.random ? { random: deps.random } : {}), ...(deps.backoff ? { backoff: deps.backoff } : {}),
        }, run.signal).catch(e => `The gateway stopped: ${safeReason(e)}`);
        signal.removeEventListener('abort', stop);
        restart = null;
        if (signal.aborted) break;
        if (reason) {
          state = { kind: 'stopped', reason };
          bb.log.warn(`discord bot stopped: ${reason}`);
          await tokenChanged(signal);
        }
      }
      state = { kind: 'off' };
    },
  });

  let sender: { token: string; transport: DiscordTransport } | null = null;

  return {
    store,
    /**
     * The outbox's sender for the bot's replies, asked each time a row is about to go out. A reply
     * queued before intake was paused, the token was removed, or its sender lost access is refused:
     * the row fails and is never sent later. `rowId` is the row about to be sent.
     */
    outbound(rowId?: string): DiscordTransport | { refuse: string } {
      const s = settings.current();
      if (!s.token || !isBotToken(s.token)) return { refuse: 'Not sent: the bot has no usable token' };
      if (s.paused) return { refuse: 'Not sent: intake is paused' };
      const no = rowId === undefined ? null : handler.refusal(rowId);
      if (no) return { refuse: no };
      if (sender?.token !== s.token) sender = { token: s.token, transport: botTransport({ token: s.token, capabilities: BOT_CAPABILITIES, limiter: outbox.limiter, ...(deps.fetch ? { fetch: deps.fetch } : {}) }) };
      return sender.transport;
    },
    /** Call from the settings listener. A new or removed token restarts the bot. */
    settingsChanged(next: BotSettings, prev: BotSettings) {
      if (next.paused !== prev.paused) store.pauses.sync(next.paused);
      store.windows.sync(startsOpen(next));
      // A pause stops every download now; each is checked again before anything of it is kept.
      if (next.paused && !prev.paused) handler.interrupt();
      if (next.token === prev.token) return;
      restart?.abort();
      for (const wake of [...waiters]) wake();
    },
    /** The latest starts, newest first, without their briefs. */
    recentStarts(limit: number) {
      return starts.recent(limit).map(r => ({
        requestId: r.requestId, channel: r.channel, state: r.state, title: r.title, work: r.work, seat: r.seat, hostName: r.hostName,
        task: r.task, workspace: r.workspace, runThreadId: r.runThreadId, detail: r.detail,
        sentAt: r.sentAt, confirmedAt: r.confirmedAt, endedAt: r.endedAt, resultAt: r.resultAt,
        // What became in Discord of the request's own reply and the run's first card, and of its latest result with its card edit.
        started: starts.delivery([replyEventId(r.viaMessageId), runEventId(r.requestId, 'card-started')]),
        result: starts.lastResult(r.requestId),
      }));
    },
    /** The owner says a start BB never showed did not happen (`starts.ts`). */
    clearStart(requestId: string): { cleared: boolean; state: string | null } {
      const cleared = starts.clear(requestId);
      return { cleared, state: starts.get(requestId)?.state ?? null };
    },
    status() {
      const s = settings.current();
      const shown: BotState = s.token ? state : { kind: 'off' };
      return {
        state: shown.kind,
        reason: shown.kind === 'stopped' || shown.kind === 'waiting' ? shown.reason : shown.kind === 'off' ? 'No bot token is set' : null,
        user: shown.kind === 'ready' ? shown.user.username : null,
        paused: s.paused,
        startsOn: s.starts.on,
        channels: intake.channels.list().filter(c => c.discordChannelId).length,
        today: store.counts(startOfToday()),
        starts: starts.counts(startOfDay(Date.now())),
      };
    },
  };
}
export type Bot = ReturnType<typeof createBot>;
