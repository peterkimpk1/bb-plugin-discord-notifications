import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createFakePluginHost } from '@get-bb/plugin-sdk/testing';
import type { BbPluginApi } from '@get-bb/plugin-sdk';
import type { ChannelInput } from '../src/intake/channels.ts';
import type { PersonInput } from '../src/intake/people.ts';
import type { ChannelView, Overview } from '../src/rpc.ts';
import plugin from '../server.ts';
import { FakeGateway, fakeDiscordHttp } from './fakes/discord.ts';

const registryPath = new URL('./fixtures/registry.json', import.meta.url).pathname;
const notifyHook = 'https://discord.com/api/webhooks/123456789012345678/notify-token';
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
    world, gw, http, rpc, send, drain, repliesIn, setChannel, setPerson, status, online, logs,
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
    // A forwarded answer from someone else teaches nothing.
    const f = t.send({ content: 'Fix the css cleanup on the dashboard' });
    await until(() => t.repliesIn(f).length === 1);
    t.send({ content: '1', channel_id: f, message_reference: { type: 1, message_id: '1' }, message_snapshots: [{ message: { content: '1' } }] });
    await t.drain();
    assert.equal(t.repliesIn(f).length, 1, 'a forward is not answered');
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

test('messages the resume cursor has passed are handled after a stop', async () => {
  const t = await setup();
  try {
    // The first request stalls; two more arrive and the gateway's cursor moves past them.
    t.http.control.hang = /\/threads$/;
    const first = t.send({ content: 'Fix the dated marketing test #chore' });
    await until(() => t.http.threads().length === 1);
    const later = [t.send({ content: 'Fix the second dated test #chore' }), t.send({ content: 'Fix the third dated test #chore' })];
    await new Promise(r => setTimeout(r, 20));
    await t.restart();
    t.http.control.hang = null;
    await t.online();
    await until(() => later.every(id => t.repliesIn(id).length === 1));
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
