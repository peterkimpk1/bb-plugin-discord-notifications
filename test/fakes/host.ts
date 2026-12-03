/**
 * The plugin loaded on a fake BB host, a fake Discord gateway and a fake Discord HTTP side, with one
 * configured channel and two people. No test talks to Discord, Jev or BB.
 *
 * The fake host comes from the test file (`hostSetup(createFakePluginHost)`): the SDK's testing entry
 * is imported by test files only.
 */
import assert from 'node:assert/strict';
import type { BbPluginApi } from '@get-bb/plugin-sdk';
import type { ChannelInput } from '../../src/intake/channels.ts';
import type { PersonInput } from '../../src/intake/people.ts';
import type { ChannelView, Overview } from '../../src/rpc.ts';
import plugin from '../../server.ts';
import { FakeGateway, fakeDiscordHttp } from './discord.ts';

export const registryPath = new URL('../fixtures/registry.json', import.meta.url).pathname;
export const notifyHook = 'https://discord.com/api/webhooks/123456789012345678/notify-token';
export const JEV_KEY = 'tsk-jev-key-for-tests-0123456789abcdef';
export const BOT_TOKEN = 'MTIzNDU2Nzg5MDEyMzQ1Njc4.GfAKE1.bot-token-value-for-tests-only-0123';
export const PETER = '111111111111111111';
export const AK = '222222222222222222';
export const STRANGER = '333333333333333333';
export const NO_RECORD = '444444444444444444';
export const CH = '123456789012345678';
export const factory: ChannelInput = {
  id: 'factory', name: 'factory', area: 'Factory views', projectId: 'proj_npi', otherProjectIds: [], discordChannelId: CH,
  keywords: [{ word: 'css', work: 'ui-small' }, { word: 'cleanup', work: 'chore' }], allowedUserIds: [PETER, AK, NO_RECORD],
  ceiling: { seats: ['ui-author', 'chores-reviews'], permissionMode: 'accept-edits', pullRequest: 'ready' },
  perUserDailyCap: 5, channelDailyCap: 10, unknownSenders: 'silent',
};
export const ceiling = { seats: ['ui-author', 'chores-reviews', 'hard-backend'], permissionMode: 'full', pullRequest: 'ready' } as const;
export const peter: PersonInput = { discordUserId: PETER, name: 'Peter', hostId: 'host_peter', projectIds: ['proj_npi'], ceiling: { ...ceiling, seats: [...ceiling.seats] } };
export const ak: PersonInput = { discordUserId: AK, name: 'AK', hostId: 'host_ak', projectIds: ['proj_npi'], ceiling: { ...ceiling, seats: [...ceiling.seats] } };

/** Every call that would start or reach a BB thread. The bot makes none, and `stop()` asserts it. */
export interface World { spawns: unknown[]; sends: unknown[]; /** While set, that BB call never returns. */ dead: { projects: boolean; hosts: boolean; interactions: boolean } }

export const pick = (p: PersonInput): PersonInput => ({ discordUserId: p.discordUserId, name: p.name, hostId: p.hostId, projectIds: p.projectIds, ceiling: p.ceiling });

let ids = 0;
/** A Discord message id for a message sent now: the send time is in its top bits, as Discord encodes it. */
export const nextId = () => String((BigInt(Date.now() - 1_420_070_400_000) << 22n) + BigInt(++ids % 4_000_000));

export async function until(cond: () => boolean | Promise<boolean>, ms = 3000) {
  const end = Date.now() + ms;
  while (!(await cond())) {
    if (Date.now() > end) throw new Error('timed out');
    await new Promise(r => setTimeout(r, 3));
  }
}

/** The part of the SDK's fake host this file uses. */
interface FakeHost {
  bb: BbPluginApi;
  harness: {
    behavior: {
      callRpc(method: string, input: unknown): Promise<unknown>;
      runService(name: string): { controller: AbortController; done: Promise<unknown> };
      runCli(argv: string[]): Promise<{ stdout: string }>;
      setSettings(patch: Record<string, unknown>): Promise<unknown>;
      emitThreadEvent(type: string, payload: unknown): Promise<unknown>;
    };
    lifecycle: { reload(load: (bb: BbPluginApi) => unknown): Promise<FakeHost>; dispose(): Promise<unknown> };
  };
}
type CreateFakeHost = (options: { pluginId: string; sdk: never; settings: Record<string, string | number | boolean> }) => unknown;

export const hostSetup = (createFakePluginHost: CreateFakeHost) => (settings: Record<string, string | number | boolean> = {}, channel: Partial<ChannelInput> = {}, extra: { classifyMs?: number; imagesMs?: number } = {}) =>
  setupWith(createFakePluginHost, settings, channel, extra);
export type Host = Awaited<ReturnType<typeof setupWith>>;

async function setupWith(createFakePluginHost: CreateFakeHost, settings: Record<string, string | number | boolean>, channel: Partial<ChannelInput>, extra: { classifyMs?: number; imagesMs?: number }) {
  const world: World = { spawns: [], sends: [], dead: { projects: false, hosts: false, interactions: false } };
  const never = <T>() => new Promise<T>(() => undefined);
  const gw = new FakeGateway();
  const http = fakeDiscordHttp();
  const hosts = () => [
    { id: 'host_peter', name: 'Peter\'s mini', status: 'connected', maxPermissionMode: 'full' },
    { id: 'host_ak', name: 'AK\'s mini', status: 'connected', maxPermissionMode: 'full' },
  ];
  const sdk = {
    projects: { list: () => (world.dead.projects ? never() : Promise.resolve([{ id: 'proj_npi', name: 'npi-manager' }])) },
    hosts: { list: () => (world.dead.hosts ? never() : Promise.resolve(hosts())) },
    threads: {
      interactions: { list: () => (world.dead.interactions ? never() : Promise.resolve([])) },
      events: { list: async () => [] },
      spawn: async (args: unknown) => { world.spawns.push(args); throw new Error('the bot must never start a thread'); },
      send: async (args: unknown) => { world.sends.push(args); throw new Error('the bot must never send into a thread'); },
    },
  };
  const fake = createFakePluginHost({
    pluginId: 'discord-notifications', sdk: sdk as never,
    settings: { webhookUrl: notifyHook, registryPath, ownerDiscordUserId: PETER, discordBotToken: BOT_TOKEN, ...settings },
  }) as FakeHost;
  // Every log line, so a test can prove a secret never reaches one.
  const logs: string[] = [];
  for (const level of ['debug', 'info', 'warn', 'error'] as const) {
    const write = fake.bb.log[level].bind(fake.bb.log);
    fake.bb.log[level] = ((message: string, ...rest: unknown[]) => { logs.push(String(message)); return write(message, ...rest as []); }) as typeof fake.bb.log[typeof level];
  }
  const deps = { socket: gw.factory, fetch: http.fetch, backoff: { min: 1, max: 4 }, random: () => 0.5, ...extra };
  // The alert webhook uses the runtime's fetch: in a test it reaches the fake, never Discord.
  const realFetch = globalThis.fetch;
  const realNow = Date.now;
  let snow = 0;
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
    /** Makes the plugin's short caches of BB's project and machine lists stale, so the next message asks BB again. */
    ageCaches() { const at = Date.now(); Date.now = () => realNow() + (at - realNow()) + 120_000; },
    /** Tells one service to stop and returns in the same turn, before anything it awaits can run. */
    abortService(name: 'discord-bot' | 'deliver') { (name === 'deliver' ? deliver : svc).controller.abort(); },
    /** A Discord message id for a message sent `ms` from now, the way Discord encodes the time in it. */
    idSentAt(ms: number) { return String((BigInt(Date.now() + ms - 1_420_070_400_000) << 22n) + BigInt(++snow % 4_000_000)); },
    /** Stops one service and reports how long its `start` took to return. */
    async stopService(name: 'discord-bot' | 'deliver') {
      const s = name === 'deliver' ? deliver : svc;
      const began = performance.now();
      s.controller.abort();
      await s.done;
      return performance.now() - began;
    },
    /** Loads the plugin again after both services were stopped with `stopService`. */
    async reload() {
      host = await host.harness.lifecycle.reload((bb: BbPluginApi) => plugin(bb, deps));
      svc = host.harness.behavior.runService('discord-bot');
      deliver = host.harness.behavior.runService('deliver');
    },
    /** The plugin's database itself, for a test that has to put it in a state only a crash leaves. */
    database: () => host.bb.storage.database(),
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
      Date.now = realNow;
      assert.deepEqual([world.spawns, world.sends], [[], []], 'the bot started nothing and sent into nothing');
    },
  };
}

