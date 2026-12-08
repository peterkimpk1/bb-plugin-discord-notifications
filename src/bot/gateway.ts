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

export interface Session { sessionId: string; resumeUrl: string; seq: number | null; user: BotUser; retry?: { since: number; attempts: number } }

export type GatewayState =
  | { kind: 'connecting' | 'identifying' | 'resuming' }
  | { kind: 'ready'; user: BotUser; alive(): boolean }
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
  onDispatch(type: string, data: unknown, replaying: boolean): void;
  /**
   * Runs `fn` as one write: all of it lands or none (a SQLite transaction). READY's session is saved
   * in it together with what `onDispatch` keeps of READY (the directory's server list), so a session is
   * never kept whose servers were not.
   */
  atomically?: (fn: () => void) => void;
  onState(state: GatewayState): void;
  onSocket?(signal: AbortSignal): void;
  /** Start history intake once the replacement handshake commits. */
  catchUp?(signal: AbortSignal): void;
  mono?: () => number;
  handshakeMs?: number;
  random?: () => number;
  wait?: (ms: number, signal: AbortSignal) => Promise<void>;
  now?: () => number;
  /** Reconnect delay bounds in ms. */
  backoff?: { min: number; max: number };
  /** How long a new connection may stay silent before it is dropped. */
  helloMs?: number;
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
  | { kind: 'reconnect'; resume: boolean; confirmed: boolean };

/** Consecutive resume dials without traffic after RESUMED. */
const MAX_FAILED_RESUMES = 4;
const RESUME_WINDOW = 600_000;

/**
 * Discord allows one Identify per rate-limit key every 5 seconds, and the key is
 * `shard_id % max_concurrency`. This bot runs one shard, id 0, so its key is 0 whatever
 * `max_concurrency` is, and the spacing is always 5 seconds.
 */
export const IDENTIFY_INTERVAL_MS = 5000;

/** The longest the gateway lookup may take. */
const LOOKUP_MS = 20_000;
/** Discord sends Hello as soon as a connection opens. A socket silent this long is dropped and reopened. */
export const HELLO_MS = 30_000;

/**
 * Keeps one gateway connection alive until `signal` aborts. Resolves with the reason when Discord
 * closes with a code that reconnecting cannot fix (bad token, intent not enabled), or null on abort.
 */
export async function runGateway(o: GatewayOptions, signal: AbortSignal): Promise<string | null> {
  const random = o.random ?? Math.random;
  const now = o.now ?? (() => Date.now());
  const wait = o.wait ?? ((ms: number, s: AbortSignal) => sleep(ms, undefined, { signal: s }));
  const { min, max } = o.backoff ?? { min: 1000, max: 60_000 };
  const floor = o.identifyFloor ?? 25;
  const identified = o.identified ?? inMemory();
  let delay = min;
  const atomically = o.atomically ?? (fn => fn());
  const mono = o.mono ?? (() => performance.now());
  let deadline: number | null = null;
  let reconnect = identified.last() !== null;
  function beginEpisode(session: Session) {
    const retry = session.retry ?? { since: now(), attempts: 0 };
    const elapsed = now() - retry.since;
    deadline ??= mono() + (elapsed < 0 ? 0 : RESUME_WINDOW - elapsed);
    return retry;
  }

  const pause = async (ms: number) => {
    try { await wait(ms, signal); return true; } catch { return false; }
  };

  while (!signal.aborted) {
    let session = o.session.load();
    if (session) {
      reconnect = true;
      const retry = beginEpisode(session);
      if (retry.attempts >= MAX_FAILED_RESUMES || mono() >= deadline!) {
        o.session.save(null);
        session = null;
      } else {
        session = { ...session, retry: { ...retry, attempts: retry.attempts + 1 } };
        o.session.save(session);
      }
    }
    if (!session) deadline = null;
    o.onState({ kind: 'connecting' });
    let url: string;
    if (session) url = session.resumeUrl;
    else {
      try {
        // Bounded here as well as in the request: a lookup that never returns cannot hold a stop.
        const lookup = AbortSignal.any([signal, AbortSignal.timeout(LOOKUP_MS)]);
        const bot = await bounded(o.gatewayBot(lookup), lookup, LOOKUP_MS);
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

    if (signal.aborted) return null;
    const out = await connect(url, session);
    if (out.kind === 'abort') {
      const kept = o.session.load();
      if (kept && !kept.retry) o.session.save({ ...kept, retry: beginEpisode(kept) });
      return null;
    }
    if (out.kind === 'fatal') return out.reason;
    if (!out.resume) o.session.save(null);
    reconnect = true;
    if (out.confirmed) delay = min;
    const kept = o.session.load();
    if (kept && !kept.retry) o.session.save({ ...kept, retry: beginEpisode(kept) });
    // Discord asks for a random 1 to 5 second wait after an invalid session; the backoff covers it.
    const hold = Math.min(Math.round(delay * (0.5 + random() / 2)), Math.max(0, (deadline ?? Infinity) - mono()));
    o.onState({ kind: 'waiting', reason: 'Reconnecting to Discord', until: now() + hold });
    if (!await pause(hold)) return null;
    if (!out.confirmed) delay = Math.min(delay * 2, max);
  }
  return null;

  function connect(base: string, session: Session | null): Promise<Outcome> {
    return new Promise(resolve => {
      let ws: SocketLike;
      try { ws = o.socket(`${base.replace(/\/?(\?.*)?$/, '')}/?${GATEWAY_QUERY}`); }
      catch { resolve({ kind: 'reconnect', resume: !!session, confirmed: false }); return; }
      let seq = session?.seq ?? null;
      let user = session?.user ?? null;
      const lifetime = new AbortController();
      o.onSocket?.(lifetime.signal);
      let handshakeComplete = false;
      let proofUntil = -Infinity;
      let proofWindow = 0;
      let proofTimer: ReturnType<typeof setTimeout>;
      let idle: ReturnType<typeof setTimeout>;
      const retry = () => drop({ kind: 'reconnect', resume: true, confirmed });
      const handshakeUntil = Math.min(mono() + (o.handshakeMs ?? 120_000), deadline ?? Infinity);
      const handshake = setTimeout(retry, Math.max(0, handshakeUntil - mono()));
      function confirm() {
        if (confirmed) return;
        if (session) {
          const saved = o.session.load();
          if (saved) {
            const { retry: _retry, ...confirmed } = saved;
            o.session.save(confirmed);
          }
        }
        deadline = null;
        confirmed = true;
        clearTimeout(handshake);
      }
      function proof() {
        proofUntil = mono() + proofWindow;
        clearTimeout(proofTimer);
        proofTimer = setTimeout(retry, proofWindow);
      }
      let confirmed = false;
      let first: ReturnType<typeof setTimeout> | undefined;
      let beats: ReturnType<typeof setInterval> | undefined;
      let settled = false;
      let greeted = false;
      // A connection that never opens, or opens and says nothing, would otherwise sit in `connecting` for good.
      const silent = setTimeout(() => drop({ kind: 'reconnect', resume: !!session, confirmed }), o.helloMs ?? HELLO_MS);

      const finish = (out: Outcome) => {
        if (settled) return;
        settled = true;
        lifetime.abort();
        clearTimeout(handshake);
        clearTimeout(proofTimer);
        clearTimeout(idle);
        o.onState({ kind: 'connecting' });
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
      const send = (payload: unknown) => { try { ws.send(JSON.stringify(payload)); } catch { retry(); } };
      const beat = () => send({ op: OP.heartbeat, d: seq });

      ws.onerror = retry;
      ws.onclose = event => {
        const fatal = FATAL_CLOSE[event.code];
        if (fatal) finish({ kind: 'fatal', reason: `${fatal} (close ${event.code})` });
        else finish({ kind: 'reconnect', resume: !NEW_SESSION_CLOSE.has(event.code), confirmed });
      };
      ws.onmessage = event => {
        if (settled) return;
        if ((!confirmed && mono() >= handshakeUntil) || (greeted && mono() >= proofUntil)) { retry(); return; }
        let p;
        try { p = gatewayPayloadSchema.parse(JSON.parse(String(event.data))); } catch { return; }
        switch (p.op) {
          case OP.hello: {
            const hello = helloSchema.safeParse(p.d);
            if (!hello.success) { drop({ kind: 'reconnect', resume: !!session, confirmed }); return; }
            if (greeted) return;
            greeted = true;
            const interval = hello.data.heartbeat_interval;
            clearTimeout(silent);
            clearTimeout(first);
            clearInterval(beats);
            first = setTimeout(() => {
              beat();
              if (!settled) beats = setInterval(beat, interval);
            }, Math.floor(interval * random()));
            proofWindow = Math.min(interval * 2, 120_000);
            proofUntil = mono() + proofWindow;
            proofTimer = setTimeout(retry, proofWindow);
            o.onState({ kind: session ? 'resuming' : 'identifying' });
            if (session) {
              idle = setTimeout(retry, 30_000);
              send({ op: OP.resume, d: { token: o.token, session_id: session.sessionId, seq } });
            } else {
              identified.mark(now());
              send({ op: OP.identify, d: { token: o.token, intents: o.intents, properties: { os: process.platform, browser: 'bb-discord-notifications', device: 'bb-discord-notifications' } } });
            }
            return;
          }
          case OP.heartbeatAck:
            if (greeted) {
              proof();
              try { if (handshakeComplete) confirm(); } catch { retry(); }
            }
            return;
          case OP.heartbeat: send({ op: OP.heartbeat, d: seq }); return;
          case OP.reconnect: drop({ kind: 'reconnect', resume: true, confirmed }); return;
          case OP.invalidSession: drop({ kind: 'reconnect', resume: p.d === true, confirmed }); return;
          case OP.dispatch: {
            if (!greeted) return;
            proof();
            let readied: Session | null = null;
            if (p.t === 'READY') {
              const r = readySchema.safeParse(p.d);
              if (session || !r.success || typeof p.s !== 'number') {
                drop({ kind: 'reconnect', resume: false, confirmed }); return;
              }
              readied = { sessionId: r.data.session_id, resumeUrl: r.data.resume_gateway_url, seq: p.s, user: r.data.user };
            }
            const advanced = typeof p.s === 'number' && (seq === null || p.s > seq);
            try {
              atomically(() => {
                if (readied) o.session.save(readied);
                if (p.t) o.onDispatch(p.t, p.d, session !== null && !handshakeComplete);
                if (advanced && typeof p.s === 'number') o.session.saveSeq(p.s);
              });
              if (advanced) seq = p.s ?? seq;
              if (session && !handshakeComplete && advanced) {
                clearTimeout(idle);
                idle = setTimeout(retry, 30_000);
              }
              if (readied || (!handshakeComplete && session && p.t === 'RESUMED')) {
                const firstHandshake = !handshakeComplete;
                handshakeComplete = true;
                clearTimeout(idle);
                if (readied) { user = readied.user; confirm(); }
                if (user) o.onState({ kind: 'ready', user, alive: () => !settled && mono() < proofUntil });
                if (reconnect && firstHandshake) o.catchUp?.(lifetime.signal);
              } else if (handshakeComplete && p.t !== 'RESUMED') confirm();
            } catch { drop({ kind: 'reconnect', resume: readied === null, confirmed }); }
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
