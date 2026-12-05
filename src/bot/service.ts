/**
 * The Discord bot's lifecycle. With no token it stays off and the plugin behaves as before. With a
 * token it keeps one gateway connection. It reads MESSAGE_CREATE, and the server, channel and role
 * events that keep the Channels page's directory (`directory.ts`). It asks Discord for message text
 * (the privileged Message Content intent) only while a channel reads every message; a channel that
 * answers only when mentioned needs none. Each message goes through the
 * gate as it arrives (`intake.ts`, `gate.ts`); admitted ones are handled one at a time and answered
 * through the outbox. With starting runs off (the default) every answer is the route a message would
 * take, and the bot starts no BB thread. With it on, the owner's own message can start one
 * (`starts.ts`), and the bot says once which thread that is. It follows the run no further and never
 * sends into a BB thread. A token change restarts the gateway; a fatal close stops it until the token
 * changes, or, when Discord refused the Message Content intent, until the channels change.
 *
 * Discord sets a session's intents when it starts, and a resume keeps them. So when the channels
 * start or stop needing every message's text, a second connection identifies with the new intents
 * while the first keeps reading; the first closes only once the second is READY. A message in that
 * window arrives on the first, or on both, and the store keeps one of it.
 *
 * A new session gets nothing sent before it was READY, and a connection without Message Content gets
 * an unmentioned message with no text. So a channel is saved as reading every message only after the
 * connection being read carries text (`carryText`): until then the channel still answers only a
 * mention, and no message it would read is on a connection that cannot read it. When Discord refuses
 * the intent, the save is refused with Discord's reason and the channel stays as it was.
 *
 * A fatal close ends the connection it came on and nothing else. When a connection with other
 * intents is already on its way, that one is read next; and intents Discord refused stop the bot
 * only while the channels still need them.
 *
 * Stopping never waits on work in progress. `start` returns as soon as its signal aborts: the
 * gateway closes its socket, and a message being handled is left exactly as it was (nothing is done
 * before its commit) and is handled on the next start.
 */
import type { BbPluginApi } from '@get-bb/plugin-sdk';
import type { DiscordDelivery } from '../discord/delivery.ts';
import type { Limiter } from '../discord/limiter.ts';
import type { DiscordTransport } from '../discord/types.ts';
import { botChannel, botTransport } from '../discord/webhook.ts';
import type { Intake } from '../intake/service.ts';
import { FATAL_CLOSE, intentsFor, isBotToken, MESSAGE_CONTENT, messageSchema, readySchema, type BotUser } from './discord.ts';
import { NO_TEXT } from './gate.ts';
import { readsEveryMessage } from '../intake/channels.ts';
import type { Answer, OutgoingRow } from '../discord/queue.ts';
import { createDirectory, NEEDED } from './directory.ts';
import { runGateway, type SocketFactory, type SocketLike } from './gateway.ts';
import { DOWNLOAD_MS, fetchImage } from './attachments.ts';
import { createBotIntake, type StartDeps } from './intake.ts';
import type { LoginSource } from './logins.ts';
import type { TaskSource } from '../intake/tasks.ts';
import { createStartStore, dayOf, type StartSettings } from './starts.ts';
import { createRest, discordTime, safeReason } from './rest.ts';
import { BOT_CAPABILITIES, replyEventId } from './seam.ts';
import { createBotStore, tokenHash } from './store.ts';
import { createKinds } from './kinds.ts';

export interface BotSettings {
  token: string | undefined; paused: boolean; owner: string; appUrl: string;
  /** The largest image intake keeps, in MiB (`intakeImageMaxMiB`). */
  imageMaxMiB: number;
  starts: StartSettings;
}

/**
 * What starting runs needs from BB. Every member reads BB only when called: the host's SDK is not
 * ready while the plugin loads.
 */
export interface LiveDeps {
  threads: StartDeps['threads'];
  hosts: StartDeps['hosts'];
  /** Which providers are signed in on a machine: every reply naming a seat says the login it needs. */
  logins: LoginSource;
  tasks: TaskSource;
}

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
  /** A clock that only goes forward, for how long a start's read of BB took. Production uses the runtime's. */
  mono?: () => number;
  /** How long one message's image downloads get together. */
  imagesMs?: number;
  /** How long a save that needs every message's text waits for the connection that carries it. */
  textMs?: number;
}

/**
 * How long saving a channel as reading every message waits for the connection that carries message
 * text: Discord's five seconds between session starts, and the connection itself. Past it nothing is
 * saved, and the save can be made again.
 */
export const TEXT_MS = 20_000;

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
  bb: Pick<BbPluginApi, 'background' | 'log'>,
  intake: Intake,
  outbox: { delivery: Pick<DiscordDelivery, 'postPayloads'> & Partial<Pick<DiscordDelivery, 'status' | 'attempts'>>; limiter: Limiter; wake?: () => void },
  settings: { current(): BotSettings },
  deps: BotDeps = {},
  live: LiveDeps | null = null,
) {
  const store = createBotStore(intake.db, intake.seal);
  const starts = createStartStore(intake.db, intake.seal);
  const directory = createDirectory(intake.db, intake.seal);
  /** The bot's own Discord user: from READY, or from the session a resume continues. Whom a mention must name. */
  let self: BotUser | null = (() => { const t = settings.current().token; return t ? store.sessionUser(t) : null; })();
  /** A token in the shape Discord issues is set: without one the bot reads nothing and says nothing. */
  const usable = (s: BotSettings) => !!s.token && isBotToken(s.token);
  /** What kind of channel a Discord id is, asked of Discord with the bot's token (`kinds.ts`). */
  const kinds = createKinds(async (id, signal) => {
    const s = settings.current();
    if (!s.token || !isBotToken(s.token)) return null;
    const r = await botChannel({ token: s.token, limiter: outbox.limiter, ...(deps.fetch ? { fetch: deps.fetch } : {}) }, id, signal).catch(() => null);
    if (!r) return null;
    if (r.ok) return r.kind;
    // Discord's own refusal (no such channel, or no access) is an answer; a limit or a failure is none.
    return r.status !== null && r.status >= 400 && r.status < 500 && r.status !== 429 ? 'unseen' : null;
  });
  const handler = createBotIntake({
    intake, store, delivery: outbox.delivery, queued: () => outbox.wake?.(),
    ...(deps.classifyMs ? { classifyMs: deps.classifyMs } : {}), ...(deps.imagesMs ? { imagesMs: deps.imagesMs } : {}),
    ...(deps.spawnMs ? { spawnMs: deps.spawnMs } : {}), ...(deps.mono ? { mono: deps.mono } : {}),
    ...(live ? { logins: live.logins } : {}),
    kinds,
    current: () => {
      const s = settings.current();
      return { owner: s.owner || null, paused: s.paused, bot: self, imageMaxBytes: s.imageMaxMiB * 1024 * 1024, running: botRunning() };
    },
    ...(live ? { starts: {
      store: starts, settings: () => settings.current().starts, threads: live.threads, hosts: live.hosts, tasks: live.tasks,
      discordTime: signal => discordTime(deps.fetch ?? globalThis.fetch, signal),
    } } : {}),
    // No bot token and no header of the bot's goes with it: an attachment link is signed on its own.
    download: (source, maxBytes, signal, timeoutMs) => fetchImage(source, { fetch: deps.fetch ?? globalThis.fetch, maxBytes, signal, timeoutMs: Math.min(timeoutMs, DOWNLOAD_MS) }),
  });
  /** Nothing a log line says may carry a secret, so each goes through the sealer like any other exit. */
  const line = (text: string) => intake.seal.text(text);
  let state: BotState = { kind: 'off' };
  const waiters = new Set<() => void>();

  store.pauses.sync(settings.current().paused);
  // A start window opens only while starting is on, intake is not paused and the bot has a usable
  // token. It never spans a load, a run of the bot's service or a change of token (`openWindow`).
  const startsOpen = (s: BotSettings) => s.starts.on && !s.paused && usable(s);
  store.windows.load(startsOpen(settings.current()));
  /**
   * A start window has just opened, or may have: Discord is asked the time for it now, so a message
   * sent a minute later can start. Nothing waits on it; a call that gets no answer is made again when
   * a start is next decided.
   */
  const anchorWindow = () => { void handler.anchor(AbortSignal.timeout(15_000)).catch(() => undefined); };
  anchorWindow();
  /**
   * The bot was off, or is another bot now: whatever start window was open ends, and a new one opens
   * if starts are still allowed. A request that waited across the break is in no open window, so it
   * starts nothing.
   */
  const openWindow = (s: BotSettings) => { store.windows.sync(false); store.windows.sync(startsOpen(s)); anchorWindow(); };
  // A message whose handling an earlier load left unfinished did nothing yet: it is handled again.
  const requeued = store.recover();
  if (requeued) bb.log.info(`discord: ${requeued} message(s) were cut off before they were handled and are handled again`);
  intake.images.tidy();

  /** Resolves when the token changes, or the channels change while the bot waits on them; or on stop. */
  function changed(signal: AbortSignal): Promise<void> {
    return new Promise(resolve => {
      const done = () => { waiters.delete(done); signal.removeEventListener('abort', done); resolve(); };
      waiters.add(done);
      signal.addEventListener('abort', done, { once: true });
    });
  }
  const wake = () => { for (const w of [...waiters]) w(); };

  /** The running service's stop signal; null while the service is not running. */
  let running: AbortSignal | null = null;
  /** One gateway connection: the intents it identified with, its own stop, and when its session is first READY. */
  interface Link { intents: number; stop: AbortController; done: Promise<string | null>; ready: Promise<void> }
  /** The connection whose events are read. */
  let link: Link | null = null;
  /** A connection identifying with new intents. It takes over from `link` when it is READY. */
  let successor: Link | null = null;
  /** Opens a connection with the current token and the given intents; set while the service runs one. */
  let open: ((intents: number) => Link) | null = null;
  /**
   * Intents Discord refused with close 4014 (Message Content is not enabled in the developer portal),
   * and why. The bot does not ask for them again until the channels change.
   */
  let refused: { intents: number; reason: string } | null = null;
  /** The bot stopped on that close, with no connection, and waits for the channels to change. */
  let waitsOnChannels = false;
  const wantedIntents = () => intentsFor(readsEveryMessage(intake.channels.list()));
  const contentRefused = (reason: string | null) => !!reason && reason.startsWith(FATAL_CLOSE[4014]!);
  const stopLinks = () => { successor?.stop.abort(); successor = null; link?.stop.abort(); };
  /**
   * Opens the connection that takes over from `link` once it is READY, in place of any other on its
   * way. One that ends before it is READY leaves the connection being read as it is.
   */
  function handOver(intents: number): Link {
    successor?.stop.abort();
    const next = open!(intents);
    successor = next;
    void next.done.then(reason => {
      if (successor !== next) return;
      successor = null;
      // Refused before it was READY: the old connection keeps reading, with the intents it has.
      if (reason) {
        if (contentRefused(reason)) refused = { intents, reason };
        bb.log.warn(`discord bot: the connection with the new intents stopped: ${reason}`);
      }
    });
    return next;
  }
  let working = false;
  /**
   * Whether the bot is running: its service is, it has a usable token, and Discord has not turned it
   * away. Read when a start is decided: a request that waited while the bot was shut off starts nothing.
   */
  const botRunning = () => !!running && !running.aborted && usable(settings.current()) && state.kind !== 'stopped';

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
          // Reading the queue settles a row whose stored form cannot be read; that one, and any an
          // earlier load settled without its ending, gets its ending now.
          handler.endUnended();
          if (!next) return;
          const taken = store.begin(next.id);
          if (taken === null) continue;
          if (taken === 'gave-up') { handler.endUnended(); bb.log.warn(`discord message ${next.id}: failed (handling was cut off too many times)`); continue; }
          // Given back in the same turn the stop arrives, while the database is certainly still open.
          const giveBack = () => { try { store.release(next.id, taken.claim); } catch { /* the next load requeues it */ } };
          signal.addEventListener('abort', giveBack, { once: true });
          try {
            const h = await handler.handle(next, taken.claim, signal);
            bb.log.info(line(`discord message ${next.id}: ${h.action} (${h.why})`));
          } catch (error) {
            if (signal.aborted) return;
            // Nothing was done. It is not tried again: a failure here is a defect, not a busy service.
            // Its 👀 does not stay: it ends with ⚠️ like every other message that settles.
            store.settle(next.id, taken.claim, 'failed', safeReason(error));
            handler.endUnended();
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
  function dispatch(type: string, data: unknown, intents: number) {
    const token = settings.current().token;
    if (type === 'READY') {
      const ready = readySchema.safeParse(data);
      if (ready.success) self = ready.data.user;
    }
    // The directory is for the Channels page only: a failure to keep it never holds the gateway's cursor.
    if (token) {
      try { directory.apply(tokenHash(token), type, data, self?.id ?? null); }
      catch (error) { bb.log.warn(line(`discord directory: ${type} was not kept: ${safeReason(error)}`)); }
    }
    // Only new messages. MESSAGE_UPDATE is an edit and MESSAGE_DELETE a deletion: a message is read as it
    // arrived, and neither changes what was routed, replied or started.
    if (type !== 'MESSAGE_CREATE') return;
    const parsed = messageSchema.safeParse(data);
    if (!parsed.success) return;
    const result = handler.admit(parsed.data, (intents & MESSAGE_CONTENT) !== 0);
    if (result.kind === 'admitted') { fetchMore(); kick(); }
    else if (result.kind === 'settled') bb.log.info(line(`discord message ${parsed.data.id}: ${result.state} (${result.why})`));
    // Never silent: a message its channel would read arrived where its text could not be read.
    else if (result.kind === 'skip' && result.why === NO_TEXT) bb.log.warn(`discord message ${parsed.data.id}: not read (${NO_TEXT}); it has to be sent again`);
  }

  bb.background.service('discord-bot', {
    async start(signal) {
      running = signal;
      // Stopping the service ends the start window in the same turn; a run of the service after that opens its own.
      store.windows.sync(startsOpen(settings.current()));
      anchorWindow();
      signal.addEventListener('abort', () => {
        if (running !== signal) return;
        running = null;
        try { store.windows.sync(false); } catch { /* the database is closing: the next load ends every window */ }
      }, { once: true });
      kick();
      fetchMore();
      while (!signal.aborted) {
        const token = settings.current().token;
        if (!token) {
          state = { kind: 'off' };
          await changed(signal);
          continue;
        }
        if (!isBotToken(token)) {
          state = { kind: 'stopped', reason: 'The bot token is not in the shape Discord issues. Paste it again in plugin settings.' };
          await changed(signal);
          continue;
        }
        const rest = createRest({ token, limiter: outbox.limiter, ...(deps.fetch ? { fetch: deps.fetch } : {}) });
        directory.forgetOthers(tokenHash(token));
        open = intents => {
          const stop = new AbortController();
          const onAbort = () => stop.abort();
          signal.addEventListener('abort', onAbort, { once: true });
          let isReady!: () => void;
          const l: Link = { intents, stop, done: Promise.resolve(null), ready: new Promise<void>(resolve => { isReady = resolve; }) };
          l.done = runGateway({
            token, intents, socket: deps.socket ?? runtimeSocket,
            gatewayBot: s => rest.gatewayBot(s), session: store.session(token, intents), identified: store.identified,
            onDispatch: (type, data) => dispatch(type, data, intents),
            onState: s => {
              if (l === successor && s.kind === 'ready') {
                // The new session is READY: it takes over, and the old one closes. Until now the old one read everything.
                const old = link;
                link = l;
                successor = null;
                old?.stop.abort();
              }
              if (s.kind === 'ready') isReady();
              if (l !== link) return;
              state = s;
              if (s.kind === 'ready') self = s.user;
            },
            ...(deps.random ? { random: deps.random } : {}), ...(deps.backoff ? { backoff: deps.backoff } : {}),
          }, stop.signal).catch(e => `The gateway stopped: ${safeReason(e)}`).finally(() => signal.removeEventListener('abort', onAbort));
          return l;
        };
        link = open(wantedIntents());
        let reason: string | null;
        let ended: Link;
        for (;;) {
          const serving: Link = link!;
          reason = await serving.done;
          // Handed over to the connection with the new intents: read that one now.
          if (link !== serving && link !== null) continue;
          // The connection being read ended for good while one with other intents was on its way:
          // that one is read now. What Discord closed is the old connection, not the bot.
          if (reason && successor && !signal.aborted) {
            bb.log.warn(`discord bot: the connection being replaced stopped: ${reason}`);
            link = successor;
            successor = null;
            state = { kind: 'connecting' };
            continue;
          }
          ended = serving;
          break;
        }
        open = null;
        stopLinks();
        link = null;
        if (signal.aborted) break;
        if (reason) {
          // Discord refused intents the channels no longer need: connect again with the ones they need now.
          if (contentRefused(reason) && wantedIntents() !== ended.intents) {
            bb.log.warn(`discord bot: Discord refused intents the channels no longer need; connecting with the ones they need: ${reason}`);
            continue;
          }
          state = { kind: 'stopped', reason };
          bb.log.warn(`discord bot stopped: ${reason}`);
          if (contentRefused(reason)) { refused = { intents: ended.intents, reason }; waitsOnChannels = true; }
          await changed(signal);
          waitsOnChannels = false;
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
     * the row fails and is never sent later. `row` is the row about to be sent, and where it writes.
     */
    outbound(row?: OutgoingRow): Answer {
      const s = settings.current();
      if (!s.token || !isBotToken(s.token)) return { refuse: 'Not sent: the bot has no usable token' };
      // A pause refuses every row but one: taking the bot's own 👀 off a message it will not answer
      // (`sendable`). With no row to ask about, the answer is the pause's.
      if (s.paused && row === undefined) return { refuse: 'Not sent: intake is paused' };
      const no = row === undefined ? null : handler.sendable(row);
      if (no) return no;
      // The transport asks what kind of channel a message is in before it starts a thread under it or
      // reacts to it, and posts nothing into an id that is a channel: one Discord has typed as other
      // than a thread, or, while Discord has not said, one a channel record points at that is not a
      // thread the bot opened.
      const isChannel = (id: string) => {
        const kind = kinds.known(id);
        if (kind) return kind !== 'thread';
        return store.thread(id) === null && intake.channels.byDiscordId(id) !== null;
      };
      if (sender?.token !== s.token) sender = { token: s.token, transport: botTransport({ token: s.token, capabilities: BOT_CAPABILITIES, limiter: outbox.limiter, kind: (id, signal) => kinds.of(id, signal), opened: id => store.thread(id) !== null, isChannel, ...(deps.fetch ? { fetch: deps.fetch } : {}) }) };
      return sender.transport;
    },
    /** Call from the settings listener. A new or removed token restarts the bot. */
    settingsChanged(next: BotSettings, prev: BotSettings) {
      if (next.paused !== prev.paused) store.pauses.sync(next.paused);
      // A token removed ends the start window; a token replaced ends it and opens another.
      if (next.token !== prev.token) openWindow(next);
      else { store.windows.sync(startsOpen(next)); anchorWindow(); }
      // A pause stops every download now; each is checked again before anything of it is kept.
      if (next.paused && !prev.paused) handler.interrupt();
      if (next.token === prev.token) return;
      self = next.token ? store.sessionUser(next.token) : null;
      refused = null;
      stopLinks();
      wake();
    },
    /**
     * Call before a channel is saved as reading every message, and save only when it answers null.
     * Resolves once the connection being read carries message text, opening one that does and
     * waiting for it to be READY and take over. So at no moment does a channel read every message
     * while its messages arrive on a connection Discord sends them to without their text, and none
     * is lost in between: until the save, the channel still answers only a mention.
     *
     * Otherwise it answers why not, and nothing should be saved: Discord refused the Message Content
     * intent, or the connection was not READY within `TEXT_MS`. With no connection at all (no token,
     * the service stopped, or Discord has turned the bot away) there is nothing to wait for: nothing
     * is being read, and the next connection identifies with what the channels need then.
     */
    async carryText(): Promise<string | null> {
      const want = intentsFor(true);
      if (!link || !open) return null;
      if (link.intents === want) {
        // One without text was on its way to take over: it must not, now.
        successor?.stop.abort();
        successor = null;
        return null;
      }
      const next = successor?.intents === want ? successor : handOver(want);
      const late = new AbortController();
      const timer = setTimeout(() => late.abort(), deps.textMs ?? TEXT_MS);
      const outcome = await Promise.race([
        next.ready.then(() => 'ready' as const),
        next.done.then(reason => ({ reason })),
        new Promise<'late'>(resolve => late.signal.addEventListener('abort', () => resolve('late'), { once: true })),
      ]);
      clearTimeout(timer);
      if (link === next) return null;
      const unsaved = 'Nothing was saved: the channel still answers only when the bot is mentioned.';
      if (outcome === 'late') {
        // Not kept on its way: the bot asks for message text only while a channel reads every message.
        if (successor === next) { successor = null; next.stop.abort(); }
        return `The bot's connection that reads every message was not ready in time. ${unsaved} Save again in a moment.`;
      }
      if (typeof outcome === 'object' && outcome.reason) return `${outcome.reason}. ${unsaved}`;
      return `The bot's connection changed while this was being saved. ${unsaved} Save again.`;
    },
    /**
     * Call after a channel is saved or removed. Discord sets intents when a session starts, so when
     * reading every message starts or stops being needed, a second connection identifies with the new
     * intents while the first keeps reading, and takes over once it is READY (see the top of this
     * file). A save that starts needing every message's text has already waited for that connection
     * (`carryText`), so here that case finds the intents in place. A bot that stopped because Discord
     * refused Message Content tries again on any change: the channel that needed it may have been set
     * back to answer only when mentioned, or the intent enabled in the developer portal since.
     */
    channelsChanged() {
      const want = wantedIntents();
      if (refused && refused.intents !== want) refused = null;
      if (waitsOnChannels) { refused = null; wake(); return; }
      if (!link || !open) return;
      if (link.intents === want) {
        // Set back before the new connection was READY: the one reading already has these intents.
        successor?.stop.abort();
        successor = null;
        return;
      }
      if (successor?.intents === want) return;
      handOver(want);
    },
    /**
     * The servers and text channels the bot is in, with what it lacks in each, for the Channels
     * page. Built in this process from the gateway; the token never leaves it.
     */
    directory() {
      const s = settings.current();
      const shown: BotState = s.token ? state : { kind: 'off' };
      const view = s.token && isBotToken(s.token) ? directory.view(tokenHash(s.token), self?.id ?? null) : { inviteUrl: null, guilds: [], waiting: 0 };
      return { state: shown.kind, user: self?.username ?? null, ...view, needed: NEEDED.map(n => n.name) };
    },
    /** The latest starts, newest first, each with what became in Discord of the one reply that names it. */
    recentStarts(limit: number) {
      return starts.recent(limit).map(r => ({
        requestId: r.requestId, channel: r.channel, state: r.state, title: r.title, work: r.work, seat: r.seat, hostId: r.hostId,
        task: r.task, workspace: r.workspace, runThreadId: r.runThreadId, detail: r.detail, sentAt: r.sentAt, confirmedAt: r.confirmedAt,
        // What the reply said: `started` only when BB had named the thread by then. A start BB showed later stays `unconfirmed` here.
        message: store.stateOf(r.requestId), reply: starts.delivery([replyEventId(r.requestId)]),
      }));
    },
    /**
     * Why a channel record may not point at this Discord id, or null. A thread is not a channel: a
     * thread the bot opened is known here, and any other id is asked of Discord. When Discord does
     * not say, the record is saved, and nothing posted there starts a run or gets a thread until it does.
     */
    async channelProblem(discordChannelId: string): Promise<string | null> {
      if (!discordChannelId) return null;
      const use = 'Use the id of the text or announcement channel itself.';
      if (store.thread(discordChannelId)) return `Discord id ${discordChannelId} is a thread the bot opened under a message, not a channel. ${use}`;
      const kind = await kinds.of(discordChannelId, AbortSignal.timeout(15_000)).catch(() => null);
      if (kind === 'thread') return `Discord says ${discordChannelId} is a thread, not a channel. ${use}`;
      if (kind === 'other') return `Discord says ${discordChannelId} is not a text or announcement channel, so no thread can be started under a message there. ${use}`;
      return null;
    },
    /** The owner says a start BB never showed no longer counts (`starts.ts`). */
    clearStart(requestId: string): { cleared: boolean; state: string | null } {
      const cleared = starts.clear(requestId);
      return { cleared, state: starts.get(requestId)?.state ?? null };
    },
    status() {
      const s = settings.current();
      const shown: BotState = s.token ? state : { kind: 'off' };
      return {
        state: shown.kind,
        reason: shown.kind === 'stopped' || shown.kind === 'waiting' ? shown.reason : shown.kind === 'off' ? 'No bot token is set' : refused?.reason ?? null,
        user: shown.kind === 'ready' ? shown.user.username : null,
        paused: s.paused,
        startsOn: s.starts.on,
        /** Whether the bot asks Discord for every message's text: only while a channel reads every message. */
        messageContent: readsEveryMessage(intake.channels.list()),
        channels: intake.channels.list().filter(c => c.discordChannelId).length,
        today: store.counts(startOfToday()),
        starts: starts.counts(dayOf(Date.now())),
      };
    },
  };
}
export type Bot = ReturnType<typeof createBot>;
