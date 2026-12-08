import { test } from 'node:test';
import Database from 'better-sqlite3';
import { migrateLocal } from '../src/db.ts';
import { createLimiter } from '../src/discord/limiter.ts';
import assert from 'node:assert/strict';
import { INTENTS } from '../src/bot/discord.ts';
import { setTimeout as sleep } from 'node:timers/promises';
import { IDENTIFY_INTERVAL_MS, runGateway, type GatewayOptions, type Session } from '../src/bot/gateway.ts';
import { createRest, DiscordHttpError } from '../src/bot/rest.ts';
import { BOT_CAPABILITIES } from '../src/bot/seam.ts';
import { archiveQuietThread, botChannel, botCreateRole, botHistory, botRoles, botScope, botTransport } from '../src/discord/webhook.ts';
import { FakeGateway } from './fakes/discord.ts';
import { freshLimiter } from './fakes/limiter.ts';

const TOKEN = 'MTIzNDU2Nzg5MDEyMzQ1Njc4.GfAKE1.bot-token-value-for-tests-only-0123';

function options(gw: FakeGateway, over: Partial<GatewayOptions> = {}) {
  let session: Session | null = null;
  const states: string[] = [];
  const waits: number[] = [];
  const o: GatewayOptions = {
    token: 'bot-token-1', intents: INTENTS, socket: gw.factory,
    gatewayBot: async () => ({ url: 'wss://gateway.test', remaining: 999, resetAfterMs: 0 }),
    session: { load: () => session, save: s => { session = s; }, saveSeq: seq => { if (session) session = { ...session, seq }; } },
    onDispatch: () => {}, onState: s => { states.push(s.kind); },
    random: () => 0.5, backoff: { min: 1, max: 4 },
    // Every wait is recorded and cut short, so the 5-second Identify spacing does not slow the tests.
    wait: async (ms, signal) => { waits.push(ms); await sleep(Math.min(ms, 5), undefined, { signal }); },
    ...over,
  };
  return { o, states, waits, session: () => session };
}

test('identify carries the token, the three intents and the documented properties; READY keeps a resumable session', async () => {
  const gw = new FakeGateway();
  const { o, session, states } = options(gw);
  const ac = new AbortController();
  const run = runGateway(o, ac.signal);
  await gw.until(() => states.includes('ready'));
  const identify = gw.sent(2)[0]!;
  assert.deepEqual(identify.d, { token: 'bot-token-1', intents: 1 | 512 | 32768, properties: { os: process.platform, browser: 'bb-discord-notifications', device: 'bb-discord-notifications' } });
  assert.equal(gw.sockets[0]!.url, 'wss://gateway.test/?v=10&encoding=json');
  assert.equal(session()?.sessionId, 'sess-1');
  assert.equal(session()?.resumeUrl, 'wss://resume.test');
  ac.abort();
  assert.equal(await run, null);
  assert.equal(gw.sockets[0]!.closedWith, 4000, 'shutdown keeps the session resumable');
});

test('Reconnect, a resumable close and a missed heartbeat ACK all resume with the session id and last sequence', async () => {
  const gw = new FakeGateway();
  const { o, states } = options(gw);
  const ac = new AbortController();
  const run = runGateway(o, ac.signal);
  await gw.until(() => states.includes('ready'));
  gw.message({ id: '1', content: 'a' });
  gw.message({ id: '2', content: 'b' });

  gw.current.push({ op: 7 });
  await gw.until(() => gw.sent(6).length === 1);
  assert.equal(gw.sockets[1]!.url, 'wss://resume.test/?v=10&encoding=json');
  assert.deepEqual(gw.sent(6)[0]!.d, { token: 'bot-token-1', session_id: 'sess-1', seq: 3 });

  gw.current.serverClose(1006);
  await gw.until(() => gw.sent(6).length === 2);

  // The next connection beats every 10 ms and Discord stops acknowledging: a zombie, so it resumes again.
  gw.ack = false;
  gw.heartbeatMs = 10;
  gw.current.serverClose(1006);
  await gw.until(() => gw.sent(6).length >= 4, 3000);
  assert.equal(gw.sent(2).length, 1, 'never identified again');
  ac.abort();
  await run;
});

test('an invalid session that cannot resume identifies again; 4007 and 4009 start a new session', async () => {
  const gw = new FakeGateway();
  const { o, states } = options(gw);
  const ac = new AbortController();
  const run = runGateway(o, ac.signal);
  await gw.until(() => states.includes('ready'));
  gw.current.push({ op: 9, d: false });
  await gw.until(() => gw.sent(2).length === 2);
  gw.current.serverClose(4009);
  await gw.until(() => gw.sent(2).length === 3);
  assert.equal(gw.sent(6).length, 0);
  ac.abort();
  await run;
});

test('a bad token and a missing Message Content intent stop the bot instead of reconnecting', async () => {
  const gw = new FakeGateway();
  const { o, states } = options(gw);
  const run = runGateway(o, new AbortController().signal);
  await gw.until(() => states.includes('ready'));
  gw.current.serverClose(4014);
  assert.match(await run ?? '', /Message Content intent is not enabled/);
  assert.equal(gw.sockets.length, 1, 'no reconnect after a fatal close');

  const fresh = options(new FakeGateway(), { gatewayBot: async () => { throw new DiscordHttpError(401, 'Discord HTTP 401'); } });
  const rejected = await runGateway(fresh.o, new AbortController().signal);
  assert.equal(rejected, 'Discord rejected the bot token');
});

test('identify waits when Discord says few session starts remain, so the token is never reset', async () => {
  const gw = new FakeGateway();
  const waits: number[] = [];
  const ac = new AbortController();
  const { o, states } = options(gw, {
    gatewayBot: async () => ({ url: 'wss://gateway.test', remaining: 3, resetAfterMs: 60_000 }),
    wait: async ms => { waits.push(ms); ac.abort(); throw new Error('aborted'); },
  });
  assert.equal(await runGateway(o, ac.signal), null);
  assert.deepEqual(waits, [60_000]);
  assert.equal(gw.sockets.length, 0);
  assert.ok(states.includes('waiting'));
});

test('the gateway lookup shares the bot\'s rate limit with its sends, never sleeps, and waits out a limit it is given', async () => {
  const limiter = freshLimiter();
  const calls: string[] = [];
  const responses = [
    new Response(JSON.stringify({ message: 'slow down', retry_after: 7, global: true }), { status: 429 }),
  ];
  const fetch = (async (url: string, init: RequestInit) => {
    calls.push(`${init.method} ${url} ${(init.headers as Record<string, string>).Authorization}`);
    return responses.shift() ?? Response.json({ url: 'wss://gateway.test', session_start_limit: { total: 1000, remaining: 990, reset_after: 5, max_concurrency: 1 } });
  }) as typeof globalThis.fetch;
  const rest = createRest({ token: TOKEN, limiter, fetch });
  const signal = new AbortController().signal;
  await assert.rejects(rest.gatewayBot(signal), (e: unknown) => e instanceof DiscordHttpError && e.status === 429 && e.retryMs === 7000);
  assert.deepEqual(calls, [`GET https://discord.com/api/v10/gateway/bot Bot ${TOKEN}`]);
  // The limit is global to the bot: its sends are held too, and the lookup makes no request until it is over.
  const bot = botTransport({ token: TOKEN, capabilities: BOT_CAPABILITIES, limiter, fetch });
  assert.ok(bot.blockedMs!() > 6000);
  await assert.rejects(rest.gatewayBot(signal), (e: unknown) => e instanceof DiscordHttpError && e.retryMs! > 6000);
  assert.equal(calls.length, 1, 'held: no second request');

  // The gateway waits as long as Discord asked, not its own shorter backoff.
  const waits: number[] = [];
  const ac = new AbortController();
  const { o } = options(new FakeGateway(), {
    gatewayBot: s => rest.gatewayBot(s),
    wait: async ms => { waits.push(ms); ac.abort(); throw new Error('aborted'); },
  });
  assert.equal(await runGateway(o, ac.signal), null);
  assert.ok(waits[0]! > 6000 && waits[0]! <= 7000);

  const other = createRest({ token: TOKEN, limiter: freshLimiter(), fetch });
  assert.deepEqual(await other.gatewayBot(signal), { url: 'wss://gateway.test', remaining: 990, resetAfterMs: 5 });
});

for (const global of [false, true]) {
  test(`a public ${global ? 'global' : 'route'} 429 holds enrollment across bot changes until retry-after`, async t => {
    let now = Date.now();
    t.mock.method(Date, 'now', () => now);
    let calls = 0;
    const options = { limiter: freshLimiter(), fetch: async () => {
      if (++calls === 1) return Response.json({ global, retry_after: 60 }, { status: 429 });
      return Response.json({}, { headers: { date: new Date(now).toUTCString(), 'cf-cache-status': 'MISS' } });
    } };
    const signal = new AbortController().signal;
    assert.equal(await createRest({ ...options, token: TOKEN }).enrollmentTime(signal), null);
    const next = createRest({ ...options, token: 'replacement' });
    now += 59_999;
    assert.equal(await next.enrollmentTime(signal), null);
    assert.equal(calls, 1);
    now++;
    assert.equal(await next.enrollmentTime(signal), Math.floor(now / 1000) * 1000);
    assert.equal(calls, 2);
  });
}

test('a runtime error that quotes the token never reaches a status reason or an error message', async () => {
  const leaky = new TypeError(`Headers.append: "Bot ${TOKEN}\nX" is an invalid header value.`);
  const reasons: string[] = [];
  const ac = new AbortController();
  const { o } = options(new FakeGateway(), {
    gatewayBot: async () => { throw leaky; },
    onState: s => { if (s.kind === 'waiting') { reasons.push(s.reason); ac.abort(); } },
  });
  await runGateway(o, ac.signal);
  assert.deepEqual(reasons, ['Could not reach Discord: TypeError']);

  const signal = new AbortController().signal;
  const rest = createRest({ token: TOKEN, limiter: freshLimiter(), fetch: (async () => { throw leaky; }) as typeof fetch });
  await assert.rejects(rest.gatewayBot(signal), /^DiscordHttpError: Discord connection failed or timed out$/);
  const refused = createRest({ token: TOKEN, limiter: freshLimiter(), fetch: (async () => Response.json({ code: 50001, message: `Missing Access: Bot ${TOKEN}` }, { status: 403 })) as typeof fetch });
  await assert.rejects(refused.gatewayBot(signal), /^DiscordHttpError: Discord HTTP 403 \(code 50001\)$/);
  const unauthorized = createRest({ token: TOKEN, limiter: freshLimiter(), fetch: (async () => Response.json({ code: 0, message: '401: Unauthorized' }, { status: 401 })) as typeof fetch });
  const { o: fresh } = options(new FakeGateway(), { gatewayBot: s => unauthorized.gatewayBot(s) });
  assert.equal(await runGateway(fresh, signal), 'Discord rejected the bot token');
});

test('the resume cursor moves only after the event was stored; a failed store resumes and replays it', async () => {
  const gw = new FakeGateway();
  let fail = false;
  const seen: string[] = [];
  const { o, states, session } = options(gw, {
    onDispatch: (type, data) => {
      if (type !== 'MESSAGE_CREATE') return;
      if (fail) { fail = false; throw new Error('disk full'); }
      seen.push((data as { id: string }).id);
    },
  });
  const ac = new AbortController();
  const run = runGateway(o, ac.signal);
  await gw.until(() => states.includes('ready'));
  gw.message({ id: '10', content: 'a' });
  assert.equal(session()?.seq, 2);
  fail = true;
  gw.message({ id: '11', content: 'b' });
  await gw.until(() => gw.sent(6).length === 1);
  assert.deepEqual(gw.sent(6)[0]!.d, { token: 'bot-token-1', session_id: 'sess-1', seq: 2 }, 'the cursor stayed before the unstored event');
  await gw.until(() => seen.includes('11'));
  ac.abort();
  await run;
});

test('Identify is spaced 5 seconds apart across reconnects and restarts, and the daily budget still applies', async () => {
  let clock = 1_000_000;
  const marks: number[] = [];
  const identified = { last: () => marks.at(-1) ?? null, mark: (at: number) => { marks.push(at); } };
  const gw = new FakeGateway();
  const { o, states, waits } = options(gw, { now: () => clock, identified });
  const ac = new AbortController();
  const run = runGateway(o, ac.signal);
  await gw.until(() => states.includes('ready'));
  assert.equal(waits.length, 0, 'the first Identify does not wait');
  // A non-resumable invalid session right after Identify: the next Identify waits out the rest of 5 seconds.
  clock += 800;
  gw.current.push({ op: 9, d: false });
  await gw.until(() => gw.sent(2).length === 2);
  assert.ok(waits.includes(IDENTIFY_INTERVAL_MS - 800), `waited ${waits.join(', ')}`);
  ac.abort();
  await run;

  // A restart a second later, with the same durable record, waits too; one after 5 seconds does not.
  const restart = async (advance: number) => {
    clock += advance;
    const gw2 = new FakeGateway();
    const r = options(gw2, { now: () => clock, identified });
    const ac2 = new AbortController();
    const running = runGateway(r.o, ac2.signal);
    await gw2.until(() => r.states.includes('ready'));
    ac2.abort();
    await running;
    return r.waits;
  };
  assert.deepEqual(await restart(1000), [IDENTIFY_INTERVAL_MS - 1000]);
  assert.deepEqual(await restart(IDENTIFY_INTERVAL_MS), []);
  assert.equal(marks.length, 4);
});

test('duplicate replay and ACKs without RESUMED exhaust four dials at the committed cursor', async () => {
  const gw = new FakeGateway();
  const received = gw.received.bind(gw);
  gw.received = (s, p) => {
    if (p.op !== 6) return received(s, p);
    s.push({ op: 0, t: 'EVENT', s: 18 });
    s.push({ op: 11 });
    s.push({ op: 9, d: true });
  };
  const { o } = options(gw);
  const ac = new AbortController();
  const run = runGateway(o, ac.signal);
  try {
    await gw.until(() => gw.sent(2).length === 1);
    gw.current.push({ op: 0, t: 'EVENT', s: 19 });
    gw.current.push({ op: 7 });
    await gw.until(() => gw.sent(2).length === 2);
    assert.deepEqual(gw.sent(6).map(p => (p.d as {seq: number}).seq), [19,19,19,19]);
  } finally { ac.abort(); await run; }
});

test('dispatch traffic keeps a quiet heartbeat alive and a dropped socket revokes ready immediately', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
  const gw = new FakeGateway();
  gw.heartbeatMs = 30;
  gw.ack = false;
  let mono = 0;
  const { o, states } = options(gw, { mono: () => mono });
  const ac = new AbortController();
  const run = runGateway(o, ac.signal);
  try {
    await new Promise<void>(resolve => setImmediate(resolve));
    for (let i = 0; i < 9; i++) {
      mono += 10;
      t.mock.timers.tick(10);
      gw.dispatch('EVENT', {});
    }
    assert.ok(gw.sent(1).length >= 2);
    assert.equal(gw.sockets[0]!.closedWith, null);
    gw.current.serverClose(1006);
    assert.notEqual(states.at(-1), 'ready');
  } finally { ac.abort(); await run; }
});

test('an unexpected READY after an empty RESUMED discards the session', async () => {
  const gw = new FakeGateway();
  const { o } = options(gw);
  const ac = new AbortController();
  const run = runGateway(o, ac.signal);
  try {
    await gw.until(() => gw.sent(2).length === 1);
    gw.current.push({ op: 7 });
    await gw.until(() => gw.sent(6).length === 1);
    gw.current.push({ op: 0, t: 'READY', s: 20, d: gw.log[0]!.d });
    await gw.until(() => gw.sent(2).length === 2);
  } finally { ac.abort(); await run; }
});

test('three advancing replay stalls keep progress, the fourth resume admits the missing dispatch', async () => {
  const gw = new FakeGateway();
  const cursors: number[] = [], handled: number[] = [];
  const received = gw.received.bind(gw);
  gw.received = (s,p) => {
    if (p.op !== 6) return received(s,p);
    const seq = (p.d as {seq: number}).seq;
    cursors.push(seq);
    if (cursors.length === 4) s.push({ op: 0, t: 'RESUMED', d: {}, s: null });
    const end = cursors.length === 4 ? 14 : seq + 4;
    for (let n = seq + 1; n <= end; n++) s.push({ op: 0, t: 'MESSAGE_CREATE', s: n, d: n });
    s.push({ op: 11 });
  };
  const { o } = options(gw, { handshakeMs: 20, onDispatch: (type,d) => { if (type === 'MESSAGE_CREATE') handled.push(Number(d)); } });
  const ac = new AbortController();
  const run = runGateway(o, ac.signal);
  try {
    await gw.until(() => gw.sent(2).length === 1);
    gw.current.push({ op: 7 });
    await gw.until(() => handled.includes(14));
    assert.deepEqual(cursors, [1,5,9,13]);
    assert.equal(handled.filter(n => n === 14).length, 1);
  } finally { ac.abort(); await run; }
});

test('the ten-minute episode includes backoff and silent dials', async () => {
  const gw = new FakeGateway();
  let mono = 0;
  const { o } = options(gw, { mono: () => mono, helloMs: 10,
    wait: async () => { mono += 300_000; if (mono >= 600_000) gw.hello = true; } });
  const ac = new AbortController();
  const run = runGateway(o, ac.signal);
  try {
    await gw.until(() => gw.sent(2).length === 1);
    gw.hello = false;
    gw.current.serverClose(1006);
    await gw.until(() => gw.sent(2).length === 2);
    assert.equal(gw.sockets.length, 3);
  } finally { ac.abort(); await run; }
});

test('proof expires on read at 120 seconds, even before the timer runs', async () => {
  const gw = new FakeGateway();
  gw.heartbeatMs = 90_000;
  let mono = 0;
  let alive = () => false;
  const { o } = options(gw, { mono: () => mono, onState: state => {
    if (state.kind === 'ready') alive = state.alive;
  } });
  const stop = new AbortController();
  const run = runGateway(o, stop.signal);
  try {
    await gw.until(() => alive());
    mono = 119_999;
    assert.ok(alive());
    gw.current.push({ op: 1 });
    gw.ack = false;
    mono += 119_999;
    assert.ok(alive(), 'an ACK for a requested heartbeat refreshes proof');
    mono++;
    assert.equal(alive(), false);
    gw.current.push({ op: 11 });
    assert.equal(alive(), false, 'a late callback cannot revive the expired socket');
  } finally { stop.abort(); await run; }
});

test('empty RESUMED followed immediately by disconnect cannot refill the four-dial budget', async () => {
  const gw = new FakeGateway();
  const received = gw.received.bind(gw);
  gw.received = (socket,p) => {
    if (p.op !== 6) return received(socket,p);
    socket.push({ op: 0, t: 'RESUMED', s: null });
    socket.push({ op: 0, t: 'RESUMED', s: 1 });
    socket.serverClose(1006);
  };
  const { o } = options(gw);
  const stop = new AbortController();
  const run = runGateway(o, stop.signal);
  try {
    await gw.until(() => gw.sent(2).length === 1);
    gw.current.push({ op: 7 });
    await gw.until(() => gw.sent(2).length === 2);
    assert.equal(gw.sent(6).length, 4);
  } finally { stop.abort(); await run; }
});

test('ACKs and old sequences cannot extend the 30-second replay idle deadline', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
  const gw = new FakeGateway();
  const received = gw.received.bind(gw);
  gw.received = (s, p) => { if (p.op !== 6) received(s, p); };
  let mono = 0;
  const { o } = options(gw, { mono: () => mono, wait: async () => {} });
  const stop = new AbortController();
  const run = runGateway(o, stop.signal);
  const flush = () => new Promise<void>(resolve => setImmediate(resolve));
  try {
    await flush();
    gw.current.push({ op: 0, t: 'EVENT', s: 19 });
    gw.current.push({ op: 7 });
    await flush();
    for (let attempt = 0; attempt < 4; attempt++) {
      mono += 25_000;
      t.mock.timers.tick(25_000);
      gw.current.push({ op: 11 });
      gw.current.push({ op: 0, t: 'EVENT', s: attempt % 2 ? 18 : 19 });
      mono += 5000;
      t.mock.timers.tick(5000);
      await flush();
    }
    assert.deepEqual(gw.sent(6).map(p => (p.d as { seq: number }).seq), [19, 19, 19, 19]);
    assert.equal(gw.sent(2).length, 2);
  } finally { stop.abort(); await run; }
});

test('authenticated background reads leave five local slots for live traffic without quota headers', async t => {
  const db = new Database(':memory:');
  t.after(() => db.close());
  migrateLocal(db);
  const limiter = createLimiter(db);
  const fetch = async () => Response.json({ id: '123', type: 0 });
  const options = { token: TOKEN, limiter, fetch };
  const signal = new AbortController().signal;
  let now = 10;
  t.mock.method(performance, 'now', () => now);
  // Include a foreground call in the same sliding window.
  assert.ok((await botChannel(options, '123', signal)).ok);
  for (let i = 1; i < 45; i++) assert.ok((await botChannel(options, '123', signal, 'background')).ok);
  const reloaded = { ...options, limiter: createLimiter(db) };
  const held = await botChannel(reloaded, '123', signal, 'background');
  assert.ok(!held.ok && held.held);
  for (let i = 0; i < 5; i++) assert.ok((await botChannel(options, '123', signal)).ok);
  now += 1000;
  assert.ok((await botChannel(options, '123', signal, 'background')).ok);
});

test('a live lookup holds the bot background paths while the enrollment clock stays public', async () => {
  const limiter = freshLimiter();
  const calls: string[] = [];
  const options = { token: TOKEN, limiter, fetch: async (url: RequestInfo | URL, init?: RequestInit) => {
    calls.push(new URL(String(url)).pathname);
    assert.equal(new Headers(init?.headers).has('Authorization'), false);
    return Response.json({}, { headers: { date: new Date().toUTCString(), 'cf-cache-status': 'MISS' } });
  } };
  const release = limiter.live(botScope(TOKEN));
  const signal = new AbortController().signal;
  try {
    assert.equal((await botChannel(options, '123', signal, 'background')).ok, false);
    assert.equal((await botHistory(options, '123', null, signal)).ok, false);
    assert.equal((await botRoles(options, '123', [], signal)).ok, false);
    assert.equal((await botCreateRole(options, '123', 'chore', signal)).ok, false);
    await archiveQuietThread(options, { id: '123', parentId: '456', inScope: () => true, atRest: async () => true }, signal, new Map());
    assert.ok(botTransport({ ...options, capabilities: BOT_CAPABILITIES }).blockedMs!() > 0);
    const rest = createRest(options);
    await assert.rejects(rest.gatewayBot(signal), DiscordHttpError);
    assert.ok(await rest.enrollmentTime(signal));
    assert.deepEqual(calls, ['/api/v10/gateway']);
  } finally { release(); }
});
