/**
 * Stopping. A background service must return from `start` soon after its signal aborts, whatever
 * it was waiting on, or the host reports "service did not stop" and the reload fails. Each test
 * stops a service during one kind of pending call, including calls that ignore cancellation
 * completely, then loads the plugin again and checks that nothing was lost or done twice.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createFakePluginHost, makeThreadResponse } from '@get-bb/plugin-sdk/testing';
import { HELLO_MS, runGateway } from '../src/bot/gateway.ts';
import { INTENTS } from '../src/bot/discord.ts';
import { bounded, Stopped, untilStopped } from '../src/lifecycle.ts';
import { FakeGateway } from './fakes/discord.ts';
import { hostSetup, JEV_KEY, until, type Host } from './fakes/host.ts';

const setup = hostSetup(createFakePluginHost as never);

/** A stop that returns inside this is "at once": no deadline or retry was waited out. */
const AT_ONCE_MS = 250;
/** The delivery service lets the one request already out settle for 500 ms, then leaves. */
const SETTLE_WINDOW_MS = 500 + AT_ONCE_MS;

const state = (t: Host, id: string) => t.rows<{ state: string }>('SELECT state FROM bot_messages WHERE id=?', id)[0]?.state;
const replyRow = (t: Host, id: string) => t.rows<{ status: string; error: string | null }>('SELECT status, error FROM notices WHERE id LIKE ?', `bot:${id}#%`)[0];
const botState = async (t: Host) => (await t.status()).intake.bot.state;

test('bounded and untilStopped end with the stop signal or the deadline, whatever the work does', async () => {
  const never = new Promise<number>(() => undefined);
  const stop = new AbortController();
  const waiting = bounded(never, stop.signal, 60_000);
  stop.abort();
  await assert.rejects(waiting, (e: unknown) => e instanceof Stopped && e.reason === 'stopped');
  await assert.rejects(bounded(never, stop.signal, 60_000), (e: unknown) => e instanceof Stopped && e.reason === 'stopped', 'already stopped');
  await assert.rejects(bounded(never, undefined, 5), (e: unknown) => e instanceof Stopped && e.reason === 'deadline');
  assert.equal(await bounded(Promise.resolve(7), new AbortController().signal, 60_000), 7);
  await assert.rejects(bounded(Promise.reject(new Error('its own')), undefined, 60_000), /its own/);
  // Work abandoned at a stop may still fail later; that failure is nobody's unhandled rejection.
  let fail = (_: Error) => {};
  const late = new Promise<void>((_, reject) => { fail = reject; });
  const abandoned = new AbortController();
  const dropped = bounded(late, abandoned.signal, 60_000);
  abandoned.abort();
  await assert.rejects(dropped, Stopped);
  fail(new Error('late'));

  const s = new AbortController();
  const race = untilStopped(never, s.signal);
  s.abort();
  assert.equal(await race, false);
  assert.equal(await untilStopped(never, s.signal), false);
  assert.equal(await untilStopped(Promise.resolve(), new AbortController().signal), true);
  assert.equal(await untilStopped(Promise.reject(new Error('x')), new AbortController().signal), true, 'a failure is still an end');
});

test('a connection that opens and says nothing is dropped and reopened', async () => {
  assert.equal(HELLO_MS, 30_000);
  const gw = new FakeGateway();
  gw.hello = false;
  const ac = new AbortController();
  const run = runGateway({
    token: 't', intents: INTENTS, socket: gw.factory, helloMs: 10, backoff: { min: 1, max: 2 }, random: () => 0.5,
    gatewayBot: async () => ({ url: 'wss://gateway.test', remaining: 999, resetAfterMs: 0 }),
    session: { load: () => null, save: () => {}, saveSeq: () => {} }, onDispatch: () => {}, onState: () => {},
    wait: async (_ms, signal) => { signal.throwIfAborted(); await new Promise(r => setTimeout(r, 1)); },
  }, ac.signal);
  await gw.until(() => gw.sockets.length >= 3);
  assert.equal(gw.sockets[0]!.closedWith, 4000);
  ac.abort();
  assert.equal(await run, null);
});

/** What the bot service can be waiting on when it is told to stop. `dead` calls never return, even when cancelled. */
const BOT_WAITS: { name: string; settings?: Record<string, string>; arrange(t: Host): Promise<string | null>; clear(t: Host): void }[] = [
  {
    name: 'the gateway lookup, on a connection that never answers',
    async arrange(t) {
      t.http.control.dead = /^\/gateway\/bot$/;
      const before = t.http.calls.length;
      t.gw.current.serverClose(4007);
      await until(() => t.http.calls.length > before);
      return null;
    },
    // The next load starts a new session; the shifted clock stands in for Discord's 5 seconds between two.
    clear(t) { t.http.control.dead = null; t.ageCaches(); },
  },
  {
    name: 'a gateway socket that never says Hello',
    async arrange(t) {
      t.gw.hello = false;
      const before = t.gw.sockets.length;
      t.gw.current.serverClose(1006);
      await until(() => t.gw.sockets.length > before);
      return null;
    },
    clear(t) { t.gw.hello = true; },
  },
  {
    name: 'the wait between two session starts',
    async arrange(t) {
      t.gw.current.serverClose(4007);
      await until(async () => await botState(t) === 'waiting');
      return null;
    },
    clear(t) { t.ageCaches(); },
  },
  {
    name: 'an idle, healthy connection',
    async arrange() { return null; },
    clear() {},
  },
  {
    name: 'the classifier call',
    settings: { typesafeApiKey: JEV_KEY },
    async arrange(t) {
      t.http.control.dead = /systemone$/;
      const id = t.send({ content: 'Fix the dated marketing test #chore' });
      await until(() => t.jevCalls() === 1);
      return id;
    },
    clear(t) { t.http.control.dead = null; },
  },
  {
    name: 'an image download that never returns',
    async arrange(t) {
      t.http.control.dead = /^\/attachments\//;
      const path = '/attachments/123456789012345678/1/file';
      t.http.cdn.set(path, Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]));
      const id = t.send({ content: 'Fix the dated marketing test #chore', attachments: [{ id: '1', filename: 'shot.png', size: 12, content_type: 'image/png', url: `https://cdn.discordapp.com${path}?ex=1&is=2&hm=ab` }] });
      await until(() => t.http.downloads().length === 1);
      return id;
    },
    clear(t) { t.http.control.dead = null; },
  },
  {
    name: 'BB\'s project list',
    async arrange(t) {
      t.ageCaches();
      t.world.dead.projects = true;
      const id = t.send({ content: 'Fix the dated marketing test #chore' });
      await until(() => state(t, id) === 'handling');
      return id;
    },
    clear(t) { t.world.dead.projects = false; },
  },
];

// A dry reply names the sender's machine by its id and reads nothing of BB's machine list. A start does read it.
test('the bot service stops at once while a start waits on BB\'s machine list, and the next load starts nothing for the request', async () => {
  const t = await setup({ discordStarts: true }, {}, { live: true });
  try {
    t.world.dead.hosts = true;
    const id = t.send({ content: 'Fix the dated marketing test #chore' });
    await until(() => state(t, id) === 'handling');
    await new Promise(r => setTimeout(r, 20));
    const took = await t.stopService('discord-bot');
    assert.ok(took < AT_ONCE_MS, `stopped in ${Math.round(took)} ms`);
    await until(() => state(t, id) === 'queued');
    assert.deepEqual([t.http.threads().length, t.http.replies().length, replyRow(t, id)], [0, 0, undefined]);
    await t.stopService('deliver');
    t.world.dead.hosts = false;
    await t.reload();
    await t.online();
    // It is handled again, in a new start window: it is told to send again, and nothing starts.
    await until(() => t.repliesIn(id).length === 1);
    assert.match(t.repliesIn(id)[0]!, /^\*\*Not started\.\*\* Starting runs from Discord has not been on without a break since this arrived/);
    assert.deepEqual(t.world.spawns, []);
  } finally { await t.stop(); }
});

for (const wait of BOT_WAITS) {
  test(`the bot service stops at once while waiting on ${wait.name}, and the next load carries on`, async () => {
    const t = await setup(wait.settings);
    try {
      const id = await wait.arrange(t);
      const took = await t.stopService('discord-bot');
      assert.ok(took < AT_ONCE_MS, `stopped in ${Math.round(took)} ms`);
      if (id) {
        // Nothing was done for the message, and it is not lost: it waits for the next start.
        await until(() => state(t, id) === 'queued');
        assert.deepEqual([t.http.threads().length, t.http.replies().length, replyRow(t, id)], [0, 0, undefined]);
      }
      await t.stopService('deliver');
      wait.clear(t);
      await t.reload();
      await t.online();
      const after = id ?? t.send({ content: 'Fix the dated marketing test #chore' });
      await until(() => t.repliesIn(after).length === 1);
      await t.drain();
      assert.equal(t.repliesIn(after).length, 1, 'answered once after the reload');
      assert.equal(state(t, after), 'replied');
    } finally { await t.stop(); }
  });
}

test('a stop never waits on the backlog: forty waiting messages are left queued and each is answered once later', async () => {
  const t = await setup({ typesafeApiKey: JEV_KEY });
  try {
    t.http.control.dead = /systemone$/;
    const ids = Array.from({ length: 40 }, (_, i) => t.send({ content: `Fix dated test number ${i} #chore` }));
    await until(() => t.jevCalls() === 1);
    assert.deepEqual((await t.status()).intake.bot.today, { handling: 1, queued: 39 });
    const took = await t.stopService('discord-bot');
    assert.ok(took < AT_ONCE_MS, `stopped in ${Math.round(took)} ms with 40 messages waiting`);
    await until(() => ids.every(id => state(t, id) === 'queued'));
    await t.stopService('deliver');
    t.http.control.dead = null;
    await t.reload();
    await t.online();
    await until(() => ids.every(id => t.repliesIn(id).length === 1), 10_000);
    await t.drain();
    assert.deepEqual(ids.map(id => t.repliesIn(id).length), ids.map(() => 1));
    assert.deepEqual(t.http.threads().filter(c => ids.some(id => c.path.includes(id))).length, 40);
  } finally { await t.stop(); }
});

/** What the delivery service can have out when it is told to stop. */
const SENDS: { name: string; dead: RegExp; start(t: Host): Promise<{ row: () => { status: string } | undefined; sent: () => number }> }[] = [
  {
    name: 'an alert to the webhook',
    dead: /^\/webhooks\//,
    async start(t) {
      const thread = makeThreadResponse({ id: 'thr_lifecycle', projectId: 'proj_npi', visibility: 'visible' });
      await t.harness.behavior.emitThreadEvent('thread.failed', { thread, error: null });
      return {
        row: () => t.rows<{ status: string }>("SELECT status FROM notices WHERE id LIKE 'terminal:thr_lifecycle:%'")[0],
        sent: () => t.http.calls.filter(c => c.path.startsWith('/webhooks/')).length,
      };
    },
  },
  {
    name: 'a thread start',
    dead: /\/threads$/,
    async start(t) {
      const id = t.send({ content: 'Fix the dated marketing test #chore' });
      // The acknowledging reaction is a separate row on the same message; only the thread start and the reply count here.
      return { row: () => replyRow(t, id), sent: () => t.http.calls.filter(c => c.method === 'POST' && c.path.includes(id) && !c.path.includes('/reactions/')).length };
    },
  },
  {
    name: 'a reply',
    dead: /^\/channels\/\d+\/messages$/,
    async start(t) {
      const id = t.send({ content: 'Fix the dated marketing test #chore' });
      return { row: () => replyRow(t, id), sent: () => t.http.replies().filter(r => r.thread === id).length };
    },
  },
];

for (const send of SENDS) {
  test(`the delivery service stops inside its settle window with ${send.name} that never returns; the next load marks it unknown and never sends it again`, async () => {
    const t = await setup();
    try {
      t.http.control.dead = send.dead;
      const out = await send.start(t);
      await until(() => out.row()?.status === 'sending' && out.sent() >= 1);
      const sentBefore = out.sent();
      const took = await t.stopService('deliver');
      assert.ok(took < SETTLE_WINDOW_MS, `stopped in ${Math.round(took)} ms`);
      assert.ok(await t.stopService('discord-bot') < AT_ONCE_MS);
      assert.equal(out.row()!.status, 'sending', 'the stop decided nothing about a request that has not returned');
      t.http.control.dead = null;
      await t.reload();
      await t.online();
      assert.equal(out.row()!.status, 'unknown', 'Discord may have it, so it is not sent again');
      await t.drain();
      assert.equal(out.sent(), sentBefore, 'nothing more was sent for it');
      assert.equal(out.row()!.status, 'unknown');
    } finally { await t.stop(); }
  });
}

test('a send that honours the stop is settled with what is known before the service returns', async () => {
  // A thread start cut off by the stop: starting it again is harmless, so the reply goes out after the reload.
  const a = await setup();
  try {
    a.http.control.hang = /\/threads$/;
    const id = a.send({ content: 'Fix the dated marketing test #chore' });
    await until(() => replyRow(a, id)?.status === 'sending' && a.http.threads().length === 1);
    assert.ok(await a.stopService('deliver') < AT_ONCE_MS);
    assert.equal(replyRow(a, id)!.status, 'pending');
    await a.stopService('discord-bot');
    a.http.control.hang = null;
    a.ageCaches();
    await a.reload();
    await a.online();
    await until(() => a.repliesIn(id).length === 1);
    assert.equal(replyRow(a, id)!.status, 'sent');
  } finally { await a.stop(); }
  // A reply cut off by the stop: Discord may have posted it, so it is unknown and stays that way.
  const b = await setup();
  try {
    b.http.control.hang = /^\/channels\/\d+\/messages$/;
    const id = b.send({ content: 'Fix the dated marketing test #chore' });
    await until(() => replyRow(b, id)?.status === 'sending' && b.repliesIn(id).length === 1);
    assert.ok(await b.stopService('deliver') < AT_ONCE_MS);
    assert.equal(replyRow(b, id)!.status, 'unknown');
    await b.stopService('discord-bot');
    b.http.control.hang = null;
    await b.reload();
    await b.online();
    await b.drain();
    assert.equal(b.repliesIn(id).length, 1, 'not posted a second time');
  } finally { await b.stop(); }
});

test('a flush a command started cannot hold the delivery service, and a host call that never returns cannot hold an event', async () => {
  const t = await setup();
  try {
    t.http.control.dead = /^\/webhooks\//;
    // `test` sends a ping and waits for it; the webhook never answers.
    const command = t.harness.behavior.runCli(['test']).catch(() => null);
    await until(() => t.http.calls.some(c => c.path.startsWith('/webhooks/')));
    assert.ok(await t.stopService('deliver') < SETTLE_WINDOW_MS);
    // An event whose host lookup never returns queues nothing after the plugin is gone.
    t.world.dead.interactions = true;
    const thread = makeThreadResponse({ id: 'thr_event', projectId: 'proj_npi', visibility: 'visible' });
    const event = t.harness.behavior.emitThreadEvent('thread.idle', { thread, lastAssistantText: 'done' });
    await new Promise(r => setTimeout(r, 20));
    await t.stopService('discord-bot');
    t.world.dead.interactions = false;
    t.http.control.dead = null;
    await t.reload();
    await Promise.race([event, new Promise(r => setTimeout(r, 200))]);
    assert.deepEqual(t.rows("SELECT id FROM notices WHERE id LIKE 'terminal:thr_event:%'"), [], 'the abandoned event queued no alert');
    void command;
  } finally { await t.stop(); }
});

test('a message being handled is given back in the same turn the stop arrives, uncounted', async () => {
  const t = await setup({ typesafeApiKey: JEV_KEY });
  try {
    t.http.control.dead = /systemone$/;
    const id = t.send({ content: 'Fix the dated marketing test #chore' });
    await until(() => t.jevCalls() === 1);
    assert.deepEqual(t.rows('SELECT state, attempts FROM bot_messages WHERE id=?', id), [{ state: 'handling', attempts: 1 }]);
    t.abortService('discord-bot');
    // No await since the abort: a host that closes the database right after stopping finds it already written.
    assert.deepEqual(t.rows('SELECT state, attempts, claim FROM bot_messages WHERE id=?', id), [{ state: 'queued', attempts: 0, claim: null }]);
    await t.stopService('discord-bot');
    await t.stopService('deliver');
    t.http.control.dead = null;
    await t.reload();
    await t.online();
    await until(() => t.repliesIn(id).length === 1);
    assert.deepEqual(t.rows('SELECT state, attempts FROM bot_messages WHERE id=?', id), [{ state: 'replied', attempts: 1 }]);
  } finally { await t.stop(); }
});
