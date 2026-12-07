import { setTimeout as sleep } from 'node:timers/promises';
import {
  FATAL_CLOSE, GATEWAY_QUERY, gatewayPayloadSchema, helloSchema, NEW_SESSION_CLOSE, OP, readySchema, RESUMABLE_CLOSE,
  type BotUser,
} from './discord.ts';
import { bounded } from '../lifecycle.ts';
import { DiscordHttpError, safeReason } from './rest.ts';

/** The part of the WHATWG WebSocket the gateway uses. The runtime's own `WebSocket` satisfies it. */
export interface SocketLike {
  send(data: string): void;
  close(code?: number, reason?: string): void;
  onopen: ((event: unknown) => void) | null;
  onmessage: ((event: { data: unknown }) => void) | null;
  onclose: ((event: { code: number; reason: string }) => void) | null;
  onerror: ((event: unknown) => void) | null;
}
export type SocketFactory = (url: string) => SocketLike;

export interface Session { sessionId: string; resumeUrl: string; seq: number | null; user: BotUser }

export type GatewayState =
  | { kind: 'connecting' }
  | { kind: 'ready'; user: BotUser }
  | { kind: 'waiting'; reason: string; until: number };

export interface GatewayOptions {
  token: string;
  intents: number;
  socket: SocketFactory;
  gatewayBot(signal: AbortSignal): Promise<{ url: string; remaining: number; resetAfterMs: number }>;
  /**
   * Durable, so a restart resumes instead of identifying again and missed events replay. `saveSeq` runs
   * only after `onDispatch` returned for that event.
   */
  session: { load(): Session | null; save(session: Session | null): void; saveSeq(seq: number): void };
  onDispatch(type: string, data: unknown): void;
  onState(state: GatewayState): void;
  random?: () => number;
  wait?: (ms: number, signal: AbortSignal) => Promise<void>;
  now?: () => number;
  /** Reconnect delay bounds in ms. */
  backoff?: { min: number; max: number };
  /** Maximum silence while waiting for Hello, READY, or resume replay progress. */
  helloMs?: number;
  /** Absolute time allowed from sending Resume until RESUMED. */
  resumeMs?: number;
  /**
   * Identify only while more session starts than this remain today. Discord resets the bot's token
   * when it identifies 1000 times in a day.
   */
  identifyFloor?: number;
  /**
   * When this bot last sent Identify. Durable, so the 5-second spacing holds across reconnects,
   * service restarts and reloads. In memory when omitted.
   */
  identified?: { last(): number | null; mark(at: number): void };
}

type Outcome =
  | { kind: 'abort' }
  | { kind: 'fatal'; reason: string }
  | { kind: 'reconnect'; resume: boolean; ready: boolean; reason?: string };

/** Limit incomplete handshakes and repeated disconnects immediately after a completed resume. */
const MAX_FAILED_RESUMES = 3;

/**
 * Discord allows one Identify per rate-limit key every 5 seconds, and the key is
 * `shard_id % max_concurrency`. This bot runs one shard, id 0, so its key is 0 whatever
 * `max_concurrency` is, and the spacing is always 5 seconds.
 */
export const IDENTIFY_INTERVAL_MS = 5000;

/** The longest the gateway lookup may take. */
const LOOKUP_MS = 20_000;
const RESUME_MS = 120_000;
/** Discord sends Hello as soon as a connection opens. A socket silent this long is dropped and reopened. */
export const HELLO_MS = 30_000;

/**
 * Keeps one gateway connection alive until `signal` aborts. Resolves with the reason when Discord
 * closes with a code that reconnecting cannot fix (bad token, intent not enabled), or null on abort.
 */
export async function runGateway(o: GatewayOptions, signal: AbortSignal): Promise<string | null> {
  const random = o.random ?? Math.random;
  const now = o.now ?? Date.now;
  const wait = o.wait ?? ((ms: number, s: AbortSignal) => sleep(ms, undefined, { signal: s }));
  const { min, max } = o.backoff ?? { min: 1000, max: 60_000 };
  const floor = o.identifyFloor ?? 25;
  const identified = o.identified ?? inMemory();
  let delay = min;
  let stalledResumes = 0;
  let unconfirmedResumes = 0;

  const pause = async (ms: number) => {
    try { await wait(ms, signal); return true; } catch { return false; }
  };

  while (!signal.aborted) {
    const session = o.session.load();
    o.onState({ kind: 'connecting' });
    let url: string;
    if (session) url = session.resumeUrl;
    else {
      try {
        // Bounded here as well as in the request: a lookup that never returns cannot hold a stop.
        const bot = await bounded(o.gatewayBot(signal), signal, LOOKUP_MS);
        if (bot.remaining <= floor) {
          o.onState({ kind: 'waiting', reason: `Discord allows ${bot.remaining} more session starts today`, until: now() + bot.resetAfterMs });
          if (!await pause(bot.resetAfterMs)) return null;
          continue;
        }
        const early = (identified.last() ?? -Infinity) + IDENTIFY_INTERVAL_MS - now();
        if (early > 0) {
          o.onState({ kind: 'waiting', reason: 'Discord allows one session start every 5 seconds', until: now() + early });
          if (!await pause(early)) return null;
        }
        url = bot.url;
      } catch (error) {
        if (signal.aborted) return null;
        if (error instanceof DiscordHttpError && error.status === 401) return 'Discord rejected the bot token';
        // A rate limit names its own wait; the lookup is not tried again before it is over.
        const hold = Math.max(delay, error instanceof DiscordHttpError ? error.retryMs ?? 0 : 0);
        o.onState({ kind: 'waiting', reason: `Could not reach Discord: ${safeReason(error)}`, until: now() + hold });
        if (!await pause(hold)) return null;
        delay = Math.min(delay * 2, max);
        continue;
      }
    }

    // Count the attempt until it commits a newer cursor or receives RESUMED.
    if (session) stalledResumes += 1;
    const out = await connect(url, session);
    if (out.kind === 'abort') return null;
    if (out.kind === 'fatal') return out.reason;
    if (out.ready) delay = min;
    // Discord asks for a random 1 to 5 second wait after an invalid session; the backoff covers it.
    const canResume = out.resume && stalledResumes < MAX_FAILED_RESUMES && unconfirmedResumes < MAX_FAILED_RESUMES;
    let reason = out.reason ?? 'Discord gateway disconnected';
    if (!canResume) {
      o.session.save(null);
      stalledResumes = 0;
      unconfirmedResumes = 0;
      reason += '. Opening a new session. Messages during the gap may have been missed';
    }
    const hold = Math.round(delay * (0.5 + random() / 2));
    o.onState({ kind: 'waiting', reason, until: now() + hold });
    if (!await pause(hold)) return null;
    if (!out.ready) delay = Math.min(delay * 2, max);
  }
  return null;

  function connect(base: string, session: Session | null): Promise<Outcome> {
    return new Promise(resolve => {
      const ws = o.socket(`${base.replace(/\/?(\?.*)?$/, '')}/?${GATEWAY_QUERY}`);
      let seq = session?.seq ?? null;
      let user = session?.user ?? null;
      let pendingHeartbeat: 'handshake' | 'ready' | null = null;
      let ready = false;
      let deliveredOrAcknowledged = false;
      let first: ReturnType<typeof setTimeout> | undefined;
      let beats: ReturnType<typeof setInterval> | undefined;
      let settled = false;
      let greeted = false;
      let silent: ReturnType<typeof setTimeout>;
      let resumeDeadline: ReturnType<typeof setTimeout> | undefined;
      const armHandshakeTimeout = () => {
        clearTimeout(silent);
        silent = setTimeout(() => drop({
          kind: 'reconnect', resume: !!session, ready,
          reason: greeted ? 'Discord gateway session handshake timed out' : 'Discord gateway Hello timed out',
        }), o.helloMs ?? HELLO_MS);
      };

      const finish = (out: Outcome) => {
        if (settled) return;
        settled = true;
        if (session && out.kind === 'reconnect') {
          // A quiet socket proves liveness with a heartbeat sent and acknowledged after RESUMED.
          // A durable event also proves delivery, including replay before RESUMED.
          if (deliveredOrAcknowledged) unconfirmedResumes = 0;
          else if (ready) unconfirmedResumes += 1;
        }
        clearTimeout(resumeDeadline);
        clearTimeout(silent);
        clearTimeout(first);
        clearInterval(beats);
        signal.removeEventListener('abort', onAbort);
        ws.onmessage = null; ws.onclose = null; ws.onerror = null; ws.onopen = null;
        resolve(out);
      };
      // Settle first: the close event that follows must not overwrite why we closed.
      const drop = (out: Outcome) => {
        finish(out);
        try { ws.close(RESUMABLE_CLOSE, 'reconnect'); } catch { /* already closed */ }
      };
      // Close with a resumable code even on shutdown, so a restart can resume and replay what it missed.
      const onAbort = () => drop({ kind: 'abort' });
      signal.addEventListener('abort', onAbort, { once: true });
      armHandshakeTimeout();
      const send = (payload: unknown) => { try { ws.send(JSON.stringify(payload)); } catch { /* close follows */ } };
      const beat = () => {
        // No ACK since the last heartbeat: the connection is a zombie. Reconnect and resume.
        if (pendingHeartbeat !== null) { drop({ kind: 'reconnect', resume: true, ready, reason: 'Discord missed a heartbeat ACK' }); return; }
        pendingHeartbeat = ready ? 'ready' : 'handshake';
        send({ op: OP.heartbeat, d: seq });
      };

      ws.onerror = () => { /* the close event that follows decides */ };
      ws.onclose = event => {
        const fatal = FATAL_CLOSE[event.code];
        if (fatal) finish({ kind: 'fatal', reason: `${fatal} (close ${event.code})` });
        else finish({ kind: 'reconnect', resume: !NEW_SESSION_CLOSE.has(event.code), ready });
      };
      ws.onmessage = event => {
        let p;
        try { p = gatewayPayloadSchema.parse(JSON.parse(String(event.data))); } catch { return; }
        switch (p.op) {
          case OP.hello: {
            const hello = helloSchema.safeParse(p.d);
            if (!hello.success) { drop({ kind: 'reconnect', resume: !!session, ready }); return; }
            const interval = hello.data.heartbeat_interval;
            if (greeted) return;
            greeted = true;
            // Heartbeat ACKs prove transport liveness. The session still owes READY or RESUMED.
            armHandshakeTimeout();
            first = setTimeout(() => {
              beat();
              if (!settled) beats = setInterval(beat, interval);
            }, Math.floor(interval * random()));
            if (session) {
              resumeDeadline = setTimeout(() => drop({
                kind: 'reconnect', resume: true, ready, reason: 'Discord gateway resume deadline expired',
              }), o.resumeMs ?? RESUME_MS);
              send({ op: OP.resume, d: { token: o.token, session_id: session.sessionId, seq } });
            } else {
              identified.mark(now());
              send({ op: OP.identify, d: { token: o.token, intents: o.intents, properties: { os: process.platform, browser: 'bb-discord-notifications', device: 'bb-discord-notifications' } } });
            }
            return;
          }
          case OP.heartbeatAck:
            if (pendingHeartbeat === 'ready') deliveredOrAcknowledged = true;
            pendingHeartbeat = null;
            return;
          case OP.heartbeat: send({ op: OP.heartbeat, d: seq }); return;
          case OP.reconnect: drop({ kind: 'reconnect', resume: true, ready }); return;
          case OP.invalidSession: drop({ kind: 'reconnect', resume: p.d === true, ready }); return;
          case OP.dispatch: {
            if (!p.t) return;
            const resumed = p.t === 'RESUMED';
            if (resumed && (!session || !greeted || ready)) return;
            const opening = p.t === 'READY' ? readySchema.safeParse(p.d) : null;
            if (opening && !opening.success) { drop({ kind: 'reconnect', resume: false, ready }); return; }
            try {
              o.onDispatch(p.t, p.d);
              if (opening) {
                user = opening.data.user;
                seq = p.s ?? null;
                o.session.save({ sessionId: opening.data.session_id, resumeUrl: opening.data.resume_gateway_url, seq, user });
              } else if (typeof p.s === 'number' && (seq === null || p.s > seq)) {
                o.session.saveSeq(p.s);
                seq = p.s;
                if (!resumed) deliveredOrAcknowledged = true;
                stalledResumes = 0;
                if (session && greeted && !ready) armHandshakeTimeout();
              }
            } catch {
              drop({ kind: 'reconnect', resume: true, ready });
              return;
            }
            if (user && (opening || resumed)) {
              if (resumed) stalledResumes = 0;
              clearTimeout(silent);
              clearTimeout(resumeDeadline);
              ready = true;
              o.onState({ kind: 'ready', user });
            }
            return;
          }
        }
      };
    });
  }
}

function inMemory(): NonNullable<GatewayOptions['identified']> {
  let at: number | null = null;
  return { last: () => at, mark: t => { at = t; } };
}
