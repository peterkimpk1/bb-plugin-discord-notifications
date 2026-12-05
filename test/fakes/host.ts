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
  perUserDailyCap: 5, channelDailyCap: 10, unknownSenders: 'silent', startWork: [], runsAtOnce: 1, maxRunMinutes: 120, trigger: 'mention', level: 'full',
};
export const ceiling = { seats: ['ui-author', 'chores-reviews', 'hard-backend'], permissionMode: 'full', pullRequest: 'ready' } as const;
export const peter: PersonInput = { discordUserId: PETER, name: 'Peter', hostId: 'host_peter', projectIds: ['proj_npi'], ceiling: { ...ceiling, seats: [...ceiling.seats] } };
export const ak: PersonInput = { discordUserId: AK, name: 'AK', hostId: 'host_ak', projectIds: ['proj_npi'], ceiling: { ...ceiling, seats: [...ceiling.seats] } };

/**
 * Every call that would start or reach a BB thread. With starting runs off the bot makes none, and
 * `stop()` asserts it. With it on (`extra.live`), spawns go to the fake BB below; sends never happen.
 */
export interface World {
  spawns: unknown[]; sends: unknown[];
  /** While set, that BB call never returns. */
  dead: { projects: boolean; hosts: boolean; interactions: boolean; threads?: boolean };
  bb: FakeBb;
}

/** A thread the fake BB holds, in the shape the plugin reads. */
export interface FakeThread {
  id: string; projectId: string; title: string; createdAt: number; updatedAt: number; environmentId: string; originPluginId: string | null;
  visibility: 'visible'; metadata: Record<string, unknown>;
  /** Archived in BB: listed only when archived threads are asked for. */
  archived?: boolean;
  /** BB's status for the thread; unset is `active`. `emit` sets it as the event it delivers says. */
  status?: string;
}
export interface FakeTask { id: string; tracker: string; threads: { threadId: string; title: string; liveStatus: string }[]; attachments: { id: string; fileName: string; mime: string; sizeBytes: number; createdAt: string; bytes: Uint8Array; threadId?: string | null }[] }
/** BB as the plugin sees it when starting runs: threads, the tasks plugin and the PR status plugin. */
export interface FakeBb {
  threads: FakeThread[];
  /** What the next spawn calls do: answer; fail and create nothing; create the thread but lose the answer; create it and never answer. */
  spawn: 'ok' | 'error' | 'lost' | 'hang';
  /** When set, the title BB gives a spawned thread, in place of the one asked for. */
  retitle?: string;
  /** While set, a spawn waits for it before doing anything. */
  hold: Promise<void> | null;
  /** While set, BB's machine list waits for it: the start's last read before its gate. */
  hostsHold: Promise<void> | null;
  /** Called with the number of each machine-list read, before it answers: a test holds one read, or moves the clock inside it. */
  hostsGate: ((call: number) => Promise<void> | void) | null;
  hostsCalls: number;
  stops: string[];
  /** How many of the next stop calls BB refuses. */
  stopFails: number;
  /** While set, the PR status plugin's reads wait for it. */
  prsHold: Promise<void> | null;
  /** The event that names a thread's newest turn, as `threads.events.list` reports it; unset is a turn started at seq 2. */
  turns: Record<string, { seq: number; type: string }>;
  /** The turn (by its seq) BB recorded as completed, per thread: `emit('thread.idle')` sets it. */
  completed: Record<string, number>;
  /** The thread's final output, as `threads.output` reports it: `emit` sets it from the event's text. */
  outputs: Record<string, string | null>;
  /** While set, `threads.interactions.list` waits for it. */
  interactionsHold: Promise<void> | null;
  /** Pending interactions per thread, as `threads.interactions.list` reports them. */
  interactions: Record<string, { id: string; status: string }[]>;
  /** While set, the task image listing waits for it. */
  imagesHold: Promise<void> | null;
  /** While set, a task's facts (`getTaskByKey`) wait for it. */
  tasksHold: Promise<void> | null;
  /** While set, the provider states wait for it. */
  loginsHold: Promise<void> | null;
  trackers: { id: string; prefix: string; linkedBbProjectId: string | null }[];
  tasks: Record<string, FakeTask>;
  /** While set, the tasks plugin's calls fail. */
  tasksDown: boolean;
  prs: Record<string, unknown>;
  /** Paths that exist on a machine. */
  paths: Set<string>;
  hostCalls: { method: string; input: unknown; hostId: string }[];
  /** A provider's sign-in status on a machine, by host id then provider id; unset is `ready`. */
  logins: Record<string, Record<string, string>>;
  /** While set, BB's provider states cannot be read. */
  loginsDown: boolean;
  /** Each machine whose provider states were read, in order. */
  loginReads: string[];
  /** What the host entry's `runCommand` answers. */
  runCommand: (input: { command: string; cwd: string; env: Record<string, string> }) => { exitCode: number | null; stdout: string; stderr: string; timedOut: boolean };
}

export const pick = (p: PersonInput): PersonInput => ({ discordUserId: p.discordUserId, name: p.name, hostId: p.hostId, projectIds: p.projectIds, ceiling: p.ceiling });

let ids = 0;
/** A Discord message id for a message sent now: the send time is in its top bits, as Discord encodes it. */
export const nextId = () => String((BigInt(Date.now() - 1_420_070_400_000) << 22n) + BigInt(++ids % 4_000_000));

/** Waits for `cond`, by a clock no test moves or stops: a wait that fails does so in `ms`, whatever `Date.now` says. */
export async function until(cond: () => boolean | Promise<boolean>, ms = 3000) {
  const end = performance.now() + ms;
  while (!(await cond())) {
    if (performance.now() > end) throw new Error('timed out');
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
      runCli(argv: string[]): Promise<{ stdout: string; stderr?: string; exitCode?: number }>;
      setSettings(patch: Record<string, unknown>): Promise<unknown>;
      emitThreadEvent(type: string, payload: unknown): Promise<unknown>;
    };
    lifecycle: { reload(load: (bb: BbPluginApi) => unknown): Promise<FakeHost>; dispose(): Promise<unknown> };
  };
}
type CreateFakeHost = (options: { pluginId: string; sdk: never; settings: Record<string, string | number | boolean>; experimental_callHostRpc?: (call: never) => Promise<unknown> }) => unknown;

export const hostSetup = (createFakePluginHost: CreateFakeHost) => (settings: Record<string, string | number | boolean> = {}, channel: Partial<ChannelInput> = {}, extra: { classifyMs?: number; live?: boolean; spawnMs?: number } = {}) =>
  setupWith(createFakePluginHost, settings, channel, extra);
export type Host = Awaited<ReturnType<typeof setupWith>>;

async function setupWith(createFakePluginHost: CreateFakeHost, settings: Record<string, string | number | boolean>, channel: Partial<ChannelInput>, extra: { classifyMs?: number; live?: boolean; spawnMs?: number }) {
  const bbWorld: FakeBb = {
    threads: [], spawn: 'ok', hold: null, hostsHold: null, hostsGate: null, hostsCalls: 0, stops: [], stopFails: 0, prsHold: null, turns: {}, completed: {}, outputs: {},
    interactionsHold: null, interactions: {}, imagesHold: null, tasksHold: null, loginsHold: null,
    trackers: [{ id: 'trk_nm', prefix: 'NM', linkedBbProjectId: 'proj_npi' }, { id: 'trk_ot', prefix: 'OT', linkedBbProjectId: 'proj_other' }],
    tasks: {}, tasksDown: false, prs: {}, paths: new Set(), hostCalls: [], logins: {}, loginsDown: false, loginReads: [],
    runCommand: () => ({ exitCode: 1, stdout: '', stderr: 'no command stub', timedOut: false }),
  };
  const world: World = { spawns: [], sends: [], dead: { projects: false, hosts: false, interactions: false }, bb: bbWorld };
  let threadSeq = 0;
  const never = <T>() => new Promise<T>(() => undefined);
  const gw = new FakeGateway();
  const http = fakeDiscordHttp();
  const hosts = () => [
    { id: 'host_peter', name: 'Peter\'s mini', status: 'connected', maxPermissionMode: 'full' },
    { id: 'host_ak', name: 'AK\'s mini', status: 'connected', maxPermissionMode: 'full' },
  ];
  const tasksRpc = (method: string, input: Record<string, unknown>) => {
    if (bbWorld.tasksDown) throw new Error('the tasks plugin is not answering');
    if (method === 'listProjects') return { projects: bbWorld.trackers };
    if (method === 'getTaskByKey') {
      // BB Tasks reads a key in either case.
      const t = bbWorld.tasks[String(input.taskKey).toUpperCase()];
      return { task: t ? { id: t.id, projectId: t.tracker, key: input.taskKey } : null };
    }
    const task = Object.values(bbWorld.tasks).find(t => t.id === input.taskId);
    if (method === 'listTaskThreads') return { taskThreads: task?.threads ?? [] };
    if (method === 'listAttachments') return { attachments: (task?.attachments ?? []).map(({ bytes: _b, ...a }) => ({ ...a, isImage: true })) };
    throw new Error(`no tasks method ${method}`);
  };
  const sdk = {
    projects: { list: () => (world.dead.projects ? never() : Promise.resolve([{ id: 'proj_npi', name: 'npi-manager' }, { id: 'proj_other', name: 'other' }])) },
    hosts: {
      list: () => (world.dead.hosts ? never() : Promise.all([bbWorld.hostsHold, bbWorld.hostsGate?.(++bbWorld.hostsCalls)]).then(hosts)),
      pathsExist: async ({ paths }: { paths: string[] }) => ({ existence: Object.fromEntries(paths.map(p => [p, bbWorld.paths.has(p)])) }),
    },
    system: {
      providerStates: async ({ hostId }: { hostId: string }) => {
        bbWorld.loginReads.push(hostId);
        if (bbWorld.loginsHold) await bbWorld.loginsHold;
        if (bbWorld.loginsDown) throw new Error('provider states are not answering');
        return { providers: [['codex', 'Codex', 'codex login'], ['claude-code', 'Claude Code', 'claude /login']].map(([providerId, displayName, loginCommand]) => ({
          providerId, displayName, loginCommand, status: bbWorld.logins[hostId]?.[providerId!] ?? 'ready',
          accountEmail: null, canInstall: false, canUpdate: false, installedVersion: '1.0.0', minimumSupportedVersion: null, planLabel: null, statusMessage: null,
        })) };
      },
    },
    plugins: {
      callRpc: async ({ pluginId, method, input, outputSchema }: { pluginId: string; method: string; input: Record<string, unknown>; outputSchema?: { parse(v: unknown): unknown } }) => {
        if (pluginId === 'bb--github-pr-status' && bbWorld.prsHold) await bbWorld.prsHold;
        if (pluginId === 'tasks' && method === 'getTaskByKey' && bbWorld.tasksHold) await bbWorld.tasksHold;
        const out = pluginId === 'tasks' ? tasksRpc(method, input)
          : pluginId === 'bb--github-pr-status' ? Object.fromEntries((input.keys as string[]).map(k => [k, bbWorld.prs[k] ?? { outcome: 'absent' }]))
            : (() => { throw new Error(`no plugin ${pluginId}`); })();
        return outputSchema ? outputSchema.parse(out) : out;
      },
    },
    threads: {
      interactions: { list: ({ threadId }: { threadId: string }) => (world.dead.interactions ? never() : (bbWorld.interactionsHold ?? Promise.resolve()).then(() => bbWorld.interactions[threadId] ?? [])) },
      // Newest first, as the plugin asks: the turn's completion when BB recorded one, then the event that names the turn.
      events: { list: async ({ threadId, types, limit }: { threadId: string; types?: string[]; limit?: string }) => {
        const turn = bbWorld.turns[threadId] ?? (bbWorld.threads.some(t => t.id === threadId) ? { seq: 2, type: 'turn/started' } : null);
        // `none`: the thread has no turn event at all, as when it failed while its environment was being made.
        if (!turn || turn.type === 'none') return [];
        const all = [...(bbWorld.completed[threadId] === turn.seq && turn.type === 'turn/started' ? [{ seq: turn.seq + 1, type: 'turn/completed' }] : []), turn];
        return all.filter(e => !types || types.includes(e.type)).slice(0, Number(limit ?? 100));
      } },
      output: async ({ threadId }: { threadId: string }) => ({ output: bbWorld.outputs[threadId] ?? null }),
      spawn: async (args: { projectId: string; title: string; pluginMetadata?: Record<string, unknown> }) => {
        world.spawns.push(args);
        if (!extra.live) throw new Error('the bot must never start a thread');
        if (bbWorld.hold) await bbWorld.hold;
        const mode = bbWorld.spawn;
        if (mode === 'error') throw new Error('BB refused the spawn');
        const n = ++threadSeq;
        const t: FakeThread = {
          id: `thr_run${n}`, projectId: args.projectId, title: bbWorld.retitle ?? args.title, createdAt: Date.now(), updatedAt: Date.now(), environmentId: `env_run${n}`,
          originPluginId: 'discord-notifications', visibility: 'visible', metadata: { ...(args.pluginMetadata ?? {}) },
        };
        bbWorld.threads.push(t);
        if (mode === 'lost') throw new Error('socket hang up');
        if (mode === 'hang') return never();
        return { id: t.id, title: t.title, environmentId: t.environmentId, projectId: t.projectId, originPluginId: t.originPluginId };
      },
      // As BB does: archived threads are listed only when asked for, and then alone.
      list: async ({ originPluginId, projectId, limit, offset, archived }: { originPluginId?: string; projectId?: string; limit?: number; offset?: number; archived?: boolean } = {}) =>
        world.dead.threads ? Promise.reject(new Error('BB is not answering')) : bbWorld.threads.filter(t => (!originPluginId || t.originPluginId === originPluginId) && (!projectId || t.projectId === projectId) && !!t.archived === (archived ?? false))
          .slice(offset ?? 0, (offset ?? 0) + (limit ?? 1000)).map(({ metadata: _m, archived: _a, ...t }) => ({ ...t, status: t.status ?? 'active' })),
      getPluginMetadata: async ({ threadId }: { threadId: string }) => bbWorld.threads.find(t => t.id === threadId)?.metadata ?? null,
      stop: async ({ threadId }: { threadId: string }) => {
        bbWorld.stops.push(threadId);
        if (bbWorld.stopFails > 0) { bbWorld.stopFails--; throw new Error('BB refused the stop'); }
        return {};
      },
      send: async (args: unknown) => { world.sends.push(args); throw new Error('the bot must never send into a thread'); },
    },
  };
  const fake = createFakePluginHost({
    pluginId: 'discord-notifications', sdk: sdk as never,
    settings: { webhookUrl: notifyHook, registryPath, ownerDiscordUserId: PETER, discordBotToken: BOT_TOKEN, ...settings },
    experimental_callHostRpc: async (call: { method: string; input: { command: string; cwd: string; env: Record<string, string> }; hostId: string }) => {
      bbWorld.hostCalls.push(call);
      return bbWorld.runCommand(call.input);
    },
  }) as FakeHost;
  // Every log line, so a test can prove a secret never reaches one.
  const logs: string[] = [];
  for (const level of ['debug', 'info', 'warn', 'error'] as const) {
    const write = fake.bb.log[level].bind(fake.bb.log);
    fake.bb.log[level] = ((message: string, ...rest: unknown[]) => { logs.push(String(message)); return write(message, ...rest as []); }) as typeof fake.bb.log[typeof level];
  }
  const { live: _live, ...seams } = extra;
  const taskImages = {
    list: async (key: string) => { if (bbWorld.imagesHold) await bbWorld.imagesHold; return (bbWorld.tasks[key]?.attachments ?? []).map(({ bytes: _b, ...a }) => a); },
    read: async (id: string) => { for (const t of Object.values(bbWorld.tasks)) { const a = t.attachments.find(x => x.id === id); if (a) return a.bytes; } throw new Error('no attachment'); },
  };
  const deps = { socket: gw.factory, fetch: http.fetch, backoff: { min: 1, max: 4 }, random: () => 0.5, taskImages, ...seams };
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
  /**
   * Moves the clock on by more than the slack a start allows between this machine's clock and
   * Discord's (`CLOCK_SLACK_MS`), and lets it keep running. A request starts a run only when it was
   * sent clearly after starting came on, so a test sends its first request after this.
   */
  const pastSlack = () => { const base = Date.now; Date.now = () => base() + 61_000; };
  if (extra.live) pastSlack();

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
    world, gw, http, rpc, send, drain, repliesIn, jevCalls, pastSlack,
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
    /** A BB thread event for a thread the fake BB holds, as the host delivers it. */
    async emit(type: 'thread.created' | 'thread.idle' | 'thread.failed' | 'interaction.pending', threadId: string, rest: Record<string, unknown> = {}) {
      const t = bbWorld.threads.find(x => x.id === threadId)!;
      // BB's own record changes before it tells anyone: the thread rests, its turn is completed, its output is the closing text.
      if (type === 'thread.idle' || type === 'thread.failed') {
        t.status = type === 'thread.idle' ? 'idle' : 'error';
        t.updatedAt = Date.now() + 1;
        if (type === 'thread.idle') {
          bbWorld.completed[threadId] = (bbWorld.turns[threadId] ?? { seq: 2 }).seq;
          bbWorld.outputs[threadId] = typeof rest.lastAssistantText === 'string' ? rest.lastAssistantText : null;
        }
      }
      const { metadata: _m, ...thread } = t;
      return host.harness.behavior.emitThreadEvent(type, { thread: { ...thread, titleFallback: null, status: 'idle' }, ...rest });
    },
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
      if (extra.live) assert.deepEqual(world.sends, [], 'the bot sent into no BB thread');
      else assert.deepEqual([world.spawns, world.sends], [[], []], 'the bot started nothing and sent into nothing');
    },
  };
}

