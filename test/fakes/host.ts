/**
 * The plugin loaded on a fake BB host, a fake Discord gateway and a fake Discord HTTP side, with one
 * configured channel and two people. No test talks to Discord, Jev or BB.
 *
 * The fake host comes from the test file (`hostSetup(createFakePluginHost)`): the SDK's testing entry
 * is imported by test files only.
 */
import assert from 'node:assert/strict';
import type { TestContext } from 'node:test';
import type { BbPluginApi } from '@get-bb/plugin-sdk';
import type { AttachmentSource, ClipShrinker } from '../../src/evidence/collect.ts';
import type { ChannelInput } from '../../src/intake/channels.ts';
import type { PersonInput } from '../../src/intake/people.ts';
import type { ChannelView, Overview } from '../../src/rpc.ts';
import plugin from '../../server.ts';
import { FakeGateway, fakeDiscordHttp } from './discord.ts';
import { fakeProviders } from './models.ts';

type Providers = ReturnType<typeof fakeProviders>;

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
  perUserDailyCap: 5, channelDailyCap: 10, unknownSenders: 'silent', runsAtOnce: 1, trigger: 'mention', level: 'full',
};
export const ceiling = { seats: ['ui-author', 'chores-reviews', 'hard-backend'], permissionMode: 'full', pullRequest: 'ready' } as const;
export const peter: PersonInput = { discordUserId: PETER, name: 'Peter', hostId: 'host_peter', projectIds: ['proj_npi'], ceiling: { ...ceiling, seats: [...ceiling.seats] } };
export const ak: PersonInput = { discordUserId: AK, name: 'AK', hostId: 'host_ak', projectIds: ['proj_npi'], ceiling: { ...ceiling, seats: [...ceiling.seats] } };

/**
 * Every call that would start or reach a BB thread. With starting runs off the bot makes none, and
 * `stop()` asserts it. With it on (`extra.live`), spawns go to the fake BB below; sends and stops never happen.
 */
export interface World {
  spawns: unknown[]; sends: unknown[];
  /** When each spawn call was made (`performance.now()`), in the order of `spawns`. */
  spawnedAt?: number[];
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
  /** BB's status for the thread; unset is `active`. A test sets `idle` or `error` when the run's work is over. */
  status?: string;
  /** The thread's last assistant text, as `threads.output` gives it; unset is none. */
  output?: string | null;
  /** The model BB says the thread runs on (`defaultExecutionOptions`); unset is gpt-5.5. */
  model?: string;
  /** The pull request on the thread's environment, as the GitHub PR Status plugin's `pullRequests` gives it; unset is none. */
  pullRequest?: string;
  /** How many turns BB has started in the thread: its last `turn/started` event's sequence number. Unset: BB's event log is not read. */
  turns?: number;
  /** The thread's todo list, as `status.get` gives it in `pendingTodos`; unset is none (NM-3889). */
  todos?: { id: string; text: string; status: 'completed' | 'in_progress' | 'pending' }[];
}
/** A BB Tasks task. `liveStatus` is what BB Tasks recorded about an attachment, which may lag BB's own state for the thread. */
export interface FakeTask { id: string; tracker: string; threads: { threadId: string; title: string; liveStatus: string }[] }
/** A task key as BB Tasks writes it: `nm-007` is `NM-7`. */
const canonicalKey = (key: string) => key.toUpperCase().replace(/-0+(?=\d)/, '-');
/** BB as the plugin sees it when starting runs: threads, machines, logins and the tasks plugin. */
export interface FakeBb {
  threads: FakeThread[];
  /** The Factory plugin's RPC methods, by name (`workload_get`). Unset: Factory is not installed, and a call to it throws. */
  factory?: Record<string, (input: Record<string, unknown>) => unknown>;
  /** What the next spawn calls do: answer; fail and create nothing; create the thread but lose the answer; create it and never answer. */
  spawn: 'ok' | 'error' | 'lost' | 'hang';
  /** While set, a spawn waits for it before doing anything. */
  hold: Promise<void> | null;
  /** While set, BB's machine list waits for it: the start's last read before its gate. */
  hostsHold: Promise<void> | null;
  /** Called with the number of each machine-list read, before it answers: a test holds one read, or moves a clock inside it. */
  hostsGate: ((call: number) => Promise<void> | void) | null;
  hostsCalls: number;
  /** Every call that would stop a thread. The bot makes none unless steering is on (`extra.steer`). */
  stops: string[];
  /** When each stop call was made (`performance.now()`), in the order of `stops`. */
  stopsAt: number[];
  /** While set, a stop waits for it before BB answers. */
  stopHold: Promise<void> | null;
  /** Every answer given to a pending interaction (`threads.interactions.resolve`), with when it was given. */
  resolves: { threadId: string; interactionId: string; resolution: unknown; at: number }[];
  /** Every call that would answer a pending interaction, taken or not. */
  resolveCalls: number;
  /** While set, an answer waits for it before BB takes it: BB answers late, and still takes it. */
  resolveHold: Promise<void> | null;
  /** While set, every free text BB supplies about a machine, a project or a provider carries it: names, display names, login commands. */
  planted: string | null;
  /** Called with each thread id BB is asked about one by one (`threads.get`), before it answers. */
  getGate: ((threadId: string) => Promise<void> | void) | null;
  /** Thread ids BB cannot answer for when asked one by one. */
  getDown: Set<string>;
  /** Every thread id BB's status was read for (`status.get`), in order. */
  statusReads?: string[];
  /** While set, BB's status read fails, and nothing else does. */
  statusDown?: boolean;
  /** Machines BB shows disconnected. */
  offline: Set<string>;
  /** A machine's most permission mode, where a test lowers it from `full`. */
  maxMode: Record<string, string>;
  /** Pending interactions per thread, as `threads.interactions.list` reports them: an id, a status and BB's payload. */
  interactions: Record<string, ({ id: string; status: string } & Record<string, unknown>)[]>;
  /** While set, a task's facts (`getTaskByKey`) wait for it. */
  tasksHold: Promise<void> | null;
  /** While set, the provider states wait for it. */
  loginsHold: Promise<void> | null;
  trackers: { id: string; prefix: string; linkedBbProjectId: string | null }[];
  /** BB's projects, by id and name. A test renames one, or gives a name to another. */
  projects: { id: string; name: string }[];
  /** How many times BB's project list was read. */
  projectCalls: number;
  /** While set, BB's project list cannot be read. */
  projectsDown: boolean;
  tasks: Record<string, FakeTask>;
  /** While set, the tasks plugin's calls fail. */
  tasksDown: boolean;
  /** Paths that exist on a machine. */
  paths: Set<string>;
  hostCalls: { method: string; input: unknown; hostId: string }[];
  /** A provider's sign-in status on a machine, by host id then provider id; unset is `ready`. */
  logins: Record<string, Record<string, string>>;
  /** While set, BB's provider states cannot be read. */
  loginsDown: boolean;
  /** Each machine whose provider states were read, in order. */
  loginReads: string[];
  /** BB's installed providers and their models (`providers.list`, `providers.models`). A test adds a provider to `infos` and `catalog`. */
  providers: Providers;
  /** The providers each machine's provider states list: id, display name and login command. A test adds one. */
  providerStates: [string, string, string][];
  /**
   * Each provider's usage on a machine, as `system.usageLimits` reports it: by host id, then provider
   * id, the used percent of its one window. Unset is no answer for that provider. While `usageDown`
   * is set the read fails.
   */
  usage: Record<string, Record<string, number>>;
  usageDown: boolean;
  /** The status a thread BB creates starts in; unset is `active`. A test sets `starting` and moves it on. */
  spawnStatus: string | null;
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

/** Advance the lookup's AbortSignal deadline without moving the gateway's heartbeat timers. */
export function lookupClock(ctx: TestContext) {
  const timeout = AbortSignal.timeout.bind(AbortSignal);
  const deadlines = new Map<AbortController, number>();
  let elapsed = 0;
  ctx.mock.method(AbortSignal, 'timeout', (ms: number) => {
    if (ms !== 30_000) return timeout(ms);
    const timer = new AbortController();
    deadlines.set(timer, elapsed + ms);
    return timer.signal;
  });
  return (ms: number) => {
    assert.ok(deadlines.size, 'the lookup has requested its 30-second deadline');
    elapsed += ms;
    for (const [timer, at] of deadlines) if (elapsed >= at) timer.abort();
  };
}

/** The part of the SDK's fake host this file uses. */
interface FakeHost {
  bb: BbPluginApi;
  harness: {
    behavior: {
      callRpc(method: string, input: unknown): Promise<unknown>;
      runService(name: string): { controller: AbortController; done: Promise<unknown> };
      runCli(argv: string[], ctx?: { threadId?: string }): Promise<{ stdout: string; stderr?: string; exitCode?: number }>;
      setSettings(patch: Record<string, unknown>): Promise<unknown>;
      emitThreadEvent(type: string, payload: unknown): Promise<unknown>;
    };
    lifecycle: { reload(load: (bb: BbPluginApi) => unknown): Promise<FakeHost>; dispose(): Promise<unknown> };
  };
}
type CreateFakeHost = (options: { pluginId: string; sdk: never; settings: Record<string, string | number | boolean>; experimental_callHostRpc?: (call: never) => Promise<unknown> }) => unknown;

/**
 * `steer`: BB takes sends, stops and answers to a thread's questions, and records each (FV-16). Without
 * it every such call throws, and `stop()` asserts none was made.
 */
type Extra = { classifyMs?: number; imagesMs?: number; live?: boolean; sweepMs?: number; repliesMs?: number; spawnMs?: number; rolesTickMs?: number; spacingMs?: number; steer?: boolean; cardsMs?: number; cardDebounceMs?: number; steerMs?: number;
  /** A run's task attachments and the clip re-encoder, for run evidence (`src/evidence/`). Unset: BB Tasks and the host's ffmpeg. */
  evidence?: { attachments: AttachmentSource; shrink?: ClipShrinker | null } };
const SWITCHES_OFF = { discordStarts: false, discordSteering: false, discordThreadSpawns: false, discordCollaboratorStarts: false };
export const hostSetup = (createFakePluginHost: CreateFakeHost) => (settings: Record<string, string | number | boolean> = {}, channel: Partial<ChannelInput> = {}, extra: Extra = {}) =>
  setupWith(createFakePluginHost, settings, channel, extra);
export type Host = Awaited<ReturnType<typeof setupWith>>;

async function setupWith(createFakePluginHost: CreateFakeHost, settings: Record<string, string | number | boolean>, channel: Partial<ChannelInput>, extra: Extra) {
  const bbWorld: FakeBb = {
    threads: [], spawn: 'ok', hold: null, hostsHold: null, hostsGate: null, hostsCalls: 0, stops: [], stopsAt: [], stopHold: null, resolves: [], resolveCalls: 0, resolveHold: null, planted: null, getGate: null, getDown: new Set(), offline: new Set(), maxMode: {}, interactions: {}, tasksHold: null, loginsHold: null,
    projects: [{ id: 'proj_npi', name: 'npi-manager' }, { id: 'proj_other', name: 'other' }], projectCalls: 0, projectsDown: false,
    trackers: [{ id: 'trk_nm', prefix: 'NM', linkedBbProjectId: 'proj_npi' }, { id: 'trk_ot', prefix: 'OT', linkedBbProjectId: 'proj_other' }, { id: 'trk_x', prefix: 'X', linkedBbProjectId: 'proj_npi' }],
    tasks: {}, tasksDown: false, paths: new Set(), hostCalls: [], logins: {}, loginsDown: false, loginReads: [],
    providers: fakeProviders(), providerStates: [['codex', 'Codex', 'codex login'], ['claude-code', 'Claude Code', 'claude /login']], usage: {}, usageDown: false, spawnStatus: null,
    runCommand: () => ({ exitCode: 1, stdout: '', stderr: 'no command stub', timedOut: false }),
  };
  const world: World = { spawns: [], sends: [], dead: { projects: false, hosts: false, interactions: false }, bb: bbWorld };
  let threadSeq = 0;
  const never = <T>() => new Promise<T>(() => undefined);
  const gw = new FakeGateway();
  const http = fakeDiscordHttp();
  const planted = () => (bbWorld.planted ? ` ${bbWorld.planted}` : '');
  const hosts = () => [
    { id: 'host_peter', name: `Peter's mini${planted()}`, status: bbWorld.offline.has('host_peter') ? 'disconnected' : 'connected', maxPermissionMode: bbWorld.maxMode.host_peter ?? 'full' },
    { id: 'host_ak', name: `AK's mini${planted()}`, status: 'connected', maxPermissionMode: 'full' },
  ];
  const tasksRpc = (method: string, input: Record<string, unknown>) => {
    if (bbWorld.tasksDown) throw new Error('the tasks plugin is not answering');
    if (method === 'listProjects') return { projects: bbWorld.trackers };
    if (method === 'getTaskByKey') {
      // BB Tasks reads a key in either case and with leading zeros, and answers with the key as it writes it.
      const key = canonicalKey(String(input.taskKey));
      const t = bbWorld.tasks[key];
      return { task: t ? { id: t.id, projectId: t.tracker, key } : null };
    }
    const task = Object.values(bbWorld.tasks).find(t => t.id === input.taskId);
    if (method === 'listTaskThreads') return { taskThreads: task?.threads ?? [] };
    throw new Error(`no tasks method ${method}`);
  };
  /** The GitHub PR Status plugin's keyed read: one row per environment id, for the pull request on its branch. */
  const pullRequests = (input: Record<string, unknown>) => Object.fromEntries((input.keys as string[]).map(environmentId => {
    const t = bbWorld.threads.find(x => x.environmentId === environmentId);
    return [environmentId, t?.pullRequest
      ? { outcome: 'available', pullRequest: { url: t.pullRequest, number: Number(/(\d+)$/.exec(t.pullRequest)?.[1] ?? 0), title: 'A pull request', state: 'open' } }
      : { outcome: 'absent' }];
  }));
  const sdk = {
    projects: {
      list: () => {
        bbWorld.projectCalls++;
        if (world.dead.projects) return never();
        return bbWorld.projectsDown ? Promise.reject(new Error('BB is not answering')) : Promise.resolve(bbWorld.projects.map(p => ({ id: p.id, name: `${p.name}${planted()}` })));
      },
    },
    hosts: {
      list: () => (world.dead.hosts ? never() : Promise.all([bbWorld.hostsHold, bbWorld.hostsGate?.(++bbWorld.hostsCalls)]).then(hosts)),
      pathsExist: async ({ paths }: { paths: string[] }) => ({ existence: Object.fromEntries(paths.map(p => [p, bbWorld.paths.has(p)])) }),
    },
    // An environment's machine, read for a thread started outside intake (NM-3933). Every fake environment is on Peter's mini.
    environments: { get: async ({ environmentId }: { environmentId: string }) => ({ id: environmentId, hostId: 'host_peter' }) },
    // The models BB reports per provider, for the Seats page (NM-3670).
    providers: bbWorld.providers.area,
    // One thread's status, as BB gives it: its todo list in `pendingTodos` (NM-3889).
    status: {
      get: async ({ threadId }: { threadId?: string } = {}) => {
        (bbWorld.statusReads ??= []).push(threadId ?? '');
        const t = bbWorld.threads.find(x => x.id === threadId);
        if (world.dead.threads || bbWorld.statusDown || (threadId && bbWorld.getDown.has(threadId))) throw new Error('BB is not answering for that thread');
        return {
          childThreads: null, project: null,
          thread: t ? { id: t.id, projectId: t.projectId, environmentId: t.environmentId, parentThreadId: null, pinnedAt: null, status: t.status ?? 'active', title: t.title } : null,
          pendingTodos: t?.todos ? { items: t.todos.map(x => ({ ...x })), sourceSeq: 1, updatedAt: Date.now() } : null,
        };
      },
    },
    system: {
      providerStates: async ({ hostId }: { hostId: string }) => {
        bbWorld.loginReads.push(hostId);
        if (bbWorld.loginsHold) await bbWorld.loginsHold;
        if (bbWorld.loginsDown) throw new Error('provider states are not answering');
        return { providers: bbWorld.providerStates.map(([providerId, displayName, loginCommand]) => ({
          providerId, displayName: `${displayName}${planted()}`, loginCommand: `${loginCommand}${planted()}`, status: bbWorld.logins[hostId]?.[providerId!] ?? 'ready',
          accountEmail: null, canInstall: false, canUpdate: false, installedVersion: '1.0.0', minimumSupportedVersion: null, planLabel: null, statusMessage: null,
        })) };
      },
      // BB's usage per provider on a machine: one window each, with the account's email as BB reports it.
      usageLimits: async ({ hostId }: { hostId?: string } = {}) => {
        if (bbWorld.usageDown) throw new Error('usage limits are not answering');
        return Object.fromEntries(Object.entries(bbWorld.usage[hostId ?? ''] ?? {}).map(([providerId, usedPercent]) => [providerId, {
          status: 'ok', accountEmail: `someone${planted()}@example.test`, planLabel: null, windows: [{ label: 'Weekly', resetsAt: null, usedPercent }],
        }]));
      },
    },
    plugins: {
      callRpc: async ({ pluginId, method, input, outputSchema }: { pluginId: string; method: string; input: Record<string, unknown>; outputSchema?: { parse(v: unknown): unknown } }) => {
        if (pluginId === 'tasks' && method === 'getTaskByKey' && bbWorld.tasksHold) await bbWorld.tasksHold;
        const factoryMethod = pluginId === 'factory-views' ? bbWorld.factory?.[method] : undefined;
        const out = pluginId === 'tasks' ? tasksRpc(method, input) : pluginId === 'bb--github-pr-status' && method === 'pullRequests' ? pullRequests(input) : factoryMethod ? factoryMethod(input) : (() => { throw new Error(`no plugin ${pluginId}`); })();
        return outputSchema ? outputSchema.parse(out) : out;
      },
    },
    threads: {
      interactions: {
        list: ({ threadId }: { threadId: string }) => (world.dead.interactions ? never() : Promise.resolve((bbWorld.interactions[threadId] ?? []).filter(i => i.status === 'pending' || i.status === 'resolving'))),
        // As BB does: an answer settles the interaction, and an interaction that is no longer pending takes none.
        resolve: async ({ threadId, interactionId, resolution }: { threadId: string; interactionId: string; resolution: unknown }) => {
          if (!extra.steer) throw new Error('the bot must never answer a thread\'s question');
          bbWorld.resolveCalls += 1;
          if (bbWorld.resolveHold) await bbWorld.resolveHold;
          const found = (bbWorld.interactions[threadId] ?? []).find(i => i.id === interactionId);
          if (!found || found.status !== 'pending') throw Object.assign(new Error('HTTP 409: Interaction is not pending'), { name: 'BbHttpError', status: 409, code: 'interaction_not_pending' });
          bbWorld.resolves.push({ threadId, interactionId, resolution, at: performance.now() });
          found.status = 'resolved';
          return { ...found };
        },
      },
      spawn: async (args: { projectId: string; title: string; pluginMetadata?: Record<string, unknown> }) => {
        world.spawns.push(args);
        (world.spawnedAt ??= []).push(performance.now());
        if (!extra.live) throw new Error('the bot must never start a thread');
        if (bbWorld.hold) await bbWorld.hold;
        const mode = bbWorld.spawn;
        if (mode === 'error') throw new Error('BB refused the spawn');
        const n = ++threadSeq;
        const t: FakeThread = {
          id: `thr_run${n}`, projectId: args.projectId, title: args.title, createdAt: Date.now(), updatedAt: Date.now(), environmentId: `env_run${n}`,
          originPluginId: 'discord-notifications', visibility: 'visible', metadata: { ...(args.pluginMetadata ?? {}) },
          ...(bbWorld.spawnStatus ? { status: bbWorld.spawnStatus } : {}),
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
      // One thread as BB has it now, archived or not. A thread BB does not have is BB's `thread_not_found` error, as it is in BB.
      get: async ({ threadId }: { threadId: string }) => {
        await bbWorld.getGate?.(threadId);
        const t = bbWorld.threads.find(x => x.id === threadId);
        if (world.dead.threads || bbWorld.getDown.has(threadId)) throw new Error('BB is not answering for that thread');
        // BB's own answer for a thread it does not have: its HTTP error, with the code a caller can read.
        if (!t) throw Object.assign(new Error('HTTP 404: Thread not found'), { name: 'BbHttpError', status: 404, code: 'thread_not_found', body: { code: 'thread_not_found', message: 'Thread not found' } });
        const { metadata: _m, archived, ...thread } = t;
        return { ...thread, status: t.status ?? 'active', archivedAt: archived ? t.updatedAt : null, deletedAt: null };
      },
      getPluginMetadata: async ({ threadId }: { threadId: string }) => bbWorld.threads.find(t => t.id === threadId)?.metadata ?? null,
      // The model a thread runs on, read for a thread started outside intake (NM-3933).
      defaultExecutionOptions: async ({ threadId }: { threadId: string }) => (() => { const t = bbWorld.threads.find(x => x.id === threadId); return t ? { model: t.model ?? 'gpt-5.5', permissionMode: 'auto', reasoningLevel: 'high' } : null; })(),
      // The thread's last assistant text, as GET /threads/:id/output assembles it.
      output: async ({ threadId }: { threadId: string }) => {
        const t = bbWorld.threads.find(x => x.id === threadId);
        if (world.dead.threads || bbWorld.getDown.has(threadId)) throw new Error('BB is not answering for that thread');
        if (!t) throw Object.assign(new Error('HTTP 404: Thread not found'), { name: 'BbHttpError', status: 404, code: 'thread_not_found', body: { code: 'thread_not_found', message: 'Thread not found' } });
        return { output: t.output ?? null };
      },
      stop: async ({ threadId }: { threadId: string }) => {
        bbWorld.stops.push(threadId);
        bbWorld.stopsAt.push(performance.now());
        if (!extra.steer) throw new Error('the bot must never stop a thread');
        if (bbWorld.stopHold) await bbWorld.stopHold;
        // As BB does: a stopped thread comes to rest.
        const t = bbWorld.threads.find(x => x.id === threadId);
        if (t) { t.status = 'idle'; t.updatedAt = Date.now(); }
        return { ok: true };
      },
      // A thread's last `turn/started` event, for a thread whose turns a test counts. Any other read fails, as before.
      events: {
        list: async ({ threadId }: { threadId: string }) => {
          const t = bbWorld.threads.find(x => x.id === threadId);
          if (t?.turns === undefined) throw new Error('the fake BB keeps no event log for this thread');
          return t.turns ? [{ seq: t.turns, type: 'turn/started' }] : [];
        },
      },
      send: async (args: unknown) => {
        world.sends.push(args);
        if (!extra.steer) throw new Error('the bot must never send into a thread');
        return { kind: 'sent' };
      },
    },
  };
  const fake = createFakePluginHost({
    pluginId: 'discord-notifications', sdk: sdk as never,
    // The Discord switches are on by default (Peter, 2026-12-14). Each test turns on the ones it is about.
    settings: { webhookUrl: notifyHook, registryPath, ownerDiscordUserId: PETER, discordBotToken: BOT_TOKEN, ...SWITCHES_OFF, ...settings },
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
  const { live: _live, steer: _steer, ...seams } = extra;
  // The forward-only clock a start times its reads of BB on. A test moves it on; nothing moves it back.
  let monoAhead = 0;
  const mono = () => performance.now() + monoAhead;
  const deps = { socket: gw.factory, fetch: http.fetch, backoff: { min: 1, max: 4 }, random: () => 0.5, mono, ...seams };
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
   * Lets more than `CLOCK_SLACK_MS` pass, for Discord and for this machine, and lets the clocks keep
   * running. A request starts a run only when it was sent clearly after starting came on, so a test
   * sends its first request after this.
   */
  // Discord's clock. It runs with the plugin's machine's until a test steps that one alone (`wallStep`).
  let discordAhead = 0;
  const discordNow = () => Date.now() + discordAhead;
  http.control.clock = discordNow;
  const idAt = (ms: number) => String((BigInt(ms - 1_420_070_400_000) << 22n) + BigInt(++snow % 4_000_000));
  const pastSlack = async () => {
    // A plugin that asks Discord the time for a start window has its answer first: the minute counts from there.
    const db = host.bb.storage.database();
    const asks = (db.prepare('PRAGMA table_info(bot_start_windows)').all() as { name: string }[]).some(c => c.name === 'discord_at');
    if (asks) await until(() => !db.prepare('SELECT 1 FROM bot_start_windows WHERE closed_at IS NULL AND discord_at IS NULL').get());
    const base = Date.now;
    Date.now = () => base() + 61_000;
  };
  if (extra.live) await pastSlack();

  const send = (m: { content: string; author?: Record<string, unknown>; channel_id?: string } & Record<string, unknown>) => {
    const id = idAt(discordNow());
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
  /** Saves the channel as the Channels page does, and returns what the page is told. */
  const saveChannel = async (patch: Partial<ChannelInput>) => {
    const current = (await rpc<{ channels: ChannelView[] }>('channels.list')).channels.find(c => c.id === 'factory')!;
    const { isDefault: _d, updatedAt, webhookSet: _w, stats: _s, ...input } = current;
    return rpc<{ ok: boolean; problems?: string[] }>('channels.save', { channel: { ...input, ...patch }, expectedUpdatedAt: updatedAt });
  };
  const setChannel = async (patch: Partial<ChannelInput>) => {
    const r = await saveChannel(patch);
    assert.equal(r.ok, true, r.problems?.join('; '));
  };
  const setPerson = async (id: string, patch: Partial<PersonInput>) => {
    const current = (await rpc<{ people: (PersonInput & { updatedAt: number })[] }>('people.list')).people.find(p => p.discordUserId === id)!;
    const { updatedAt, ...input } = current;
    const r = await rpc<{ ok: boolean; problems?: string[] }>('people.save', { person: { ...pick(input), ...patch }, expectedUpdatedAt: updatedAt });
    assert.equal(r.ok, true, r.problems?.join('; '));
  };
  /** Removes a person's People record, as the owner does on the People page. Returns what puts it back. */
  const removePerson = async (id: string) => {
    const current = (await rpc<{ people: (PersonInput & { updatedAt: number })[] }>('people.list')).people.find(p => p.discordUserId === id)!;
    const { updatedAt: _u, ...input } = current;
    assert.equal((await rpc<{ ok: boolean }>('people.remove', { id })).ok, true);
    return async () => { await rpc('people.save', { person: pick(input), expectedUpdatedAt: null }); };
  };
  return {
    world, gw, http, rpc, send, drain, repliesIn, jevCalls, pastSlack, removePerson,
    /** Moves the forward-only clock on by `ms`, as if that much time had passed. */
    monoOn(ms: number) { monoAhead += ms; },
    /** Makes the plugin's short caches of BB's project and machine lists stale, so the next message asks BB again. */
    ageCaches() { const at = Date.now(); Date.now = () => realNow() + (at - realNow()) + 120_000; },
    /** Tells one service to stop and returns in the same turn, before anything it awaits can run. */
    abortService(name: 'discord-bot' | 'deliver') { (name === 'deliver' ? deliver : svc).controller.abort(); },
    /** A Discord message id for a message sent `ms` from now, the way Discord encodes the time in it. */
    idSentAt(ms: number) { return idAt(discordNow() + ms); },
    /** Time passes, for the plugin's machine and for Discord alike. */
    step(ms: number) { const base = Date.now; Date.now = () => base() + ms; },
    /**
     * Sets the plugin's machine's clock forward or back by `ms`, as an operator or a time sync does.
     * Discord's clock is not this machine's and does not move.
     */
    wallStep(ms: number) { const base = Date.now; Date.now = () => base() + ms; discordAhead -= ms; },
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
    }, setChannel, saveChannel, setPerson, status, online, logs,
    /** Runs one of the plugin's CLI commands as `bb` does, and gives what it printed. */
    cli: async (argv: string[]) => { const r = await host.harness.behavior.runCli(argv); return `${r.stdout}${r.stderr ?? ''}`; },
    /** A BB thread event for a thread the fake BB holds, as the host delivers it. */
    async emit(type: 'thread.created' | 'thread.idle' | 'thread.failed' | 'interaction.pending', threadId: string, rest: Record<string, unknown> = {}) {
      const t = bbWorld.threads.find(x => x.id === threadId)!;
      // BB's own record changes before it tells anyone.
      if (type === 'thread.idle' || type === 'thread.failed') { t.status = type === 'thread.idle' ? 'idle' : 'error'; t.updatedAt = Date.now() + 1; }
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
      if (extra.steer) return;
      if (extra.live) assert.deepEqual([world.sends, bbWorld.stops], [[], []], 'the bot sent into no BB thread and stopped none');
      else assert.deepEqual([world.spawns, world.sends], [[], []], 'the bot started nothing and sent into nothing');
    },
  };
}

