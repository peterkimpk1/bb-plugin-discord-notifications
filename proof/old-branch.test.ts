/**
 * NM-3472 proof: the review findings 1, 2, 3, 9, 12, 15, 17, 18, 19 and 22 (reads 1 and 2 of NM-3439)
 * as scenarios on the rejected branch origin/feat/NM-3439-live-starts (2fed000). `proof/run.sh` copies
 * this file into a throwaway worktree of that branch and runs it there; every test is expected to
 * fail. The harness below is that branch's own (test/bot-intake.test.ts), with two additions: a spawn
 * whose answer is lost after BB created the thread, and a registry copy a test may change.
 * test/bot-starts.test.ts runs the same scenarios against this build, where they pass, except
 * findings 15 and 19: a run's result and its screenshots in Discord moved to NM-3459 with the rest
 * of run reporting (NM-3565, decision A), so this build has no scenario for them.
 */
import { test } from 'node:test';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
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
  /** BB creates the thread, and the answer to the spawn call is lost. */
  spawnLost: boolean;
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
  const world: World = { hostOnline: true, checkout: true, login: 'ready', spawnFails: null, spawnLost: false, duringPreflight: null, spawns: [], sends: [], hostsUsed: [] };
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
        if (world.spawnLost) throw new Error('socket hang up');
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

const STARTS_LIVE = { mode: 'live' } as const;
const registryCopy = (edit: (r: Record<string, unknown>) => void) => {
  const path = join(mkdtempSync(join(tmpdir(), 'discord-registry-')), 'registry.json');
  writeFileSync(path, readFileSync(registryPath, 'utf8'));
  editRegistry(path, edit);
  return path;
};
const editRegistry = (path: string, edit: (r: Record<string, unknown>) => void) => {
  const r = JSON.parse(readFileSync(path, 'utf8')) as Record<string, unknown>;
  edit(r);
  writeFileSync(path, JSON.stringify(r));
};
const alerts = (t: Awaited<ReturnType<typeof setup>>) => t.http.calls.filter(c => c.path.startsWith('/webhooks/'));
const settle = (ms = 400) => new Promise(r => setTimeout(r, ms));
const run1 = (extra: Record<string, unknown> = {}) => makeThreadResponse({ id: 'thr_run1', environmentId: 'env_1', projectId: 'proj_npi', ...extra } as never);

test('finding 1: the Discord confirmation names the pull-request limit the brief gives', async () => {
  const t = await setup(STARTS, { ...STARTS_LIVE, ceiling: { ...factory.ceiling, pullRequest: 'draft' } });
  try {
    const m = t.send({ content: 'Fix the dated marketing test #chore' });
    await until(() => t.repliesIn(m).length === 1);
    assert.equal(t.world.spawns.length, 1);
    assert.match(String((t.world.spawns[0] as { prompt: string }).prompt), /a draft pull request at most/, 'the brief asks for a draft');
    const [reply] = t.repliesIn(m);
    assert.doesNotMatch(reply!, /ready pull request/, 'the reply must not tell the owner the run may open a ready pull request');
    assert.match(reply!, /draft pull request/);
  } finally { await t.stop(); }
});

test('finding 2: a registry change during the last read before the spawn starts nothing', async () => {
  // No effort floor, so only the registry's list of efforts can refuse `effort:max`.
  const registry = registryCopy(r => { delete r.effortFloor; });
  const t = await setup({ ...STARTS, registryPath: registry }, STARTS_LIVE);
  try {
    t.world.duringPreflight = async () => editRegistry(registry, r => { r.effortOrder = (r.effortOrder as string[]).filter(e => e !== 'max'); });
    t.send({ content: 'Fix the dated marketing test #chore effort:max' });
    await t.drain();
    assert.deepEqual(t.world.spawns.map(s => (s as { reasoningLevel: string }).reasoningLevel), [], 'started at an effort the registry no longer lists');
  } finally { await t.stop(); }
});

test('finding 3: nothing said in a run\'s Discord thread reaches the run', async () => {
  const t = await setup(STARTS, STARTS_LIVE);
  try {
    const m = t.send({ content: 'Fix the dated marketing test #chore' });
    await until(() => t.repliesIn(m).length === 1);
    t.send({ content: 'Also tidy the fixtures #chore', channel_id: m });
    await t.drain();
    assert.deepEqual(t.world.sends, [], 'a reply in the thread was sent into the run');
  } finally { await t.stop(); }
});

test('finding 9: a run from Discord whose spawn answer was lost raises no legacy webhook alert', async () => {
  const t = await setup({ ...STARTS, mentionUserId: '555555555555555555', appUrl: 'https://bb.example.com' }, STARTS_LIVE);
  try {
    t.world.spawnLost = true;
    const m = t.send({ content: 'Fix the dated marketing test #chore' });
    await until(() => t.repliesIn(m).length === 1);
    assert.equal(t.world.spawns.length, 1, 'BB created the run');
    const ask = { id: 'q1', threadId: 'thr_run1', turnId: 'turn_1', createdAt: 1000, status: 'pending', statusReason: null, resolvedAt: null, resolution: null,
      providerId: 'claude-code', providerRequestId: 'q1', providerThreadId: 'session_1',
      payload: { kind: 'user_question', questions: [{ id: 'q', prompt: 'Keep the old button style?', shortLabel: 'Style', multiSelect: false, allowFreeText: true }] } };
    await t.harness.behavior.emitThreadEvent('interaction.pending', { thread: run1({ originPluginId: 'discord-notifications' }), interaction: ask } as never);
    await until(() => alerts(t).length > 0, 1500).catch(() => undefined);
    assert.equal(alerts(t).length, 0, 'the Discord-started run raised a legacy alert, with its ping and BB link');
  } finally { await t.stop(); }
});

test('finding 12: a spawn whose answer is lost still counts against the daily cap', async () => {
  const t = await setup(STARTS, { ...STARTS_LIVE, perUserDailyCap: 1, channelDailyCap: 1 });
  try {
    t.world.spawnLost = true;
    const m = t.send({ content: 'Fix the dated marketing test #chore' });
    await until(() => t.repliesIn(m).length === 1);
    t.world.spawnLost = false;
    const n = t.send({ content: 'Tidy the old fixtures #chore' });
    await until(() => t.repliesIn(n).length === 1);
    assert.equal(t.world.spawns.length, 1, 'a second run started past the cap of one');
  } finally { await t.stop(); }
});

test('finding 15: a run\'s closing reply comes back into its Discord thread', async () => {
  const t = await setup(STARTS, STARTS_LIVE);
  try {
    const m = t.send({ content: 'Fix the dated marketing test #chore' });
    await until(() => t.world.spawns.length === 1);
    await t.harness.behavior.emitThreadEvent('thread.idle', { thread: run1(), lastAssistantText: 'Moved the save button inside the card. Draft PR #12 is open.' } as never);
    await until(() => t.repliesIn(m).length >= 2);
    await settle();
    const said = JSON.stringify([t.http.replies().filter(r => r.thread === m).map(r => r.body), t.http.edits().map(e => e.body)]);
    assert.match(said, /Moved the save button inside the card/, 'the run\'s closing reply never reached Discord');
  } finally { await t.stop(); }
});

test('finding 17: a choice asked when nothing could start cannot start a run when answered after', async () => {
  for (const [name, settings, channel, turnOn] of [
    ['starts turned on', {}, STARTS_LIVE, (t: Awaited<ReturnType<typeof setup>>) => t.harness.behavior.setSettings({ discordStarts: true })],
    ['channel switched to live', STARTS, {}, (t: Awaited<ReturnType<typeof setup>>) => t.setChannel({ mode: 'live' })],
  ] as const) {
    const t = await setup(settings, channel);
    try {
      const q = t.send({ content: 'Fix the css cleanup on the dashboard' });
      await until(() => t.repliesIn(q).length === 1);
      assert.match(t.repliesIn(q)[0]!, /1\.|2\./, `${name}: a two-option question`);
      await turnOn(t);
      t.send({ content: '2', channel_id: q });
      await t.drain();
      assert.deepEqual(t.world.spawns.map(s => (s as { title: string }).title), [], `${name}: the answer started a run`);
    } finally { await t.stop(); }
  }
});

test('finding 18: a message received while paused never starts after the pause ends', async () => {
  const t = await setup(STARTS, STARTS_LIVE);
  try {
    let second = '';
    t.world.duringPreflight = async () => {
      await t.harness.behavior.setSettings({ intakePaused: true });
      second = t.send({ content: 'Tidy the old fixtures #chore' });
      await settle(100);
      await t.harness.behavior.setSettings({ intakePaused: false });
    };
    const first = t.send({ content: 'Fix the dated marketing test #chore' });
    await until(() => t.repliesIn(first).length === 1);
    await t.drain();
    assert.deepEqual(t.world.spawns.map(s => (s as { title: string }).title).filter(title => title.endsWith(second.slice(-6))), [], 'the message sent while paused started a run');
  } finally { await t.stop(); }
});

test('finding 19: a task\'s screenshots are posted only when the task is verified as the run\'s own', async () => {
  const t = await setup(STARTS, STARTS_LIVE);
  try {
    // NM-3439 is a task this run was never attached to, with an image added before the run started.
    const m = t.send({ content: 'Fix the dated marketing test #chore task:NM-3439' });
    await until(() => t.world.spawns.length === 1);
    await t.harness.behavior.emitThreadEvent('thread.idle', { thread: run1(), lastAssistantText: null } as never);
    await until(() => t.repliesIn(m).length >= 2);
    await settle();
    assert.deepEqual(t.http.replies().filter(r => r.thread === m).flatMap(r => r.files), [], 'an image from an unverified task was posted');
  } finally { await t.stop(); }
});

test('finding 22: with starting runs off, a live channel at a cap of zero shows the dry route', async () => {
  const t = await setup({}, { ...STARTS_LIVE, perUserDailyCap: 0, channelDailyCap: 0 });
  try {
    const m = t.send({ content: 'Fix the dated marketing test #chore' });
    await until(() => t.repliesIn(m).length === 1);
    const [reply] = t.repliesIn(m);
    assert.match(reply!, /^\*\*Dry run\.\*\*/, 'refused for a cap instead of the dry route');
    assert.match(reply!, /chore → chores-reviews/);
  } finally { await t.stop(); }
});
