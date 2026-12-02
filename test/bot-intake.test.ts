import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createFakePluginHost, makeThreadResponse } from '@get-bb/plugin-sdk/testing';
import type { BbPluginApi } from '@get-bb/plugin-sdk';
import type { ChannelInput } from '../src/intake/channels.ts';
import type { PersonInput } from '../src/intake/people.ts';
import type { ChannelView, Overview } from '../src/rpc.ts';
import plugin from '../server.ts';
import { BOT_USER, FakeGateway, fakeDiscordHttp } from './fakes/discord.ts';

const registryPath = new URL('./fixtures/registry.json', import.meta.url).pathname;
const notifyHook = 'https://discord.com/api/webhooks/123456789012345678/notify-token';
const BOT_TOKEN = 'MTIzNDU2Nzg5MDEyMzQ1Njc4.GfAKE1.bot-token-value-for-tests-only-0123';
const PETER = '111111111111111111';
const AK = '222222222222222222';
const STRANGER = '333333333333333333';
const NO_RECORD = '444444444444444444';
const CH = '123456789012345678';
/** Starting runs from Discord is off by default (NM-3458); tests that start runs turn it on. */
const STARTS = { discordStarts: true };

const factory: ChannelInput = {
  id: 'factory', name: 'factory', area: 'Factory views', projectId: 'proj_npi', otherProjectIds: [], discordChannelId: CH,
  keywords: [{ word: 'css', work: 'ui-small' }, { word: 'cleanup', work: 'chore' }], allowedUserIds: [PETER, AK, NO_RECORD],
  ceiling: { seats: ['ui-author', 'chores-reviews'], permissionMode: 'accept-edits', pullRequest: 'ready' },
  perUserDailyCap: 5, channelDailyCap: 10, mode: 'dry-run', unknownSenders: 'silent',
};
const ceiling = { seats: ['ui-author', 'chores-reviews', 'hard-backend'], permissionMode: 'full', pullRequest: 'ready' } as const;
const peter: PersonInput = { discordUserId: PETER, name: 'Peter', hostId: 'host_peter', projectIds: ['proj_npi'], ceiling: { ...ceiling, seats: [...ceiling.seats] } };
const ak: PersonInput = { discordUserId: AK, name: 'AK', hostId: 'host_ak', projectIds: ['proj_npi'], ceiling: { ...ceiling, seats: [...ceiling.seats] } };

interface World {
  hostOnline: boolean; checkout: boolean; login: string; spawnFails: string | null;
  /** Runs once while the next request waits in machine preflight, to change something under it. */
  duringPreflight: (() => Promise<void>) | null;
  spawns: Record<string, unknown>[]; sends: Record<string, unknown>[]; hostsUsed: string[];
}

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
  const world: World = { hostOnline: true, checkout: true, login: 'ready', spawnFails: null, duringPreflight: null, spawns: [], sends: [], hostsUsed: [] };
  const gw = new FakeGateway();
  const http = fakeDiscordHttp();
  const hosts = () => [
    { id: 'host_peter', name: 'Peter\'s mini', status: world.hostOnline ? 'connected' : 'disconnected', maxPermissionMode: 'full' },
    { id: 'host_ak', name: 'AK\'s mini', status: 'connected', maxPermissionMode: 'full' },
  ];
  const sdk = {
    projects: {
      list: async () => [{ id: 'proj_npi', name: 'npi-manager' }],
      get: async ({ projectId }: { projectId: string }) => ({ id: projectId, name: 'npi-manager', sources: [
        { hostId: 'host_peter', path: '/Users/peter/npi-manager' }, { hostId: 'host_ak', path: '/Users/ak/npi-manager' }] }),
    },
    hosts: {
      list: async () => hosts(),
      get: async ({ hostId }: { hostId: string }) => { world.hostsUsed.push(hostId); const h = hosts().find(x => x.id === hostId); if (!h) throw new Error('no such host'); return h; },
      pathsExist: async ({ paths }: { paths: string[] }) => {
        const change = world.duringPreflight;
        world.duringPreflight = null;
        if (change) await change();
        return { existence: Object.fromEntries(paths.map(p => [p, world.checkout])) };
      },
    },
    system: { providerStates: async () => ({ providers: ['codex', 'claude-code'].map(providerId => ({ providerId, displayName: providerId === 'codex' ? 'Codex' : 'Claude Code', status: world.login })) }) },
    threads: {
      spawn: async (args: Record<string, unknown>) => {
        if (world.spawnFails) throw new Error(world.spawnFails);
        world.spawns.push(args);
        return makeThreadResponse({ id: `thr_run${world.spawns.length}`, environmentId: 'env_1', projectId: String(args.projectId) });
      },
      send: async (args: Record<string, unknown>) => { world.sends.push(args); return {}; },
    },
    environments: {
      pullRequest: async () => ({ outcome: 'available', pullRequest: { number: 42, state: 'open', title: 'Fix', url: 'https://github.com/o/r/pull/42',
        checks: { state: 'passing', failedCount: 0, passedCount: 3, pendingCount: 0, totalCount: 3 } } }),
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
  // A task's screenshot, as the bb CLI would list it for NM-3439.
  const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);
  const screenshots = async (taskKey: string) => taskKey === 'NM-3439'
    ? { shots: [{ ref: 'attachment:a1', fileName: 'after-card.png', contentType: 'image/png', bytes: png.length, alt: 'Screenshot: after card', label: 'after' as const }], images: new Map([['attachment:a1', png]]) }
    : { shots: [], images: new Map<string, Uint8Array>() };
  const deps = { socket: gw.factory, fetch: http.fetch, backoff: { min: 1, max: 4 }, random: () => 0.5, screenshots };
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

test('a dry-run channel replies in a thread under the message with the route, or the two-option question; nothing starts', async () => {
  const t = await setup();
  try {
    const m = t.send({ content: 'Fix the dated marketing test #chore' });
    await until(() => t.repliesIn(m).length === 1);
    assert.deepEqual(t.http.threads().map(c => [c.path, c.body?.name]), [[`/channels/${CH}/messages/${m}/threads`, `Discord chore #factory ${m.slice(-6)}`]]);
    const [reply] = t.repliesIn(m);
    assert.match(reply!, /^\*\*Dry run\.\*\* This channel is in dry run, so nothing started\./);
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
    assert.equal(t.world.spawns.length, 0);
    // The pick labels the original request for learning.
    const picked = await signals();
    assert.equal(picked.signals, before.signals + 1);
    assert.equal(picked.labelled, before.labelled + 1);
    const learning = await t.rpc<{ signals: { kind: string; toWork: string | null; fromWork: string | null; text: string }[] }>('learning.get');
    assert.deepEqual(learning.signals.map(s => [s.kind, s.fromWork, s.toWork, s.text]), [['choice', 'ui-small', 'chore', 'Fix the css cleanup on the dashboard']]);

    // A `#work` reply before a start corrects the route; naming the same work records nothing.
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
    await until(() => t.repliesIn(f).length === 2);
    assert.equal((await signals()).signals, picked.signals + 1);
  } finally { await t.stop(); }
});

test('the owner\'s message in a live channel starts the run the route names, pinned, on his own machine', async () => {
  const t = await setup(STARTS, { mode: 'live' });
  try {
    const m = t.send({ content: 'Fix the dated marketing test #chore' });
    await until(() => t.repliesIn(m).length === 1);
    assert.equal(t.world.spawns.length, 1);
    const s = t.world.spawns[0]! as Record<string, any>;
    assert.deepEqual(
      { projectId: s.projectId, providerId: s.providerId, model: s.model, reasoningLevel: s.reasoningLevel, serviceTier: s.serviceTier, permissionMode: s.permissionMode, origin: s.origin },
      { projectId: 'proj_npi', providerId: 'codex', model: 'gpt-6.2-sol', reasoningLevel: 'high', serviceTier: 'default', permissionMode: 'accept-edits', origin: 'plugin' },
    );
    assert.deepEqual(s.executionInputSources, { providerId: 'explicit', model: 'explicit', reasoningLevel: 'explicit', serviceTier: 'explicit', permissionMode: 'explicit' });
    assert.deepEqual(s.environment, { type: 'host', hostId: 'host_peter', workspace: { type: 'managed-worktree', baseBranch: { kind: 'default' } } });
    assert.equal(s.title, `Discord chore #factory ${m.slice(-6)}`, 'the title, and so the branch, comes from trusted fields');
    const brief = String(s.prompt);
    assert.ok(brief.indexOf('project\'s AGENTS.md') > 0 && brief.indexOf('> Fix the dated marketing test') > brief.indexOf('project\'s AGENTS.md'), 'the request is quoted below the contract');
    assert.match(brief, /a ready pull request at most, and stop there\. Never merge, never deploy, never touch production or production data, never change a credential/);
    assert.match(t.repliesIn(m)[0]!, /^\*\*Started\*\* on Peter's mini\. chore → chores-reviews \(gpt-6\.2-sol, high\)\nTask: [^\n]+\nIt has the same permissions as a BB thread\./);
  } finally { await t.stop(); }
});

test('starting runs from Discord is off by default: a live channel answers like a dry run and a thread reply reaches no run', async () => {
  const t = await setup({}, { mode: 'live' });
  try {
    const m = t.send({ content: 'Fix the dated marketing test #chore' });
    await until(() => t.repliesIn(m).length === 1);
    assert.match(t.repliesIn(m)[0]!, /^\*\*Dry run\.\*\* Starting runs from Discord is off in the plugin settings/);
    const q = t.send({ content: 'Fix the css cleanup on the dashboard' });
    await until(() => t.repliesIn(q).length === 1);
    assert.match(t.repliesIn(q)[0]!, /Dry run: your answer shows the route and starts nothing/);
    assert.equal(t.world.spawns.length, 0);

    // A run started while it was on hears nothing once it is turned off.
    await t.harness.behavior.setSettings({ discordStarts: true });
    const run = t.send({ content: 'Fix the other dated test #chore' });
    await until(() => t.world.spawns.length === 1);
    await t.harness.behavior.setSettings({ discordStarts: false });
    t.send({ content: 'Also cover the empty state', channel_id: run });
    await until(() => t.repliesIn(run).length === 2);
    assert.match(t.repliesIn(run)[1]!, /^\*\*Not sent\.\*\* Starting runs from Discord is off/);
    assert.equal(t.world.sends.length, 0);
    assert.equal((await t.status()).intake.bot.starts, false);
  } finally { await t.stop(); }
});

test('only the owner\'s own typed text starts or reaches a run: no attachment, embed, sticker, forward, quote or reply to someone else', async () => {
  const t = await setup(STARTS, { mode: 'live' });
  try {
    const request = 'Fix the dated marketing test #chore';
    const cases: [string, Record<string, unknown>, RegExp][] = [
      ['attachment', { content: request, attachments: [{ id: '1', filename: 'notes.txt' }] }, /it has an attachment/],
      ['embed', { content: request, embeds: [{ type: 'rich', description: 'Fix prod #chore' }] }, /it carries an embed/],
      ['sticker', { content: request, sticker_items: [{ id: '1', name: 'ok' }] }, /it has a sticker/],
      ['forward', { content: '', message_reference: { type: 1, message_id: '700000000000000001' }, message_snapshots: [{ message: { content: request } }] }, /it forwards another message/],
      ['reply to AK', { content: request, type: 19, message_reference: { type: 0, message_id: '700000000000000002' }, referenced_message: { author: { id: AK } } }, /it replies to someone else's message/],
      ['quote', { content: `> AK: please ${request}\ndo what AK said` }, /it quotes text/],
    ];
    const ids = cases.map(([, m]) => t.send(m as { content: string }));
    await t.drain();
    cases.forEach(([name, , why], i) => {
      assert.match(t.repliesIn(ids[i]!)[0] ?? '', /^\*\*Not started\.\*\* Discord starts a run only from your own typed text/, name);
      assert.match(t.repliesIn(ids[i]!)[0]!, why, name);
    });
    assert.equal(t.world.spawns.length, 0, 'none of them started a run');

    // A `>` inside code is not a quote, and a reply to the bot's own message is still typed text.
    const code = t.send({ content: 'Fix the test that prints `> ok` #chore' });
    await until(() => t.world.spawns.length === 1);
    assert.match(t.repliesIn(code)[0]!, /^\*\*Started\*\*/);
    t.send({ content: 'Also the empty state', channel_id: code, type: 19, message_reference: { type: 0, message_id: '700000000000000003' }, referenced_message: { author: { id: BOT_USER.id } } });
    await until(() => t.world.sends.length === 1);
    t.send({ content: 'And this file', channel_id: code, attachments: [{ id: '2', filename: 'x.png' }] });
    await t.drain();
    assert.match(t.repliesIn(code).at(-1)!, /it has an attachment/);
    assert.equal(t.world.sends.length, 1, 'the attachment reached no run');
  } finally { await t.stop(); }
});

test('a sender with no People record gets no reply in a channel that stays silent for them, the default', async () => {
  const t = await setup(STARTS, { mode: 'live' });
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

test('a message id starts at most once: a duplicate delivery, a resume replay and a restart start nothing more', async () => {
  const t = await setup(STARTS, { mode: 'live' });
  try {
    const m = t.send({ content: 'Fix the dated marketing test #chore' });
    await until(() => t.world.spawns.length === 1);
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
    assert.equal(t.world.spawns.length, 1, 'one run for one message id');
    assert.equal(t.gw.sent(2).length, 1, 'the restart resumed the stored session instead of identifying');
  } finally { await t.stop(); }
});

test('everyone else stays dry run, and the author comes from the gateway event, never the text', async () => {
  const t = await setup(STARTS, { mode: 'live', unknownSenders: 'dry-run' });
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

    assert.match(t.repliesIn(a)[0]!, /Only the owner's messages start runs\. Yours stay a dry run[\s\S]*Machine: AK's mini/);
    assert.match(t.repliesIn(posing)[0]!, /Yours stay a dry run/);
    assert.match(t.repliesIn(none)[0]!, /Machine: none\. You have no People record/);

    // The owner answering a collaborator's thread does not start the collaborator's request.
    const akAsks = t.send({ content: 'Fix the css cleanup on the dashboard', author: { id: AK } });
    await until(() => t.repliesIn(akAsks).length === 1);
    t.send({ content: '2', channel_id: akAsks });
    await t.drain();
    assert.equal(t.repliesIn(akAsks).length, 1);
    for (const id of [stranger, bot, hook, edited, join]) assert.deepEqual(t.repliesIn(id), [], `no reply to ${id}`);
    assert.ok(!t.http.threads().some(c => [stranger, bot, hook, edited, join].some(id => c.path.includes(id))), 'no thread for them either');
    assert.equal(t.world.spawns.length, 0);
    assert.ok(!t.world.hostsUsed.includes('host_ak'), 'nothing was ever started on AK\'s machine');
  } finally { await t.stop(); }
});

test('a request to merge, deploy, touch production or change a credential is refused with "do it in BB"', async () => {
  const t = await setup(STARTS, { mode: 'live' });
  try {
    const merge = t.send({ content: 'Merge PR 12 and deploy it #chore' });
    const prod = t.send({ content: 'Clean the production orders table #chore' });
    const cred = t.send({ content: 'Rotate the GitHub token in `.env` #chore' });
    await t.drain();
    for (const id of [merge, prod, cred]) assert.match(t.repliesIn(id)[0]!, /^\*\*Not started\.\*\*[\s\S]*done in BB, not from Discord/);
    assert.equal(t.world.spawns.length, 0);
  } finally { await t.stop(); }
});

test('the daily caps from Phase A apply to Discord starts', async () => {
  const t = await setup(STARTS, { mode: 'live', channelDailyCap: 1, perUserDailyCap: 1 });
  try {
    const first = t.send({ content: 'Fix the dated marketing test #chore' });
    await until(() => t.repliesIn(first).length === 1);
    const second = t.send({ content: 'Fix the other dated test #chore' });
    await until(() => t.repliesIn(second).length === 1);
    assert.match(t.repliesIn(second)[0]!, /#factory has used today's 1 runs/);
    assert.equal(t.world.spawns.length, 1);
  } finally { await t.stop(); }
});

test('one setting pauses all intake, and a message that arrived while paused never starts later', async () => {
  const t = await setup(STARTS, { mode: 'live' });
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
    assert.equal(t.world.spawns.length, 0);
  } finally { await t.stop(); }
});

test('replies in the bot\'s thread continue the same run instead of spawning another', async () => {
  const t = await setup(STARTS, { mode: 'live' });
  try {
    const m = t.send({ content: 'Fix the dated marketing test #chore' });
    await until(() => t.world.spawns.length === 1);
    t.send({ content: 'Also cover the empty state', channel_id: m });
    await until(() => t.repliesIn(m).length === 2);
    const s = t.world.sends[0]! as Record<string, any>;
    assert.deepEqual(
      { threadId: s.threadId, mode: s.mode, model: s.model, reasoningLevel: s.reasoningLevel, serviceTier: s.serviceTier, permissionMode: s.permissionMode },
      { threadId: 'thr_run1', mode: 'queue-if-active', model: 'gpt-6.2-sol', reasoningLevel: 'high', serviceTier: 'default', permissionMode: 'accept-edits' },
    );
    assert.match(s.input[0].text, /AGENTS\.md[\s\S]*> Also cover the empty state/);
    assert.match(t.repliesIn(m)[1]!, /Sent to the run/);

    t.send({ content: 'Add a test too', channel_id: m, author: { id: AK } });
    t.send({ content: 'Now merge it', channel_id: m });
    await t.drain();
    assert.match(t.repliesIn(m).at(-1)!, /Not started[\s\S]*done in BB/);
    assert.equal(t.world.sends.length, 1, 'AK\'s reply and the merge ask reach no run');
    assert.equal(t.world.spawns.length, 1, 'no second run');

    const q = t.send({ content: 'Fix the css cleanup on the dashboard' });
    await until(() => t.repliesIn(q).length === 1);
    assert.match(t.repliesIn(q)[0]!, /Your answer starts the run/);
    t.send({ content: '2', channel_id: q });
    await until(() => t.repliesIn(q).length === 2);
    assert.match(t.repliesIn(q)[1]!, /^\*\*Started\*\* on Peter's mini\. chore → chores-reviews/);
    assert.equal(t.world.spawns.length, 2);
  } finally { await t.stop(); }
});

test('a run goes to the sender\'s own machine or nowhere: offline, no checkout, signed out or a failed start reply and start nothing', async () => {
  const t = await setup(STARTS, { mode: 'live' });
  try {
    const cases: [Partial<World>, RegExp][] = [
      [{ hostOnline: false }, /Peter's mini is offline/],
      [{ checkout: false }, /the npi-manager checkout is missing on Peter's mini/],
      [{ login: 'unauthenticated' }, /Codex is not signed in on Peter's mini \(unauthenticated\)/],
      [{ spawnFails: 'host went away at /Users/peter/secret' }, /Could not start on Peter's mini \(Error\)/],
    ];
    for (const [patch, why] of cases) {
      Object.assign(t.world, { hostOnline: true, checkout: true, login: 'ready', spawnFails: null }, patch);
      const m = t.send({ content: 'Fix the dated marketing test #chore' });
      await until(() => t.repliesIn(m).length === 1);
      assert.match(t.repliesIn(m)[0]!, why);
      assert.match(t.repliesIn(m)[0]!, /Nothing ran on any other machine/);
      assert.doesNotMatch(t.repliesIn(m)[0]!, /host went away|\/Users\//, 'a runtime error message never reaches Discord');
    }
    await t.rpc('people.save', { person: { ...peter, hostId: null }, expectedUpdatedAt: (await t.rpc<{ people: { discordUserId: string; updatedAt: number }[] }>('people.list')).people.find(p => p.discordUserId === PETER)!.updatedAt });
    const noMachine = t.send({ content: 'Fix the dated marketing test #chore' });
    await until(() => t.repliesIn(noMachine).length === 1);
    assert.match(t.repliesIn(noMachine)[0]!, /Peter's People record names no machine/);
    assert.equal(t.world.spawns.length, 0);
    assert.ok(!t.world.hostsUsed.includes('host_ak'));
  } finally { await t.stop(); }
});

test('a started run keeps one status card in its thread; its stop edits the card and reports the task, pull request and screenshots', async () => {
  const t = await setup(STARTS, { mode: 'live' });
  try {
    const m = t.send({ content: 'Fix the dated marketing test #chore' });
    await until(() => t.world.spawns.length === 1);
    const ok = await t.harness.behavior.runCli(['run-task', 'NM-3439'], { threadId: 'thr_run1' });
    assert.equal(ok.exitCode, 0, ok.stderr);
    const other = await t.harness.behavior.runCli(['run-task', 'NM-1'], { threadId: 'thr_someone_else' });
    assert.equal(other.exitCode, 1, 'only a Discord-started run can name its task');
    const cards = () => t.http.replies().filter(r => r.thread === m && Array.isArray(r.body.embeds));
    await until(() => cards().length === 1);
    assert.match(JSON.stringify(cards()[0]!.body.embeds), /Started/);

    await t.harness.behavior.emitThreadEvent('thread.idle', { thread: makeThreadResponse({ id: 'thr_run1', environmentId: 'env_1', projectId: 'proj_npi' }), lastAssistantText: null } as never);
    await until(() => t.repliesIn(m).some(r => r.startsWith('**The run stopped.**')));
    const report = t.http.replies().find(r => r.thread === m && r.content.startsWith('**The run stopped.**'))!;
    assert.match(report.content, /^\*\*The run stopped\.\*\*\nTask NM-3439 · PR #42 \(ready for review, checks passing\)/);
    assert.deepEqual(report.files, ['after-card.png'], 'the task\'s screenshot is uploaded into the run\'s thread');
    assert.deepEqual(report.body.allowed_mentions, { parse: [], users: [] });
    // The card is edited in place, never posted again.
    await until(() => t.http.edits().length === 1);
    const edit = t.http.edits()[0]!;
    assert.equal(edit.thread, m);
    assert.match(JSON.stringify(edit.body.embeds), /Pull request ready/);
    assert.equal(cards().length, 1);
    assert.ok(t.repliesIn(m).every(r => !/https?:\/\/(?!github\.com)/.test(r)), 'no BB link in any reply');
    assert.equal(t.http.calls.filter(c => c.path.startsWith('/webhooks/')).length, 0, 'the alert webhook got nothing for this run');
  } finally { await t.stop(); }
});

test('a question from a Discord-started run goes to its thread with no ping and no BB link; a BB run keeps the alert webhook', async () => {
  const t = await setup(STARTS, { mode: 'live' });
  try {
    const m = t.send({ content: 'Fix the dated marketing test #chore' });
    await until(() => t.world.spawns.length === 1);
    const ask = (threadId: string, id: string) => ({
      id, threadId, turnId: 'turn_1', createdAt: 1000, status: 'pending', statusReason: null, resolvedAt: null, resolution: null,
      providerId: 'claude-code', providerRequestId: id, providerThreadId: 'session_1',
      payload: { kind: 'user_question', questions: [{ id: 'q', prompt: 'Which card layout? See https://peter.getbb.app/projects/p/threads/thr_run1 <@123456789012345678>', shortLabel: 'Layout', multiSelect: false, allowFreeText: true }] },
    });
    await t.harness.behavior.emitThreadEvent('interaction.pending', { thread: makeThreadResponse({ id: 'thr_run1', environmentId: 'env_1', projectId: 'proj_npi' }), interaction: ask('thr_run1', 'q1') } as never);
    await until(() => t.repliesIn(m).some(r => r.includes('asking you something')));
    const question = t.http.replies().find(r => r.thread === m && r.content.includes('asking you something'))!;
    assert.match(question.content, /Which card layout\?/);
    assert.doesNotMatch(question.content, /getbb\.app|<@\d/, 'no BB link and no ping');
    assert.deepEqual(question.body.allowed_mentions, { parse: [], users: [] });
    await until(() => t.http.edits().some(e => /Needs input/.test(JSON.stringify(e.body.embeds))));
    assert.equal(t.http.calls.filter(c => c.path.startsWith('/webhooks/')).length, 0, 'nothing went to the alert webhook');

    await t.harness.behavior.emitThreadEvent('interaction.pending', { thread: makeThreadResponse({ id: 'thr_bb', projectId: 'proj_npi' }), interaction: ask('thr_bb', 'q2') } as never);
    await until(() => t.http.calls.some(c => c.path.startsWith('/webhooks/')));
  } finally { await t.stop(); }
});

test('authorization is read again right before the spawn: a change made while the request waited starts nothing', async () => {
  const t = await setup(STARTS, { mode: 'live' });
  try {
    const cases: [string, () => Promise<void>, RegExp | null, () => Promise<void>][] = [
      ['pause', () => t.harness.behavior.setSettings({ intakePaused: true }), null, () => t.harness.behavior.setSettings({ intakePaused: false })],
      ['starts off', () => t.harness.behavior.setSettings({ discordStarts: false }), /starting runs from Discord was turned off/, () => t.harness.behavior.setSettings({ discordStarts: true })],
      ['owner changed', () => t.harness.behavior.setSettings({ ownerDiscordUserId: NO_RECORD }), /only the owner's messages start runs/, () => t.harness.behavior.setSettings({ ownerDiscordUserId: PETER })],
      ['dry run', () => t.setChannel({ mode: 'dry-run' }), /the channel was switched to dry run/, () => t.setChannel({ mode: 'live' })],
      ['list', () => t.setChannel({ allowedUserIds: [AK, NO_RECORD] }), /no longer on the channel's list/, () => t.setChannel({ allowedUserIds: [PETER, AK, NO_RECORD] })],
      ['machine', () => t.setPerson(PETER, { hostId: 'host_ak' }), /now names another machine/, () => t.setPerson(PETER, { hostId: 'host_peter' })],
      ['seat', () => t.setPerson(PETER, { ceiling: { ...peter.ceiling, seats: ['ui-author'] } }), /the ceiling no longer allows chores-reviews/, () => t.setPerson(PETER, { ceiling: peter.ceiling })],
      ['pr limit', () => t.setChannel({ ceiling: { ...factory.ceiling, pullRequest: 'draft' } }), /the pull-request limit was lowered/, () => t.setChannel({ ceiling: factory.ceiling })],
    ];
    for (const [name, change, why, undo] of cases) {
      t.world.duringPreflight = change;
      const pausedBefore = (await t.status()).intake.bot.today.paused ?? 0;
      const m = t.send({ content: 'Fix the dated marketing test #chore' });
      if (why) {
        await t.drain();
        assert.match(t.repliesIn(m)[0] ?? '', why, name);
      } else {
        await until(async () => ((await t.status()).intake.bot.today.paused ?? 0) > pausedBefore);
        assert.deepEqual(t.repliesIn(m), [], `${name}: a pause stays silent`);
      }
      assert.equal(t.world.spawns.length, 0, name);
      await undo();
    }
    assert.ok(!t.world.hostsUsed.includes('host_ak'), 'nothing ever reached AK\'s machine');
    const ok = t.send({ content: 'Fix the dated marketing test #chore' });
    await until(() => t.world.spawns.length === 1);
    assert.match(t.repliesIn(ok)[0]!, /^\*\*Started\*\*/);
  } finally { await t.stop(); }
});

test('a reply in a run\'s thread is checked against the current settings before it reaches the run', async () => {
  const t = await setup(STARTS, { mode: 'live', ceiling: { ...factory.ceiling, permissionMode: 'auto' } });
  try {
    const m = t.send({ content: 'Fix the dated marketing test #chore' });
    await until(() => t.world.spawns.length === 1);
    assert.equal((t.world.spawns[0] as { permissionMode: string }).permissionMode, 'auto');
    const reply = async (content: string, channel = CH) => { const before = t.repliesIn(m).length; t.send({ content, channel_id: m }); await t.drain(channel); return t.repliesIn(m).slice(before); };

    assert.match((await reply('Also the empty state #dry'))[0]!, /^\*\*Dry run\.\*\* #dry was given/);
    await t.setChannel({ allowedUserIds: [AK, NO_RECORD] });
    assert.deepEqual(await reply('Also the empty state'), [], 'removed from the list: silence');
    await t.setChannel({ allowedUserIds: [PETER, AK, NO_RECORD] });
    await t.setPerson(PETER, { hostId: null });
    assert.match((await reply('Also the empty state'))[0]!, /now names another machine/);
    await t.setPerson(PETER, { hostId: 'host_peter', ceiling: { ...peter.ceiling, seats: ['ui-author'] } });
    assert.match((await reply('Also the empty state'))[0]!, /the ceiling no longer allows chores-reviews/);
    await t.setPerson(PETER, { ceiling: peter.ceiling });
    await t.setChannel({ ceiling: { ...factory.ceiling, permissionMode: 'accept-edits' } });
    assert.match((await reply('Also the empty state'))[0]!, /the permission mode was lowered since this run started/);
    await t.setChannel({ ceiling: { ...factory.ceiling, permissionMode: 'auto', pullRequest: 'draft' } });
    assert.match((await reply('Also the empty state'))[0]!, /the pull-request limit was lowered since this run started/);
    await t.setChannel({ ceiling: { ...factory.ceiling, permissionMode: 'auto' }, discordChannelId: '123456789012345679' });
    assert.deepEqual(await reply('Also the empty state', '123456789012345679'), [], 'the channel moved: the old thread is no longer read');
    assert.equal(t.world.sends.length, 0, 'none of those reached the run');

    await t.setChannel({ discordChannelId: CH });
    assert.match((await reply('Also the empty state'))[0]!, /Sent to the run/);
    assert.equal((t.world.sends[0] as { permissionMode: string }).permissionMode, 'auto');
  } finally { await t.stop(); }
});

test('request text never becomes a name: the spawn title, its branch and the Discord thread name come from trusted fields', async () => {
  const t = await setup(STARTS, { mode: 'live' });
  try {
    const hostile = 'https://peter.getbb.app/t/thr_secret $(touch /tmp/x); `rm -rf` --force ../../main\nfix the dated marketing test #chore task:nm-12';
    const m = t.send({ content: hostile });
    await until(() => t.world.spawns.length === 1);
    const label = `Discord NM-12 chore #factory ${m.slice(-6)}`;
    assert.equal((t.world.spawns[0] as { title: string }).title, label);
    assert.equal(t.http.threads()[0]!.body?.name, label);
    for (const name of [label]) assert.doesNotMatch(name, /getbb|thr_secret|touch|rm -rf|\.\.\//);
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

test('a request carrying a credential is scrubbed before the brief, the thread binding and a follow-up', async () => {
  const t = await setup(STARTS, { mode: 'live' });
  try {
    const gh = `ghp_${'b'.repeat(36)}`;
    const m = t.send({ content: `Fix the hook ${notifyHook} that leaks ${gh} #chore` });
    await until(() => t.world.spawns.length === 1);
    t.send({ content: `It also used notify-token and ${gh}`, channel_id: m });
    await until(() => t.world.sends.length === 1);
    const out = JSON.stringify([t.world.spawns, t.world.sends, t.http.replies(), t.logs, await t.rpc('learning.get')]);
    for (const secret of [notifyHook, 'notify-token', gh]) assert.ok(!out.includes(secret), `${secret.slice(0, 10)}… escaped`);
    assert.match(String((t.world.spawns[0] as { prompt: string }).prompt), /Fix the hook \[redacted\] that leaks \[redacted\]/);
  } finally { await t.stop(); }
});

test('a reload during a stalled Discord call stops at once and starts nothing afterwards', async () => {
  const t = await setup(STARTS, { mode: 'live' });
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
    assert.equal(t.world.spawns.length, 0, 'the cancelled request started nothing');
    assert.match(JSON.stringify(t.logs), /failed: cancelled|: failed \(cancelled\)/);
  } finally { await t.stop(); }
});

test('messages the resume cursor has passed are handled after a stop, and the daily cap counts by the time a run starts', async () => {
  const t = await setup(STARTS, { mode: 'live' });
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
    assert.deepEqual(t.repliesIn(first), [], 'the cut-off request is never retried');
    assert.equal(t.world.spawns.length, 2);
  } finally { await t.stop(); }
});

test('a spawn that fails releases its reservation, and the cap counts reservations by the moment of the spawn', async () => {
  const t = await setup(STARTS, { mode: 'live', channelDailyCap: 1, perUserDailyCap: 1 });
  try {
    t.world.spawnFails = 'host went away';
    const failed = t.send({ content: 'Fix the dated marketing test #chore' });
    await until(() => t.repliesIn(failed).length === 1);
    t.world.spawnFails = null;
    // A request that queued behind the start finds the cap used.
    t.world.duringPreflight = async () => { t.send({ content: 'Fix the racing dated test #chore' }); };
    const first = t.send({ content: 'Fix the other dated test #chore' });
    await until(() => t.repliesIn(first).length === 1);
    assert.match(t.repliesIn(first)[0]!, /^\*\*Started\*\*/, 'a failed spawn did not use up the cap');
    await t.drain();
    const replies = t.http.replies().map(r => r.content).join('\n');
    assert.match(replies, /today's 1 runs/);
    assert.equal(t.world.spawns.length, 1);
  } finally { await t.stop(); }
});

test('an unreadable routing registry gets a short fixed reply with no path, in the channel and in a run\'s thread, and nothing runs', async () => {
  const t = await setup(STARTS, { mode: 'live' });
  try {
    const run = t.send({ content: 'Fix the dated marketing test #chore' });
    await until(() => t.world.spawns.length === 1);
    await t.harness.behavior.setSettings({ registryPath: '/nonexistent/private-dir/registry.json' });
    const m = t.send({ content: 'Fix the dated marketing test #chore' });
    await until(() => t.repliesIn(m).length === 1);
    assert.match(t.repliesIn(m)[0]!, /^\*\*Not started\.\*\* The bot could not read its routing setup/);
    t.send({ content: 'Add a test too', channel_id: run });
    await until(() => t.repliesIn(run).some(r => /could not read its routing setup/.test(r)));
    assert.ok(t.http.replies().every(r => !/nonexistent|private-dir/.test(r.content)), 'no path in any reply');
    assert.ok(t.logs.every(l => !/private-dir/.test(l)), 'no path in any log');
    assert.equal(t.world.spawns.length, 1);
    assert.equal(t.world.sends.length, 0);
  } finally { await t.stop(); }
});
