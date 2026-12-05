/**
 * Starting a BB thread from the owner's Discord message (FV-20, NM-3472), limited as NM-3458
 * decided: a run started here is an ordinary BB thread with the permission mode its ceilings allow.
 * The pull-request limit is a line in its brief, and nothing in this plugin enforces it.
 *
 * Three parts, each used in one place:
 *
 * - `startGate`: whether this request may start now, read from current settings and state only.
 *   It is synchronous and the caller makes the spawn call in the same turn, with nothing awaited in
 *   between, so a setting changed while the request waited applies to it.
 * - The start record (`createStartStore`): one row per request, written under the message's claim
 *   in the same turn as the spawn call. It is the cap reservation and the guard that makes a start
 *   happen at most once: a duplicate, a replay, a restart or a crash finds the row and reads BB
 *   instead of starting again.
 * - `findRun`: the read of BB that settles a start whose answer never came. The SDK's spawn takes no
 *   idempotency key, so a thread this plugin started is found by its plugin metadata.
 *
 *   (gate passes) ──▶ sent ──▶ confirmed ──▶ (turn ends) ended
 *                         ╲                ▲
 *                          ╲──▶ unknown ───┤            BB showed the thread later
 *                                  ╲       │
 *                                   ╲──▶ cleared        the owner said it never started
 *
 * There is no "not started" the plugin can decide: the plugin SDK exports no error type that tells
 * BB's own refusal from an answer lost on the way (its one error class, `PluginCliError`, is for CLI
 * commands), and a request still on its way can create the thread after any read of BB. So every
 * start counts toward every cap, and a start BB has not shown keeps its place among the runs going
 * until something shows where it stands: BB shows its thread, or the owner clears it
 * (`bb discord-notifications clear-start`). Time passing shows nothing, so it frees nothing. A start
 * is looked for in BB for as long as its record is kept; one that appears late gets only what is
 * left of its run time, counted from when it was sent, and one that appears after it was cleared is
 * stopped at once.
 */
import { z } from 'zod';
import type { BbPluginApi } from '@get-bb/plugin-sdk';
import type { Db } from '../db.ts';
import { open, type Sealer } from '../egress.ts';
import { bounded } from '../lifecycle.ts';
import { buildBrief, requestLabel, SERVICE_TIER } from '../intake/brief.ts';
import { PERMISSION_MODES, PULL_REQUEST_LIMITS, type Channel, type PermissionMode, type PullRequestLimit } from '../intake/channels.ts';
import { channelFor, type Person } from '../intake/people.ts';
import { checkDispatch, isEffort, type Registry } from '../intake/registry.ts';
import type { Outcome } from '../intake/route.ts';
import { hasRequest } from '../intake/parse.ts';
import type { TaskFacts } from '../intake/tasks.ts';
import { allowed, placeOf, sentAt, type GateView, type Refusal } from './gate.ts';
import { loginProblem, type Logins } from './logins.ts';
import { ENVIRONMENT_PROVIDER_ID, type ProjectEnvironments } from './workspace.ts';

export const PLUGIN_ID = 'discord-notifications';

/** Appended to the plugin's one migration list. Never edit a shipped statement. */
export const START_MIGRATIONS: string[] = [
  // One row per request a start was tried for, keyed by the Discord message whose words the run
  // gets. Written before the spawn call, in the same turn, under the message's claim.
  `CREATE TABLE bot_starts (request_id TEXT PRIMARY KEY, via_message_id TEXT NOT NULL, discord_thread_id TEXT NOT NULL,
    parent_channel_id TEXT NOT NULL, channel TEXT NOT NULL, author_id TEXT NOT NULL, state TEXT NOT NULL, project_id TEXT NOT NULL, host_id TEXT NOT NULL,
    host_name TEXT NOT NULL, seat TEXT NOT NULL, work TEXT NOT NULL, provider TEXT NOT NULL, model TEXT NOT NULL, effort TEXT NOT NULL,
    permission_mode TEXT NOT NULL, pull_request TEXT NOT NULL, workspace TEXT NOT NULL, task TEXT, title TEXT NOT NULL, max_run_ms INTEGER NOT NULL, run_thread_id TEXT, environment_id TEXT,
    detail TEXT, sent_at INTEGER NOT NULL, confirmed_at INTEGER, ended_at INTEGER, stop_requested_at INTEGER, last_turn TEXT, result_at INTEGER)`,
  `CREATE UNIQUE INDEX bot_starts_run ON bot_starts(run_thread_id) WHERE run_thread_id IS NOT NULL`,
  // Start windows (`store.ts`): each stretch this plugin has seen starting runs on and intake not
  // paused. A message records the window it arrived in, and starts a run only in that same window.
  `CREATE TABLE bot_start_windows (seq INTEGER PRIMARY KEY AUTOINCREMENT, opened_at INTEGER NOT NULL, closed_at INTEGER)`,
  `ALTER TABLE bot_messages ADD COLUMN start_window INTEGER`,
  // Everything a run says in its Discord thread after its start: a turn's result, a question it asks,
  // a start found late. One row per event (`key`), written when the event is read from BB, in the
  // order the events came, and queued for Discord in that order in the transaction that marks it
  // queued, with the outbox events it queued. `since` is when a turn's screenshots may start.
  `CREATE TABLE bot_reports (id INTEGER PRIMARY KEY AUTOINCREMENT, request_id TEXT NOT NULL, key TEXT NOT NULL, kind TEXT NOT NULL,
    state TEXT NOT NULL, body TEXT NOT NULL, since INTEGER NOT NULL, events TEXT, created_at INTEGER NOT NULL, UNIQUE(request_id, key))`,
];

export type StartState = 'sent' | 'confirmed' | 'unknown' | 'cleared';
/**
 * How far this machine's clock and Discord's may differ. A request sent less than this after a start
 * window opened is not started: by Discord's clock it may have been sent before.
 */
export const CLOCK_SLACK_MS = 60_000;
/**
 * What was queued for Discord, worst first: one failed row fails it, and it is sent only when every
 * row is sent or skipped. A skipped row is the form its channel did not show (`sendable`).
 */
const DELIVERY = ['failed', 'unknown', 'pending', 'sending', 'sent', 'skipped'] as const;
export type Delivery = typeof DELIVERY[number];
/** How often a stop BB has not carried out is asked again. */
export const STOP_RETRY_MS = 60_000;

/** A turn's result as written when the turn ended. The reply is the agent's own text, sealed. */
export interface PendingResult {
  end: 'done' | 'failed' | 'stopped' | 'timed-out' | 'cleared' | 'gone'; reply: string | null; environmentId: string | null;
  /** SHA-256 values the run's closing reply says its `visual-render` check attested. */
  attested: string[];
}
const pendingSchema = z.object({ end: z.enum(['done', 'failed', 'stopped', 'timed-out', 'cleared', 'gone']), reply: z.string().nullable(), environmentId: z.string().nullable(), attested: z.array(z.string().regex(/^[0-9a-f]{64}$/)) });
/** One thing a run says in its Discord thread: a turn's result, a question it asked in BB, or that its start was found late. */
export type Report = { kind: 'turn'; result: PendingResult } | { kind: 'ask'; detail: string } | { kind: 'late' };
const reportSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('turn'), result: pendingSchema }),
  z.object({ kind: z.literal('ask'), detail: z.string() }),
  z.object({ kind: z.literal('late') }),
]);
export const WORKSPACES = ['bb-worktree', 'project-command'] as const;
export type Workspace = typeof WORKSPACES[number];

/** BB's reasoning levels. A registry effort outside them is not started. */
const REASONING = ['none', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra', 'ultracode'] as const;
type Reasoning = typeof REASONING[number];

/** Everything a start runs with, decided by the gate from trusted fields only. */
export interface StartPlan {
  requestId: string;
  viaMessageId: string;
  discordThreadId: string;
  /** The Discord channel the request's thread is in. A report goes out only while its record still points there. */
  parentChannelId: string;
  channel: string;
  authorId: string;
  projectId: string;
  hostId: string;
  hostName: string;
  seat: string;
  work: string;
  provider: string;
  model: string;
  effort: Reasoning;
  permissionMode: PermissionMode;
  /** What the brief asks about pull requests. Only asked: nothing enforces it. */
  pullRequest: PullRequestLimit;
  /** BB's own new worktree, or the project's environment command (`workspace.ts`). */
  workspace: Workspace;
  task: string | null;
  title: string;
  brief: string;
  maxRunMs: number;
}

export interface StartRecord extends Omit<StartPlan, 'brief' | 'effort'> {
  effort: string;
  state: StartState;
  runThreadId: string | null;
  environmentId: string | null;
  detail: string | null;
  sentAt: number;
  confirmedAt: number | null;
  endedAt: number | null;
  stopRequestedAt: number | null;
  lastTurn: string | null;
  /** When the last result was queued. Screenshots after it belong to the next one. */
  resultAt: number | null;
}

/** The settings a start reads, every time. */
export interface StartSettings {
  /** Starting runs from Discord. Off by default, separate from the pause switch. */
  on: boolean;
  perDay: number;
  atOnce: number;
  maxRunMinutes: number;
  /** Each project's environment command, or an Error when the setting cannot be read. */
  environments: ProjectEnvironments | Error;
}

/** What the owner's message asks to start: the request and where its replies go. */
export interface StartAsk {
  /** The message whose words the run gets: the channel message, or the one a pick answered. */
  requestId: string;
  /** The message that asked for the start: the request itself, or the owner's pick. */
  via: { id: string; channelId: string; authorId: string };
  /** The bot's Discord thread for this request, where the replies and the run's results go. */
  discordThreadId: string;
  /** The Discord channel that thread is in. */
  parentChannelId: string;
  /** The channel record the request was classified under. */
  channel: string;
  /** The request text, sealed. The brief quotes it as data. */
  request: string;
  /** The request with its specifiers removed, as the classifier read it. */
  prose: string;
  route: Extract<Outcome, { kind: 'route' }>;
  askedDry: boolean;
  /** The task keys the request names in its prose. */
  named: string[];
}

/** What the gate needs that only an outside call can tell, read just before it runs. */
export interface StartFacts {
  /** The trackers' prefixes, or null when BB Tasks could not be read: then no task the request names can be told. */
  prefixes: readonly string[] | null;
  /** BB's machines, or null when they could not be read. */
  hosts: { id: string; name: string; status: string; maxPermissionMode: string }[] | null;
  /** Each named task's facts; null for no such task, 'unreadable' when the tasks plugin did not answer. */
  tasks: ReadonlyMap<string, TaskFacts | null | 'unreadable'>;
  /** The providers signed in on the sender's machine, read now; `logins` is null when BB could not say. */
  logins: { hostId: string; logins: Logins | null } | null;
  /** These facts are not the ones read just before them: something changed while BB was being read. */
  changed: boolean;
  /** BB took longer than a start allows to answer this read. */
  stale: boolean;
}

export interface StartView {
  settings: StartSettings;
  owner: string | null;
  gate: GateView;
  person(discordUserId: string): Person | null;
  registry(): Registry | Error;
  projectName(id: string): string;
  starts: StartStore;
  /** The start window open now, and the one a message arrived in (`store.ts`). */
  window: { current(): { seq: number; openedAt: number } | null; of(messageId: string): number | null };
  now: number;
}

export type Verdict =
  | { kind: 'start'; plan: StartPlan }
  /** The gate's own settings check refused it: settled with no reply, exactly as a reply would be. */
  | { kind: 'revoked'; state: Refusal; why: string }
  /** Not started, and the sender is told why. `cap` names the cap when a cap is what stopped it. */
  | { kind: 'refused'; why: string; cap?: string };

const DAY = 24 * 60 * 60 * 1000;
export const startOfDay = (now: number) => { const d = new Date(now); d.setHours(0, 0, 0, 0); return d.getTime(); };
const listOf = (items: string[]) => items.length <= 1 ? items.join('') : `${items.slice(0, -1).join(', ')} and ${items.at(-1)}`;
const lowerMode = (a: string, b: string): PermissionMode => {
  const rank = (m: string) => { const i = (PERMISSION_MODES as readonly string[]).indexOf(m); return i < 0 ? 0 : i; };
  return PERMISSION_MODES[Math.min(rank(a), rank(b))]!;
};

/**
 * Whether this request may start now, and with what. Synchronous and read from current state only,
 * so the caller can make the spawn call in the same turn. Every refusal names its reason in words
 * the owner can act on.
 */
export function startGate(ask: StartAsk, facts: StartFacts, v: StartView): Verdict {
  const no = (why: string, cap?: string): Verdict => ({ kind: 'refused', why, ...(cap ? { cap } : {}) });
  // The same settings check every reply gets: pause, channel, list, a moved channel.
  const revoked = allowed(ask.via, v.gate);
  if (revoked) return { kind: 'revoked', ...revoked };
  // Starting is on, and has been without a break since the request arrived: the request and the
  // message that asked for the start both arrived in the window that is open now. Read from what was
  // recorded when each arrived, so a switch turned off and on again, a pause or a reload in between
  // ends it however short it was.
  const window = v.window.current();
  if (!v.settings.on || !window) return no('starting runs from Discord was turned off while this waited');
  for (const id of new Set([ask.requestId, ask.via.id])) {
    if (v.window.of(id) !== window.seq) return no('starting runs from Discord has not been on without a break since this arrived: it was off, intake was paused or the plugin restarted; send it again');
  }
  // What only clocks can tell: a message Discord delivered late may have been sent before the window
  // opened. Unless Discord's own time for it is clearly after that, it is not started.
  if (sentAt(ask.requestId) < window.openedAt + CLOCK_SLACK_MS) {
    return no('it was sent before starting runs from Discord had been on for a minute (after the switch, a pause ending or the plugin loading); send it again');
  }
  if (!v.owner || ask.via.authorId !== v.owner) return no('only the owner\'s messages start runs');
  if (ask.askedDry) return no('#dry was given');
  // Which words are task keys depends on the trackers, so without them nothing the request names can be checked.
  if (!facts.prefixes) return no('BB Tasks could not be read, so the tasks this names could not be checked');
  if (!hasRequest(ask.prose, facts.prefixes)) return no('it asks for nothing in words, only mentions, tags, links or task keys; say what to do');
  // The channel found the way the settings check above found it, and still the record it was classified under.
  const channel = placeOf(ask.via.channelId, v.gate).channel;
  if (!channel || channel.id !== ask.channel) return no('the channel settings for this Discord channel changed while this waited; send it again');
  if (v.starts.forThread(ask.discordThreadId)) return no('this thread already has a run; post a new message in the channel to start another');
  const o = ask.route;
  if (o.seats.length !== 1) return no(`${o.work} needs ${o.seats.length} seats working together; start paired work in BB`);
  if (!channel.startWork.includes(o.work)) {
    return no(channel.startWork.length === 0
      ? `#${channel.name} starts no work yet; its work types are set on the Channels page`
      : `this reads as ${o.work}, and #${channel.name} starts only ${listOf(channel.startWork)}`);
  }

  // The sender's own machine, from their People record. Never another one.
  const person = v.person(ask.via.authorId);
  if (!person) return no('you have no People record, so there is no machine to run on');
  if (!person.hostId) return no('your People record names no machine');
  if (!facts.hosts) return no('BB\'s machine list could not be read');
  const host = facts.hosts.find(h => h.id === person.hostId);
  if (!host) return no(`your machine ${person.hostId} is not a BB machine`);
  if (host.status !== 'connected') return no(`${host.name} is offline`);

  // The project: the channel's, or one a tag picked among the channel's; and the task's, when it names one.
  const allowedProjects = [channel.projectId, ...channel.otherProjectIds].filter(Boolean);
  let projectId = o.projectId;
  if (!allowedProjects.includes(projectId)) return no(`#${channel.name} no longer uses ${v.projectName(projectId)}`);
  let task = o.task;
  if (!task && ask.named.length > 1) return no(`it names ${listOf(ask.named)}; add a task tag, such as task:${ask.named[0]}, for the one this run works on`);
  task ??= ask.named[0] ?? null;
  // Every task the request names gets every check, not only the one it runs under: the run reads the whole request.
  const problem = (key: string): string | null => {
    const t = facts.tasks.get(key);
    if (t === undefined || t === 'unreadable') return `${key} could not be checked in BB Tasks`;
    if (t === null) return `there is no task ${key}`;
    if (!t.bbProjectId || !allowedProjects.includes(t.bbProjectId)) return `${key} is in a project #${channel.name} does not use`;
    const held = t.working[0] ?? v.starts.holder(key);
    return held ? `${key} is held by the run "${held.title}", which is still working` : null;
  };
  if (task) {
    const why = problem(task);
    if (why) return no(why);
    const t = facts.tasks.get(task) as TaskFacts;
    if (t.bbProjectId !== projectId) {
      // A `project:` tag that disagrees with the task is a contradiction, not a choice.
      if (o.projectId !== channel.projectId) return no(`${task} is in ${v.projectName(t.bbProjectId!)}, not ${v.projectName(projectId)}`);
      projectId = t.bbProjectId!;
    }
  }
  for (const key of ask.named.filter(k => k !== task)) {
    const why = problem(key);
    if (why) return no(why);
    const other = (facts.tasks.get(key) as TaskFacts).bbProjectId!;
    if (other !== projectId) return no(`${key} is in ${v.projectName(other)}, and this run works in ${v.projectName(projectId)}`);
  }
  if (!person.projectIds.includes(projectId)) return no(`your People record does not include ${v.projectName(projectId)}`);
  // Where it works: BB's own worktree, or the project's command. A setting that cannot be read starts nothing.
  if (v.settings.environments instanceof Error) return no('the projects\' environment setting could not be read');
  const environment = v.settings.environments[projectId] ?? null;
  if (environment?.needsTask && !task) return no(`each worktree in ${v.projectName(projectId)} is named after its task, and this request names none; add a task tag, such as task:ABC-12`);

  // The registry, read now: the seat, its model and an effort the registry still lists.
  const reg = v.registry();
  if (reg instanceof Error) return no('the routing registry could not be read');
  const route = o.seats[0]!;
  const seat = reg.seats[route.seat];
  if (!seat || seat.provider !== route.provider || seat.model !== route.model) return no(`the registry changed ${route.seat}`);
  if (!isEffort(reg, route.effort)) return no(`effort ${route.effort} is no longer in the registry`);
  const dispatch = checkDispatch(reg, route.seat, o.work, route.model, route.effort);
  if (dispatch.length) return no(dispatch.join('; '));
  const effort = (REASONING as readonly string[]).includes(route.effort) ? route.effort as Reasoning : null;
  if (!effort) return no(`effort ${route.effort} is not a BB reasoning level`);
  const seen = channelFor(channel, person);
  if (!seen.ceiling.seats.includes(route.seat)) return no(`the ceiling no longer allows ${route.seat}`);
  // The seat's provider, signed in on that machine as of this read. No other seat or provider is tried.
  if (facts.logins?.hostId !== host.id) return no('your People record named another machine while this waited');
  const login = loginProblem(facts.logins.logins, { provider: route.provider, seat: route.seat, work: o.work, machine: host.name });
  if (login) return no(login);

  // Every fact above was read twice, and the gate decided on the second reading. If the two differ,
  // or the second took too long, what it showed may already be untrue.
  if (facts.changed) return no('the machine, its logins or the tasks changed while BB was being read; nothing was started, so send it again');
  if (facts.stale) return no('BB answered too slowly to be sure of the machine, its logins and the tasks; nothing was started, so send it again');

  // Caps, counted from the start records by the time each was reserved.
  const since = startOfDay(v.now);
  const used = v.starts.usage(channel.id, ask.via.authorId, since);
  if (used.channelToday >= channel.channelDailyCap) return no(`#${channel.name} has used today's ${channel.channelDailyCap} runs`, 'runs a day for the channel');
  if (used.authorToday >= channel.perUserDailyCap) return no(`you have used today's ${channel.perUserDailyCap} runs in #${channel.name}`, 'runs a day per person');
  if (used.today >= v.settings.perDay) return no(`today's ${v.settings.perDay} runs from Discord are used`, 'runs a day');
  if (used.channelRunning >= channel.runsAtOnce) return no(`#${channel.name} already has ${used.channelRunning} run${used.channelRunning === 1 ? '' : 's'} going, its most at once`, 'runs at once for the channel');
  if (used.running >= v.settings.atOnce) return no(`${used.running} run${used.running === 1 ? ' is' : 's are'} already going from Discord, the most at once`, 'runs at once');

  const permissionMode = lowerMode(seen.ceiling.permissionMode, host.maxPermissionMode);
  const maxRunMs = Math.min(channel.maxRunMinutes, v.settings.maxRunMinutes) * 60_000;
  return {
    kind: 'start',
    plan: {
      requestId: ask.requestId, viaMessageId: ask.via.id, discordThreadId: ask.discordThreadId, parentChannelId: ask.parentChannelId, channel: channel.id, authorId: ask.via.authorId,
      projectId, hostId: host.id, hostName: host.name, seat: route.seat, work: o.work, provider: route.provider, model: route.model, effort,
      permissionMode, pullRequest: seen.ceiling.pullRequest, workspace: environment ? 'project-command' : 'bb-worktree', task, maxRunMs,
      title: requestLabel({ channel: channel.name, work: o.work, task, messageId: ask.requestId }),
      brief: buildBrief({
        channel: seen, seat: route, work: o.work, why: o.why, task, needsDecision: o.needsDecision, author: ask.via.authorId,
        collaborator: false, request: ask.request, reportsTo: 'discord',
      }),
    },
  };
}

/**
 * The spawn call's arguments, built at the moment of the call. The brief is the one text input,
 * sealed now with the rules and secrets of this moment: the request in it was sealed when it
 * arrived, perhaps under older rules. `images` (paths on the run's machine) follow it as image
 * inputs once intake stores them (NM-3460). The model, effort, permission mode and service tier
 * are marked explicit, so BB keeps them instead of a default.
 */
export type SpawnArgs = Parameters<BbPluginApi['sdk']['threads']['spawn']>[0];
export function spawnRequest(plan: StartPlan, seal: Sealer, images: readonly string[] = []): SpawnArgs {
  return {
    projectId: plan.projectId,
    title: seal.text(plan.title),
    input: [
      { type: 'text' as const, text: seal.text(plan.brief), mentions: [] },
      ...images.map(path => ({ type: 'localImage' as const, path })),
    ],
    environment: plan.workspace === 'project-command'
      ? { type: 'provider' as const, environmentProviderId: ENVIRONMENT_PROVIDER_ID, inputs: { task: plan.task, request: plan.requestId }, machine: { type: 'existing' as const, hostId: plan.hostId } }
      : { type: 'host' as const, hostId: plan.hostId, workspace: { type: 'managed-worktree' as const, baseBranch: { kind: 'default' as const } } },
    providerId: plan.provider, model: plan.model, reasoningLevel: plan.effort, serviceTier: SERVICE_TIER, permissionMode: plan.permissionMode,
    executionInputSources: { providerId: 'explicit', model: 'explicit', reasoningLevel: 'explicit', serviceTier: 'explicit', permissionMode: 'explicit' } as const,
    visibility: 'visible' as const,
    // Seeding metadata attributes the thread to this plugin; it is how `findRun` finds it again.
    pluginMetadata: { discordRequest: plan.requestId, discordThread: plan.discordThreadId, channel: plan.channel },
  };
}

const recordRow = z.object({
  request_id: z.string(), via_message_id: z.string(), discord_thread_id: z.string(), parent_channel_id: z.string(), channel: z.string(), author_id: z.string(),
  state: z.enum(['sent', 'confirmed', 'unknown', 'cleared']), project_id: z.string(), host_id: z.string(), host_name: z.string(),
  seat: z.string(), work: z.string(), provider: z.string(), model: z.string(), effort: z.string(), permission_mode: z.enum(PERMISSION_MODES),
  pull_request: z.enum(PULL_REQUEST_LIMITS), workspace: z.enum(WORKSPACES), task: z.string().nullable(), title: z.string(), max_run_ms: z.number(), run_thread_id: z.string().nullable(), environment_id: z.string().nullable(),
  detail: z.string().nullable(), sent_at: z.number(), confirmed_at: z.number().nullable(), ended_at: z.number().nullable(),
  stop_requested_at: z.number().nullable(), last_turn: z.string().nullable(), result_at: z.number().nullable(),
});
const toRecord = (row: unknown): StartRecord => {
  const r = recordRow.parse(row);
  return {
    requestId: r.request_id, viaMessageId: r.via_message_id, discordThreadId: r.discord_thread_id, parentChannelId: r.parent_channel_id, channel: r.channel, authorId: r.author_id,
    state: r.state, projectId: r.project_id, hostId: r.host_id, hostName: r.host_name, seat: r.seat, work: r.work, provider: r.provider,
    model: r.model, effort: r.effort, permissionMode: r.permission_mode, pullRequest: r.pull_request, workspace: r.workspace, task: r.task, title: r.title, maxRunMs: r.max_run_ms,
    runThreadId: r.run_thread_id, environmentId: r.environment_id, detail: r.detail, sentAt: r.sent_at, confirmedAt: r.confirmed_at,
    endedAt: r.ended_at, stopRequestedAt: r.stop_requested_at, lastTurn: r.last_turn, resultAt: r.result_at,
  };
};

/**
 * A run counts as going while BB has not reported its turn over. A start whose answer never came
 * counts as going until BB shows it or the owner clears it: it may still appear, nothing can stop a
 * thread this plugin cannot name, and no amount of waiting shows that it will not.
 */
const GOING = `((state='confirmed' AND ended_at IS NULL) OR state IN ('sent','unknown'))`;

export function createStartStore(db: Db, seal: Sealer) {
  const one = (sql: string, ...args: unknown[]) => { const row = db.prepare(sql).get(...args); return row ? toRecord(row) : null; };
  const count = (sql: string, ...args: unknown[]) => (db.prepare(sql).get(...args) as { n: number }).n;
  return {
    /**
     * Records that a start is about to be made, in one transaction, but only while `claim` still
     * holds the message being handled: a pass that lost the message (a reload took it over) starts
     * nothing. `exists` means a start was already tried for this request.
     */
    reserve(plan: StartPlan, claim: { messageId: string; claim: string }, now: number): 'reserved' | 'exists' | 'lost' {
      return db.transaction((): 'reserved' | 'exists' | 'lost' => {
        const held = db.prepare("SELECT 1 FROM bot_messages WHERE id=? AND state='handling' AND claim=?").get(claim.messageId, claim.claim);
        if (!held) return 'lost';
        const added = db.prepare(`INSERT INTO bot_starts(request_id,via_message_id,discord_thread_id,parent_channel_id,channel,author_id,state,project_id,host_id,host_name,
            seat,work,provider,model,effort,permission_mode,pull_request,workspace,task,title,max_run_ms,sent_at) VALUES(?,?,?,?,?,?,'sent',?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
          ON CONFLICT(request_id) DO NOTHING`).run(plan.requestId, plan.viaMessageId, plan.discordThreadId, plan.parentChannelId, plan.channel, plan.authorId,
          plan.projectId, plan.hostId, plan.hostName, plan.seat, plan.work, plan.provider, plan.model, plan.effort, plan.permissionMode,
          plan.pullRequest, plan.workspace, plan.task, plan.title, plan.maxRunMs, now).changes === 1;
        return added ? 'reserved' : 'exists';
      })();
    },
    get(requestId: string): StartRecord | null { return one('SELECT * FROM bot_starts WHERE request_id=?', requestId); },
    byRun(threadId: string): StartRecord | null { return one('SELECT * FROM bot_starts WHERE run_thread_id=?', threadId); },
    /** The start the Discord message `messageId` asked for: the request itself, or the owner's pick. */
    byVia(messageId: string): StartRecord | null { return one('SELECT * FROM bot_starts WHERE via_message_id=?', messageId); },
    /** The start this Discord thread already has. */
    forThread(discordThreadId: string): StartRecord | null {
      return one('SELECT * FROM bot_starts WHERE discord_thread_id=? ORDER BY sent_at LIMIT 1', discordThreadId);
    },
    /**
     * BB named the thread. True when this changed the record; a confirmed record keeps its first
     * thread. A start the owner had cleared is confirmed with no run time left, so it is stopped at once.
     */
    confirm(requestId: string, run: { threadId: string; environmentId: string | null; title: string | null }, now: number): boolean {
      return db.prepare(`UPDATE bot_starts SET max_run_ms=CASE WHEN state='cleared' THEN 0 ELSE max_run_ms END, state='confirmed', run_thread_id=?, environment_id=?,
        title=COALESCE(?, title), confirmed_at=?, detail=NULL WHERE request_id=? AND state<>'confirmed'`)
        .run(run.threadId, run.environmentId, run.title === null ? null : seal.text(run.title).slice(0, 200), now, requestId).changes === 1;
    },
    /** No answer, and reading BB did not show the thread. It still counts, and it is never started again. */
    unknown(requestId: string, detail: string) {
      db.prepare("UPDATE bot_starts SET state='unknown', detail=? WHERE request_id=? AND state IN ('sent','unknown')").run(seal.text(detail).slice(0, 300), requestId);
    },
    /**
     * The owner says a start BB never showed did not happen. It leaves the runs going and the task it
     * held; it still counts toward the day. True when it was cleared: only a start BB has not shown,
     * whose message is no longer being handled, can be.
     */
    clear(requestId: string): boolean {
      return db.prepare(`UPDATE bot_starts SET state='cleared', detail='cleared by the owner' WHERE request_id=? AND state IN ('sent','unknown')
        AND NOT EXISTS (SELECT 1 FROM bot_messages m WHERE m.id=bot_starts.via_message_id AND m.state IN ('queued','handling'))`).run(requestId).changes === 1;
    },
    /** The run's first turn is over. True only the first time. */
    end(requestId: string, now: number): boolean {
      return db.prepare('UPDATE bot_starts SET ended_at=? WHERE request_id=? AND ended_at IS NULL').run(now, requestId).changes === 1;
    },
    /**
     * Writes one thing a run has to say, pending, once per `key`. Nothing is queued here: `next`
     * hands it out once the request's own reply is committed, in the order written, and `queued`
     * marks it in the transaction that queues it. True only the first time for that key.
     */
    report(requestId: string, key: string, report: Report, now: number): boolean {
      return db.transaction(() => {
        const start = db.prepare('SELECT sent_at, result_at FROM bot_starts WHERE request_id=?').get(requestId) as { sent_at: number; result_at: number | null } | undefined;
        if (!start) return false;
        const body = JSON.stringify(open(seal.data(report)));
        const added = db.prepare("INSERT INTO bot_reports(request_id,key,kind,state,body,since,created_at) VALUES(?,?,?,'pending',?,?,?) ON CONFLICT DO NOTHING")
          .run(requestId, key, report.kind, body, start.result_at ?? start.sent_at, now).changes === 1;
        if (added && report.kind === 'turn') db.prepare('UPDATE bot_starts SET last_turn=?, result_at=? WHERE request_id=?').run(key, now, requestId);
        return added;
      })();
    },
    /** Whether this turn of the run already has its result written. */
    reported(requestId: string, key: string): boolean {
      return !!db.prepare('SELECT 1 FROM bot_reports WHERE request_id=? AND key=?').get(requestId, key);
    },
    /** The requests with a report to queue: each has its own reply committed, so what the run says goes out after it. */
    waiting(): string[] {
      return (db.prepare(`SELECT DISTINCT r.request_id AS id FROM bot_reports r JOIN bot_starts s ON s.request_id=r.request_id
        LEFT JOIN bot_messages m ON m.id=s.via_message_id WHERE r.state='pending' AND (m.state IS NULL OR m.state NOT IN ('queued','handling'))`).all() as { id: string }[]).map(r => r.id);
    },
    /** The oldest pending report of one request, or null: its reports are queued one at a time, in the order written. */
    next(requestId: string): { id: number; record: StartRecord; key: string; report: Report; since: number } | null {
      const r = db.prepare(`SELECT r.id AS report_id, r.key AS report_key, r.body AS report_body, r.since AS report_since, s.* FROM bot_reports r
        JOIN bot_starts s ON s.request_id=r.request_id LEFT JOIN bot_messages m ON m.id=s.via_message_id
        WHERE r.request_id=? AND r.state='pending' AND (m.state IS NULL OR m.state NOT IN ('queued','handling')) ORDER BY r.id LIMIT 1`).get(requestId) as
        { report_id: number; report_key: string; report_body: string; report_since: number } | undefined;
      return r ? { id: r.report_id, record: toRecord(r), key: r.report_key, report: reportSchema.parse(JSON.parse(r.report_body)), since: r.report_since } : null;
    },
    /**
     * Marks a pending report queued, with every outbox event queued for it. Call in the transaction
     * that queues them; true only once.
     */
    queued(id: number, events: readonly string[]): boolean {
      return db.prepare("UPDATE bot_reports SET state='queued', events=? WHERE id=? AND state='pending'").run(JSON.stringify(events), id).changes === 1;
    },
    /**
     * What became of outbox events in Discord, over every row of every one of them: the worst state
     * among them, so a card edit that failed fails the report it belongs to. Null when none has a row.
     */
    delivery(events: readonly string[]): { delivery: Delivery | null; error: string | null } {
      const rows = events.flatMap(event => {
        const prefix = `${event}#`;
        return db.prepare('SELECT status, error FROM notices WHERE substr(id,1,?)=?').all(prefix.length, prefix) as { status: string; error: string | null }[];
      });
      const worst = DELIVERY.find(s => rows.some(x => x.status === s)) ?? null;
      return { delivery: worst, error: rows.find(x => x.status === worst)?.error ?? null };
    },
    /** The latest turn result of a start and what became of everything queued for it, for the end-to-end script. */
    lastResult(requestId: string): { turn: string; end: string; state: string; delivery: Delivery | null; error: string | null } | null {
      const r = db.prepare("SELECT key, state, body, events FROM bot_reports WHERE request_id=? AND kind='turn' ORDER BY id DESC LIMIT 1").get(requestId) as { key: string; state: string; body: string; events: string | null } | undefined;
      if (!r) return null;
      const report = reportSchema.parse(JSON.parse(r.body));
      const events = z.array(z.string()).catch([]).parse(JSON.parse(r.events ?? '[]'));
      return { turn: r.key, end: report.kind === 'turn' ? report.result.end : '', state: r.state, ...this.delivery(events) };
    },
    /**
     * Marks the run asked to stop now. True when the caller should ask BB: the first time, and again
     * each `STOP_RETRY_MS` until BB reports its turn over, so a stop lost to a crash or refused by BB
     * is asked again.
     */
    requestStop(requestId: string, now: number): boolean {
      return db.prepare('UPDATE bot_starts SET stop_requested_at=? WHERE request_id=? AND ended_at IS NULL AND (stop_requested_at IS NULL OR stop_requested_at<=?)')
        .run(now, requestId, now - STOP_RETRY_MS).changes === 1;
    },
    /** Confirmed runs still going past their longest run time, counted from when they were sent, and due a stop. */
    overdue(now: number): StartRecord[] {
      return db.prepare(`SELECT * FROM bot_starts WHERE state='confirmed' AND ended_at IS NULL AND sent_at + max_run_ms <= ?
        AND (stop_requested_at IS NULL OR stop_requested_at<=?)`).all(now, now - STOP_RETRY_MS).map(toRecord);
    },
    /** Starts BB has not shown, to be looked for in BB for as long as their records are kept: a cleared one too. */
    unsettled(): StartRecord[] {
      return db.prepare("SELECT * FROM bot_starts WHERE state IN ('sent','unknown','cleared') ORDER BY sent_at").all().map(toRecord);
    },
    /** Runs BB has shown, whose threads the sweep reads for a turn that ended without its event reaching the plugin. */
    confirmed(): StartRecord[] {
      return db.prepare("SELECT * FROM bot_starts WHERE state='confirmed' AND run_thread_id IS NOT NULL ORDER BY sent_at").all().map(toRecord);
    },
    /** A run from this plugin that is still going and works on `task`. */
    holder(task: string): StartRecord | null {
      return one(`SELECT * FROM bot_starts WHERE task=? AND ${GOING} ORDER BY sent_at LIMIT 1`, task);
    },
    usage(channel: string, author: string, since: number) {
      const counted = 'sent_at>=?';
      return {
        today: count(`SELECT count(*) AS n FROM bot_starts WHERE ${counted}`, since),
        channelToday: count(`SELECT count(*) AS n FROM bot_starts WHERE ${counted} AND channel=?`, since, channel),
        authorToday: count(`SELECT count(*) AS n FROM bot_starts WHERE ${counted} AND channel=? AND author_id=?`, since, channel, author),
        running: count(`SELECT count(*) AS n FROM bot_starts WHERE ${GOING}`),
        channelRunning: count(`SELECT count(*) AS n FROM bot_starts WHERE ${GOING} AND channel=?`, channel),
      };
    },
    /** The latest starts, newest first: what the end-to-end script follows. */
    recent(limit: number): StartRecord[] { return db.prepare('SELECT * FROM bot_starts ORDER BY sent_at DESC, request_id DESC LIMIT ?').all(limit).map(toRecord); },
    /** Starts by state since `since`, for status. */
    counts(since: number) {
      const rows = db.prepare('SELECT state, count(*) AS n FROM bot_starts WHERE sent_at>=? GROUP BY state').all(since) as { state: string; n: number }[];
      return Object.fromEntries(rows.map(r => [r.state, r.n])) as Partial<Record<StartState, number>>;
    },
    /**
     * Starts older than a month are dropped with their reports once nothing more can come of them: a
     * run whose turn is over, and a start the owner cleared. One BB has not shown is kept, and keeps
     * its place, until BB shows it or the owner clears it.
     */
    prune(now: number) {
      const old = "sent_at<? AND ((state='confirmed' AND ended_at IS NOT NULL) OR state='cleared')";
      db.prepare(`DELETE FROM bot_reports WHERE request_id IN (SELECT request_id FROM bot_starts WHERE ${old})`).run(now - 30 * DAY);
      db.prepare(`DELETE FROM bot_starts WHERE ${old}`).run(now - 30 * DAY);
    },
  };
}
export type StartStore = ReturnType<typeof createStartStore>;

type Threads = Pick<BbPluginApi['sdk']['threads'], 'list' | 'getPluginMetadata'>;
const listedSchema = z.array(z.object({ id: z.string(), createdAt: z.number(), title: z.string().nullable(), environmentId: z.string().nullable().optional() }).passthrough());
/** The longest a read of BB may take. The host's calls take no signal. */
const HOST_MS = 10_000;
const PAGE = 100;
/** The most pages of this plugin's threads one look reads: far more than the caps let a project gather. */
const PAGES = 20;

export type Found = { kind: 'found'; threadId: string; environmentId: string | null; title: string | null } | { kind: 'absent' } | { kind: 'unreadable' };

/**
 * Looks in BB for the thread a start created: a thread attributed to this plugin, in the start's
 * project, created after the start was reserved, whose plugin metadata names the request. A thread
 * already known as another start's run (`taken`) is not read again.
 */
export async function findRun(threads: Threads, record: Pick<StartRecord, 'requestId' | 'projectId' | 'sentAt'>, signal: AbortSignal | undefined, taken: (threadId: string) => boolean = () => false): Promise<Found> {
  try {
    // Archived threads too: BB lists them apart, and a thread archived before it was found is still the start's.
    for (const archived of [false, true]) {
      for (let page = 0; page < PAGES; page++) {
        const listed = listedSchema.parse(await bounded(threads.list({ originPluginId: PLUGIN_ID, projectId: record.projectId, includeHidden: true, archived, limit: PAGE, offset: page * PAGE }), signal, HOST_MS));
        // A minute of slack: BB's clock and this one can differ.
        for (const t of listed.filter(x => x.createdAt >= record.sentAt - CLOCK_SLACK_MS && !taken(x.id))) {
          const meta = await bounded(threads.getPluginMetadata({ threadId: t.id }), signal, HOST_MS);
          if (meta?.discordRequest === record.requestId) return { kind: 'found', threadId: t.id, environmentId: t.environmentId ?? null, title: t.title };
        }
        if (listed.length < PAGE) break;
      }
    }
    return { kind: 'absent' };
  } catch {
    return { kind: 'unreadable' };
  }
}
