import { test } from 'node:test';
import assert from 'node:assert/strict';
import { INTENTS } from '../src/bot/discord.ts';
import { setTimeout as sleep } from 'node:timers/promises';
import { IDENTIFY_INTERVAL_MS, runGateway, type GatewayOptions, type Session } from '../src/bot/gateway.ts';
import { createRest, discordTime, DiscordHttpError } from '../src/bot/rest.ts';
import { BOT_CAPABILITIES } from '../src/bot/seam.ts';
import { botTransport } from '../src/discord/webhook.ts';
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

  gw.heartbeatMs = 10;
  gw.current.push({ op: 7 });
  await gw.until(() => gw.sent(6).length === 1 && gw.current.sent.some(p => p.op === 1));
  assert.equal(gw.sockets[1]!.url, 'wss://resume.test/?v=10&encoding=json');
  assert.deepEqual(gw.sent(6)[0]!.d, { token: 'bot-token-1', session_id: 'sess-1', seq: 3 });

  gw.current.serverClose(1006);
  await gw.until(() => gw.sent(6).length === 2);

  // The next connection beats every 10 ms and Discord stops acknowledging: a zombie, so it resumes again.
  gw.ack = false;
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

test('a clock probe requires an origin response with no Age and uses a new URL each time', async t => {
  const now = 1_800_000_000_321;
  t.mock.method(Date, 'now', () => now);
  const date = new Date(now).toUTCString();
  const urls: string[] = [];
  const probe = (headers: Record<string, string>) => discordTime(async url => {
    urls.push(String(url));
    return new Response(null, { headers: { date, ...headers } });
  }, new AbortController().signal);
  for (const status of ['MISS', 'DYNAMIC', 'BYPASS', 'EXPIRED']) {
    assert.equal(await probe({ 'cf-cache-status': status }), Date.parse(date) + 1000);
  }
  for (const status of ['', 'HIT', 'STALE', 'UPDATING', 'REVALIDATED']) {
    assert.equal(await probe({ 'cf-cache-status': status }), null);
  }
  for (const age of ['24300', '0', 'invalid']) {
    assert.equal(await probe({ 'cf-cache-status': 'MISS', age }), null);
  }
  assert.equal(new Set(urls).size, urls.length);
});

test('a skewed Discord Date leaves the start window unanchored', async () => {
  for (const offset of [86_400_000, -86_400_000]) {
    const date = new Date(Date.now() + offset).toUTCString();
    assert.equal(await discordTime(async () => new Response(null, { headers: { date, 'cf-cache-status': 'MISS' } }), new AbortController().signal), null);
  }
});

test('a missed heartbeat ACK clears ready during the reconnect wait', async () => {
  const gw = new FakeGateway();
  gw.heartbeatMs = 10;
  gw.ack = false;
  const ac = new AbortController();
  const { o, states } = options(gw, {
    wait: async () => { ac.abort(); },
  });
  await runGateway(o, ac.signal);
  assert.equal(states.at(-1), 'waiting');
});

test('a reload that gets heartbeat ACKs but no RESUMED retries and receives the missed mention', async () => {
  const gw = new FakeGateway();
  gw.heartbeatMs = 10;
  const seen: string[] = [];
  const { o, states } = options(gw, {
    helloMs: 50,
    onDispatch: (type, data) => { if (type === 'MESSAGE_CREATE') seen.push((data as { id: string }).id); },
  });
  const first = new AbortController();
  const original = runGateway(o, first.signal);
  await gw.until(() => states.includes('ready'));
  first.abort();
  await original;
  const received = gw.received.bind(gw);
  gw.received = (socket, packet) => {
    if (packet.op === 6 && gw.sockets.length === 2) return;
    received(socket, packet);
  };
  const ac = new AbortController();
  const reload = runGateway(o, ac.signal);
  try {
    await gw.until(() => gw.sent(6).length === 1 && gw.current.sent.some(p => p.op === 1));
    gw.message({ id: '42', content: 'Please check #chore' });
    await gw.until(() => seen.length > 0);
    assert.deepEqual(seen, ['42']);
    assert.equal(gw.sent(2).length, 1);
    assert.equal(gw.sent(6).length, 2);
    assert.equal(states.at(-1), 'ready');
  } finally { ac.abort(); await reload; }
});

for (const replay of ['duplicate', 'regressing', 'advancing'] as const) {
  test(`a gateway with ${replay} replay without RESUMED times out and reconnects from the committed cursor`, async t => {
    t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
    const gw = new FakeGateway();
    gw.hello = false;
    const received = gw.received.bind(gw);
    gw.received = (socket, p) => { if (p.op !== 6) received(socket, p); };
    const { o } = options(gw, { helloMs: 50, resumeMs: 125, wait: async () => {} });
    o.session.save({ sessionId: 'saved', resumeUrl: 'wss://resume.test', seq: 19, user: { id: '999', username: 'bot' } });
    const ac = new AbortController();
    const run = runGateway(o, ac.signal);
    try {
      const socket = gw.current;
      const hello = { op: 10, d: { heartbeat_interval: 10 } };
      socket.push(hello);
      const count = replay === 'advancing' ? 3 : 1;
      for (let i = 1; i <= count; i++) {
        t.mock.timers.tick(40);
        assert.equal(socket.closedWith, null);
        const s = replay === 'advancing' ? 19 + i : replay === 'regressing' ? 18 : 19;
        socket.push({ op: 0, t: 'EVENT', s });
      }
      t.mock.timers.tick(replay === 'advancing' ? 5 : 10);
      assert.equal(socket.closedWith, 4000);
      await new Promise<void>(resolve => setImmediate(resolve));
      gw.current.push(hello);
      assert.equal(gw.sent(6).length, 2);
      assert.deepEqual(gw.sent(6)[1]!.d, { token: o.token, session_id: 'saved', seq: replay === 'advancing' ? 22 : 19 });
    } finally { ac.abort(); await run; }
  });
}

test('a replay cursor write failure reconnects from the previous durable sequence', async () => {
  const gw = new FakeGateway();
  gw.hello = false;
  const { o } = options(gw);
  o.session.save({ sessionId: 'saved', resumeUrl: 'wss://resume.test', seq: 19, user: { id: '999', username: 'bot' } });
  o.session.saveSeq = () => { throw new Error('cursor write failed'); };
  const ac = new AbortController();
  const run = runGateway(o, ac.signal);
  try {
    const first = gw.current;
    const received = gw.received.bind(gw);
    gw.received = (socket, packet) => { if (packet.op !== 6) received(socket, packet); };
    first.push({ op: 10, d: { heartbeat_interval: 60_000 } });
    first.push({ op: 0, t: 'MESSAGE_CREATE', s: 20, d: {} });
    assert.equal(first.closedWith, 4000);
    await gw.until(() => gw.current !== first);
    gw.current.push({ op: 10, d: { heartbeat_interval: 60_000 } });
    assert.deepEqual(gw.sent(6)[1]!.d, { token: o.token, session_id: 'saved', seq: 19 });
  } finally { ac.abort(); await run; }
});

test('a committed advance resets the stall count, then three consecutive stalled resumes identify', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
  const gw = new FakeGateway();
  const received = gw.received.bind(gw);
  gw.received = (socket, packet) => { if (packet.op !== 6) received(socket, packet); };
  const { o } = options(gw, { wait: async () => {} });
  o.session.save({ sessionId: 'saved', resumeUrl: 'wss://resume.test', seq: 1, user: { id: '999', username: 'bot' } });
  const ac = new AbortController();
  const run = runGateway(o, ac.signal);
  try {
    for (let attempt = 1; attempt <= 6; attempt++) {
      await new Promise<void>(resolve => setImmediate(resolve));
      assert.equal(gw.sent(6).length, attempt);
      if (attempt === 3) {
        gw.current.push({ op: 0, t: 'RESUMED', s: 1, d: {} });
        gw.current.push({ op: 0, t: 'EVENT', s: 2 });
        gw.current.serverClose(1006);
      } else if (attempt > 3) {
        gw.current.push({ op: 0, t: 'RESUMED', s: 2, d: {} });
        gw.current.serverClose(1006);
      } else {
        t.mock.timers.tick(30_000);
      }
    }
    await new Promise<void>(resolve => setImmediate(resolve));
    assert.equal(gw.sent(2).length, 1);
    assert.deepEqual(gw.sent(6).map(p => (p.d as { seq: number }).seq), [1, 1, 1, 2, 2, 2]);
  } finally { ac.abort(); await run; }
});

test('a completed empty resume breaks a streak of unfinished handshakes', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
  const gw = new FakeGateway();
  const received = gw.received.bind(gw);
  gw.received = (socket, p) => { if (p.op !== 6) received(socket, p); };
  const { o } = options(gw, { wait: async () => {} });
  o.session.save({ sessionId: 'saved', resumeUrl: 'wss://resume.test', seq: 19, user: { id: '999', username: 'bot' } });
  const ac = new AbortController();
  const run = runGateway(o, ac.signal);
  try {
    for (let attempt = 1; attempt <= 6; attempt++) {
      await new Promise<void>(resolve => setImmediate(resolve));
      assert.equal(gw.sent(6).length, attempt);
      if (attempt === 3) {
        gw.current.push({ op: 0, t: 'RESUMED', s: null, d: {} });
        gw.current.push({ op: 7 });
      } else {
        t.mock.timers.tick(30_000);
      }
    }
    await new Promise<void>(resolve => setImmediate(resolve));
    assert.equal(gw.sent(2).length, 1, 'the three unfinished handshakes after RESUMED exhaust the limit');
  } finally { ac.abort(); await run; }
});

test('repeated immediate closes after advancing RESUMED frames still identify fresh', async () => {
  const gw = new FakeGateway();
  const received = gw.received.bind(gw);
  gw.received = (socket, p) => {
    if (p.op !== 6) { received(socket, p); return; }
    socket.push({ op: 0, t: 'RESUMED', s: 19 + gw.sent(6).length, d: {} });
    socket.push({ op: 11 }); // Unsolicited: no post-resume heartbeat was sent.
    socket.serverClose(1006);
  };
  const { o } = options(gw);
  o.session.save({ sessionId: 'saved', resumeUrl: 'wss://resume.test', seq: 19, user: { id: '999', username: 'bot' } });
  const ac = new AbortController();
  const run = runGateway(o, ac.signal);
  try {
    await gw.until(() => gw.sent(2).length === 1 || gw.sent(6).length > 3);
    assert.equal(gw.sent(2).length, 1);
    assert.deepEqual(gw.sent(6).map(p => (p.d as { seq: number }).seq), [19, 20, 21]);
  } finally { ac.abort(); await run; }
});
