/**
 * The Discord bot's lifecycle. With no token it stays off and the plugin behaves as before. With a
 * token it keeps one gateway connection, reads only MESSAGE_CREATE, and hands each message, one at a
 * time, to the intake handler, which replies with the route the message would take. It starts no BB
 * thread and sends into none. A token change restarts it; a fatal close stops it until the token
 * changes.
 */
import type { BbPluginApi } from '@get-bb/plugin-sdk';
import type { Intake } from '../intake/service.ts';
import { INTENTS, isBotToken, messageSchema, type BotUser } from './discord.ts';
import { runGateway, type SocketFactory, type SocketLike } from './gateway.ts';
import { createBotIntake, type BotIntake } from './intake.ts';
import { createRest, safeReason } from './rest.ts';
import { createOutbound } from './seam.ts';
import { createBotStore } from './store.ts';

export interface BotSettings { token: string | undefined; paused: boolean; owner: string; appUrl: string }

/** Test seams: a fake gateway socket and a fake HTTP transport. Production uses the runtime's own. */
export interface BotDeps {
  socket?: SocketFactory;
  fetch?: typeof fetch;
  random?: () => number;
  backoff?: { min: number; max: number };
}

export type BotState =
  | { kind: 'off' }
  | { kind: 'connecting' }
  | { kind: 'ready'; user: BotUser }
  | { kind: 'waiting'; reason: string; until: number }
  | { kind: 'stopped'; reason: string };

const USER_AGENT = 'DiscordBot (https://getbb.app, 0.2.0)';

const runtimeSocket: SocketFactory = url => {
  if (typeof WebSocket === 'undefined') throw new Error('This runtime has no WebSocket');
  return new WebSocket(url) as unknown as SocketLike;
};

const startOfToday = () => { const d = new Date(); d.setHours(0, 0, 0, 0); return d.getTime(); };

export function createBot(
  bb: Pick<BbPluginApi, 'background' | 'log'>,
  intake: Intake,
  settings: { current(): BotSettings },
  deps: BotDeps = {},
) {
  const store = createBotStore(intake.db);
  let state: BotState = { kind: 'off' };
  let handler: BotIntake | null = null;
  let queue: Promise<void> = Promise.resolve();
  let restart: AbortController | null = null;
  const waiters = new Set<() => void>();

  const bbHosts = () => {
    try { return settings.current().appUrl ? [new URL(settings.current().appUrl).host] : []; } catch { return []; }
  };

  function tokenChanged(signal: AbortSignal): Promise<void> {
    return new Promise(resolve => {
      const done = () => { waiters.delete(done); signal.removeEventListener('abort', done); resolve(); };
      waiters.add(done);
      signal.addEventListener('abort', done, { once: true });
    });
  }

  /**
   * Called for each gateway event before the gateway saves its sequence number. A relevant message is
   * stored first, so a message the cursor has passed is never lost, then handled in order.
   */
  function dispatch(type: string, data: unknown, signal: AbortSignal) {
    // Only new messages. MESSAGE_UPDATE is an edit, and an edited message starts nothing.
    if (type !== 'MESSAGE_CREATE') return;
    const parsed = messageSchema.safeParse(data);
    if (!parsed.success || !handler || handler.skip(parsed.data)) return;
    // A duplicate delivery or a resume replay finds the row and adds nothing.
    if (store.admit(parsed.data)) drain(signal);
  }

  /** Handles admitted messages one at a time. A stopping bot leaves the rest queued for the next start. */
  function drain(signal: AbortSignal) {
    const current = handler;
    if (!current) return;
    queue = queue.then(async () => {
      for (const m of store.queued()) {
        if (signal.aborted) return;
        if (!store.begin(m.id)) continue;
        await current.onMessage(m, signal).then(
          h => { bb.log.info(`discord message ${m.id}: ${h.action} (${h.why})`); },
          e => { bb.log.warn(`discord message ${m.id} failed: ${safeReason(e)}`); },
        );
      }
    });
  }

  bb.background.service('discord-bot', {
    async start(signal) {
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
        const rest = createRest({ token, userAgent: USER_AGENT, ...(deps.fetch ? { fetch: deps.fetch } : {}) });
        handler = createBotIntake({
          intake, store, rest, outbound: createOutbound(rest, bbHosts),
          current: () => {
            const s = settings.current();
            return { owner: s.owner || null, paused: s.paused };
          },
        });
        // A message whose handling a crash cut off is settled, never retried; anything still queued runs now.
        const cut = store.interrupted();
        if (cut) bb.log.warn(`discord: ${cut} message(s) were interrupted while handled and will not be retried`);
        drain(run.signal);
        const reason = await runGateway({
          token, intents: INTENTS, socket: deps.socket ?? runtimeSocket,
          gatewayBot: s => rest.gatewayBot(s), session: store.session(token), identified: store.identified,
          onDispatch: (type, data) => dispatch(type, data, run.signal),
          onState: s => { state = s; },
          ...(deps.random ? { random: deps.random } : {}), ...(deps.backoff ? { backoff: deps.backoff } : {}),
        }, run.signal).catch(e => `The gateway stopped: ${safeReason(e)}`);
        signal.removeEventListener('abort', stop);
        restart = null;
        await queue;
        handler = null;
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

  return {
    store,
    /** Call from the settings listener. A new or removed token restarts the bot. */
    settingsChanged(next: BotSettings, prev: BotSettings) {
      if (next.token === prev.token) return;
      restart?.abort();
      for (const wake of [...waiters]) wake();
    },
    status() {
      const s = settings.current();
      const shown: BotState = s.token ? state : { kind: 'off' };
      return {
        state: shown.kind,
        reason: shown.kind === 'stopped' || shown.kind === 'waiting' ? shown.reason : shown.kind === 'off' ? 'No bot token is set' : null,
        user: shown.kind === 'ready' ? shown.user.username : null,
        paused: s.paused,
        channels: intake.channels.list().filter(c => c.discordChannelId).length,
        today: store.counts(startOfToday()),
      };
    },
  };
}
export type Bot = ReturnType<typeof createBot>;
