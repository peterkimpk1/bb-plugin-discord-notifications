/**
 * Starting a BB thread from the owner's Discord message (FV-20, NM-3472), limited as NM-3458
 * decided: a run started here is an ordinary BB thread in the auto permission mode, or less if its machine allows less.
 * The pull-request limit is a line in its brief, and nothing in this plugin enforces it. With
 * `collaborators` on too (FV-14, NM-3455), a collaborator's own message starts one the same way, on
 * that collaborator's machine, under their People record's ceiling and the channel's together.
 *
 * This is the whole of it. The plugin starts the thread and says so once. It does not follow the
 * run: no result, status, screenshot or stop comes from here (NM-3459), and nothing here sends into
 * a BB thread.
 *
 * Three parts, each used in one place:
 *
 * - `startGate`: whether this request may start now, read from current settings and state only.
 *   It is synchronous and the caller makes the spawn call in the same turn, with nothing awaited in
 *   between, so a setting changed while the request waited applies to it. It reads again
 *   everything admission checked and routing derived: the bot running with a usable token, the
 *   switch, a pause, the start window, what kind of channel the id is, the channel record as last
 *   saved, the owner, the route itself, made again under the records as they are (`routeNow`), and
 *   the grammar of the message, read again from the same text: `#dry`, no word of the sender's, a
 *   tag before its end, and a message neither mentioning the bot nor naming its work in a tag. A
 *   message the seal changed when it was stored starts nothing (`REDACTED`): the text a start is
 *   decided on, and the text the run gets, is the one typed.
 *   A spawn command (`StartAsk.spawn`, `spawn.ts`) is the one message in a thread it starts: in the
 *   thread of a run of the sender's own that BB shows still going, with `discordThreadSpawns` on too
 *   (and `collaborators`, for a collaborator's run), in that run's project, as a child of that run,
 *   on the model its `model:` names when it names one.
 *   A pick (`StartAsk.pick`, NM-3886) is the other: the sender's number under the bot's question
 *   about their own channel message. The request stays that channel message, and it and the number
 *   are both checked: read now, in the window open now, unchanged by the seal, from the one sender,
 *   the number in the thread under the request.
 * - The start record (`createStartStore`): one row per request, written under the message's claim
 *   in the same turn as the spawn call. It is the day's count and the guard that makes a start
 *   happen at most once: a duplicate, a replay, a restart or a crash finds the row and reads BB
 *   instead of starting again.
 * - `findRun`: the read of BB that settles a start whose answer never came. The SDK's spawn takes no
 *   idempotency key, so a thread this plugin started is found by its plugin metadata.
 *
 *   (gate passes) ──▶ sent ──▶ confirmed       BB named the thread
 *                         ╲        ▲
 *                          ╲──▶ unknown        no answer, and BB did not show it
 *                                  ╲
 *                                   ╲──▶ cleared   the owner said it no longer counts
 *
 * Which runs are going is BB's to say, read when a start is decided (`StartFacts.working`): a
 * thread this plugin started counts while BB shows it working, whatever this plugin recorded, and
 * is placed by what the plugin wrote on it when it started it. So a finished, failed, archived or
 * deleted thread frees its place with no event and no timer, as BB counts its own running threads.
 *
 * Whose clock decides what: no start is decided by this machine's wall clock, which can be set
 * forward or back. Whether a message was sent after starting came on is Discord's time for the
 * message against Discord's time for the window (`bot_start_windows.discord_at`). A day's runs are
 * counted by Discord's time for each request. How old a reading of BB is, is a forward-only clock's.
 * The settings check every reply gets (`gate.ts`) dates a pause by this machine's clock; a start
 * does not rest on it, since a pause ends the start window and the window's rule covers what was
 * sent before the next one opened.
 *
 * What a reply may carry: fixed words, and typed values (ids BB issued, keys of the routing
 * registry, a task key as BB Tasks writes it, the channel's label). Never a name or a title BB or
 * anyone else wrote: a thread, a machine or a project is named by its id.
 *
 * There is no "not started" the plugin can decide: the SDK exports no error type that tells BB's
 * own refusal from an answer lost on the way, and a request still on its way can create the thread
 * after any read of BB. So a start BB has not shown counts as a run going, and holds its task,
 * until BB shows its thread (looked for each time a start is decided) or the owner clears it
 * (`bb discord-notifications clear-start`). Time passing shows nothing, so it frees nothing.
 */
import { z } from 'zod';
import type { BbPluginApi } from '@get-bb/plugin-sdk';
import type { Db } from '../db.ts';
import type { Sealer } from '../egress.ts';
import { bounded } from '../lifecycle.ts';
import { buildBrief, startTier, type BriefContext } from '../intake/brief.ts';
import { requestTitle } from '../intake/title.ts';
import { PERMISSION_MODES, PULL_REQUEST_LIMITS, RUN_PERMISSION_MODE, RUN_PULL_REQUEST, type PermissionMode, type PullRequestLimit } from '../intake/channels.ts';
import { channelFor, type Person } from '../intake/people.ts';
import { checkDispatch, defaultEffort, floorFor, isEffort, type Registry } from '../intake/registry.ts';
import { movedWhy, pickRun, seatEffortProblem, type RunTarget } from '../intake/fallback.ts';
import type { Catalog } from '../intake/seats.ts';
import type { JevAnswers } from '../intake/jev.ts';
import { hasRequest, parseMessage } from '../intake/parse.ts';
import { effortShown, FIRST_PROVIDERS } from '../intake/seat-rules.ts';
import type { Outcome } from '../intake/route.ts';
import { TASK_KEY, type TaskFacts } from '../intake/tasks.ts';
import type { ChannelKind } from '../discord/webhook.ts';
import { own } from '../own.ts';
import { allowed, placeOf, sentAt, tagRoles, type Asked, type GateView, type Refusal, type RoleMentions } from './gate.ts';
import { loginProblem, type Logins } from './logins.ts';
import { overrideRun } from './spawn.ts';
import { ENVIRONMENT_PROVIDER_ID, type ProjectEnvironments } from './workspace.ts';

export const PLUGIN_ID = 'discord-notifications';

/** Appended to the plugin's one migration list. Never edit a shipped statement. */
export const START_MIGRATIONS: string[] = [
  // One row per request a start was tried for, keyed by the Discord message whose words the run
  // gets. Written before the spawn call, in the same turn, under the message's claim.
  // `sent_at` is Discord's time for the request, from its id: the day's runs are counted by it. `task`
  // is the key BB Tasks gave for the task and `task_id` its id there: a task is compared by its id.
  `CREATE TABLE bot_starts (request_id TEXT PRIMARY KEY, channel TEXT NOT NULL, author_id TEXT NOT NULL, state TEXT NOT NULL,
    project_id TEXT NOT NULL, host_id TEXT NOT NULL, seat TEXT NOT NULL, work TEXT NOT NULL, provider TEXT NOT NULL,
    model TEXT NOT NULL, effort TEXT NOT NULL, permission_mode TEXT NOT NULL, pull_request TEXT NOT NULL, workspace TEXT NOT NULL, task TEXT,
    task_id TEXT, title TEXT NOT NULL, run_thread_id TEXT, detail TEXT, sent_at INTEGER NOT NULL, confirmed_at INTEGER)`,
  `CREATE UNIQUE INDEX bot_starts_run ON bot_starts(run_thread_id) WHERE run_thread_id IS NOT NULL`,
  // Start windows (`store.ts`): each stretch this plugin has seen starting runs on, intake not paused
  // and the bot with a usable token. A message records the window it arrived in, and starts a run only in that same window.
  // `discord_at` is Discord's own time, asked after the window opened; `opened_at` and `closed_at`
  // are this machine's and decide nothing.
  `CREATE TABLE bot_start_windows (seq INTEGER PRIMARY KEY AUTOINCREMENT, opened_at INTEGER NOT NULL, closed_at INTEGER, discord_at INTEGER)`,
  `ALTER TABLE bot_messages ADD COLUMN start_window INTEGER`,
];

/**
 * Appended after every other list in `db.ts`, since a statement's place is its migration id. Each run
 * this plugin started, and the channel record it came from (NM-3625). Written when BB names the run's
 * thread, in the same step as the start's confirmation, and kept after the start record is pruned:
 * it is how a sidebar marks the run's row. The second statement copies in the runs already confirmed.
 */
/**
 * Appended after every other list in `db.ts`. Why a start ran on another provider or model than its
 * seat's (FV-42, `StartPlan.moved`), one row per such start; a start with no row ran on its seat, as
 * did every start before it. A table of its own, so the statement can run again and change nothing.
 */
export const START_MOVED_MIGRATIONS: string[] = [
  `CREATE TABLE IF NOT EXISTS bot_start_moves (request_id TEXT PRIMARY KEY, moved TEXT NOT NULL)`,
];

export const RUN_CHANNEL_MIGRATIONS: string[] = [
  `CREATE TABLE bot_run_channels (thread_id TEXT PRIMARY KEY, channel TEXT NOT NULL)`,
  `INSERT OR IGNORE INTO bot_run_channels(thread_id, channel) SELECT run_thread_id, channel FROM bot_starts WHERE run_thread_id IS NOT NULL`,
];

export type StartState = 'sent' | 'confirmed' | 'unknown' | 'cleared';
/**
 * How long after a start window opened a request must have been sent, both by Discord's time: the
 * request's from its id, the window's from Discord's answer to a call made after it opened. It covers
 * the whole second Discord's `Date` header rounds its time down to, and what Discord's own machines may
 * differ by. This machine's clock is not in it. There is no wait beyond it (Peter, 2026-12-14).
 */
export const CLOCK_SLACK_MS = 2_000;
/**
 * What was queued for Discord, worst first: one failed row fails it, and it is sent only when every
 * row is sent or skipped. A skipped row is the form its channel did not show (`sendable`).
 */
const DELIVERY = ['failed', 'unknown', 'pending', 'sending', 'sent', 'skipped'] as const;
export type Delivery = typeof DELIVERY[number];
export const WORKSPACES = ['bb-worktree', 'project-command'] as const;
export type Workspace = typeof WORKSPACES[number];
/** BB's states for a thread with no work going. Any other state, one this plugin has never seen included, counts as working. */
export const AT_REST: ReadonlySet<string> = new Set(['idle', 'error']);

/**
 * BB's reasoning levels. A Claude Code or Codex seat's effort outside them is not started, as on
 * main. Any other provider's seat is judged by the rule its Seats save used, never by this list.
 */
const REASONING: readonly string[] = ['none', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra', 'ultracode'];
type Reasoning = SpawnArgs['reasoningLevel'];
type Tier = NonNullable<SpawnArgs['serviceTier']>;

/** Everything a start runs with, decided by the gate from trusted fields only. */
export interface StartPlan {
  /** The Discord message whose words the run gets. Its id is also the bot's Discord thread for it. */
  requestId: string;
  channel: string;
  authorId: string;
  projectId: string;
  hostId: string;
  seat: string;
  work: string;
  provider: string;
  model: string;
  /** The effort it is sent, or null for a seat at its model default: no effort is sent (`effortMode`). */
  effort: string | null;
  /** The tier the seat starts on, or null for one that names none (`startTier`). */
  serviceTier: string | null;
  /**
   * Why the start runs on another provider or model than the seat's own (FV-42, `fallback.ts`), in
   * the words the Started reply uses after "moved to <model> (<effort>)"; null when it runs on the
   * seat. `provider`, `model` and `effort` are then what runs; `seat` stays the seat routed to.
   */
  moved: string | null;
  permissionMode: PermissionMode;
  /** What the brief asks about pull requests. Only asked: nothing enforces it. */
  pullRequest: PullRequestLimit;
  /** BB's own new worktree, or the project's environment command (`workspace.ts`). */
  workspace: Workspace;
  /** The task's key as BB Tasks gave it, whatever the tag spelled, and its id there. */
  task: string | null;
  taskId: string | null;
  title: string;
  brief: string;
  /** The run a spawn command spawned this from (`spawn.ts`): BB's thread, the new thread's parent. Null for a start from the channel. */
  parentThreadId: string | null;
}

/**
 * `effort` is the effort as replies show it (`effortShown`): written for the started reply, never
 * sent, compared or read back as an effort.
 */
export interface StartRecord extends Omit<StartPlan, 'brief' | 'serviceTier' | 'effort' | 'parentThreadId'> {
  effort: string;
  state: StartState;
  runThreadId: string | null;
  detail: string | null;
  /** Discord's time for the request. */
  sentAt: number;
  confirmedAt: number | null;
}

/** The settings a start reads, every time. */
export interface StartSettings {
  /** Starting runs from Discord. Off by default, separate from the pause switch. */
  on: boolean;
  /** Each project's environment command, or an Error when the setting cannot be read. */
  environments: ProjectEnvironments | Error;
  /** A finished run's final reply is posted in its Discord thread (FV-40, `run-replies.ts`). On by default. */
  replies: boolean;
  /** Spawning a child run from a run's Discord thread (FV-44, `spawn.ts`). Off by default; it needs `on` too. */
  spawns: boolean;
  /**
   * Collaborators start runs from their own messages (FV-14, NM-3455). Off by default; it needs `on`
   * too. A collaborator is anyone with a People record who is not the owner.
   */
  collaborators: boolean;
}

/**
 * Whether a route made now would launch what the route decided earlier launches: the same work, on
 * the same seats with the same models and efforts, in the same project, for the same task, on the
 * same machine. Why a route was chosen is not part of it.
 */
function sameLaunch(now: Outcome | null, was: Extract<Outcome, { kind: 'route' }>): boolean {
  if (now?.kind !== 'route') return false;
  const launch = (o: Extract<Outcome, { kind: 'route' }>) => JSON.stringify([o.work, o.seats, o.projectId, o.task, o.machine, o.dry, o.needsDecision]);
  return launch(now) === launch(was);
}

/** What the sender's message asks to start. */
export interface StartAsk {
  /** The sender's own channel message: the request, and the message that asks for the start. */
  message: Asked;
  /** The channel record the request was classified under, and when that record was last saved. */
  channel: string;
  channelUpdatedAt: number;
  /**
   * What the classification was made of, to route it again when the start is decided (`routeNow`).
   * `text` is the message's stored text, and the one text there is: the grammar is read from it, and
   * it goes to the sender's own run as it is, quoted in the brief as data.
   */
  classified: { text: string; jev: JevAnswers | null; jevError: string | null; images: number; taskProject: string | null; addressed?: boolean };
  /** The work-type roles the message mentioned (`Envelope.roles`): each is a tag only while it counts now. */
  roles?: RoleMentions;
  route: Extract<Outcome, { kind: 'route' }>;
  /** The request carried a `project:` tag: the project is the owner's choice, and nothing changes it. */
  projectTagged: boolean;
  /**
   * A spawn command (`spawn.ts`): the Discord thread it was typed in, the request that thread is
   * bound to, and the run that request started, with its project. `classified.text` is the command's
   * request, after its first word, and `route` was made without its `model:`.
   */
  spawn?: SpawnFrom;
  /**
   * A pick (NM-3886): the sender's number under the bot's question about `message`, typed in the
   * thread under it. `message` is still the request: the start record, the thread, the card and the
   * archive are keyed by it, as for any start. `holder` is the number's own message: it asks for the
   * start now and holds the claim. `classified.text` is the request with the picked work as its tag.
   */
  pick?: { holder: Asked };
  /**
   * A Retry press (NM-3888, `Envelope.retry`): the Discord thread of the run it retries, the request
   * that thread is bound to, and that run. `message` is the press, in that thread, under the run's
   * starter. `classified.text` is the run's request, with the work it ran as for its tag when it had
   * none. The new run is no child of the old one.
   */
  retry?: RetryOf;
  /**
   * What was said before a request sent as a Discord reply or in a thread (NM-3934), from the copies
   * the plugin stored when each message arrived. It goes in the brief as context, never as the request.
   */
  context?: BriefContext;
}

/** `next`: a suggested next action pressed on the run's card (NM-3896), not Retry: its text is the action's, not the run's request. */
export interface RetryOf { thread: string; origin: string; runId: string; next?: boolean }

export interface SpawnFrom { thread: string; origin: string; runId: string; projectId: string }

/** What the gate needs that only an outside call can tell, read just before it runs. */
export interface StartFacts {
  /** BB's machines: id, state and permission ceiling. The name BB has for one is not read: no reply could carry it. */
  hosts: { id: string; status: string; maxPermissionMode: string }[] | null;
  /**
   * The tagged task's facts, with which of its attached threads BB shows working now; null for no such
   * task, 'unreadable' when BB Tasks or BB did not answer, undefined when the request tags none.
   */
  task: (TaskFacts & { working: string[] }) | null | 'unreadable' | undefined;
  /**
   * BB's projects, read now and never from a list kept earlier: what a `project:` name is resolved
   * against when the request is routed again. Null when BB could not be read.
   */
  projects: { id: string; name: string }[] | null;
  /** The providers signed in on the sender's machine, read now; `logins` is null when BB could not say. */
  logins: { hostId: string; logins: Logins | null } | null;
  /**
   * BB's providers with their models, read now (`catalogFrom`): whether the seat's provider is on and
   * lists its model, and what a fallback or the last resort can run on (FV-42). Null when BB's
   * provider list could not be read.
   */
  catalog: Catalog | null;
  /**
   * The providers BB reports at a usage limit on the sender's machine (`system.usageLimits`). A read
   * that failed, or a provider BB says nothing about, is no limit.
   */
  overLimit: readonly string[];
  /** The threads this plugin started that BB shows working now, or null when BB could not be read to the end. */
  working: readonly Working[] | null;
  /**
   * For a spawn, the run it spawns from as BB has it now (`Steering.runState`): still going, finished
   * (stopped, failed, gone, or at rest with nothing waiting), or null when BB could not be read.
   * For a retry, the run it retries, read the same way. Undefined for a start from the channel.
   */
  parent?: 'going' | 'finished' | null;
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
  starts: StartStore;
  /** The start window open now with Discord's time for it, and the one a message arrived in (`store.ts`). */
  window: { current(): { seq: number; discordAt: number | null } | null; of(messageId: string): number | null };
  /** The bot is running now: its service is, with a usable token, and Discord has not turned it away. */
  running: boolean;
  /**
   * The request routed again, now, under the registry, the channel and People records, the owner,
   * the learned rules and the threshold as they are (`routeNow`). Null when it could not be routed.
   */
  routeNow: Outcome | null;
  /**
   * The message's stored text is the text its sender typed: the seal changed nothing in it when it
   * was stored (`BotStore.unchanged`). False for a row with no record of it.
   */
  unchanged: boolean;
  /** What Discord says the request's channel is, or null while it has not said (`kinds.ts`). */
  kind: ChannelKind | 'rate-limited' | null;
}

export type Verdict =
  | { kind: 'start'; plan: StartPlan }
  /** The gate's own settings check refused it: settled with no reply, exactly as a reply would be. */
  | { kind: 'revoked'; state: Refusal; why: string }
  /** Not started, and the sender is told why. `cap` names the cap when a cap is what stopped it. */
  | { kind: 'refused'; why: string; cap?: string };

const DAY = 24 * 60 * 60 * 1000;
export const startOfDay = (now: number) => { const d = new Date(now); d.setHours(0, 0, 0, 0); return d.getTime(); };
/**
 * The one day a moment falls in, in the machine's time zone: from its midnight up to, and not
 * including, the next. Every count "a day" is made over one of these, never from a midnight onward:
 * a start of a later day is not a start of this one.
 */
export interface Day { from: number; to: number }
export const dayOf = (moment: number): Day => {
  const next = new Date(startOfDay(moment));
  // By the calendar, so a day a clock change makes 23 or 25 hours long is still one day.
  next.setDate(next.getDate() + 1);
  return { from: startOfDay(moment), to: next.getTime() };
};
const lowerMode = (a: string, b: string): PermissionMode => {
  const rank = (m: string) => { const i = (PERMISSION_MODES as readonly string[]).indexOf(m); return i < 0 ? 0 : i; };
  return PERMISSION_MODES[Math.min(rank(a), rank(b))]!;
};
/**
 * An id BB issued, as a reply may show it: in code, and only in the shape of an id. Anything else is
 * not repeated.
 */
export const shownId = (id: string) => (/^[A-Za-z0-9_-]{1,64}$/.test(id) ? `\`${id}\`` : 'one whose id is not in the usual form');
/** A channel as a reply names it: the same letters, digits and dashes its threads are named with. */
const shownChannel = (name: string) => `#${name.replace(/[^A-Za-z0-9-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 30) || 'channel'}`;

/**
 * Whether this request may start now, and with what. Synchronous and read from current state only,
 * so the caller can make the spawn call in the same turn. Every refusal names its reason in words
 * the owner can act on.
 */
export function startGate(ask: StartAsk, facts: StartFacts, v: StartView): Verdict {
  const no = (why: string, cap?: string): Verdict => ({ kind: 'refused', why, ...(cap ? { cap } : {}) });
  // The same settings check every reply gets: pause, channel, list, a moved channel.
  const revoked = allowed(ask.message, v.gate);
  if (revoked) return { kind: 'revoked', ...revoked };
  // A pick is two messages, and both are checked: the request, and the number that asks for its start.
  const pick = ask.pick;
  const unheld = pick ? allowed(pick.holder, v.gate) : null;
  if (unheld) return { kind: 'revoked', ...unheld };
  // The bot is running. A request that waited while its token was removed or Discord turned it away
  // starts nothing: the bot could not even say what it started.
  if (!v.running) return no('the bot was turned off or lost its token while this waited');
  // Starting is on, and has been without a break since the request arrived: it arrived in the window
  // that is open now. Read from what was recorded when it arrived, so a switch turned off and on
  // again, a pause or a reload in between ends it however short it was.
  const window = v.window.current();
  if (!v.settings.on || !window) return no('starting runs from Discord was turned off while this waited');
  // A spawn needs its own switch on as well. Turning it on or off ends the window (`openWindow`), so a
  // command sent while it was off is in no open window.
  const from = ask.spawn;
  if (from && !v.settings.spawns) return no('spawning runs from Discord was turned off while this waited');
  // A pick's request and its number both arrived in the window open now: a question asked before
  // starting last came on is not answered into a run.
  if (v.window.of(ask.message.id) !== window.seq || (pick && v.window.of(pick.holder.id) !== window.seq)) {
    return no(pick ? 'starting runs was off, paused or restarted since you asked; send it again in the channel' : 'starting runs was off, paused or restarted since this arrived; send it again');
  }
  // A message Discord delivered late may have been sent before the window opened, and arrive in it.
  // Both times are Discord's: the message's from its id, the window's from Discord's answer to a call
  // made after it opened. Unless the message is clearly the later, it is not started.
  if (window.discordAt === null) return no('I could not confirm when this was sent; send it again');
  const sent = sentAt(ask.message.id);
  if (sent < window.discordAt + CLOCK_SLACK_MS) {
    return no('it was sent before starting runs came on; send it again');
  }
  // The owner's message, or a collaborator's while collaborators may start runs. Turning that on or
  // off ends the window (`openWindow`), so a collaborator's message sent while it was off is in no
  // open window. Everything below is read from the sender's own People record, the owner's included.
  if (!v.owner) return no('only the owner\'s messages start runs');
  const collaborator = ask.message.authorId !== v.owner;
  if (collaborator && !v.settings.collaborators) return no('only the owner\'s messages start runs');
  // The seal changed the message, so what is stored and read is not what the owner typed, and what
  // it took out could be what would have stopped this start. Nothing of such a message starts a run.
  if (!v.unchanged) return no(REDACTED);
  // A pick is the request's own sender's, typed in the thread under that request: the thread the
  // bot opened on it, still bound to it and to its sender. Nobody else's number, and no number
  // anywhere else, stands for the request.
  if (pick) {
    const thread = placeOf(pick.holder.channelId, v.gate).bound;
    if (pick.holder.authorId !== ask.message.authorId || !thread || thread.discordThreadId !== ask.message.id || thread.originMessageId !== ask.message.id || thread.authorId !== ask.message.authorId) {
      return no('this thread no longer follows the request the number answers; send it again in the channel');
    }
  }
  // The channel found the way the settings check above found it, and still the record it was classified under.
  const place = placeOf(ask.message.channelId, v.gate);
  const channel = place.channel;
  // The record itself, as last saved: the classifier read it, and routing took the project, the keywords
  // and the ceilings from it. A record saved since is another record, whatever was changed in it.
  if (!channel || channel.id !== ask.channel || channel.updatedAt !== ask.channelUpdatedAt) return no('this channel\'s settings changed while this waited; send it again');
  // Everything else routing read: the route this request gets now is the one it was given. A
  // `project:` name is resolved against BB's projects as just read, and a tagged task's project is
  // the one BB Tasks just gave, so a name or a task that moved while this waited routes elsewhere.
  if (!facts.projects) return no('BB\'s project list could not be read');
  if (!sameLaunch(v.routeNow, ask.route)) return no('the routing setup changed while this waited; send it again');
  // A new message in a channel, by Discord's word for the id: never a message in a thread. A spawn is
  // the one message in a thread that starts a run: in the thread of a run of the sender's that is still
  // going, bound to the same request, whose start is the same confirmed run.
  if (from) {
    if (place.bound?.discordThreadId !== from.thread || place.bound.originMessageId !== from.origin || place.bound.authorId !== ask.message.authorId) return no('this thread no longer follows the run the spawn was typed under');
    const parent = v.starts.get(from.origin);
    if (parent?.state !== 'confirmed' || parent.runThreadId !== from.runId) return no('this thread\'s run is not a run BB confirmed');
    if (facts.parent === undefined || facts.parent === null) return no('BB could not be read, so it cannot be told whether this thread\'s run is still going');
    if (facts.parent === 'finished') return no('this run has finished; post a new message in the channel to start another');
  } else if (ask.retry) {
    // A retry is the other start made in a thread: in the thread of a run of the same sender's that
    // has ended, bound to the same request, whose start is the same confirmed run.
    const again = ask.retry;
    if (place.bound?.discordThreadId !== again.thread || place.bound.originMessageId !== again.origin || place.bound.authorId !== ask.message.authorId) return no('this thread no longer follows the run to retry');
    const before = v.starts.get(again.origin);
    if (before?.state !== 'confirmed' || before.runThreadId !== again.runId) return no('this thread\'s run is not a run BB confirmed');
    if (facts.parent === undefined || facts.parent === null) return no('BB could not be read, so it cannot be told whether this run has ended');
    if (facts.parent === 'going') return no(again.next ? 'this run is going again; reply in its thread instead' : 'this run is going again, so there is nothing to retry');
  } else if (place.bound) return no('a reply in a thread starts nothing');
  if (v.kind === 'rate-limited') return no('Discord rate limited the channel check; send it again');
  if (v.kind === null) return no('Discord has not said what kind of channel this is; send it again');
  if (v.kind !== 'channel') return no('this Discord channel is a thread or holds no threads; a run starts only from a message in a text channel');
  const here = shownChannel(channel.name);
  const o = ask.route;
  // Every channel may start every work type in the registry: channels separate concerns, not work.
  if (o.seats.length !== 1) return no(`${o.work} needs ${o.seats.length} seats working together; start paired work in BB`);

  // The sender's own machine, from their People record. Never another one.
  const person = v.person(ask.message.authorId);
  if (!person) return no('you have no People record, so there is no machine to run on');
  if (!person.hostId) return no('your People record names no machine');
  if (!facts.hosts) return no('BB\'s machine list could not be read');
  const host = facts.hosts.find(h => h.id === person.hostId);
  if (!host) return no(`the machine in your People record, ${shownId(person.hostId)}, is not a BB machine`);
  if (host.status !== 'connected') return no(`your machine ${shownId(host.id)} is offline`);
  // A read of the runs going that had already taken too long is given up, and is said to be slow, not unreadable.
  if (!facts.working) return no(facts.stale ? SLOW : 'BB\'s thread list could not be read, so the runs going could not be checked');

  // The project: the channel's, or one a tag picked among the channel's; and the task's, when the request tags one.
  const allowedProjects = [channel.projectId, ...channel.otherProjectIds].filter(Boolean);
  // A spawn runs in its parent's project, unless a `project:` tag names one.
  let projectId = from && !ask.projectTagged ? from.projectId : o.projectId;
  if (!allowedProjects.includes(projectId)) return no(`${here} no longer uses project ${shownId(projectId)}`);
  // The task is the one the `task:` tag names, and nothing else: no key is read out of the request's
  // words. It is the task BB Tasks resolved the tag to, known by its id there and named by BB Tasks'
  // own key for it, so two spellings of one task are one task.
  let task: string | null = null;
  let taskId: string | null = null;
  if (o.task) {
    const t = facts.task;
    // Until BB Tasks has given the task, it is named by its tag: the key in the message is the message's.
    if (t === undefined || t === 'unreadable') return no(UNCHECKED_TASK);
    if (t === null) return no('the task: tag names no task in BB Tasks');
    if (!TASK_KEY.test(t.key)) return no(UNCHECKED_TASK);
    if (!t.bbProjectId || !allowedProjects.includes(t.bbProjectId)) return no(`${t.key} is in a project ${here} does not use`);
    // Held by a thread attached to it that BB shows working now, or by one of this plugin's own runs.
    if (t.working.length) return no(`${t.key} is held by BB thread ${shownId(t.working[0]!)}, which BB shows working`);
    const held = v.starts.holder(t.taskId, facts.working);
    if (held?.threadId) return no(`${t.key} is held by a run this bot started, BB thread ${shownId(held.threadId)}, which BB shows working`);
    if (held) return no(`${t.key} is held by a start BB has not confirmed, request ${shownId(held.requestId)}; it holds the task until BB shows its thread or you clear it`);
    if (t.bbProjectId !== projectId) {
      // A `project:` tag is the owner's choice. A task in another project contradicts it; nothing picks between them.
      if (ask.projectTagged) return no(`${t.key} is in project ${shownId(t.bbProjectId)}, and the project: tag names ${shownId(projectId)}; drop one of the two`);
      projectId = t.bbProjectId;
    }
    task = t.key;
    taskId = t.taskId;
  }
  if (!facts.projects.some(p => p.id === projectId)) return no(`project ${shownId(projectId)} is not a BB project now`);
  if (!person.projectIds.includes(projectId)) return no(`your People record does not include project ${shownId(projectId)}`);
  // Where it works: BB's own worktree, or the project's command. A setting that cannot be read starts nothing.
  if (v.settings.environments instanceof Error) return no('the projects\' environment setting could not be read');
  const environment = own(v.settings.environments, projectId) ?? null;
  if (environment?.needsTask && !task) return no(`each worktree in project ${shownId(projectId)} is named after its task, and this request tags none; add a task tag, such as task:ABC-12`);

  // The registry, read now: the seat, its model and an effort the registry still lists.
  const reg = v.registry();
  if (reg instanceof Error) return no('the routing registry could not be read');
  // The grammar, read again from the same text under the registry and the channel's keywords as they
  // are now: a hashtag that became a work tag while this waited is a tag before the end.
  // A work-type role is its tag only while it counts now (`tagRoles`).
  const read = parseMessage(ask.classified.text, { workKeys: Object.keys(reg.work), keywords: channel.keywords, roles: tagRoles(ask.roles, v.gate) });
  if (read.spec.dry) return no('#dry was given');
  if (!hasRequest(read.text)) return no('it has no word of your own');
  if (read.misplaced.length) return no('it has a tag before its end; tags go at the end');
  // No work tag is needed (NM-3854): a message that mentions the bot goes where routing sent it, and so
  // does any request in a channel that reads every message (Peter, 2026-12-14). Elsewhere one that does
  // not mention the bot is addressed only by naming its work in a tag. A spawn command is addressed by
  // its first word (NM-3856).
  if (read.spec.work === undefined && !ask.message.mentioned && !from && channel.trigger !== 'every') return no('it neither mentions the bot nor names its work in a tag');
  const route = o.seats[0]!;
  const seat = own(reg.seats, route.seat);
  if (!seat || seat.provider !== route.provider || seat.model !== route.model) return no(`the registry changed ${route.seat}`);
  // An effort the registry orders. On a provider other than Claude Code and Codex, also the one the
  // registry names for this seat and work: a model's own name the order leaves out, which the Seats
  // save took from BB's names for the model (NM-3681). `checkDispatch` applies the floor to ranked names only.
  // With no floor, the effort the registry gives the seat for this work stands, ordered or not: any BB lists (FV-42).
  const ordered = route.effort !== null && (isEffort(reg, route.effort) || (floorFor(reg, o.work) === null && route.effort === defaultEffort(reg, route.seat, o.work)));
  if (!ordered && (FIRST_PROVIDERS.has(seat.provider) || route.effort !== defaultEffort(reg, route.seat, o.work))) {
    return no(`effort ${effortShown(route.effort)} is no longer in the registry`);
  }
  const dispatch = checkDispatch(reg, route.seat, o.work, route.model, route.effort);
  if (dispatch.length) return no(dispatch.join('; '));
  if (FIRST_PROVIDERS.has(seat.provider) && (route.effort === null || !REASONING.includes(route.effort))) return no(`effort ${effortShown(route.effort)} is not a BB reasoning level`);
  const seen = channelFor(channel, person);
  if (!seen.ceiling.seats.includes(route.seat)) return no(`the ceiling no longer allows ${route.seat}`);
  if (facts.logins?.hostId !== host.id) return no('your People record named another machine while this waited');
  const at = { provider: route.provider, seat: route.seat, work: o.work };
  if (!facts.logins.logins) return no(`${loginProblem(null, at)} Your machine is ${shownId(host.id)}`);
  if (!facts.catalog) return no('BB\'s models could not be read; send it again');
  // Where it runs (FV-42): the seat while its provider is on, lists its model, is signed in on that
  // machine and is not at a usage limit; else each of its fallbacks; else the first model BB lists in
  // a fixed provider order. A typed model: is the owner's choice, so nothing else is tried for it.
  // A typed effort is the owner's too: every model tried runs at it or is passed over.
  // An effort the registry gave the seat that its own model does not take is the registry's mistake:
  // refused, nothing else tried.
  const rules = { order: reg.effortOrder, floor: floorFor(reg, o.work) };
  const typedEffort = read.spec.effort !== undefined;
  const available = { catalog: facts.catalog, logins: facts.logins.logins, overLimit: new Set(facts.overLimit) };
  // A spawn's `model:` is a model BB lists, run on the seat's work in place of the seat's own: the
  // seat's own model and effort are not what runs, so they are not checked (`spawn.ts`).
  const override = from ? read.spec.model ?? null : null;
  let run: RunTarget;
  let moved: string | null = null;
  if (override !== null) {
    const chosen = overrideRun(override, seat.provider, { routed: route.effort, typed: typedEffort }, available, rules);
    if (!chosen.ok) return no(chosen.why);
    run = chosen.run;
  } else {
    const typedModel = read.spec.model !== undefined;
    const misset = typedEffort ? null : seatEffortProblem(facts.catalog, { provider: route.provider, model: route.model, effort: route.effort }, rules);
    if (misset) return no(route.effort !== null && isEffort(reg, route.effort) ? `the ${route.seat} seat cannot run: ${misset}` : `effort ${effortShown(route.effort)} is no longer in the registry`);
    const pick = pickRun(seat, route.effort, available, rules, { seatOnly: typedModel, typedEffort });
    if (!pick.ok) {
      const first = pick.skipped[0];
      const signedOut = !first || first.why.endsWith('is not signed in on your machine');
      const reason = signedOut ? loginProblem(facts.logins.logins, at) ?? `${route.seat} cannot run.` : `the ${route.seat} seat cannot run: ${first.why}.`;
      const rest = typedModel ? 'model: names a model, so nothing else is tried.'
        : typedEffort ? `No fallback and no other model BB lists could run it at effort ${effortShown(route.effort)}, the effort you typed.`
          : 'No fallback and no other provider BB lists could run it.';
      return no(`${reason} ${rest} Your machine is ${shownId(host.id)}`);
    }
    run = pick.run;
    moved = movedWhy(pick);
  }
  if (FIRST_PROVIDERS.has(run.provider) && (run.effort === null || !REASONING.includes(run.effort))) return no(`effort ${effortShown(run.effort)} is not a BB reasoning level`);

  // Every fact above was read twice, and the gate decided on the second reading. If the two differ,
  // or the second took too long, what it showed may already be untrue. The caller measures the
  // second reading's age once more, as the last thing before the spawn call.
  if (facts.changed) return no('BB changed while I was reading it; send it again');
  if (facts.stale) return no(SLOW);

  // There is no daily cap (Peter, 2026-12-13) and no limit on runs at once (Peter, 2026-12-14).
  // Every run is auto unless the machine allows less, and may open a ready pull request.
  const permissionMode = lowerMode(RUN_PERMISSION_MODE, host.maxPermissionMode);
  return {
    kind: 'start',
    plan: {
      requestId: ask.message.id, channel: channel.id, authorId: ask.message.authorId,
      projectId, hostId: host.id, seat: route.seat, work: o.work, provider: run.provider, model: run.model, effort: run.effort,
      serviceTier: run.serviceTier, moved,
      permissionMode, pullRequest: RUN_PULL_REQUEST,
      workspace: environment ? 'project-command' : 'bb-worktree', task, taskId,
      title: requestTitle({ text: ask.classified.text, channel: channel.name, task }),
      brief: buildBrief({
        channel: seen, seat: { seat: route.seat, shape: route.shape, provider: run.provider, model: run.model, effort: run.effort }, work: o.work, why: moved ? [...o.why, `moved to ${run.model} (${effortShown(run.effort)}) ${moved}`] : o.why, task, needsDecision: o.needsDecision, author: ask.message.authorId,
        collaborator, request: ask.classified.text, startedFromDiscord: true, whole: true, permissionMode,
        ...(collaborator ? { requester: { name: person.name, discordUserId: person.discordUserId, githubLogin: person.githubLogin } } : {}),
        ...(ask.classified.images > 0 ? { images: ask.classified.images } : {}),
        ...(ask.retry?.next ? { followsRun: ask.retry.runId } : {}),
        ...(ask.context ? { context: ask.context } : {}),
      }),
      parentThreadId: from?.runId ?? null,
    },
  };
}

/**
 * Said for a message the seal changed when it was stored, by the gate and by the reply that shows
 * its route. Fixed words: what the seal took out is not said, and neither is where it stood.
 */
export const REDACTED = 'I removed a secret or private link from this message, so it cannot start a run. Send it again without it.';
const UNCHECKED_TASK = 'the task named by the task: tag could not be checked in BB Tasks and BB';

/** Said when a reading of BB took too long to decide a start on. */
export const SLOW = 'BB answered too slowly; send it again';

/**
 * The spawn call's arguments, built at the moment of the call. The brief is the one text input. It
 * goes to the sender's own BB thread with the sender's words as they typed them: a run starts only
 * from a message the seal changed nothing in, so the stored text is the typed one. The title is made of trusted fields. The model, effort,
 * permission mode and service tier are marked explicit, so BB keeps them instead of a default; a
 * seat that gets no tier (`startTier`) is sent none, and none is marked.
 */
export type SpawnArgs = Parameters<BbPluginApi['sdk']['threads']['spawn']>[0];
export function spawnRequest(plan: StartPlan): SpawnArgs {
  const effort = plan.effort;
  return {
    projectId: plan.projectId,
    title: plan.title,
    input: [{ type: 'text' as const, text: plan.brief, mentions: [] }],
    environment: plan.workspace === 'project-command'
      ? { type: 'provider' as const, environmentProviderId: ENVIRONMENT_PROVIDER_ID, inputs: { task: plan.task, request: plan.requestId }, machine: { type: 'existing' as const, hostId: plan.hostId } }
      : { type: 'host' as const, hostId: plan.hostId, workspace: { type: 'managed-worktree' as const, baseBranch: { kind: 'default' as const } } },
    // Another provider's own effort and tier names are BB's to judge: the SDK's types list only the first providers' names.
    // A seat at its model default is sent no reasoning level, so BB uses the model's default (`effortMode`).
    providerId: plan.provider, model: plan.model, ...(effort !== null ? { reasoningLevel: effort as Reasoning } : {}), ...(plan.serviceTier ? { serviceTier: plan.serviceTier as Tier } : {}), permissionMode: plan.permissionMode,
    executionInputSources: {
      providerId: 'explicit', model: 'explicit', ...(effort !== null ? { reasoningLevel: 'explicit' } : {}), ...(plan.serviceTier ? { serviceTier: 'explicit' } : {}), permissionMode: 'explicit',
    } as const,
    visibility: 'visible' as const,
    // Seeding metadata attributes the thread to this plugin. It is how `findRun` finds it again, and
    // how a working thread is placed in its channel and on its task without this plugin's own record.
    pluginMetadata: { discordRequest: plan.requestId, channel: plan.channel, ...(plan.taskId ? { taskId: plan.taskId } : {}) },
    // A spawn's thread is a child of the run it was spawned from, in BB's own thread tree.
    ...(plan.parentThreadId ? { parentThreadId: plan.parentThreadId } : {}),
  };
}

const recordRow = z.object({
  request_id: z.string(), channel: z.string(), author_id: z.string(),
  state: z.enum(['sent', 'confirmed', 'unknown', 'cleared']), project_id: z.string(), host_id: z.string(),
  seat: z.string(), work: z.string(), provider: z.string(), model: z.string(), effort: z.string(), permission_mode: z.enum(PERMISSION_MODES),
  pull_request: z.enum(PULL_REQUEST_LIMITS), workspace: z.enum(WORKSPACES), task: z.string().nullable(), task_id: z.string().nullable(), title: z.string(), run_thread_id: z.string().nullable(),
  detail: z.string().nullable(), sent_at: z.number(), confirmed_at: z.number().nullable(), moved: z.string().nullable(),
});
const toRecord = (row: unknown): StartRecord => {
  const r = recordRow.parse(row);
  return {
    requestId: r.request_id, channel: r.channel, authorId: r.author_id, state: r.state, projectId: r.project_id, hostId: r.host_id,
    seat: r.seat, work: r.work, provider: r.provider, model: r.model, effort: r.effort, permissionMode: r.permission_mode, pullRequest: r.pull_request,
    workspace: r.workspace, task: r.task, taskId: r.task_id, title: r.title, runThreadId: r.run_thread_id, detail: r.detail, sentAt: r.sent_at, confirmedAt: r.confirmed_at,
    moved: r.moved,
  };
};

/** A start BB has not shown: it may still appear, so it counts as a run going and holds its task. */
const UNSHOWN = `state IN ('sent','unknown')`;
/** Each start with why it moved, if it did. */
const RECORDS = 'SELECT bot_starts.*, bot_start_moves.moved FROM bot_starts LEFT JOIN bot_start_moves USING(request_id)';

export function createStartStore(db: Db, seal: Sealer) {
  const one = (sql: string, ...args: unknown[]) => { const row = db.prepare(sql).get(...args); return row ? toRecord(row) : null; };
  const count = (sql: string, ...args: unknown[]) => (db.prepare(sql).get(...args) as { n: number }).n;
  return {
    /**
     * Records that a start is about to be made, in one transaction, but only while `claim` still
     * holds the message being handled: a pass that lost the message (a reload took it over) starts
     * nothing. `exists` means a start was already tried for this request. `holder` is the message
     * being handled: the request itself, or for a pick (`StartAsk.pick`) the number that answers the
     * question about it. The record is keyed by the request either way, so two numbers make one start.
     */
    reserve(plan: StartPlan, claim: string, holder: string = plan.requestId): 'reserved' | 'exists' | 'lost' {
      return db.transaction((): 'reserved' | 'exists' | 'lost' => {
        const held = db.prepare("SELECT 1 FROM bot_messages WHERE id=? AND state='handling' AND claim=?").get(holder, claim);
        if (!held) return 'lost';
        const added = db.prepare(`INSERT INTO bot_starts(request_id,channel,author_id,state,project_id,host_id,seat,work,provider,model,effort,
            permission_mode,pull_request,workspace,task,task_id,title,sent_at) VALUES(?,?,?,'sent',?,?,?,?,?,?,?,?,?,?,?,?,?,?)
          ON CONFLICT(request_id) DO NOTHING`).run(plan.requestId, plan.channel, plan.authorId, plan.projectId, plan.hostId, plan.seat, plan.work,
          plan.provider, plan.model, effortShown(plan.effort), plan.permissionMode, plan.pullRequest, plan.workspace, plan.task, plan.taskId, plan.title, sentAt(plan.requestId)).changes === 1;
        if (!added) return 'exists';
        db.prepare('DELETE FROM bot_start_moves WHERE request_id=?').run(plan.requestId);
        if (plan.moved !== null) db.prepare('INSERT INTO bot_start_moves(request_id, moved) VALUES(?,?)').run(plan.requestId, plan.moved);
        return 'reserved';
      })();
    },
    /**
     * Takes back a reservation whose spawn call was never made: the reading it was decided on had
     * grown too old by the time of the call. Only a start still `sent` can be taken back, and only
     * by the pass that made it, before it calls BB.
     */
    unreserve(requestId: string) {
      db.transaction(() => {
        if (db.prepare("DELETE FROM bot_starts WHERE request_id=? AND state='sent' AND run_thread_id IS NULL").run(requestId).changes === 1) {
          db.prepare('DELETE FROM bot_start_moves WHERE request_id=?').run(requestId);
        }
      })();
    },
    get(requestId: string): StartRecord | null { return one(`${RECORDS} WHERE request_id=?`, requestId); },
    /**
     * BB named the thread. True when this changed the record: only a start BB had not shown is confirmed,
     * once. The run's channel is kept with it, past the start record's pruning.
     */
    confirm(requestId: string, threadId: string, now: number): boolean {
      return db.transaction(() => {
        const confirmed = db.prepare(`UPDATE bot_starts SET state='confirmed', run_thread_id=?, confirmed_at=?, detail=NULL WHERE request_id=? AND ${UNSHOWN}`)
          .run(threadId, now, requestId).changes === 1;
        if (confirmed) {
          db.prepare('UPDATE bot_run_archives SET run_id=? WHERE discord_id=?').run(threadId, requestId);
          db.prepare('INSERT OR IGNORE INTO bot_run_channels(thread_id, channel) SELECT run_thread_id, channel FROM bot_starts WHERE request_id=?').run(requestId);
        }
        return confirmed;
      })();
    },
    /** No answer, and reading BB did not show the thread. It still counts, and it is never started again. */
    unknown(requestId: string, detail: string) {
      db.prepare(`UPDATE bot_starts SET state='unknown', detail=? WHERE request_id=? AND ${UNSHOWN}`).run(seal.text(detail).slice(0, 300), requestId);
    },
    /**
     * The owner says a start BB never showed no longer counts. It leaves the runs going and the task
     * it held; it still counts toward the day. True when it was cleared: only a start BB has not
     * shown, whose message is no longer being handled, can be. Nor is any message in the thread under
     * the request: a number that picked its work (`StartAsk.pick`) is handled there, and made the start.
     */
    clear(requestId: string): boolean {
      return db.prepare(`UPDATE bot_starts SET state='cleared', detail='cleared by the owner' WHERE request_id=? AND ${UNSHOWN}
        AND NOT EXISTS (SELECT 1 FROM bot_messages m WHERE (m.id=bot_starts.request_id OR m.discord_channel_id=bot_starts.request_id) AND m.state IN ('queued','handling'))`).run(requestId).changes === 1;
    },
    /** Starts BB has not shown, oldest first: each is looked for in BB before the next start is decided. */
    unshown(): StartRecord[] {
      return db.prepare(`${RECORDS} WHERE ${UNSHOWN} ORDER BY sent_at`).all().map(toRecord);
    },
    /**
     * The run of this plugin that holds the task with this BB Tasks id now: a start BB has not shown,
     * or a thread among BB's working ones that this plugin started for it, whatever became of that
     * start's record.
     */
    holder(taskId: string, working: readonly Working[]): { requestId: string; threadId: string | null } | null {
      const unshown = one(`${RECORDS} WHERE task_id=? AND ${UNSHOWN} ORDER BY sent_at LIMIT 1`, taskId);
      if (unshown) return { requestId: unshown.requestId, threadId: null };
      const thread = working.find(w => w.taskId === taskId);
      return thread ? { requestId: thread.request ?? '', threadId: thread.threadId } : null;
    },
    /**
     * What became of outbox events in Discord, over every row of every one of them: the worst state
     * among them. Null when none has a row.
     */
    delivery(events: readonly string[]): { delivery: Delivery | null; error: string | null } {
      const rows = events.flatMap(event => {
        const prefix = `${event}#`;
        return db.prepare('SELECT status, error FROM notices WHERE substr(id,1,?)=?').all(prefix.length, prefix) as { status: string; error: string | null }[];
      });
      const worst = DELIVERY.find(s => rows.some(x => x.status === s)) ?? null;
      return { delivery: worst, error: rows.find(x => x.status === worst)?.error ?? null };
    },
    /** The latest starts, newest first: what the end-to-end script follows. */
    recent(limit: number): StartRecord[] { return db.prepare(`${RECORDS} ORDER BY sent_at DESC, request_id DESC LIMIT ?`).all(limit).map(toRecord); },
    /** Starts by state within `day`, for status. */
    counts(day: Day) {
      const rows = db.prepare('SELECT state, count(*) AS n FROM bot_starts WHERE sent_at>=? AND sent_at<? GROUP BY state').all(day.from, day.to) as { state: string; n: number }[];
      return Object.fromEntries(rows.map(r => [r.state, r.n])) as Partial<Record<StartState, number>>;
    },
    /**
     * Starts whose request is more than a month older than `latest`, Discord's time for the request
     * being settled now, go. One BB has not shown stays: it keeps its place until BB shows it or the
     * owner clears it.
     */
    prune(latest: number) {
      db.transaction(() => {
        db.prepare(`DELETE FROM bot_starts WHERE sent_at<? AND NOT ${UNSHOWN}`).run(latest - 30 * DAY);
        db.prepare('DELETE FROM bot_start_moves WHERE request_id NOT IN (SELECT request_id FROM bot_starts)').run();
      })();
    },
    /**
     * The channel record each of these BB threads was started from, for the runs this plugin started
     * and BB named. Only the record's id goes out: a slug the owner chose in BB, never a name, title
     * or text from Discord. Any other thread is left out, and so is a run whose start the owner
     * cleared before BB showed its thread. This reads only the plugin's own database.
     */
    channelsOf(threadIds: readonly string[]): Map<string, string> {
      if (threadIds.length === 0) return new Map();
      const rows = db.prepare(`SELECT thread_id, channel FROM bot_run_channels WHERE thread_id IN (${threadIds.map(() => '?').join(',')})`)
        .all(...threadIds) as { thread_id: string; channel: string }[];
      return new Map(rows.filter(r => CHANNEL_ID.test(r.channel)).map(r => [r.thread_id, r.channel]));
    },
  };
}
export type StartStore = ReturnType<typeof createStartStore>;
/** A channel record's id as `channelInputSchema` allows it. A stored value of any other shape is never shown. */
const CHANNEL_ID = /^[a-z0-9][a-z0-9-]{0,39}$/;

export type Threads = Pick<BbPluginApi['sdk']['threads'], 'list' | 'get' | 'getPluginMetadata'>;
/** A thread this plugin started that BB shows working, with what the plugin wrote on it at the start: its request, its channel record and its task's id. */
export interface Working { threadId: string; request: string | null; channel: string | null; taskId: string | null }
const threadSchema = z.object({ id: z.string(), status: z.string(), archivedAt: z.number().nullish(), deletedAt: z.number().nullish() }).passthrough();
const listedSchema = z.array(threadSchema);
/** The longest one read of BB may take. The host's calls take no signal. */
const HOST_MS = 10_000;
const PAGE = 100;

/**
 * BB's own answer that it has no such thread: the `thread_not_found` code its thread reads give, or
 * its 404 saying so. That is a fact about the thread, where a timeout or any other error is a read
 * that failed. Only this one answer is read as "gone".
 */
export function isGone(error: unknown): boolean {
  const seen = new Set<unknown>();
  for (let e = error; typeof e === 'object' && e !== null && !seen.has(e); e = (e as { cause?: unknown }).cause) {
    seen.add(e);
    const { code, body, message } = e as { code?: unknown; body?: unknown; message?: unknown };
    if (code === 'thread_not_found') return true;
    if (typeof body === 'object' && body !== null && (body as { code?: unknown }).code === 'thread_not_found') return true;
    if (typeof message === 'string' && /^HTTP 404: Thread not found\.?$/i.test(message.trim())) return true;
  }
  return false;
}
const GONE = Symbol('gone');
/** One read of one thread: its answer, or `GONE` when BB says there is no such thread. Any other error is thrown. */
const unlessGone = async <T>(read: () => Promise<T>): Promise<T | typeof GONE> => {
  try { return await read(); } catch (error) { if (isGone(error)) return GONE; throw error; }
};

/**
 * Whether BB shows a thread working: it exists, is not archived, and is in a state other than at
 * rest. The one definition, for this plugin's own runs and for any thread attached to a task.
 */
const isWorking = (t: z.infer<typeof threadSchema>) => !t.archivedAt && !t.deletedAt && !AT_REST.has(t.status);

/**
 * Every page of one listing, to the last one: a short page, or a page that brings no thread not seen
 * already. There is no limit on pages: each call is bounded, and a listing BB does not finish throws.
 */
async function everyPage(threads: Threads, query: { projectId?: string; archived: boolean }, signal: AbortSignal | undefined, late: () => boolean = () => false) {
  const seen = new Map<string, z.infer<typeof threadSchema>>();
  for (let offset = 0; ; offset += PAGE) {
    if (late()) throw new Error('late');
    const rows = listedSchema.parse(await bounded(threads.list({ originPluginId: PLUGIN_ID, includeHidden: true, ...query, limit: PAGE, offset }), signal, HOST_MS));
    const before = seen.size;
    for (const t of rows) seen.set(t.id, t);
    if (rows.length < PAGE || seen.size === before) return [...seen.values()];
  }
}

/**
 * The threads this plugin started that BB shows working now, each with the request, channel and task
 * the plugin wrote on it. An archived or deleted thread is not working, which is how BB counts its
 * own running threads. Read to the last page; `late()` stops a read that has already taken too long
 * to decide a start on. Null when BB cannot be read to the end.
 */
export async function workingThreads(threads: Threads, signal: AbortSignal | undefined, late: () => boolean): Promise<Working[] | null> {
  const text = (value: unknown) => typeof value === 'string' ? value : null;
  try {
    const working: Working[] = [];
    for (const t of (await everyPage(threads, { archived: false }, signal, late)).filter(isWorking)) {
      if (late()) return null;
      const meta = await unlessGone(() => bounded(threads.getPluginMetadata({ threadId: t.id }), signal, HOST_MS));
      // Deleted since BB listed it: it is not working.
      if (meta === GONE) continue;
      working.push({ threadId: t.id, request: text(meta?.discordRequest), channel: text(meta?.channel), taskId: text(meta?.taskId) });
    }
    return working;
  } catch {
    return null;
  }
}

/**
 * Which of these threads BB shows working now, read from BB thread by thread: its live state, not
 * what BB Tasks last recorded about the attachment. Null when BB cannot say for any one of them.
 */
export async function workingAmong(threads: { get(input: { threadId: string }): Promise<unknown> }, ids: readonly string[], signal: AbortSignal | undefined): Promise<string[] | null> {
  try {
    const read = await Promise.all([...new Set(ids)].map(threadId => unlessGone(async () => {
      const thread = threadSchema.parse(await bounded(threads.get({ threadId }), signal, HOST_MS));
      if (thread.id !== threadId) throw new Error('BB returned a different thread');
      return thread;
    })));
    // A thread BB says it does not have holds nothing. Any other failure to read one is not an answer.
    return read.filter(t => t !== GONE).filter(isWorking).map(t => t.id);
  } catch {
    return null;
  }
}

export type Found = { kind: 'found'; threadId: string } | { kind: 'absent' } | { kind: 'unreadable' };

/**
 * Looks in BB for the thread a start created: a thread attributed to this plugin, in the start's
 * project, whose plugin metadata names the request. Every page is read, archived threads too: BB
 * lists them apart, and a thread archived before it was found is still the start's. Nothing is
 * left out by its age or its place in the list, so a thread BB lists is found.
 *
 * `known` remembers, for this load, which request each thread read so far was started for: that is
 * written when the thread is created and never changes, so no thread's metadata is read twice.
 */
export async function findRun(threads: Threads, record: Pick<StartRecord, 'requestId' | 'projectId'>, signal: AbortSignal | undefined, known: Map<string, string>): Promise<Found> {
  const match = () => [...known].find(([, request]) => request === record.requestId)?.[0];
  try {
    for (const archived of [false, true]) {
      for (const t of await everyPage(threads, { projectId: record.projectId, archived }, signal)) {
        if (known.has(t.id)) continue;
        const meta = await unlessGone(() => bounded(threads.getPluginMetadata({ threadId: t.id }), signal, HOST_MS));
        // Deleted since BB listed it: it is no start's thread any more.
        if (meta === GONE) continue;
        if (typeof meta?.discordRequest === 'string') known.set(t.id, meta.discordRequest);
      }
      const threadId = match();
      if (threadId) return { kind: 'found', threadId };
    }
    return { kind: 'absent' };
  } catch {
    const threadId = match();
    return threadId ? { kind: 'found', threadId } : { kind: 'unreadable' };
  }
}
