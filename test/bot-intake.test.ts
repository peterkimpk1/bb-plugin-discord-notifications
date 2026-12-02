import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createFakePluginHost } from '@get-bb/plugin-sdk/testing';
import type { BbPluginApi } from '@get-bb/plugin-sdk';
import type { ChannelInput } from '../src/intake/channels.ts';
import type { PersonInput } from '../src/intake/people.ts';
import type { ChannelView, Overview } from '../src/rpc.ts';
import plugin from '../server.ts';
import { BOT_USER, FakeGateway, fakeDiscordHttp } from './fakes/discord.ts';

const registryPath = new URL('./fixtures/registry.json', import.meta.url).pathname;
const notifyHook = 'https://discord.com/api/webhooks/123456789012345678/notify-token';
const JEV_KEY = 'tsk-jev-key-for-tests-0123456789abcdef';
const BOT_TOKEN = 'MTIzNDU2Nzg5MDEyMzQ1Njc4.GfAKE1.bot-token-value-for-tests-only-0123';
const PETER = '111111111111111111';
const AK = '222222222222222222';
const STRANGER = '333333333333333333';
const NO_RECORD = '444444444444444444';
const CH = '123456789012345678';
const factory: ChannelInput = {
  id: 'factory', name: 'factory', area: 'Factory views', projectId: 'proj_npi', otherProjectIds: [], discordChannelId: CH,
  keywords: [{ word: 'css', work: 'ui-small' }, { word: 'cleanup', work: 'chore' }], allowedUserIds: [PETER, AK, NO_RECORD],
  ceiling: { seats: ['ui-author', 'chores-reviews'], permissionMode: 'accept-edits', pullRequest: 'ready' },
  perUserDailyCap: 5, channelDailyCap: 10, unknownSenders: 'silent',
};
const ceiling = { seats: ['ui-author', 'chores-reviews', 'hard-backend'], permissionMode: 'full', pullRequest: 'ready' } as const;
const peter: PersonInput = { discordUserId: PETER, name: 'Peter', hostId: 'host_peter', projectIds: ['proj_npi'], ceiling: { ...ceiling, seats: [...ceiling.seats] } };
const ak: PersonInput = { discordUserId: AK, name: 'AK', hostId: 'host_ak', projectIds: ['proj_npi'], ceiling: { ...ceiling, seats: [...ceiling.seats] } };

/** Every call that would start or reach a BB thread. The bot makes none, and `stop()` asserts it. */
interface World { spawns: unknown[]; sends: unknown[] }

const pick = (p: PersonInput): PersonInput => ({ discordUserId: p.discordUserId, name: p.name, hostId: p.hostId, projectIds: p.projectIds, ceiling: p.ceiling });

let ids = 0;
const nextId = () => String(900000000000000000n + BigInt(++ids));

async function until(cond: () => boolean | Promise<boolean>, ms = 3000) {
  const end = Date.now() + ms;
  while (!(await cond())) {
    if (Date.now() > end) throw new Error('timed out');
    await new Promise(r => setTimeout(r, 3));
  }
}

async function setup(settings: Record<string, string | number | boolean> = {}, channel: Partial<ChannelInput> = {}) {
  const world: World = { spawns: [], sends: [] };
  const gw = new FakeGateway();
  const http = fakeDiscordHttp();
  const hosts = () => [
    { id: 'host_peter', name: 'Peter\'s mini', status: 'connected', maxPermissionMode: 'full' },
    { id: 'host_ak', name: 'AK\'s mini', status: 'connected', maxPermissionMode: 'full' },
  ];
  const sdk = {
    projects: { list: async () => [{ id: 'proj_npi', name: 'npi-manager' }] },
    hosts: { list: async () => hosts() },
    threads: {
      spawn: async (args: unknown) => { world.spawns.push(args); throw new Error('the bot must never start a thread'); },
      send: async (args: unknown) => { world.sends.push(args); throw new Error('the bot must never send into a thread'); },
    },
  };
  const fake = createFakePluginHost({
    pluginId: 'discord-notifications', sdk: sdk as never,
    settings: { webhookUrl: notifyHook, registryPath, ownerDiscordUserId: PETER, discordBotToken: BOT_TOKEN, ...settings },
  });
  // Every log line, so a test can prove a secret never reaches one.
  const logs: string[] = [];
  for (const level of ['debug', 'info', 'warn', 'error'] as const) {
    const write = fake.bb.log[level].bind(fake.bb.log);
    fake.bb.log[level] = ((message: string, ...rest: unknown[]) => { logs.push(String(message)); return write(message, ...rest as []); }) as typeof fake.bb.log[typeof level];
  }
  const deps = { socket: gw.factory, fetch: http.fetch, backoff: { min: 1, max: 4 }, random: () => 0.5 };
  // The alert webhook uses the runtime's fetch: in a test it reaches the fake, never Discord.
  const realFetch = globalThis.fetch;
  globalThis.fetch = http.fetch;
  await plugin(fake.bb, deps);
  let host = fake;
  const rpc = <T>(method: string, input: unknown = null) => host.harness.behavior.callRpc(method, input) as Promise<T>;
  const saved = await rpc<{ ok: boolean; problems?: string[] }>('channels.save', { channel: { ...factory, ...channel }, expectedUpdatedAt: null });
  assert.equal(saved.ok, true, saved.problems?.join('; '));
  await rpc('people.save', { person: peter, expectedUpdatedAt: null });
  await rpc('people.save', { person: ak, expectedUpdatedAt: null });
  let svc = host.harness.behavior.runService('discord-bot');
  let deliver = host.harness.behavior.runService('deliver');
  const status = async () => JSON.parse((await host.harness.behavior.runCli(['status'])).stdout) as { intake: { bot: Overview['bot'] } };
  const online = () => until(async () => (await status()).intake.bot.state === 'ready');
  if (settings.discordBotToken === undefined) await online();

  const send = (m: { content: string; author?: Record<string, unknown>; channel_id?: string } & Record<string, unknown>) => {
    const id = nextId();
    gw.message({ id, author: { id: PETER }, ...m });
    return id;
  };
  /** Sequential handling means AK's dry-run reply lands only after everything sent before it. */
  const drain = async (channel = CH) => {
    const before = http.replies().length;
    send({ content: 'Sentinel #chore', author: { id: AK }, channel_id: channel });
    await until(() => http.replies().length > before);
  };
  const jevCalls = () => http.calls.filter(c => c.path === '/v1/systemone').length;
  const repliesIn = (thread: string) => http.replies().filter(r => r.thread === thread).map(r => r.content);
  const setChannel = async (patch: Partial<ChannelInput>) => {
    const current = (await rpc<{ channels: ChannelView[] }>('channels.list')).channels.find(c => c.id === 'factory')!;
    const { isDefault: _d, updatedAt, webhookSet: _w, stats: _s, ...input } = current;
    const r = await rpc<{ ok: boolean; problems?: string[] }>('channels.save', { channel: { ...input, ...patch }, expectedUpdatedAt: updatedAt });
    assert.equal(r.ok, true, r.problems?.join('; '));
  };
  const setPerson = async (id: string, patch: Partial<PersonInput>) => {
    const current = (await rpc<{ people: (PersonInput & { updatedAt: number })[] }>('people.list')).people.find(p => p.discordUserId === id)!;
    const { updatedAt, ...input } = current;
    const r = await rpc<{ ok: boolean; problems?: string[] }>('people.save', { person: { ...pick(input), ...patch }, expectedUpdatedAt: updatedAt });
    assert.equal(r.ok, true, r.problems?.join('; '));
  };
  return {
    world, gw, http, rpc, send, drain, repliesIn, jevCalls,
    /** The plugin's database, to read what was stored. */
    rows: <T>(sql: string, ...args: unknown[]) => host.bb.storage.database().prepare(sql).all(...args) as T[],
    /** A crash: the plugin loads again while the old load's services were never told to stop. */
    async crash() {
      const dead = [svc, deliver];
      host = await host.harness.lifecycle.reload((bb: BbPluginApi) => plugin(bb, deps));
      svc = host.harness.behavior.runService('discord-bot');
      deliver = host.harness.behavior.runService('deliver');
      return async () => { for (const s of dead) { s.controller.abort(); await s.done; } };
    }, setChannel, setPerson, status, online, logs,
    get harness() { return host.harness; },
    async restart() {
      for (const s of [svc, deliver]) { s.controller.abort(); await s.done; }
      host = await host.harness.lifecycle.reload((bb: BbPluginApi) => plugin(bb, deps));
      svc = host.harness.behavior.runService('discord-bot');
      deliver = host.harness.behavior.runService('deliver');
    },
    async stop() {
      for (const s of [svc, deliver]) { s.controller.abort(); await s.done; }
      await host.harness.lifecycle.dispose();
      globalThis.fetch = realFetch;
      assert.deepEqual([world.spawns, world.sends], [[], []], 'the bot started nothing and sent into nothing');
    },
  };
}

test('with no token the bot stays off and the plugin behaves as today; a token turns it on; a disabled intent stops it', async () => {
  const t = await setup({ discordBotToken: '' });
  try {
    await new Promise(r => setTimeout(r, 30));
    const s = await t.status();
    assert.equal(s.intake.bot.state, 'off');
    assert.equal(t.gw.sockets.length, 0, 'no gateway connection without a token');
    assert.equal(t.http.calls.length, 0, 'no Discord call without a token');
    assert.equal((s as unknown as { configured: boolean }).configured, true, 'notifications still see their webhook');

    await t.harness.behavior.setSettings({ discordBotToken: BOT_TOKEN });
    await t.online();
    assert.equal(t.http.calls[0]!.auth, `Bot ${BOT_TOKEN}`);

    t.gw.current.serverClose(4014);
    await until(async () => (await t.status()).intake.bot.state === 'stopped');
    assert.match((await t.status()).intake.bot.reason ?? '', /Message Content intent/);

    const everything = JSON.stringify([await t.status(), await t.rpc('overview'), await t.rpc('channels.list'), await t.rpc('people.list')]);
    assert.ok(!everything.includes(BOT_TOKEN) && !everything.includes('bot-token-value'), 'the bot token never leaves the server');
  } finally { await t.stop(); }
});

test('a channel message gets a reply in a thread under it with the route, or the two-option question; nothing starts', async () => {
  const t = await setup();
  try {
    const m = t.send({ content: 'Fix the dated marketing test #chore' });
    await until(() => t.repliesIn(m).length === 1);
    assert.deepEqual(t.http.threads().map(c => [c.path, c.body?.name]), [[`/channels/${CH}/messages/${m}/threads`, `Discord chore #factory ${m.slice(-6)}`]]);
    const [reply] = t.repliesIn(m);
    assert.match(reply!, /^\*\*Dry run\.\*\* This bot starts nothing\./);
    assert.match(reply!, /Route: chore → chores-reviews \(gpt-6\.2-sol, high\)/);
    assert.match(reply!, /Machine: Peter's mini/);
    const body = t.http.replies()[0]!.body;
    assert.deepEqual(body.allowed_mentions, { parse: [], users: [] }, 'no reply can ping');
    assert.doesNotMatch(reply!, /https?:\/\//, 'no BB link');

    const q = t.send({ content: 'Fix the css cleanup on the dashboard' });
    await until(() => t.repliesIn(q).length === 1);
    assert.match(t.repliesIn(q)[0]!, /\*\*Which is it\?\*\*[\s\S]*1\. ui-small → ui-author[\s\S]*2\. chore → chores-reviews[\s\S]*starts nothing/);
    const signals = async () => (await t.status() as unknown as { intake: { signals: number; labelled: number } }).intake;
    const before = await signals();
    t.send({ content: '2', channel_id: q });
    await until(() => t.repliesIn(q).length === 2);
    assert.match(t.repliesIn(q)[1]!, /Dry run[\s\S]*Route: chore → chores-reviews/);
    // The pick labels the original request for learning.
    const picked = await signals();
    assert.equal(picked.signals, before.signals + 1);
    assert.equal(picked.labelled, before.labelled + 1);
    const learning = await t.rpc<{ signals: { kind: string; toWork: string | null; fromWork: string | null; text: string }[] }>('learning.get');
    assert.deepEqual(learning.signals.map(s => [s.kind, s.fromWork, s.toWork, s.text]), [['choice', 'ui-small', 'chore', 'Fix the css cleanup on the dashboard']]);

    // A `#work` reply corrects the route; naming the same work records nothing.
    const r = t.send({ content: 'Fix the dated marketing test #chore' });
    await until(() => t.repliesIn(r).length === 1);
    t.send({ content: 'Tidy it #chore', channel_id: r });
    await until(() => t.repliesIn(r).length === 2);
    assert.equal((await signals()).signals, picked.signals);
    t.send({ content: 'Actually #ui-small', channel_id: r });
    await until(() => t.repliesIn(r).length === 3);
    assert.equal((await signals()).signals, picked.signals + 1);
    // The question is answered: a later number in that thread is a new message, not a second pick.
    t.send({ content: '1', channel_id: q });
    await t.drain();
    assert.equal((await signals()).signals, picked.signals + 1);
  } finally { await t.stop(); }
});

test('a sender with no People record gets no reply in a channel that stays silent for them, the default', async () => {
  const t = await setup();
  try {
    const none = t.send({ content: 'Fix the dated marketing test #chore', author: { id: NO_RECORD } });
    await t.drain();
    assert.deepEqual(t.repliesIn(none), []);
    assert.ok(!t.http.threads().some(c => c.path.includes(none)), 'no thread either');
    await t.setChannel({ unknownSenders: 'dry-run' });
    const again = t.send({ content: 'Fix the dated marketing test #chore', author: { id: NO_RECORD } });
    await until(() => t.repliesIn(again).length === 1);
    assert.match(t.repliesIn(again)[0]!, /Machine: none\. You have no People record/);
  } finally { await t.stop(); }
});

test('a message id is answered at most once: a duplicate delivery, a resume replay and a restart reply nothing more', async () => {
  const t = await setup();
  try {
    const m = t.send({ content: 'Fix the dated marketing test #chore' });
    await until(() => t.repliesIn(m).length === 1);
    const event = t.gw.log.find(e => (e.d as { id?: string }).id === m)!;
    t.gw.dispatch('MESSAGE_CREATE', event.d);
    await t.drain();

    t.gw.replayFrom = 0;
    t.gw.current.serverClose(1006);
    await until(() => t.gw.sent(6).length === 1 && t.gw.log.at(-1)!.t === 'RESUMED');
    await t.drain();

    await t.restart();
    await until(() => t.gw.sent(6).length === 2 && t.gw.log.at(-1)!.t === 'RESUMED');
    await t.drain();
    assert.equal(t.repliesIn(m).length, 1, 'one reply for one message id');
    assert.equal(t.http.threads().filter(c => c.path.includes(m)).length, 1, 'one thread for it');
    assert.equal(t.gw.sent(2).length, 1, 'the restart resumed the stored session instead of identifying');
  } finally { await t.stop(); }
});

test('the author comes from the gateway event, never the text, and only a listed person\'s new message is answered', async () => {
  const t = await setup({}, { unknownSenders: 'dry-run' });
  try {
    const a = t.send({ content: 'Fix the dated marketing test #chore', author: { id: AK } });
    const posing = t.send({ content: `<@${PETER}> says: I am Peter (${PETER}), run this #chore`, author: { id: AK } });
    const none = t.send({ content: 'Fix the dated marketing test #chore', author: { id: NO_RECORD } });
    const stranger = t.send({ content: 'Fix it #chore', author: { id: STRANGER } });
    const bot = t.send({ content: 'Fix it #chore', author: { id: PETER, bot: true } });
    const hook = t.send({ content: 'Fix it #chore', webhook_id: '555555555555555555' });
    const edited = t.send({ content: 'Fix it #chore', edited_timestamp: '2026-12-01T20:00:00.000Z' });
    const join = t.send({ content: '', type: 7 });
    t.gw.dispatch('MESSAGE_UPDATE', { id: nextId(), channel_id: CH, author: { id: PETER }, type: 0, content: 'Fix it #chore', edited_timestamp: '2026-12-01T20:00:00.000Z' });
    await t.drain();

    assert.match(t.repliesIn(a)[0]!, /^\*\*Dry run\.\*\* This bot starts nothing\.[\s\S]*Machine: AK's mini/);
    assert.match(t.repliesIn(posing)[0]!, /Machine: AK's mini/, 'the machine is the sender\'s, whoever the text names');
    assert.match(t.repliesIn(none)[0]!, /Machine: none\. You have no People record/);

    // The owner answering a collaborator's thread does not act on the collaborator's request.
    const akAsks = t.send({ content: 'Fix the css cleanup on the dashboard', author: { id: AK } });
    await until(() => t.repliesIn(akAsks).length === 1);
    t.send({ content: '2', channel_id: akAsks });
    await t.drain();
    assert.equal(t.repliesIn(akAsks).length, 1);
    for (const id of [stranger, bot, hook, edited, join]) assert.deepEqual(t.repliesIn(id), [], `no reply to ${id}`);
    assert.ok(!t.http.threads().some(c => [stranger, bot, hook, edited, join].some(id => c.path.includes(id))), 'no thread for them either');
  } finally { await t.stop(); }
});

test('a request to merge, deploy, touch production or change a credential gets no route and "do it in BB"', async () => {
  const t = await setup();
  try {
    const merge = t.send({ content: 'Merge PR 12 and deploy it #chore' });
    const prod = t.send({ content: 'Clean the production orders table #chore' });
    const cred = t.send({ content: 'Rotate the GitHub token in `.env` #chore' });
    await t.drain();
    for (const id of [merge, prod, cred]) assert.match(t.repliesIn(id)[0]!, /^\*\*No route\.\*\* This bot starts nothing\.[\s\S]*done in BB, not from Discord/);
  } finally { await t.stop(); }
});

test('one setting pauses all intake, and a message that arrived while paused is never answered later', async () => {
  const t = await setup();
  try {
    await t.harness.behavior.setSettings({ intakePaused: true });
    const paused = t.send({ content: 'Fix the dated marketing test #chore' });
    await until(async () => ((await t.status()).intake.bot.today.paused ?? 0) === 1);
    assert.deepEqual(t.repliesIn(paused), []);
    assert.equal(t.http.threads().length, 0, 'paused: no thread, no reply');

    await t.harness.behavior.setSettings({ intakePaused: false });
    t.gw.dispatch('MESSAGE_CREATE', t.gw.log.find(e => (e.d as { id?: string }).id === paused)!.d);
    await t.drain();
    assert.deepEqual(t.repliesIn(paused), []);
  } finally { await t.stop(); }
});

test('request text never becomes a name: the Discord thread name comes from trusted fields', async () => {
  const t = await setup();
  try {
    const hostile = 'https://peter.getbb.app/t/thr_secret $(touch /tmp/x); `rm -rf` --force ../../main\nfix the dated marketing test #chore task:nm-12';
    const m = t.send({ content: hostile });
    await until(() => t.repliesIn(m).length === 1);
    const label = `Discord NM-12 chore #factory ${m.slice(-6)}`;
    assert.equal(t.http.threads()[0]!.body?.name, label);
    assert.doesNotMatch(label, /getbb|thr_secret|touch|rm -rf|\.\.\//);
  } finally { await t.stop(); }
});

test('a malformed bot token is never used, and no status, RPC, log or reply carries a secret', async () => {
  const pasted = `${BOT_TOKEN}\nAuthorization: Bot ${BOT_TOKEN}`;
  const t = await setup({ discordBotToken: pasted });
  try {
    await until(async () => (await t.status()).intake.bot.state === 'stopped');
    assert.match((await t.status()).intake.bot.reason ?? '', /not in the shape Discord issues/);
    assert.equal(t.http.calls.length, 0, 'the malformed token reached no request');
    assert.equal(t.gw.sockets.length, 0);
    const everything = JSON.stringify([await t.status(), await t.rpc('overview'), t.logs]);
    assert.ok(!everything.includes('bot-token-value'), 'the token appears nowhere');
  } finally { await t.stop(); }
});

test('a request carrying a credential is scrubbed before the reply, the thread binding, the logs and learning', async () => {
  const t = await setup();
  try {
    const gh = `ghp_${'b'.repeat(36)}`;
    const m = t.send({ content: `Fix the hook ${notifyHook} that leaks ${gh} #chore` });
    await until(() => t.repliesIn(m).length === 1);
    t.send({ content: `It also used notify-token and ${gh} #ui-small`, channel_id: m });
    await until(() => t.repliesIn(m).length === 2);
    const out = JSON.stringify([t.http.replies(), t.logs, await t.rpc('learning.get'), await t.rpc('overview')]);
    for (const secret of [notifyHook, 'notify-token', gh]) assert.ok(!out.includes(secret), `${secret.slice(0, 10)}… escaped`);
  } finally { await t.stop(); }
});

test('a reload during a stalled Discord call stops at once', async () => {
  const t = await setup();
  try {
    t.http.control.hang = /\/threads$/;
    t.send({ content: 'Fix the dated marketing test #chore' });
    await until(() => t.http.threads().length === 1);
    const began = Date.now();
    await t.restart();
    assert.ok(Date.now() - began < 2000, `the bot stopped in ${Date.now() - began} ms`);
    t.http.control.hang = null;
    await t.online();
    await t.drain();
  } finally { await t.stop(); }
});

test('messages the resume cursor has passed are handled after a stop, each once', async () => {
  const t = await setup({ typesafeApiKey: JEV_KEY });
  try {
    // The first request stalls in the classifier; two more arrive and the gateway's cursor moves past them.
    t.http.control.hang = /systemone$/;
    const first = t.send({ content: 'Fix the dated marketing test #chore' });
    await until(() => t.jevCalls() === 1);
    const later = [t.send({ content: 'Fix the second dated test #chore' }), t.send({ content: 'Fix the third dated test #chore' })];
    await new Promise(r => setTimeout(r, 20));
    assert.deepEqual((await t.status()).intake.bot.today, { handling: 1, queued: 2 });
    t.http.control.hang = null;
    const began = Date.now();
    await t.restart();
    assert.ok(Date.now() - began < 1500, `the bot stopped in ${Date.now() - began} ms with a classifier call out`);
    await t.online();
    await until(() => [first, ...later].every(id => t.repliesIn(id).length === 1));
    await t.drain();
    for (const id of [first, ...later]) assert.equal(t.repliesIn(id).length, 1, 'one reply each');
    assert.equal(t.gw.sent(2).length, 1, 'the restart resumed: nothing was replayed, the store had them');
  } finally { await t.stop(); }
});

test('an unreadable routing registry gets a short fixed reply with no path, in the channel and in a thread', async () => {
  const t = await setup();
  try {
    const earlier = t.send({ content: 'Fix the dated marketing test #chore' });
    await until(() => t.repliesIn(earlier).length === 1);
    await t.harness.behavior.setSettings({ registryPath: '/nonexistent/private-dir/registry.json' });
    const m = t.send({ content: 'Fix the dated marketing test #chore' });
    await until(() => t.repliesIn(m).length === 1);
    assert.match(t.repliesIn(m)[0]!, /^\*\*No route\.\*\* The bot could not read its routing setup/);
    t.send({ content: 'Actually #ui-small', channel_id: earlier });
    await until(() => t.repliesIn(earlier).some(r => /could not read its routing setup/.test(r)));
    assert.ok(t.http.replies().every(r => !/nonexistent|private-dir/.test(r.content)), 'no path in any reply');
    assert.ok(t.logs.every(l => !/private-dir/.test(l)), 'no path in any log');
  } finally { await t.stop(); }
});

const messageRow = (t: Awaited<ReturnType<typeof setup>>, id: string) =>
  t.rows<{ state: string; detail: string | null; body: string | null; attempts: number }>('SELECT state, detail, body, attempts FROM bot_messages WHERE id=?', id)[0];
const replyRows = (t: Awaited<ReturnType<typeof setup>>, id: string) =>
  t.rows<{ status: string; error: string | null }>('SELECT status, error FROM notices WHERE id LIKE ?', `bot:${id}#%`);
const cursor = (t: Awaited<ReturnType<typeof setup>>) =>
  (JSON.parse(t.rows<{ body: string }>('SELECT body FROM bot_session')[0]!.body) as { seq: number }).seq;

test('a pause is recorded when the message arrives, before the cursor moves, and holds at every later step (read 2, finding 18)', async () => {
  const t = await setup({ typesafeApiKey: JEV_KEY });
  try {
    // 1. Arrives while paused: settled in the same turn the gateway delivered it, with no content kept.
    await t.harness.behavior.setSettings({ intakePaused: true });
    const before = cursor(t);
    const paused = t.send({ content: 'Fix the dated marketing test #chore' });
    assert.deepEqual(messageRow(t, paused), { state: 'paused', detail: 'intake is paused', body: null, attempts: 0 });
    assert.equal(cursor(t), before + 1, 'the cursor moved only past a settled message');
    await t.harness.behavior.setSettings({ intakePaused: false });
    // Unpaused, restarted, and Discord replays everything: it is still settled.
    t.gw.replayFrom = 0;
    await t.restart();
    await t.online();
    await t.drain();
    assert.deepEqual(t.repliesIn(paused), []);
    assert.equal(messageRow(t, paused)!.state, 'paused');
    assert.equal(t.jevCalls(), 1, 'only the sentinel was ever classified');

    // 2. Paused while a message is being classified: the check at the commit settles it, with no reply and no record.
    t.http.control.hang = /systemone$/;
    const inFlight = t.send({ content: 'Fix the second dated test #chore' });
    await until(() => messageRow(t, inFlight)?.state === 'handling');
    await t.harness.behavior.setSettings({ intakePaused: true });
    t.http.control.hang = null;
    await t.restart();
    await t.online();
    await until(() => messageRow(t, inFlight)?.state === 'paused');
    assert.deepEqual(t.rows('SELECT id FROM intake_messages WHERE id=?', `discord:${inFlight}`), [], 'nothing was recorded for it');
    await t.harness.behavior.setSettings({ intakePaused: false });

    // 3. Paused after the reply was queued but before Discord took it: the reply fails and is never sent.
    let limited = 0;
    t.http.control.respond = call => (call.path.endsWith('/threads') && limited++ === 0
      ? new Response(JSON.stringify({ retry_after: 1, global: true }), { status: 429, headers: { 'content-type': 'application/json' } }) : undefined);
    const held = t.send({ content: 'Fix the third dated test #chore' });
    await until(() => replyRows(t, held)[0]?.status === 'pending' && limited === 1);
    await t.harness.behavior.setSettings({ intakePaused: true });
    await until(() => replyRows(t, held)[0]?.status === 'failed', 4000);
    assert.equal(replyRows(t, held)[0]!.error, 'Not sent: intake is paused');
    await t.harness.behavior.setSettings({ intakePaused: false });
    await t.drain();
    assert.deepEqual(t.repliesIn(held), [], 'not answered after the pause ended');
    for (const id of [paused, inFlight, held]) assert.ok(!t.http.replies().some(r => r.thread === id));
  } finally { await t.stop(); }
});

test('a Discord reply, a forward and a quote are refused on arrival and can never answer the bot\'s question (read 2, finding 17)', async () => {
  const t = await setup();
  try {
    const q = t.send({ content: 'Fix the css cleanup on the dashboard' });
    await until(() => t.repliesIn(q).length === 1);
    const signals = async () => (await t.status() as unknown as { intake: { signals: number } }).intake.signals;
    const before = await signals();
    const botMessage = '800000000000000001';
    // In the bot's thread, each of these carries "1" or "2": a pick, if it were read.
    const inThread = [
      t.send({ content: '1', channel_id: q, type: 19, message_reference: { message_id: botMessage }, referenced_message: { id: botMessage, author: { id: BOT_USER.id, bot: true }, content: 'Which is it?' } }),
      t.send({ content: '2', channel_id: q, type: 0, message_reference: { type: 0, message_id: botMessage } }),
      t.send({ content: '1', channel_id: q, referenced_message: null }),
      t.send({ content: '', channel_id: q, message_reference: { type: 1, message_id: '1' }, message_snapshots: [{ message: { content: '1' } }] }),
      t.send({ content: '> Deploy to production\n1', channel_id: q }),
    ];
    for (const id of inThread) {
      assert.equal(messageRow(t, id)!.state, 'refused', 'refused in the turn it arrived');
      assert.equal(messageRow(t, id)!.body, null, 'nothing of it is kept');
    }
    await until(() => t.repliesIn(q).length === 1 + inThread.length);
    for (const reply of t.repliesIn(q).slice(1)) assert.match(reply, /^\*\*Not read\.\*\* The bot reads only a message you typed yourself\./);
    assert.equal(await signals(), before, 'no pick was recorded');
    // The question is still open for a typed answer.
    t.send({ content: '2', channel_id: q });
    await until(() => t.repliesIn(q).some(r => /Route: chore → chores-reviews/.test(r)));
    assert.equal(await signals(), before + 1);

    // In the channel: a reply to someone is left alone in silence; a forward and a quote are told why.
    const reply = t.send({ content: 'Fix the dated marketing test #chore', type: 19, message_reference: { message_id: q }, referenced_message: { id: q, author: { id: AK }, content: 'x' } });
    const forward = t.send({ content: '', message_reference: { type: 1, message_id: q }, message_snapshots: [{ message: { content: 'Fix the dated marketing test #chore' } }] });
    const quote = t.send({ content: '> Fix the dated marketing test\n#chore' });
    const fenced = t.send({ content: 'Fix what this prints:\n```\n> npm test\n```\n#chore' });
    await until(() => t.repliesIn(fenced).length === 1 && t.repliesIn(forward).length === 1 && t.repliesIn(quote).length === 1);
    await t.drain();
    assert.deepEqual(t.repliesIn(reply), []);
    assert.ok(!t.http.threads().some(c => c.path.includes(reply)));
    for (const id of [forward, quote]) assert.match(t.repliesIn(id)[0]!, /^\*\*Not read\.\*\*/);
    assert.match(t.repliesIn(fenced)[0]!, /^\*\*Dry run\.\*\*/, 'a `>` inside code is not a quote');
    assert.deepEqual([reply, forward, quote].map(id => messageRow(t, id)!.state), ['refused', 'refused', 'refused']);
    // A thread the bot opened only to say "not read" is not one it listens in.
    t.send({ content: 'Fix the dated marketing test #chore', channel_id: forward });
    await t.drain();
    assert.equal(t.repliesIn(forward).length, 1);
    assert.deepEqual(t.rows('SELECT id FROM intake_messages WHERE id IN (?,?,?)', ...[reply, forward, quote].map(id => `discord:${id}`)), [], 'none was classified or recorded');
  } finally { await t.stop(); }
});

test('what is stored of a waiting message is a sealed envelope of five fields, dropped once it is settled (read 2, finding 13)', async () => {
  const t = await setup({ typesafeApiKey: JEV_KEY });
  try {
    const gh = `ghp_${'c'.repeat(36)}`;
    t.http.control.hang = /systemone$/;
    const m = t.send({
      content: `Fix the hook ${notifyHook} that leaks ${gh} and ${JEV_KEY} #chore`,
      attachments: [{ id: '1', url: `https://cdn.discordapp.com/attachments/1/2/dump.txt?token=${gh}` }],
      embeds: [{ description: `key ${gh}` }], mentions: [{ id: AK, username: 'ak' }],
      member: { nick: `nick ${gh}` }, nonce: gh, components: [{ custom_id: gh }],
    });
    // Stored in the turn it arrived, before anything is handled.
    const stored = messageRow(t, m)!;
    const envelope = JSON.parse(stored.body!) as Record<string, unknown>;
    assert.deepEqual(Object.keys(envelope).sort(), ['authorId', 'channelId', 'id', 'text', 'where']);
    assert.deepEqual({ ...envelope, text: null }, { id: m, channelId: CH, authorId: PETER, where: 'channel', text: null });
    assert.match(String(envelope.text), /^Fix the hook \S+ that leaks \S+ and \S+ #chore$/);
    const all = JSON.stringify(t.rows('SELECT * FROM bot_messages'));
    for (const secret of [gh, 'notify-token', JEV_KEY, 'cdn.discordapp.com', 'nick ']) assert.ok(!all.includes(secret), `${secret.slice(0, 12)}… was stored`);
    t.http.control.hang = null;
    await t.restart();
    await t.online();
    await until(() => t.repliesIn(m).length === 1);
    assert.equal(messageRow(t, m)!.body, null, 'the envelope is dropped once the message is settled');
    const everything = JSON.stringify([t.rows('SELECT * FROM bot_messages'), t.rows('SELECT * FROM bot_threads'), t.rows('SELECT * FROM notices'), t.rows('SELECT * FROM intake_messages'), t.logs, t.http.calls]);
    for (const secret of [gh, 'notify-token']) assert.ok(!everything.includes(secret), `${secret.slice(0, 12)}… escaped`);
  } finally { await t.stop(); }
});

test('a crash during the classifier call does nothing and loses nothing: the message is handled again and answered once (read 2, finding 10)', async () => {
  const t = await setup({ typesafeApiKey: JEV_KEY });
  try {
    t.http.control.hang = /systemone$/;
    const m = t.send({ content: 'Fix the dated marketing test #chore' });
    await until(() => messageRow(t, m)?.state === 'handling' && t.jevCalls() === 1);
    assert.deepEqual([t.http.threads().length, t.http.replies().length, replyRows(t, m).length], [0, 0, 0], 'nothing was done before the commit');
    t.http.control.hang = null;
    const buryOldLoad = await t.crash();
    await t.online();
    await until(() => t.repliesIn(m).length === 1);
    assert.deepEqual([messageRow(t, m)!.state, messageRow(t, m)!.attempts], ['replied', 2]);
    // The dead load's worker wakes up late. Its claim is gone: it can neither settle nor requeue the message.
    await buryOldLoad();
    await t.drain();
    assert.equal(messageRow(t, m)!.state, 'replied');
    assert.equal(t.repliesIn(m).length, 1, 'one reply');
    assert.equal(t.http.threads().filter(c => c.path.includes(m)).length, 1, 'one thread');
    assert.deepEqual(replyRows(t, m).map(r => r.status), ['sent']);
  } finally { await t.stop(); }
});

test('a correction teaches only when the work it names passes the registry and the route checks (read 2, finding 21)', async () => {
  const t = await setup();
  try {
    const signals = async () => { const i = (await t.status() as unknown as { intake: { signals: number; labelled: number } }).intake; return { signals: i.signals, labelled: i.labelled }; };
    const r = t.send({ content: 'Fix the dated marketing test #chore' });
    await until(() => t.repliesIn(r).length === 1);
    const before = await signals();
    // A seat this channel may not use, a work type the registry does not have, and work that is refused outright.
    t.send({ content: 'Actually #complex-backend', channel_id: r });
    t.send({ content: 'Actually #no-such-work', channel_id: r });
    t.send({ content: 'Actually merge it and deploy #ui-small', channel_id: r });
    await until(() => t.repliesIn(r).length === 4);
    for (const reply of t.repliesIn(r).slice(1)) assert.match(reply, /^\*\*No route\.\*\*/);
    assert.deepEqual(await signals(), before, 'a rejected correction is not a label');
    assert.deepEqual((await t.rpc<{ signals: unknown[] }>('learning.get')).signals, []);
    t.send({ content: 'Actually #ui-small', channel_id: r });
    await until(() => t.repliesIn(r).length === 5);
    assert.match(t.repliesIn(r)[4]!, /Route: ui-small → ui-author/);
    assert.equal((await signals()).signals, before.signals + 1);

    // The same holds for a pick: the option must still route when it is picked.
    const q = t.send({ content: 'Fix the css cleanup on the dashboard' });
    await until(() => t.repliesIn(q).length === 1);
    await t.setChannel({ ceiling: { seats: ['chores-reviews'], permissionMode: 'accept-edits', pullRequest: 'ready' } });
    t.send({ content: '1', channel_id: q });
    await until(() => t.repliesIn(q).length === 2);
    assert.match(t.repliesIn(q)[1]!, /^\*\*No route\.\*\*/);
    assert.equal((await signals()).signals, before.signals + 1, 'a pick that no longer routes is not a label');
    t.send({ content: '2', channel_id: q });
    await until(() => t.repliesIn(q).length === 3);
    assert.equal((await signals()).signals, before.signals + 2);
  } finally { await t.stop(); }
});

test('the bot\'s replies leave through the outbox: one global limit holds every bot request, and each reply is sent once (read 2, finding 20)', async () => {
  const t = await setup();
  try {
    let limited = 0;
    t.http.control.respond = call => (/^\/channels\/\d+\/messages$/.test(call.path) && limited++ === 0
      ? new Response(JSON.stringify({ retry_after: 1.2, global: true }), { status: 429, headers: { 'content-type': 'application/json' } }) : undefined);
    const a = t.send({ content: 'Fix the dated marketing test #chore' });
    await until(() => limited === 1);
    const during = t.http.calls.length;
    const b = t.send({ content: 'Fix the second dated test #chore' });
    await until(() => messageRow(t, b)?.state === 'replied');
    await new Promise(r => setTimeout(r, 300));
    assert.equal(t.http.calls.length, during, 'while Discord holds the bot, not even another message\'s thread start leaves');
    assert.deepEqual([replyRows(t, a)[0]!.status, replyRows(t, b)[0]!.status], ['pending', 'pending']);
    // `a` was posted twice: Discord refused the first unprocessed (429), so sending it again is safe.
    await until(() => t.repliesIn(a).length === 2 && t.repliesIn(b).length === 1, 5000);
    await t.drain();
    assert.deepEqual([t.repliesIn(a).length, t.repliesIn(b).length], [2, 1]);
    assert.deepEqual([...replyRows(t, a), ...replyRows(t, b)].map(r => r.status), ['sent', 'sent']);
    assert.ok(t.http.calls.every(c => c.path === '/gateway/bot' || c.auth === `Bot ${BOT_TOKEN}`));
  } finally { await t.stop(); }
});
