import { test } from 'node:test';
import assert from 'node:assert/strict';
import { INTENTS } from '../src/bot/discord.ts';
import { setTimeout as sleep } from 'node:timers/promises';
import { IDENTIFY_INTERVAL_MS, runGateway, type GatewayOptions, type Session } from '../src/bot/gateway.ts';
import { createRest, DiscordHttpError } from '../src/bot/rest.ts';
import { FakeGateway } from './fakes/discord.ts';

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

  const fresh = options(new FakeGateway(), { gatewayBot: async () => { throw new DiscordHttpError(401, 0, 'Unauthorized'); } });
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

test('REST waits out a 429 and an empty bucket, and a second thread on a message reuses the first', async () => {
  let now = 0;
  const waited: number[] = [];
  const calls: string[] = [];
  const responses = [
    new Response(JSON.stringify({ message: 'slow down', retry_after: 1.5, global: false }), { status: 429 }),
    new Response(JSON.stringify({ id: 'm1' }), { status: 200, headers: { 'x-ratelimit-remaining': '0', 'x-ratelimit-reset-after': '2' } }),
    new Response(JSON.stringify({ id: 'm2' }), { status: 200 }),
    new Response(JSON.stringify({ code: 160004, message: 'A thread has already been created for this message' }), { status: 400 }),
  ];
  const rest = createRest({
    token: 't', userAgent: 'DiscordBot (https://getbb.app, 0.2.0)', now: () => now,
    wait: async ms => { waited.push(ms); now += ms; },
    fetch: (async (url: string, init: RequestInit) => { calls.push(`${init.method} ${url}`); return responses.shift()!; }) as typeof fetch,
  });
  assert.deepEqual(await rest.createMessage('123', { content: 'hi', allowed_mentions: { parse: [] } }), { id: 'm1' });
  assert.deepEqual(waited, [1500]);
  assert.deepEqual(await rest.createMessage('123', { content: 'again', allowed_mentions: { parse: [] } }), { id: 'm2' });
  assert.deepEqual(waited, [1500, 2000], 'the empty bucket is waited out before the next call');
  assert.deepEqual(await rest.startThread('123', '456', 'title'), { id: '456' });
  assert.equal(calls[0], 'POST https://discord.com/api/v10/channels/123/messages');
  assert.equal(calls[3], 'POST https://discord.com/api/v10/channels/123/messages/456/threads');
});

test('a runtime error that quotes the token never reaches a status reason or an error message', async () => {
  const leaky = new TypeError('Headers.append: "Bot secret-token-value\nX" is an invalid header value.');
  const reasons: string[] = [];
  const ac = new AbortController();
  const { o } = options(new FakeGateway(), {
    gatewayBot: async () => { throw leaky; },
    onState: s => { if (s.kind === 'waiting') { reasons.push(s.reason); ac.abort(); } },
  });
  await runGateway(o, ac.signal);
  assert.deepEqual(reasons, ['Could not reach Discord: TypeError']);

  const rest = createRest({ token: 't', userAgent: 'DiscordBot (https://getbb.app, 0.2.0)', fetch: (async () => { throw leaky; }) as typeof fetch });
  await assert.rejects(rest.createMessage('123', { content: 'x', allowed_mentions: { parse: [] } }), (e: unknown) => {
    assert.ok(e instanceof DiscordHttpError);
    assert.equal(e.message, 'Could not reach Discord on POST messages:123');
    assert.equal(e.ambiguous, true, 'a POST that failed in flight may have landed');
    return true;
  });
  const refused = createRest({ token: 't', userAgent: 'x', fetch: (async () => new Response(JSON.stringify({ code: 50001, message: 'Missing Access: Bot secret-token-value' }), { status: 403 })) as typeof fetch });
  await assert.rejects(refused.createMessage('123', { content: 'x', allowed_mentions: { parse: [] } }), /^DiscordHttpError: Discord 403 on POST messages:123 \(code 50001\)$/);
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
