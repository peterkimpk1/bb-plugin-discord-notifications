/**
 * At-most-once sends: every outbound row moves pending → sending → sent | unknown | failed, an
 * unknown outcome is never repeated, and one limiter holds every sender of one bot.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createFakePluginHost } from '@get-bb/plugin-sdk/testing';
import { openDatabase } from '../src/db.ts';
import { createDiscordDelivery } from '../src/discord/delivery.ts';
import { webhookCapabilities } from '../src/discord/format.ts';
import { createLimiter, GLOBAL_BUCKET } from '../src/discord/limiter.ts';
import { LIMITS } from '../src/discord/limits.ts';
import type { DeliveryCapabilities, DiscordPayload, DiscordTransport, TransportResult } from '../src/discord/types.ts';
import { botChannel, botScope, botTransport, webhookTransport } from '../src/discord/webhook.ts';
import { runSample } from '../src/discord/cli.ts';
import { createOutbox } from '../src/outbox.ts';
import { createSealer, open } from '../src/egress.ts';
import { seal } from './fakes/seal.ts';

const TOKEN = 'MTIzNDU2Nzg5MDEyMzQ1Njc4.GfAKE1.bot-token-value-for-tests-only-0123';
const webhook = 'https://discord.com/api/webhooks/123456789012345678/fake-token';
const BOT: DeliveryCapabilities = { runRoot: 'channel-message', threadFromMessage: true, reactions: false, maxFileBytes: LIMITS.fileBytes };
const mentions = (): { parse: []; users: string[] } => ({ parse: [], users: [] });

async function setup() {
  const { bb, harness } = createFakePluginHost({ pluginId: 'discord-notifications' });
  const db = openDatabase(bb);
  const calls: { method: string; path: string; body: Record<string, unknown> }[] = [];
  /** The next answers, first in first out; a function may throw to model a lost connection. */
  const script: (() => Response)[] = [];
  const fetch = (async (url: string | URL, init?: RequestInit) => {
    calls.push({ method: init?.method ?? 'GET', path: new URL(String(url)).pathname.replace('/api/v10', ''), body: typeof init?.body === 'string' ? JSON.parse(init.body) as Record<string, unknown> : {} });
    const next = script.shift();
    if (next) return next();
    const thread = /\/messages\/(\d+)\/threads$/.exec(String(url));
    return Response.json(thread ? { id: thread[1], type: 11 } : { id: String(8000 + calls.length), channel_id: '42' });
  }) as typeof globalThis.fetch;
  const limiter = createLimiter(db);
  const bot = botTransport({ token: TOKEN, capabilities: BOT, limiter, fetch });
  const outbox = createOutbox(bb, seal);
  let target: DiscordTransport | { refuse: string } | null = bot;
  const delivery = createDiscordDelivery(bb, outbox, { resolve: () => target, seal });
  const reply = (threadId: string, text: string, under = true): DiscordPayload => ({
    part: 0, write: { kind: 'thread', threadId, under: under ? { channelId: '500', name: 'Discord chore #factory 000001' } : null },
    body: { content: text, allowed_mentions: mentions() }, files: [], rootReaction: null,
  });
  const queue = (id: string, threadId: string, text = 'Dry run.', under = true) => delivery.postPayloads(id, `event:${id}`, 'bot', [reply(threadId, text, under)], new Map());
  const signal = new AbortController().signal;
  const drain = async (now = Date.now()) => {
    for (let i = 0; i < 20; i++) {
      const item = delivery.queue.next(now + i * 120_000);
      if (!item) return;
      await delivery.queue.deliver(item, bot, signal, () => now + i * 120_000);
    }
  };
  return {
    bb, db, calls, script, limiter, bot, outbox, delivery, queue, drain, signal,
    setTarget(t: typeof target) { target = t; },
    status: (id: string) => delivery.queue.status(id).map(r => r.status),
    dispose: () => harness.lifecycle.dispose(),
  };
}

test('a reply under a message starts the thread, then posts in it; an existing thread is not an error', async () => {
  const t = await setup();
  try {
    t.queue('bot:1001', '1001');
    await t.drain();
    assert.deepEqual(t.calls.map(c => c.path), ['/channels/500/messages/1001/threads', '/channels/1001/messages']);
    assert.deepEqual(t.calls[1]!.body.allowed_mentions, { parse: [], users: [] });
    assert.deepEqual(t.status('bot:1001'), ['sent']);
    // Discord says the thread already exists (code 160004): the bot posts into it.
    t.script.push(() => Response.json({ code: 160004, message: 'exists' }, { status: 400 }));
    t.queue('bot:1002', '1002');
    await t.drain();
    assert.deepEqual(t.calls.slice(2).map(c => c.path), ['/channels/500/messages/1002/threads', '/channels/1002/messages']);
    assert.deepEqual(t.status('bot:1002'), ['sent']);
    // The same event id queues nothing more, so a message handled twice still gets one reply.
    assert.equal(t.queue('bot:1001', '1001'), false);
  } finally { await t.dispose(); }
});

test('successful channel reads with one route slot left allow both queued follow-ups in order', async ctx => {
  const t = await setup();
  let now = Date.now();
  ctx.mock.method(Date, 'now', () => now);
  try {
    t.queue('first', '7001', 'first follow-up', false);
    t.queue('second', '7001', 'second follow-up', false);
    for (const [id, channel] of [['first', '123456789012345675'], ['second', '123456789012345676']] as const) {
      now += 700;
      const fetch = async () => Response.json({ id: channel, type: 0 }, { headers: {
        'x-ratelimit-remaining': '1', 'x-ratelimit-reset-after': '2',
      } });
      assert.ok((await botChannel({ token: TOKEN, limiter: t.limiter, fetch }, channel, t.signal)).ok);
      await t.delivery.deliverNext(t.signal);
      assert.deepEqual(t.status(id), ['sent']);
    }
    assert.deepEqual(t.calls.map(c => [c.path, c.body.content]), [
      ['/channels/7001/messages', 'first follow-up'], ['/channels/7001/messages', 'second follow-up'],
    ]);
  } finally { await t.dispose(); }
});

test('an unknown outcome is never repeated: a 5xx, a lost answer or a crash mid-send posts at most once', async () => {
  const t = await setup();
  try {
    // 1. The thread start is safe to repeat, so a 502 on it retries; then the message's own 502 is unknown.
    t.script.push(() => new Response('bad gateway', { status: 502 }));
    t.queue('bot:2001', '2001');
    await t.drain();
    assert.deepEqual(t.calls.map(c => c.path), ['/channels/500/messages/2001/threads', '/channels/500/messages/2001/threads', '/channels/2001/messages']);
    assert.deepEqual(t.status('bot:2001'), ['sent']);

    t.script.push(() => Response.json({ id: '2002', type: 11 }), () => new Response('bad gateway', { status: 502 }));
    t.queue('bot:2002', '2002');
    await t.drain();
    assert.equal(t.calls.filter(c => c.path === '/channels/2002/messages').length, 1, 'the message was posted once and never again');
    assert.deepEqual(t.delivery.queue.status('bot:2002'), [{ id: 'bot:2002#000', status: 'unknown', error: 'Discord HTTP 502' }]);

    // 2. The connection drops after the request left.
    t.script.push(() => Response.json({ id: '2003', type: 11 }), () => { throw new TypeError('fetch failed'); });
    t.queue('bot:2003', '2003');
    await t.drain();
    assert.equal(t.calls.filter(c => c.path === '/channels/2003/messages').length, 1);
    assert.deepEqual(t.status('bot:2003'), ['unknown']);

    // 3. A crash between "taken" and "settled": after the restart the row is unknown, not sent again.
    t.queue('bot:2004', '2004');
    assert.equal(t.outbox.claim('bot:2004#000'), true);
    const before = t.calls.length;
    assert.equal(createDiscordDelivery(t.bb, createOutbox(t.bb, seal), { resolve: () => t.bot, seal }).queue.recover(), 1);
    await t.drain();
    assert.equal(t.calls.length, before, 'nothing was sent after the restart');
    assert.deepEqual(t.status('bot:2004'), ['unknown']);
    assert.match(t.delivery.queue.status('bot:2004')[0]!.error!, /may have received it, so it is not sent again/);

    // A definite answer is not unknown: a 403 fails, and a 429 goes back to pending.
    t.script.push(() => Response.json({ id: '2005', type: 11 }), () => Response.json({ code: 50013 }, { status: 403 }));
    t.queue('bot:2005', '2005');
    await t.drain();
    assert.deepEqual(t.delivery.queue.status('bot:2005'), [{ id: 'bot:2005#000', status: 'failed', error: 'Discord HTTP 403 (code 50013)' }]);
    assert.deepEqual(t.outbox.stats().map(s => [s.status, s.count]).sort(), [['failed', 1], ['sent', 1], ['unknown', 3]]);
  } finally { await t.dispose(); }
});

test('a stop while a send is out settles the row as unknown, and the next load does not send it again', async () => {
  const t = await setup();
  try {
    const stop = new AbortController();
    t.script.push(() => Response.json({ id: '3001', type: 11 }), () => { stop.abort(); throw new DOMException('aborted', 'AbortError'); });
    t.queue('bot:3001', '3001');
    await t.delivery.deliverNext(stop.signal);
    assert.deepEqual(t.status('bot:3001'), ['unknown'], 'settled even though the signal had aborted');
    // A stop before the request leaves sends nothing and costs no attempt.
    t.queue('bot:3002', '3002');
    const before = t.calls.length;
    await t.delivery.deliverNext(stop.signal);
    assert.equal(t.calls.length, before);
    assert.deepEqual(t.status('bot:3002'), ['pending']);
  } finally { await t.dispose(); }
});

test('one limiter holds every route of one bot, survives a reload, and leaves webhooks to their own', async () => {
  const t = await setup();
  try {
    // A bot-global 429 on a message post (read 2, finding 20).
    t.script.push(() => Response.json({ id: '4001', type: 11 }), () => Response.json({ retry_after: 30, global: true }, { status: 429 }));
    t.queue('bot:4001', '4001');
    await t.delivery.deliverNext(t.signal);
    assert.deepEqual(t.status('bot:4001'), ['pending'], 'a 429 was not processed, so the reply waits');
    const before = t.calls.length;
    // A thread start in another channel is a different route; the global hold still stops it.
    const held = await t.bot.startThread!(seal.data({ channelId: '777', messageId: '4002', name: 'x' }), t.signal);
    assert.ok(!held.ok && held.held === true && held.retryMs! > 25_000);
    // The queue does not even pick the bot's rows while the bot is held.
    t.queue('bot:4003', '4003');
    assert.deepEqual(await t.delivery.deliverNext(t.signal), { sent: false, error: null, id: null });
    // A sender built after a reload, from the same database, is held too.
    const reloaded = botTransport({ token: TOKEN, capabilities: BOT, limiter: createLimiter(t.db), fetch: async () => { throw new Error('no request may leave'); } });
    assert.ok(reloaded.blockedMs!() > 25_000);
    const again = await reloaded.create(seal.data({ body: { content: 'x', allowed_mentions: mentions() }, files: [], threadId: '4004', threadName: null }), t.signal);
    assert.ok(!again.ok && again.held === true);
    assert.equal(t.calls.length, before, 'no bot request left during the cooldown');
    // Webhook state is per destination: the plugin's webhook is not held by the bot's limit.
    assert.equal(webhookTransport(webhook, webhookCapabilities('channel-message'), t.limiter)!.blockedMs!(), 0);
    assert.equal(t.limiter.waitMs(botScope('another.bots.token-0123456789012345678901'), GLOBAL_BUCKET), 0);

    // A route limit holds only its route.
    const other = await setup();
    try {
      other.script.push(() => Response.json({ id: '1', type: 11 }), () => Response.json({ retry_after: 20, global: false }, { status: 429 }));
      other.queue('bot:5001', '5001');
      await other.delivery.deliverNext(other.signal);
      assert.equal(other.bot.blockedMs!(), 0);
      assert.ok(other.limiter.waitMs(botScope(TOKEN), 'messages:5001') > 15_000);
      assert.equal((await other.bot.startThread!(seal.data({ channelId: '500', messageId: '5002', name: 'x' }), other.signal)).ok, true);
    } finally { await other.dispose(); }
  } finally { await t.dispose(); }
});

test('a destination that refuses fails its rows instead of holding them, and an unset one holds them', async () => {
  const t = await setup();
  try {
    t.queue('bot:6001', '6001');
    t.setTarget(null);
    assert.deepEqual(await t.delivery.deliverNext(t.signal), { sent: false, error: null, id: null });
    assert.deepEqual(t.status('bot:6001'), ['pending']);
    t.setTarget({ refuse: 'Intake was paused before this reply was sent' });
    assert.deepEqual(await t.delivery.deliverNext(t.signal), { sent: false, error: 'Intake was paused before this reply was sent', id: 'bot:6001#000' });
    t.setTarget(t.bot);
    await t.drain();
    assert.deepEqual(t.delivery.queue.status('bot:6001'), [{ id: 'bot:6001#000', status: 'failed', error: 'Intake was paused before this reply was sent' }]);
    assert.equal(t.calls.length, 0, 'a refused reply is never sent later');
  } finally { await t.dispose(); }
});

test('rows of one lane go out in order, and a row waits while an earlier one is out', async () => {
  const t = await setup();
  try {
    const parts: DiscordPayload[] = [0, 1].map(part => ({
      part, write: { kind: 'thread', threadId: '7001', under: part === 0 ? { channelId: '500', name: 'n' } : null },
      body: { content: `part ${part}`, allowed_mentions: mentions() }, files: [], rootReaction: null,
    }));
    t.delivery.postPayloads('bot:7001', 'event:bot:7001', 'bot', parts, new Map());
    const first = t.delivery.queue.next()!;
    assert.equal(first.id, 'bot:7001#000');
    assert.equal(t.outbox.claim(first.id), true);
    assert.equal(t.delivery.queue.next(), null, 'part 1 waits while part 0 is being sent');
    t.outbox.record(first.id, { kind: 'sent' });
    assert.equal(t.delivery.queue.next()!.id, 'bot:7001#001');
  } finally { await t.dispose(); }
});

test('a sample Discord accepted but an intermediary answered 502 for is never posted a second time', async t => {
  const { bb, harness } = createFakePluginHost({ pluginId: 'discord-notifications' });
  const posts: string[] = [];
  t.mock.method(globalThis, 'fetch', async (_url: string | URL | Request, init?: RequestInit) => {
    posts.push(init?.method ?? 'GET');
    return new Response('bad gateway', { status: 502 });
  });
  try {
    const transport = webhookTransport(webhook, webhookCapabilities('channel-message'), createLimiter(openDatabase(bb)))!;
    const delivery = createDiscordDelivery(bb, createOutbox(bb, seal), { resolve: () => transport, seal });
    const deps = (id: string) => ({
      configured: () => true, kv: bb.storage.kv, delivery, seal, id, wait: async () => undefined,
      flush: async () => { await delivery.deliverNext(new AbortController().signal); },
    });
    const first = await runSample(false, deps('a'));
    assert.equal(first.exitCode, 1);
    assert.deepEqual((first.report.steps as { status: string }[]).map(s => s.status), ['unknown', 'failed']);
    // Later flushes, a second run and a reload all leave it alone.
    for (let i = 0; i < 5; i++) await delivery.deliverNext(new AbortController().signal);
    assert.equal((await runSample(false, deps('b'))).exitCode, 1);
    assert.equal(createDiscordDelivery(bb, createOutbox(bb, seal), { resolve: () => transport, seal }).queue.recover(), 0);
    assert.deepEqual(posts, ['POST'], 'one create left, and nothing after the 502');
  } finally { await harness.lifecycle.dispose(); }
});

test('a queued message is sealed again as it leaves: a secret configured after it was stored is still removed', async () => {
  const { bb, harness } = createFakePluginHost({ pluginId: 'discord-notifications' });
  try {
    const secrets: string[] = [];
    const live = createSealer(() => ({ secrets, bbHosts: [] }));
    const sent: string[] = [];
    const fetch = (async (_url: string | URL, init?: RequestInit) => { sent.push(String(init?.body)); return Response.json({ id: '1', channel_id: '2' }); }) as typeof globalThis.fetch;
    const bot = botTransport({ token: TOKEN, capabilities: BOT, limiter: createLimiter(openDatabase(bb)), fetch });
    const delivery = createDiscordDelivery(bb, createOutbox(bb, live), { resolve: () => bot, seal: live });
    const value = 'rotated-key-value-0123456789';
    delivery.postPayloads('bot:9001', 'bot:9001', 'bot', [{
      part: 0, write: { kind: 'thread', threadId: '9001', under: null }, body: { content: `The key is ${value}.`, allowed_mentions: mentions() }, files: [], rootReaction: null,
    }], new Map());
    // Stored before the value was a secret, so the row still holds it.
    assert.match(JSON.stringify(bb.storage.database().prepare("SELECT notice FROM notices WHERE id='bot:9001#000'").get()), new RegExp(value));
    secrets.push(value);
    assert.equal((await delivery.deliverNext(new AbortController().signal)).sent, true);
    assert.equal(sent.length, 1);
    assert.doesNotMatch(sent[0]!, new RegExp(value));
    assert.match(sent[0]!, /The key is \[redacted\]\./);
  } finally { await harness.lifecycle.dispose(); }
});

test('a text attachment is sealed as it leaves too: a secret configured after it was stored is not in the file (read 3, finding 8)', async () => {
  const { bb, harness } = createFakePluginHost({ pluginId: 'discord-notifications' });
  try {
    const secrets: string[] = [];
    const live = createSealer(() => ({ secrets, bbHosts: [] }));
    const sent: FormData[] = [];
    const fetch = (async (_url: string | URL, init?: RequestInit) => { sent.push(init?.body as FormData); return Response.json({ id: '1', channel_id: '2' }); }) as typeof globalThis.fetch;
    const bot = botTransport({ token: TOKEN, capabilities: BOT, limiter: createLimiter(openDatabase(bb)), fetch });
    const delivery = createDiscordDelivery(bb, createOutbox(bb, live), { resolve: () => bot, seal: live });
    const value = 'rotated-key-value-0123456789';
    delivery.postPayloads('bot:9002', 'bot:9002', 'bot', [{
      part: 0, write: { kind: 'thread', threadId: '9002', under: null },
      body: { content: `The key is ${value}.`, allowed_mentions: mentions(), attachments: [{ id: 0, filename: 'reply.md', description: 'The full reply' }] },
      files: [{ index: 0, filename: 'reply.md', description: 'The full reply', contentType: 'text/markdown', source: { kind: 'text', text: `# Reply\n\nThe key is ${value}.\n` } }],
      rootReaction: null,
    }], new Map());
    // Stored before the value was a secret, so the row still holds it, in the body and in the file.
    assert.equal(JSON.stringify(bb.storage.database().prepare("SELECT notice FROM notices WHERE id='bot:9002#000'").get()).split(value).length - 1, 2);
    secrets.push(value);
    assert.equal((await delivery.deliverNext(new AbortController().signal)).sent, true);
    assert.equal(sent.length, 1);
    const body = await (sent[0]!.get('payload_json') as Blob).text();
    const file = await (sent[0]!.get('files[0]') as Blob).text();
    assert.doesNotMatch(body, new RegExp(value));
    assert.equal(file, '# Reply\n\nThe key is [redacted].\n', 'the attachment that left');
  } finally { await harness.lifecycle.dispose(); }
});

test('a sweep for sends with no sender leaves alone the ones this load is making, and settles another load\'s', async () => {
  const t = await setup();
  try {
    // A bot reply whose request is out: Discord has not answered yet.
    let answer!: (r: Response) => void;
    t.script.push(() => new Promise<Response>(resolve => { answer = resolve; }) as never);
    t.queue('a', '1001', 'Dry run.', false);
    const sending = t.delivery.deliverNext(t.signal);
    await new Promise(r => setTimeout(r, 5));
    assert.deepEqual(t.status('a'), ['sending']);
    // A legacy alert taken the same way.
    const alert = { kind: 'test' as const, threadId: 'thr_1', projectId: 'proj_1', title: 'Test', detail: '', occurredAt: 1 };
    t.outbox.enqueue('alert-1', alert);
    assert.equal(t.outbox.claim('alert-1'), true);

    // The idle sweep of the same load: both have a sender, so neither is touched.
    assert.equal(t.outbox.recover() + t.delivery.queue.recover(), 0);
    assert.deepEqual([t.status('a'), t.outbox.status('alert-1').status], [['sending'], 'sending']);
    // So an answer that says "not delivered, try later" still puts each back in line.
    answer(new Response(JSON.stringify({ retry_after: 2 }), { status: 429, headers: { 'content-type': 'application/json' } }));
    await sending;
    t.outbox.record('alert-1', { kind: 'not-sent', error: 'HTTP 429', retryMs: 2000 });
    assert.deepEqual([t.status('a'), t.outbox.status('alert-1').status], [['pending'], 'pending']);
    assert.equal(t.outbox.holds('alert-1'), false, 'settled, so no longer held');

    // Another load of the plugin holds neither: to it, a row left `sending` was cut off.
    assert.equal(t.outbox.claim('alert-1'), true);
    t.db.prepare("UPDATE notices SET status='sending' WHERE id='a#000'").run();
    const later = createOutbox(t.bb, seal);
    const laterDelivery = createDiscordDelivery(t.bb, later, { resolve: () => t.bot, seal });
    assert.equal(later.recover() + laterDelivery.queue.recover(), 2);
    assert.deepEqual([t.status('a'), later.status('alert-1').status], [['unknown'], 'unknown']);
    assert.equal(t.calls.filter(c => c.method === 'POST').length, 1, 'nothing was sent a second time');
  } finally { await t.dispose(); }
});

test('a reaction waits for its lookup before it is allowed, and a try that only waited or was then refused reads as having written nothing (PR 6 read 3, finding 2)', async () => {
  const t = await setup();
  try {
    const log: string[] = [];
    const ok = { ok: true as const, message: { id: '9', channelId: '42' }, pauseMs: 0 };
    let place: () => Promise<TransportResult | null> = async () => null;
    const bot: DiscordTransport = {
      capabilities: { ...BOT, reactions: true },
      async create() { log.push('post'); return ok; },
      async edit() { log.push('edit'); return ok; },
      async react() { log.push('react'); return ok; },
      async unreact() { log.push('unreact'); return ok; },
      place: () => { log.push('place'); return place(); },
    };
    const reaction = (messageId: string): DiscordPayload[] => [{
      part: 0, write: { kind: 'reaction', channelId: '42', messageId, emoji: '👀', add: true },
      body: { allowed_mentions: { parse: [], users: [] } }, files: [], rootReaction: null,
    }];
    let allowed: DiscordTransport | { refuse: string } = bot;
    const once = async (at: number) => t.delivery.queue.deliver(t.delivery.queue.next(at)!, bot, t.signal, () => at, () => { log.push('asked'); return allowed; });
    const row = (id: string) => t.delivery.status(id)[0]!.id;

    // 1. The lookup is awaited first, the destination is asked after it, and the request follows with nothing between.
    t.delivery.postPayloads('one', 'lane-one', 'bot', reaction('3001'), new Map());
    await once(Date.now());
    assert.deepEqual(log.splice(0), ['place', 'asked', 'react']);
    assert.equal(t.delivery.attempts(row('one')), 1, 'a try that made a request is one that may have written');

    // 2. The destination stops allowing the row while the lookup is out: no request, and the try is not one that wrote.
    let answer!: (r: TransportResult | null) => void;
    place = () => new Promise(r => { answer = r; });
    t.delivery.postPayloads('two', 'lane-two', 'bot', reaction('3002'), new Map());
    const going = once(Date.now());
    await new Promise(r => setTimeout(r, 5));
    assert.deepEqual(log.splice(0), ['place'], 'nothing is asked or written while the lookup is out');
    allowed = { refuse: 'Not sent: this channel answers only when the bot is mentioned' };
    answer(null);
    await going;
    assert.deepEqual(log.splice(0), ['asked'], 'asked after the lookup, and refused: no request');
    assert.deepEqual(t.delivery.status('two').map(r => r.status), ['failed']);
    assert.equal(t.delivery.attempts(row('two')), 0);

    // 3. The lookup does not answer, the row waits, and it is refused on its next try: still nothing written.
    allowed = bot;
    place = async () => ({ ok: false, retryMs: 15_000, error: 'Discord has not said what kind of channel this is', code: null });
    t.delivery.postPayloads('three', 'lane-three', 'bot', reaction('3003'), new Map());
    const at = Date.now();
    await once(at);
    assert.deepEqual(log.splice(0), ['place'], 'the destination is not asked for a row that cannot go yet');
    assert.deepEqual(t.delivery.status('three').map(r => r.status), ['pending']);
    assert.equal(t.delivery.attempts(row('three')), 0, 'a try that only waited wrote nothing');
    place = async () => null;
    allowed = { refuse: 'Not sent: this channel answers only when the bot is mentioned' };
    await once(at + 60_000);
    assert.deepEqual(log.splice(0), ['place', 'asked']);
    assert.deepEqual(t.delivery.status('three').map(r => r.status), ['failed']);
    assert.equal(t.delivery.attempts(row('three')), 0);
  } finally { await t.dispose(); }
});

test('the destination is asked before every request of a row, and its answer at that moment is the one used (read 3, finding 18)', async () => {
  const t = await setup();
  try {
    const log: string[] = [];
    const ok = { ok: true as const, message: { id: '9', channelId: '42' }, pauseMs: 0 };
    /** A destination whose first request can be held open, to change things while it is out. */
    const transport = (name: string, hold?: Promise<void>): DiscordTransport => ({
      capabilities: { ...BOT, reactions: true },
      async create() { log.push(`${name}:post`); return ok; },
      async edit() { log.push(`${name}:edit`); return ok; },
      async startThread() { log.push(`${name}:thread`); await hold; return ok; },
      async react() { log.push(`${name}:react`); return ok; },
    });
    const run = async (id: string, answers: (DiscordTransport | { refuse: string } | null)[]) => {
      let asked = 0;
      const first = answers[0] as DiscordTransport;
      await t.delivery.queue.deliver(t.delivery.queue.next(Date.now())!, first, t.signal, Date.now, () => answers[Math.min(asked++, answers.length - 1)]!);
      return { asked, status: t.status(id) };
    };
    const a = transport('a');

    // 1. Refused after the thread was started: the post is not made and the row is not tried again.
    t.queue('p', '2001');
    assert.deepEqual(await run('p', [a, { refuse: 'Not sent: intake is paused' }]), { asked: 2, status: ['failed'] });
    assert.deepEqual(log.splice(0), ['a:thread']);
    assert.equal(t.delivery.queue.status('p')[0]!.error, 'Not sent: intake is paused');

    // 2. The destination is gone after the thread was started.
    t.queue('q', '2002');
    assert.deepEqual(await run('q', [a, null]), { asked: 2, status: ['failed'] });
    assert.deepEqual(log.splice(0), ['a:thread']);
    assert.equal(t.delivery.queue.status('q')[0]!.error, 'Not sent: the destination is no longer set');

    // 3. Another sender by then (the token was replaced): the post goes out as that one, not as the first.
    t.queue('r', '2003');
    assert.deepEqual(await run('r', [a, transport('b')]), { asked: 2, status: ['sent'] });
    assert.deepEqual(log.splice(0), ['a:thread', 'b:post']);

    // 4. Refused before the first request: nothing is sent at all.
    t.queue('s', '2004');
    assert.deepEqual(await run('s', [{ refuse: 'Not sent: intake is paused' }]), { asked: 1, status: ['failed'] });
    assert.deepEqual(log.splice(0), []);

    // 5. A root with a reaction: the reaction is a request of its own, asked for after the root is out.
    t.delivery.postPayloads('u', 'run:u', 'bot', [{
      part: 0, write: { kind: 'run-root', runId: 'u', threadName: 'Run u' }, body: { content: 'Root.', allowed_mentions: mentions() }, files: [], rootReaction: '✅',
    }], new Map());
    assert.deepEqual(await run('u', [a, { refuse: 'Not sent: intake is paused' }]), { asked: 2, status: ['sent'] });
    assert.deepEqual(log.splice(0), ['a:post'], 'the root went out; the reaction did not');
  } finally { await t.dispose(); }
});

test('a one-shot claim is stored with what it queues or not at all, and outlives the rows it queued (read 3, finding 6)', async () => {
  const t = await setup();
  try {
    const DAY = 24 * 60 * 60 * 1000;
    const once = (eventId: string, at: number, again = false, inherited: { eventId: string; at: number } | null = null, key = 'k') =>
      t.delivery.postOnce(key, again, inherited, eventId, `lane:${eventId}`, 'bot', [{
        part: 0, write: { kind: 'thread', threadId: '3001', under: null }, body: { content: 'Once.', allowed_mentions: mentions() }, files: [], rootReaction: null,
      }], new Map(), at);
    const count = (table: string) => (t.db.prepare(`SELECT count(*) AS n FROM ${table}`).get() as { n: number }).n;
    const claims = () => t.db.prepare('SELECT key, event_id, at FROM discord_claims ORDER BY key').all();

    // The claim cannot be written: the rows are not kept either. There is no queued event without a claim.
    t.db.exec("CREATE TRIGGER claim_fails BEFORE INSERT ON discord_claims BEGIN SELECT RAISE(ABORT, 'disk full'); END");
    assert.throws(() => once('e1', 1000), /disk full/);
    assert.deepEqual([count('notices'), count('discord_claims')], [0, 0]);
    t.db.exec('DROP TRIGGER claim_fails');

    assert.deepEqual(once('e1', 1000), { queued: true });
    assert.deepEqual([t.status('e1'), claims()], [['pending'], [{ key: 'k', event_id: 'e1', at: 1000 }]]);
    assert.deepEqual(once('e2', 2000), { queued: false, previous: { eventId: 'e1', at: 1000 } });
    assert.deepEqual(t.status('e2'), []);

    // Retention removes the rows after a week. The claim is not a row of the outbox, and stays.
    t.outbox.next(1000 + 8 * DAY);
    assert.equal(count('notices'), 0);
    assert.deepEqual(once('e3', 1000 + 40 * DAY), { queued: false, previous: { eventId: 'e1', at: 1000 } });
    assert.equal(count('notices'), 0);

    // `again` queues, and the claim moves to the new event.
    assert.deepEqual(once('e4', 1000 + 40 * DAY, true), { queued: true });
    assert.deepEqual(claims(), [{ key: 'k', event_id: 'e4', at: 1000 + 40 * DAY }]);

    // A claim kept elsewhere by an earlier build is stored here the first time it is seen, and refuses.
    assert.deepEqual(once('e5', 9000, false, { eventId: 'old', at: 5 }, 'k2'), { queued: false, previous: { eventId: 'old', at: 5 } });
    assert.deepEqual(once('e6', 9000, false, null, 'k2'), { queued: false, previous: { eventId: 'old', at: 5 } });
    assert.deepEqual([t.status('e5'), t.status('e6')], [[], []]);
  } finally { await t.dispose(); }
});

test('a request is built when it is sent: a secret configured while the row\'s thread was being created is in neither the body nor reply.md (read 4, finding 8)', async () => {
  const value = 'rotated-key-value-0123456789';
  const file = { index: 0, filename: 'reply.md', description: 'The full reply', contentType: 'text/markdown', source: { kind: 'text' as const, text: `# Reply\n\nThe key is ${value}.\n` } };
  const body = { content: `The key is ${value}.`, allowed_mentions: mentions(), attachments: [{ id: 0, filename: 'reply.md', description: 'The full reply' }] };
  // Both ways a row starts a thread and then posts: under a channel message, and under a run's root.
  for (const branch of ['thread', 'post-in-run'] as const) {
    const { bb, harness } = createFakePluginHost({ pluginId: 'discord-notifications' });
    try {
      const secrets: string[] = [];
      const live = createSealer(() => ({ secrets, bbHosts: [] }));
      let release!: () => void;
      const creating = new Promise<void>(resolve => { release = resolve; });
      const threads: string[] = [];
      const posts: { content: string; file: string | null }[] = [];
      const transport: DiscordTransport = {
        capabilities: { ...BOT, runRoot: 'channel-message' },
        async create(request) {
          const r = open(request);
          posts.push({ content: String(r.body.content), file: r.files[0] ? new TextDecoder().decode(r.files[0].data) : null });
          return { ok: true, message: { id: '77', channelId: '500' } };
        },
        async edit() { return { ok: true, message: { id: '77', channelId: '500' } }; },
        async startThread(request) { threads.push(open(request).messageId); await creating; return { ok: true, message: { id: '88', channelId: '88' } }; },
      };
      const delivery = createDiscordDelivery(bb, createOutbox(bb, live), { resolve: () => transport, seal: live });
      const signal = new AbortController().signal;
      if (branch === 'post-in-run') {
        delivery.postPayloads('root', 'run:r', 'bot', [{ part: 0, write: { kind: 'run-root', runId: 'r', threadName: 'Run r' }, body: { content: 'Root.', allowed_mentions: mentions() }, files: [], rootReaction: null }], new Map());
        assert.equal((await delivery.deliverNext(signal)).sent, true);
        posts.length = 0;
      }
      delivery.postPayloads('reply', 'run:r', 'bot', [{
        part: 0, write: branch === 'thread' ? { kind: 'thread', threadId: '9003', under: { channelId: '500', name: 'A thread' } } : { kind: 'post-in-run', runId: 'r' },
        body, files: [file], rootReaction: null,
      }], new Map());
      const sending = delivery.deliverNext(signal);
      await new Promise(r => setTimeout(r, 5));
      assert.equal(threads.length, 1, `${branch}: the thread request is out`);
      assert.deepEqual(posts, []);
      // The value becomes a configured secret while Discord is still creating the thread.
      secrets.push(value);
      release();
      assert.equal((await sending).sent, true);
      assert.deepEqual(posts, [{ content: 'The key is [redacted].', file: '# Reply\n\nThe key is [redacted].\n' }], branch);
    } finally { await harness.lifecycle.dispose(); }
  }
});
