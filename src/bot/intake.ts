/**
 * What the bot does with one Discord message. Only gateway fields decide who sent a message
 * (`gate.ts`); its text is only classified, and it never picks a machine, a permission mode or where
 * a reply goes. Its only Discord requests are the image downloads it asks `download` for.
 *
 * With starting runs off (the default) the bot replies with the route a message would take and
 * starts nothing, exactly as before. With it on, one kind of message can start one BB thread: the
 * owner's own typed message in a channel, and a collaborator's while `discordCollaboratorStarts` is
 * on too. Every other message, a reply in a thread included, gets the dry reply, which says why
 * nothing started. One reply in a thread starts a run: the owner's number under the bot's question
 * about their own channel message (a pick, NM-3886), which starts that message's request with the
 * picked work. The bot says once what it started and follows the
 * run no further.
 *
 * - `admit` runs when the gateway delivers a message, before the gateway's cursor moves past it. It
 *   asks the gate, and either stores a sealed envelope to handle or settles the message for good.
 * - `fetch` downloads an admitted message's images, apart from handling, so a slow download never
 *   holds up another message. Each image settles on its own as it ends. A message is handled only
 *   once none of its images still waits (`store.queued(…, 'ready')`).
 * - `handle` classifies one admitted message, then commits everything it does in one transaction:
 *   the ledger row, the learning signal, the thread binding, the reply rows in the outbox and the
 *   message's settled state. Before that commit nothing has happened, so a stop or a crash only
 *   means it is handled again; after it, the message is settled and its reply is queued exactly once.
 *   A start is the one effect made before the commit: its record is written under the message's
 *   claim in the same turn as the spawn call (`starts.ts`). A message handled again finds the record
 *   and reads BB. It never starts a second run.
 *
 * Every admitted message gets the bot's 👀 reaction in the same transaction that admits it, before it
 * is classified; the commit queues how it ended after the reply, in the same lane, so it goes out
 * only after the reply did. Every way a message can settle has an ending (`ENDS`): ✅, ❓, 🚫 or ⚠️
 * in place of 👀, or 👀 coming off a message the bot says nothing about. Each reaction is a row in
 * the outbox like a reply, sent through the same transport and rate limiter.
 *
 * Nothing is said to a message, and nothing is put on it, unless the message may be answered in its
 * channel as the channel is at that moment (`gate.ts`, `allowed`: the trigger included), on a channel
 * Discord has said is a text or announcement channel. That holds for the 👀, for every reply and for
 * every mark, each asked again when it is about to be sent (`sendable`). Taking the bot's own 👀 off
 * is the one write that needs none of it: it answers nobody, and says the bot is not reading.
 *
 * An image's signed link is held only in this module's memory, from admission to its download. A
 * restart loses it: such an image is skipped as `lost` and named, never fetched from a stored link.
 *
 * The stored envelope's text went through the sealer, and it is the one text there is: everything
 * bound for Discord, the classifier, a log or a run is made from it. Whether the seal changed
 * anything is recorded with the message when it is stored (`BotStore.unchanged`), and a message it
 * changed starts no run. So the text a start is decided on, and the text the owner's own run gets,
 * is the text the owner typed, and nothing keeps the typed text apart from the stored one.
 *
 * A message in a configured channel gets its reply in a thread under it: the route, the two-option
 * question, or a refusal. The owner's reply in such a thread continues there: the answer to the
 * question, or a `#work` correction.
 */
import type { Senders } from './senders.ts';
import type { RegisterEnrollment } from './history.ts';
import { requestTitle } from '../intake/title.ts';
import type { BbPluginApi } from '@get-bb/plugin-sdk';
import type { DiscordDelivery } from '../discord/delivery.ts';
import type { Channel, Level } from '../intake/channels.ts';
import { FIRST_PROVIDERS } from '../intake/seat-rules.ts';
import { askJev, classify, routeNow, type Classification, type IntakeContext } from '../intake/classify.ts';
import { keptCount, MAX_WAITING_IMAGES, type MessageImage, type NewImage, type SkipReason } from '../intake/images.ts';
import { criteriaFor, JevError, type JevAnswers, type JevClient } from '../intake/jev.ts';
import type { MessageRecord } from '../intake/ledger.ts';
import type { Intake } from '../intake/service.ts';
import { hasRequest, parseMessage, type Parsed } from '../intake/parse.ts';
import type { TaskSource } from '../intake/tasks.ts';
import { bounded, Stopped } from '../lifecycle.ts';
import type { Fetched } from './attachments.ts';
import type { BotUser, DiscordMessage } from './discord.ts';
import { allowed, askedOf, gate, mayReply, placeOf, tagRoles, workRolesOf, type Asked, type Envelope, type GateView, type Refusal } from './gate.ts';
import { loginProblem, type LoginSource } from './logins.ts';
import type { Kinds } from './kinds.ts';
import * as say from './replies.ts';
import { CONTEXT_CHARS, type BriefContext } from '../intake/brief.ts';
import { safeReason } from './rest.ts';
import type { OutgoingRow } from '../discord/queue.ts';
import { own } from '../own.ts';
import { BOT, childEventId, seatEventId, REACTION, reactionEventId, reactionPayloads, repliedTo, replyEventId, replyLane, replyPayloads, type ReactionState, type ReplyTarget } from './seam.ts';
import { asksApproval, retriedMark, retryClaim } from './card.ts';
import { optionsKey, workButtons } from './choice.ts';
import type { ActionRowBody } from '../discord/types.ts';
import { spawnBody, spawnRoute } from './spawn.ts';
import { wordOf, type Word } from './words.ts';
import type { Answers } from './answers.ts';
import type { Catalog } from '../intake/seats.ts';
import type { UsageSource } from './logins.ts';
import { setTimeout as sleep } from 'node:timers/promises';
import { findRun, isGone, REDACTED, SLOW, spawnRequest, startGate, workingAmong, workingThreads, type StartAsk, type StartFacts, type StartRecord, type StartSettings, type StartStore } from './starts.ts';
import type { BotStore, BoundThread, OpenChoice, Settled } from './store.ts';
import type { Steering } from './steer.ts';
import { harnessBrief, harnessSpawn, HarnessBusy, HARNESS_PROVIDER, type Harness, type HarnessKind, type HarnessRow } from './harness.ts';

/** What starting a run needs. Absent, the bot starts nothing whatever the settings say. */
export interface StartDeps {
  store: StartStore;
  /** Read on every decision, never cached. */
  settings(): StartSettings;
  threads: Pick<BbPluginApi['sdk']['threads'], 'spawn' | 'list' | 'get' | 'getPluginMetadata'>;
  /** BB's machines, read now; null when they could not be read. */
  hosts(signal: AbortSignal): Promise<StartFacts['hosts']>;
  tasks: TaskSource;
  /** Discord's own time, asked now; null when Discord did not give one (`rest.ts`). Never this machine's clock. */
  discordTime(signal: AbortSignal): Promise<number | null>;
  /** BB's providers with their models, asked now (`catalogFrom`): rejects when BB's provider list cannot be read. */
  catalog(signal: AbortSignal): Promise<Catalog>;
  /** The providers at a usage limit on a machine, asked now; null when BB could not say (`providerUsageSource`). */
  usage?: UsageSource;
}

export interface BotIntakeDeps {
  intake: Pick<Intake, 'channels' | 'ledger' | 'people' | 'context' | 'routeContext' | 'projectsNow' | 'hosts' | 'seal' | 'registry' | 'registryNow' | 'images'>;
  store: BotStore;
  /** Who posts in each channel the bot reads (`senders.ts`). Without it nobody is recorded. */
  senders?: Senders;
  /** `status` tells whether a reply went out, so its reaction changes only after it did. */
  delivery: Pick<DiscordDelivery, 'postPayloads'> & Partial<Pick<DiscordDelivery, 'status' | 'attempts' | 'parts'>>;
  /** Downloads one image link (`attachments.ts`). Rejects only when `signal` aborts. */
  download(source: string, maxBytes: number, signal: AbortSignal, timeoutMs: number): Promise<Fetched>;
  /** Called after reply rows were committed, so the delivery service need not wait for its next tick. */
  queued?: () => void;
  prepareEnrollment?: () => RegisterEnrollment;
  /**
   * Read on every decision, never cached: a setting changed mid-request applies to that request.
   * `bot` is the bot's own Discord user, from the gateway: whom a mention must name.
   * `running`: the bot's service is running with a usable token and Discord has not turned it away.
   */
  current(): { owner: string | null; paused: boolean; imageMaxBytes: number; running: boolean; bot?: BotUser | null };
  /** What kind of Discord channel an id is (`kinds.ts`). */
  kinds: Kinds;
  /** The registry work type a role is a tag for now (`GateView.workRole`), or null. Without it no role is a tag. */
  workRole?(guildId: string, roleId: string): string | null;
  /** A text channel's name in a server now (`GateView.channelName`), or null. Without it no channel mention is read as a hashtag. */
  channelName?(guildId: string, channelId: string): string | null;
  /** Whether a role is the one Discord made for the bot (`GateView.botRole`). Without it no role mention addresses the bot. */
  botRole?(guildId: string, roleId: string): boolean;
  starts?: StartDeps;
  /**
   * Steering a run from its Discord thread (`steer.ts`). It decides the owner's reply in their run's
   * thread while `discordSteering` is on; without it, or with that off, the reply gets the dry reply.
   */
  steer?: Pick<Steering, 'reply' | 'runState' | 'redraw'>;
  /**
   * The outbox's claims (`discord_claims`), in the store's own database: what makes a run's retry its
   * one retry (`retryClaim`, NM-3888). Without it nothing is retried.
   */
  claims?: { claimed(key: string): unknown; claim(key: string, eventId: string, now?: number): boolean; release(key: string, eventId: string): void };
  /**
   * Opens the Discord thread of a run a spawn command started (`spawn.ts`), in the parent run's
   * channel, once per command: claimed before the call, so a command handled again never opens a
   * second. Null when none was opened, or one may have been and it is not known which.
   */
  openChild?(commandId: string, channelId: string, name: string, signal: AbortSignal): Promise<{ threadId: string; guildId: string } | null>;
  /** Called in the commit that binds a spawned run's thread: the run's archive row, and a look at its card. */
  childBound?(threadId: string): void;
  /**
   * The harness seat (`harness.ts`, NM-3936): a question, or a request below the classifier's
   * threshold, goes to a BB thread on `bb-harness` while it is available. Without it, routing is as before.
   */
  harness?: Pick<Harness, 'available' | 'get' | 'bind' | 'wait' | 'spawn' | 'send'>;
  /** Called after a commit that bound a harness thread or sent it a message, so its answer is looked for. */
  harnessChanged?: () => void;
  /** Which providers are signed in on a machine. Without it no reply names a login, and nothing starts. */
  logins?: LoginSource;
  /** The answers to `status`, `mine`, `help` and `workload` typed at the bot (`words.ts`). Without it the words are requests like any other. */
  words?: Pick<Answers, 'answer'>;
  now?: () => number;
  /** A clock that only goes forward, for how long a read of BB took: the wall clock can be set back. */
  mono?: () => number;
  classifyMs?: number;
  /** How long all of one message's downloads get together. */
  imagesMs?: number;
  spawnMs?: number;
  /** The longest an Antigravity spawn waits for the one before it to start (`SPACING_MS`). */
  spacingMs?: number;
}

/**
 * How a handled message settled. `waiting`: a start on a spaced provider waits for the thread spawned
 * before it (`SPACED_PROVIDERS`); the message stays taken, and `later` settles it, off the worker.
 */
export type Handled = { action: Settled; why: string } | { action: 'waiting'; why: string; later: Promise<Handled> };

const SETUP_UNAVAILABLE = 'the routing registry or the project list could not be read';
const ELSEWHERE = 'Not sent: it is aimed somewhere other than the request\'s own channel and thread';
const NOT_A_CHANNEL = 'Not sent: Discord says the request\'s channel is a thread or holds no threads, and the bot writes nothing to a message there';
/** Why a full part was not sent. `levelOf` reads it back to tell a skipped full part from a summary part that was not needed. */
const FULL_SKIPPED = 'Not sent in full: this channel shows summaries only';
/** How far back a settled message is still given its ending: as long as the outbox keeps its 👀 row. */
const UNENDED_MS = 7 * 24 * 60 * 60 * 1000;

/**
 * How each settled state ends on the message, once 👀 was put on it: the mark that takes 👀's place,
 * or null where the bot says nothing and 👀 only comes off. Every state is here, so none can settle
 * without an ending. A mark other than ⚠️ stands for its reply and goes only when the reply was
 * delivered; otherwise ⚠️ goes in its place (`sendable`).
 */
const ENDS: Record<Settled, ReactionState | null> = {
  replied: 'replied', started: 'replied', asked: 'asked', refused: 'refused',
  // BB did not confirm the start, or handling failed: neither is a success, a question or a refusal.
  unconfirmed: 'warned', failed: 'warned',
  // Read as chatter, or no longer to be answered: nothing is said.
  ignored: null, paused: null,
};

/**
 * How long the classifier gets for one message. After that the message is routed as if the
 * classifier were unavailable, so its sender still hears back and the next message is not held up.
 */
export const CLASSIFY_MS = 60_000;
/** How long BB gets to answer a spawn call. With no answer by then, the start is unknown: never repeated. */
export const SPAWN_MS = 60_000;
/** The longest one read of BB Tasks may take before a start is refused for want of it. */
const TASKS_MS = 10_000;
/**
 * The longest the reading a start is decided on may take: the machine, its logins, the tagged task
 * and the runs going. One that took longer refuses the start. Measured on a clock that only goes
 * forward.
 */
export const FRESH_MS = 5_000;
/**
 * Providers whose spawns go out one at a time (FV-42; BB's guidance for Antigravity: never spawn two
 * acp-antigravity threads at the same instant, so agy-acp does not bind both to one agy
 * conversation). A spawn on one waits until the thread this plugin last spawned on it has started
 * (BB shows it past `pending` and `starting`), for at most `SPACING_MS`, then goes out anyway. The
 * wait is a short delay and never a reason to fall back. A rule on the provider, not on a model name.
 * The wait is never on the worker's path: the message waits on its own (`Handled.later`), and every
 * message after it, on any provider, is handled at once.
 */
export const SPACED_PROVIDERS: ReadonlySet<string> = new Set(['acp-antigravity']);
export const SPACING_MS = 30_000;
/** BB's thread states before a thread's first turn is running. */
const NOT_STARTED: ReadonlySet<string> = new Set(['pending', 'starting']);

/** What became of a spawn call, as far as this pass knows. The commit applies it to the start record. */
type SpawnOutcome = { kind: 'confirmed'; threadId: string } | { kind: 'unknown'; detail: string };
/**
 * How long one message's downloads get together, three at a time. An image not done by then is
 * skipped as failed and named, so ten slow images hold up only their own message, and only this long.
 */
export const IMAGES_MS = 60_000;
/** Images of one message downloaded at once. */
const DOWNLOADS_AT_ONCE = 3;

/** What a handled message will do, decided before the commit and applied inside it. */
interface Plan {
  state: Settled;
  why: string;
  /** What to say in the thread, line by line for the channel's level, or null to say nothing. */
  reply: say.Reply | null;
  /** Names the thread when one is started. */
  label: { work: string | null; task: string | null };
  row: MessageRecord | null;
  /** The question now open in the thread; null closes it; undefined leaves it. */
  choice?: OpenChoice | null;
  /** The buttons under a question the plan asks: one per option (`choice.ts`). They go with the plan's own reply only. */
  buttons?: ActionRowBody[];
  /** The owner said which work the request in message `messageId` was. */
  learn?: { messageId: string; by: string; kind: 'choice' | 'reroute'; toWork: string };
  /**
   * A spawn call was made for request `requestId`. The commit records the outcome, and the reply and
   * settled state come from the record as it then stands: an event may have confirmed it meanwhile.
   */
  start?: { requestId: string; outcome: SpawnOutcome };
  /**
   * A spawn command's start (`spawn.ts`): the run thread it was typed in, and the child's own Discord
   * thread once BB confirmed the start and Discord opened it; null when it was not opened.
   */
  spawned?: { parent: BoundThread; child: { threadId: string; guildId: string } | null; retry?: boolean; next?: boolean };
  /** Lines a start adds to what it says (NM-3934): the message replied to was gone, or context was left out. */
  notes?: say.Reply;
  /**
   * The start waits for a spaced provider's last spawn to start (`SPACED_PROVIDERS`): nothing was
   * reserved or called yet. It decides again after the wait, and makes the call then; the plan it
   * resolves to is what the commit applies.
   */
  later?: () => Promise<Plan>;
  /** False: a reply to a channel message opens its thread without binding it to a request (`wordFor`). */
  bind?: false;
  /**
   * The harness seat (`harness.ts`): `bind` a harness thread just spawned for this request, or `wait`
   * for its answer to this message, sent to the harness thread of the Discord thread it is in.
   */
  harness?: { bind: { harnessThreadId: string; kind: HarnessKind } } | { wait: number };
}

const firstSentence = (s: string) => /^[^.!?]*[.!?]?/.exec(s.trim())?.[0] ?? s;

/** How many stored messages before a request a start from a reply or a thread carries as context (NM-3934). */
export const CONTEXT_MESSAGES = 10;

export function createBotIntake(d: BotIntakeDeps) {
  const now = d.now ?? (() => Date.now());
  const mono = d.mono ?? (() => performance.now());
  const view = (): GateView => {
    const s = d.current();
    return {
      paused: s.paused, owner: s.owner || null, self: s.bot?.id ?? null, selfName: s.bot?.username ?? null, pausedSince: ms => d.store.pauses.since(ms),
      channelByDiscordId: id => d.intake.channels.byDiscordId(id), channel: id => d.intake.channels.get(id),
      thread: id => d.store.thread(id), person: id => d.intake.people.get(id),
      ...(d.workRole ? { workRole: d.workRole } : {}),
      // Collaborators' runs (NM-3455): whose reply in a run's thread is read (`mayReply`).
      ...(d.starts ? { runs: { collaborators: d.starts.settings().collaborators, started: id => d.starts!.store.get(id) !== null } } : {}),
      ...(d.channelName ? { channelName: d.channelName } : {}),
      ...(d.botRole ? { botRole: d.botRole } : {}),
    };
  };
  /** Whether starting runs is on right now. Off without the start dependencies. */
  const live = () => !!d.starts && d.starts.settings().on;
  /**
   * Whether this sender's own message may start a run now: the owner's, or a collaborator's while
   * collaborators may start runs (NM-3455). Everything else about it is the start gate's to decide.
   */
  const mayStart = (author: string) => {
    const owner = d.current().owner || null;
    return live() && !!owner && (author === owner || d.starts!.settings().collaborators);
  };

  /** The channel a message counts under: its own, or the one its thread was opened in. */
  /**
   * A request's name: the title its start gave its BB thread, else one made from its words now. A
   * message the seal changed is named by its channel alone, so nothing near what was taken out is said.
   */
  function titleOf(e: Envelope, channel: string, task: string | null): string {
    return d.starts?.store.get(e.id)?.title ?? requestTitle({ text: d.store.unchanged(e.id) ? e.text : '', channel, task });
  }

  function homeOf(at: { channelId: string; where: 'channel' | 'thread' }): Channel | null {
    if (at.where === 'channel') return d.intake.channels.byDiscordId(at.channelId);
    const bound = d.store.thread(at.channelId);
    return bound ? d.intake.channels.get(bound.channel) : null;
  }
  /**
   * In a channel that answers only when mentioned, every reply that asks for a message says the
   * message has to mention the bot. A channel no longer found reads as the default. A reply in a
   * thread never says it: whoever is answered there is read without a mention (NM-3885).
   */
  const reachFor = (home: Channel | null, inThread = false): say.Reach => say.reachOf(!inThread && (home?.trigger ?? 'mention') === 'mention', d.current().bot?.username ?? null);

  /**
   * Queues a reply for the thread in both of its forms. Which goes is fixed when its first part is
   * about to be posted, from the channel as it is then (`levelOf`), never here.
   */
  function enqueue(messageId: string, reply: say.Reply, target: ReplyTarget, buttons: ActionRowBody[] = []) {
    d.delivery.postPayloads(replyEventId(messageId), replyLane(target.threadId), BOT, replyPayloads(reply, now(), target, d.intake.seal, buttons), new Map());
  }

  /**
   * Queues the bot's reaction on a message, in the lane of the thread its replies go to: `seen` when
   * it is admitted; `answered` when it is settled, after its reply, swapping 👀 for how it ended. A
   * mark that says how the reply answered is queued with `warned` beside it, and which of the two
   * goes is decided when they are sent, from how the reply went (`sendable`).
   */
  function react(m: { id: string; channelId: string }, lane: string, step: 'seen' | 'answered', on: ReactionState | null, off: ReactionState[] = []) {
    const marks: ReactionState[] = !on ? [] : step === 'answered' && on !== 'warned' ? [on, 'warned'] : [on];
    const rows = reactionPayloads({ channelId: m.channelId, messageId: m.id }, marks, off);
    if (rows.length) d.delivery.postPayloads(reactionEventId(m.id, step), replyLane(lane), BOT, rows, new Map());
  }
  /**
   * Queues how an admitted message ended, once: `mark` in place of 👀, or with no mark only 👀 coming
   * off. Every settled message gets this, so none is left looking as if it were still being read.
   */
  const end = (m: { id: string; channelId: string }, lane: string, mark: ReactionState | null) => react(m, lane, 'answered', mark, ['seen']);
  /** The lane of a message's replies and reactions: the thread under it, or the bot's thread it is in. */
  const laneOf = (m: { id: string; channelId: string }) => (d.store.thread(m.channelId) ? m.channelId : m.id);

  /**
   * The gateway's entry. Synchronous, and its record is written before it returns, so the gateway
   * can only move its cursor past a message that is already stored or settled.
   */
  function admit(m: DiscordMessage): { kind: 'duplicate' | 'admitted' } | { kind: 'skip'; why: string } | { kind: 'settled'; state: Settled; why: string } {
    const v = view();
    // Everyone who posts in a channel the bot reads is recorded by name, whether or not the bot
    // reads their message, so the Channels page shows who is there. The bot's own posts are not.
    if (d.senders && m.author.id !== v.self && v.channelByDiscordId(m.channel_id)) d.senders.seen(m, now());
    const a = gate(m, v);
    if (a.kind === 'skip') return { kind: 'skip', why: a.why };
    if (a.kind === 'admit') {
      const e = a.envelope;
      // Stored and acknowledged together: the 👀 is queued the moment the message is admitted, before
      // anything reads it. Its attachments are recorded with it, once: a duplicate delivery or a replay
      // records and fetches nothing.
      const first = d.store.transaction(() => {
        if (!d.store.admit(e, now())) return false;
        d.intake.images.record(e.id, withinBacklog(a.files, d.intake.images.waiting()), now());
        react(e, e.where === 'channel' ? e.id : e.channelId, 'seen', 'seen');
        return true;
      });
      if (first) {
        d.queued?.();
        const pending = new Set(d.intake.images.pending(a.envelope.id));
        const waiting = new Map([...a.links].filter(([position]) => pending.has(position)));
        if (waiting.size) links.set(a.envelope.id, waiting);
      }
      return { kind: first ? 'admitted' : 'duplicate' };
    }
    const first = d.store.transaction(() => {
      if (!d.store.dispose({ id: m.id, channelId: m.channel_id, authorId: m.author.id, mentioned: a.mentioned }, a.state, a.why, now())) return false;
      if (a.notice) {
        const home = homeOf({ channelId: m.channel_id, where: a.notice.under ? 'channel' : 'thread' });
        // Not read: named by its channel alone, with none of its words.
        const under = a.notice.under && { channelId: a.notice.under.channelId, label: { title: requestTitle({ text: '', channel: home?.name ?? 'channel', task: null }) } };
        // The message is not read, and the sender is told to send it again. A tag before its end is
        // named here too, so the message sent again is one whose tags are read: only the names of
        // the grammar's own tags are taken from it (`Parsed.misplaced`), and none of its text.
        const notRead = say.typedOnly(live(), reachFor(home, !a.notice.under));
        enqueue(m.id, home ? early(notRead, m.content, home, tagRoles(workRolesOf(m, view()), view())) : notRead, { threadId: a.notice.threadId, under });
        react({ id: m.id, channelId: m.channel_id }, a.notice.threadId, 'answered', 'refused');
      }
      return true;
    });
    if (first && a.notice) d.queued?.();
    return first ? { kind: 'settled', state: a.state, why: a.why } : { kind: 'duplicate' };
  }

  /**
   * A press of a button on the bot's question (`choice.ts`, NM-3886), in two steps, so the caller can
   * answer Discord between them: a press Discord did not take is never admitted.
   *
   * `check` says what the press is now, from current settings and state: `none` (not in a thread of
   * the bot's), `paused` (a paused bot answers nothing), `stale` (the question it names is not the one
   * open, or the option is none of its options), `not-yours` (someone other than the request's sender),
   * `blocked` (the sender's reply would not be read here now), or `ok`.
   *
   * `admit` checks again and stores the press as its sender's number: an envelope whose id is the
   * press's own Discord id and whose text is the option's number. From there it is handled as the
   * typed number is. True only the first time a press is stored; nothing is put on it, since it is no
   * message.
   */
  type Press = { id: string; channelId: string; who: string; choice: string; option: number; set: string };
  function checkPress(p: Press): 'none' | 'paused' | 'stale' | 'not-yours' | 'blocked' | 'ok' {
    const v = view();
    const bound = d.store.thread(p.channelId);
    if (!bound) return 'none';
    if (v.paused) return 'paused';
    const open = bound.choice;
    if (!open || open.messageId !== p.choice || optionsKey(open.options) !== p.set || !Number.isInteger(p.option) || p.option < 1 || p.option > open.options.length) return 'stale';
    // The question was asked of the sender of the message it is about: the thread's own request, or a later message in it.
    const asker = d.store.origin(open.messageId)?.authorId ?? bound.authorId;
    if (p.who !== asker || !mayReply(p.who, bound, v)) return 'not-yours';
    const asked: Asked = { id: p.id, channelId: p.channelId, authorId: p.who, mentioned: true };
    return allowed(asked, v) ? 'blocked' : 'ok';
  }
  function admitPress(p: Press): boolean {
    if (checkPress(p) !== 'ok') return false;
    return d.store.admit({ id: p.id, channelId: p.channelId, authorId: p.who, where: 'thread', text: String(p.option), mentioned: true, press: { choice: p.choice, work: d.store.thread(p.channelId)!.choice!.options[p.option - 1]! } }, now());
  }

  /**
   * Retry on the card of a run that failed or was stopped (NM-3888, `steer.ts`).
   *
   * `possible`: whether the run a thread follows may be retried from Discord now. Starting is on, and
   * the run's starter may still start runs; the thread's start is a run BB confirmed; the thread is
   * the one under its request, or one a retry opened (a run spawned from another run's thread is
   * spawned again there); and the request does not read like a merge, a deploy or an approval
   * (`asksApproval`), which no button does.
   *
   * `admit` checks again and stores the press as a request to start that run's request again: an
   * envelope whose id is the press's own Discord id, in the run's thread, under the run's starter
   * whoever pressed, with the request as its text. The claim that makes it the run's one retry is
   * written in the same transaction, so two presses store one. True only when it was stored.
   */
  function retryPossible(bound: BoundThread): boolean {
    const s = d.starts;
    if (!s || !d.steer || !d.claims) return false;
    const settings = s.settings();
    const owner = d.current().owner || null;
    if (!settings.on || !owner || (bound.authorId !== owner && !settings.collaborators)) return false;
    const before = s.store.get(bound.originMessageId);
    if (before?.state !== 'confirmed' || !before.runThreadId) return false;
    if (bound.discordThreadId !== bound.originMessageId && !d.claims.claimed(retriedMark(bound.originMessageId))) return false;
    return !asksApproval(bound.request);
  }
  /**
   * `text`: a suggested next action pressed on a finished run's card (NM-3896). It is stored as the
   * press's request in place of the run's own, and is otherwise a retry: the same claim makes it the
   * run's one start again, and the same gate decides it.
   */
  function admitRetry(p: { id: string; threadId: string; runId: string; by: string; text?: string }): boolean {
    const bound = d.store.thread(p.threadId);
    const v = view();
    if (!bound || v.paused || !retryPossible(bound) || !mayReply(p.by, bound, v)) return false;
    if (d.starts!.store.get(bound.originMessageId)?.runThreadId !== p.runId) return false;
    // The claim and the stored press stand or fall together: a press that was not stored leaves no claim.
    const unstored = new Error('not stored');
    try {
      return d.store.transaction(() => {
        if (!d.claims!.claim(retryClaim(p.runId), `retry:${p.id}`, now())) return false;
        d.claims!.claim(retriedMark(p.id), p.runId, now());
        const retry = p.text === undefined ? { runId: p.runId } : { runId: p.runId, next: true };
        if (!d.store.admit({ id: p.id, channelId: p.threadId, authorId: bound.authorId, where: 'thread', text: p.text ?? bound.request, mentioned: true, retry }, now())) throw unstored;
        return true;
      });
    } catch (error) {
      if (error === unstored) return false;
      throw error;
    }
  }

  /**
   * A request made with the `start` command (NM-3933): the bot's own message in the channel that
   * carries it, admitted as its person's own message that mentions the bot. From here it is that
   * message typed in the channel: the same settings check now, the same 👀, and the same handling,
   * routing, ledger row, start gate, thread and card. The text is the request as given, never the
   * bot's message around it. A message the settings check would not read is settled as the gate
   * settles one on arrival.
   */
  function admitCommand(c: { id: string; channelId: string; authorId: string; text: string }): { kind: 'admitted' } | { kind: 'settled'; state: Refusal; why: string } {
    const asked: Asked = { id: c.id, channelId: c.channelId, authorId: c.authorId, mentioned: true };
    const no = allowed(asked, view());
    if (no) {
      d.store.dispose(asked, no.state, no.why, now());
      return { kind: 'settled', ...no };
    }
    const e: Envelope = { id: c.id, channelId: c.channelId, authorId: c.authorId, where: 'channel', text: c.text, mentioned: true };
    d.store.transaction(() => {
      if (d.store.admit(e, now())) react(e, e.id, 'seen', 'seen');
    });
    d.queued?.();
    return { kind: 'admitted' };
  }

  /**
   * Handles one admitted message the caller took with `store.begin`. Resolves once it is settled.
   * Rejects when `signal` aborts or something fails before the commit; then nothing was done, except
   * a start record, which the next pass finds.
   */
  async function handle(e: Envelope, claim: string, signal: AbortSignal): Promise<Handled> {
    // Asked again at the commit; asked here first so a message that no longer counts costs no outside call.
    const early = allowed(askedOf(e), view());
    if (early) return settled(e.id, commit(e, claim, quiet(early)));
    // Found exactly as the gate finds it, so classification and every check read the same record.
    const { channel, bound } = placeOf(e.channelId, view());
    if (!channel) return settled(e.id, commit(e, claim, quiet({ state: 'ignored', why: 'not a channel the bot reads' })));
    // A message taken as a new request in a channel: Discord is asked what the id in the channel
    // record is. In a thread, or anything else that holds no thread under a message, it is not a new
    // request and gets no thread. While Discord has not said, nothing starts (`startGate`), and the
    // reply waits in the outbox until it has (`botTransport`).
    let rateLimited = false;
    if (!bound) {
      const kind = await d.kinds.of(e.channelId, signal, mayStart(e.authorId));
      rateLimited = kind === 'rate-limited';
      if (signal.aborted) throw new Stopped('stopped');
      if (kind === 'thread' || kind === 'other') return settled(e.id, commit(e, claim, quiet({ state: 'ignored', why: 'the channel record points at a Discord thread or a channel that holds no threads, not at a text channel' })));
    }
    // A new thread may come of it: under a channel message, or for the run of a spawn or a retry.
    const enrollment = !bound || !!e.retry || spawnBody(e.text) !== null ? d.prepareEnrollment?.() : undefined;
    const finish = (planned: Plan): Handled => {
      const plan = withSkipped(planned, d.intake.images.of(e.id), channel, !!bound);
      if (signal.aborted) throw new Stopped('stopped');
      const done = settled(e.id, commit(e, claim, plan, { channel, bound }, enrollment));
      d.queued?.();
      return done;
    };
    const planned = await planFor(e, claim, channel, bound, signal, rateLimited);
    if (signal.aborted) throw new Stopped('stopped');
    if (!planned.later) return finish(planned);
    // The spaced spawn waits off the worker. The message stays taken under this claim until it
    // settles; a stop gives it back (the caller's), and it settles exactly as if handled here.
    const later = planned.later().then(finish);
    later.catch(() => undefined);
    return { action: 'waiting', why: 'its start waits for the thread spawned before it on the same provider to start', later };
  }

  /** After a commit: the images of a message nothing will read again go (`ImageStore.tidy`). */
  function settled(id: string, done: Handled): Handled {
    links.delete(id);
    d.intake.images.tidy();
    return done;
  }
  const quiet = (no: { state: Refusal; why: string }): Plan => ({ state: no.state, why: no.why, reply: null, label: { work: null, task: null }, row: null });

  /** Signed links of images still to download, by message and position. Never written anywhere. */
  const links = new Map<string, Map<number, string>>();
  /** Downloads in progress; a pause aborts them all (`interrupt`). */
  const inFlight = new Set<AbortController>();

  /** The first images that fit under `MAX_WAITING_IMAGES` wait; the rest are skipped as `busy`. */
  function withinBacklog(files: NewImage[], waiting: number): NewImage[] {
    let room = Math.max(0, MAX_WAITING_IMAGES - waiting);
    return files.map(f => (f.state !== 'pending' ? f : room-- > 0 ? f : { ...f, state: 'skipped', reason: 'busy' }));
  }

  /**
   * Downloads a queued message's waiting images, three at a time, within `IMAGES_MS` together. Each
   * is written only if the message still waits and the gate would still read it, checked in the
   * transaction that writes it. A pause or a removal settles the rest unread and stores nothing
   * more, so the message goes on to be settled quietly. Rejects only when `signal` aborts; whatever
   * was not done then still waits.
   */
  async function fetch(e: Envelope, signal: AbortSignal): Promise<void> {
    const waiting = d.intake.images.pending(e.id);
    if (!waiting.length) return;
    const held = links.get(e.id);
    const deadline = AbortSignal.timeout(d.imagesMs ?? IMAGES_MS);
    const started = now();
    const write = (position: number, got: Fetched | 'lost' | 'late') => d.store.transaction(() => {
      if (!d.store.waits(e.id)) return;
      // A pause, or a removal, since it was admitted: nothing more of it is kept.
      if (allowed(askedOf(e), view())) { for (const p of d.intake.images.pending(e.id)) d.intake.images.skip(e.id, p, 'unread', now()); return; }
      if (got === 'lost') d.intake.images.skip(e.id, position, 'lost', now());
      else if (got === 'late') d.intake.images.skip(e.id, position, 'failed', now());
      else if (got.ok) d.intake.images.keep(e.id, position, got.data, got.info, now());
      else d.intake.images.skip(e.id, position, got.reason, now());
    });
    const queue = [...waiting];
    const one = async () => {
      for (let position = queue.shift(); position !== undefined; position = queue.shift()) {
        if (signal.aborted) throw new Stopped('stopped');
        const link = held?.get(position);
        held?.delete(position);
        if (!link) { write(position, 'lost'); continue; }
        if (allowed(askedOf(e), view()) || deadline.aborted) { write(position, 'late'); continue; }
        const stop = new AbortController();
        inFlight.add(stop);
        try {
          const left = Math.max(1, (d.imagesMs ?? IMAGES_MS) - (now() - started));
          const cut = AbortSignal.any([signal, stop.signal, deadline]);
          // Bounded as well as cancelled: a download that ignores its signal cannot hold the message, a pause or a stop.
          const got = await bounded(d.download(link, d.current().imageMaxBytes, cut, left), cut, left);
          write(position, got);
        } catch (error) {
          if (signal.aborted) { held?.set(position, link); throw error; }
          // Cut off by a pause or by the message's deadline: the write decides which.
          write(position, 'late');
        } finally {
          inFlight.delete(stop);
        }
      }
    };
    await Promise.all(Array.from({ length: Math.min(DOWNLOADS_AT_ONCE, queue.length) }, one));
    if (!held?.size) links.delete(e.id);
  }

  /** A setting changed: every download in progress stops now, and its message is checked again before anything is kept. */
  function interrupt() {
    for (const stop of inFlight) stop.abort();
  }

  /**
   * A file the bot did not keep is named in the reply, whatever else the reply says. A message that
   * gets no reply gets no note either: whether it is answered at all is routing's decision, and a
   * file on a message nobody addressed to the bot is none of the bot's business. A note that asks for
   * the file again says how a message reaches the bot here, unless the reply already does.
   */
  function withSkipped(plan: Plan, own: MessageImage[], channel: Channel, inThread: boolean): Plan {
    const skipped = own.flatMap(i => (i.state === 'skipped' && i.reason !== null && i.reason !== 'retention' ? [{ name: i.name, reason: i.reason as SkipReason }] : []));
    const kept = keptCount(own);
    const tally = own.length ? `; images: ${kept} kept${skipped.length ? `, ${skipped.length} skipped` : ''}` : '';
    if (!skipped.length || plan.reply === null) return { ...plan, why: plan.why + tally };
    const note = say.skipped(skipped, d.current().imageMaxBytes, say.saysReach(plan.reply) ? null : reachFor(channel, inThread));
    return { ...plan, why: plan.why + tally, reply: { full: [...plan.reply.full, '', ...note.full], summary: [...plan.reply.summary, ...note.summary] } };
  }

  /**
   * A reply made before the message is classified says the same about a tag before the end as one
   * made after (`replyFor`): the tags are found as classification finds them. With no registry to
   * read, the channel's keywords and the keys of the grammar are still known. What it adds to the
   * reply is names of the grammar's own tags, never a value or a word of the message.
   */
  function early(reply: say.Reply, text: string, channel: Channel, roles: Record<string, string> = {}): say.Reply {
    const reg = d.intake.registry();
    return say.withNotRead(reply, parseMessage(text, { workKeys: reg instanceof Error ? [] : Object.keys(reg.work), keywords: channel.keywords, roles }).misplaced);
  }

  /**
   * The answer to a word (`words.ts`). Its thread holds no request, so it is not bound: nothing typed
   * in it later is read as a reply to a request, and it is not one of the requests Factory lists.
   */
  async function wordFor(word: Word, e: Envelope, channel: Channel, signal: AbortSignal): Promise<Plan> {
    const reply = await d.words!.answer(word, { authorId: e.authorId, owner: d.current().owner || null, channel: channel.id }, signal);
    return { state: 'replied', why: `answered ${word}`, reply, label: { work: null, task: null }, row: null, bind: false };
  }

  /**
   * The context a start carries (NM-3934): for a Discord reply, the message it replies to as the reply
   * carried it; in the bot's thread or for a reply, the messages stored before it there, newest last,
   * at most `CONTEXT_MESSAGES`. Only copies the plugin stored, sealed, when each message arrived: none
   * is asked of Discord now. A message the seal changed is left out and counted. Null for a plain
   * message in a channel, which carries none.
   */
  function contextOf(e: Envelope, bound: BoundThread | null): { brief: BriefContext; notes: say.Reply | null } | null {
    if (!e.reply && !bound) return null;
    const place = bound ? { channelId: bound.discordThreadId, origin: bound.originMessageId } : { channelId: e.channelId, origin: null };
    const stored = d.store.earlier(place, e.id, e.reply?.messageId ?? null, CONTEXT_MESSAGES);
    const s = d.current();
    const author = (id: string) => d.intake.people.get(id)?.name
      ?? (id === s.bot?.id ? 'this bot' : id === (s.owner || null) ? 'the owner' : 'someone with no People record');
    const cut = (text: string) => text.slice(0, CONTEXT_CHARS + 1);
    // Sealed again under the settings of this moment, as the request is: a secret added since is left out too.
    const same = (text: string) => d.intake.seal.text(text) === text;
    const earlier = stored.filter(m => !m.changed && same(m.text)).map(m => ({ author: author(m.authorId), text: cut(m.text) }));
    const r = e.reply?.state === 'quoted' && !same(e.reply.text) ? { state: 'changed' as const, messageId: e.reply.messageId } : e.reply;
    const repliedTo: BriefContext['repliedTo'] = !r ? undefined
      : r.state === 'quoted' ? { author: author(r.authorId), text: cut(r.text) }
        : r.state === 'changed' ? 'left-out' : r.state;
    const leftOut = stored.length - earlier.length + (r?.state === 'changed' ? 1 : 0);
    const replied = r?.state === 'deleted' || r?.state === 'unreadable' ? r.state : null;
    const notes = replied || leftOut ? say.contextNotes({ replied, leftOut }) : null;
    return { brief: { earlier, ...(repliedTo ? { repliedTo } : {}), leftOut }, notes };
  }

  const notesOf = (said: ReturnType<typeof contextOf>) => (said?.notes ? { notes: said.notes } : {});

  async function planFor(e: Envelope, claim: string, channel: Channel, bound: BoundThread | null, signal: AbortSignal, rateLimited: boolean): Promise<Plan> {
    const none = { work: null, task: null };
    const on = live();
    // Read once with `on`: whether this sender's own message may start a run (the start gate reads it all again).
    const starter = mayStart(e.authorId);
    // The work-type roles it mentions that are tags now, each read as its #tag. None is a mention of the bot.
    const roles = tagRoles(e.roles, view());
    // The question open in the thread, and whether this message answers it: with one of its numbers.
    const open = bound?.choice ?? null;
    // A press answers the question it was made on, and nothing else: once that question is answered
    // (another press or a typed number got there first), it is not a message for the run or anyone.
    if (e.press && (open?.messageId !== e.press.choice || open.options[Number(e.text) - 1] !== e.press.work)) return { state: 'ignored', why: 'the question this press answers is no longer open', reply: null, label: none, row: null };
    // Who acts on the run this thread follows: the owner, or the collaborator who started it while
    // collaborators may start runs (`mayReply`, NM-3455). The gate let no one else's reply in.
    // A Retry press (`admitRetry`): never steered, spawned or classified, whatever it comes to.
    if (e.retry) return bound ? retryFor(e, claim, channel, bound, signal) : { state: 'ignored', why: 'the run this press retries has no thread now', reply: null, label: none, row: null };
    // A word typed at the bot by itself (`words.ts`): answered, never classified, steered or started.
    // It must mention the bot: in a channel that reads every message a bare "help" may be said to
    // someone else, and in a run's thread a bare word is a reply to the run like any other. A word
    // with a file is a request with a file, read as one.
    const word = d.words && e.mentioned === true ? wordOf(e.text) : null;
    if (word && d.intake.images.of(e.id).length === 0) return wordFor(word, e, channel, signal);
    // A bare word in a channel that reads every message is said to someone, not asked of the bot:
    // it is neither answered nor read as a one-word request. In a run's thread it goes to the run.
    if (d.words && !bound && e.mentioned !== true && wordOf(e.text) && d.intake.images.of(e.id).length === 0) return { state: 'ignored', why: 'a word without a mention', reply: null, label: none, row: null };
    const acts = !!bound && mayReply(e.authorId, bound, view());
    // A spawn command in a thread (`spawn.ts`): never steered, whatever it comes to.
    const body = bound && !open && d.starts && acts ? spawnBody(e.text) : null;
    if (bound && body !== null) return spawnFor(e, claim, channel, bound, body, signal);
    // A reply in a thread the harness seat took, until a run starts there: it goes to the harness
    // thread, or `start` starts the request it scoped (NM-3936). A `start` handled again after its
    // spawn call, before the commit that settled it (its start record still `sent`), is that start's.
    const seat = bound && !open && acts && d.harness && d.starts ? d.harness.get(bound.discordThreadId) : null;
    const begun = bound && seat ? d.starts!.store.get(bound.originMessageId) : null;
    if (bound && seat && (!begun || (begun.state === 'sent' && isStart(e.text)))) {
      const replied = await harnessReply(e, claim, channel, bound, seat, signal);
      if (replied) return replied;
    }
    // A reply in a run's thread, while steering is on: it goes to the run, or is told why not
    // (`steer.ts`). Nothing classifies it, and the gate's check is read again before each call.
    if (bound && !open && d.steer && acts) {
      const facts = { check: () => allowed(askedOf(e), view()), images: keptCount(d.intake.images.of(e.id)), unchanged: d.store.unchanged(e.id) };
      const steered = await d.steer.reply(e, bound, facts, signal);
      if (steered) return { ...steered, label: none, row: null };
    }
    const words = e.text.trim();
    const number = /^\d{1,3}[.)]?$/.test(words) ? Number(words.replace(/[.)]$/, '')) : null;
    // A Discord reply never answers the bot's question: it points at words someone else may have written.
    const pick = open && number !== null && !e.reply ? open.options[number - 1] : undefined;
    const again = (): Plan => ({ state: 'asked', why: 'the answer was not one of the numbers', reply: early(say.pickAgain(open!.options.length, reachFor(channel, !!bound)), e.text, channel, roles), label: none, row: null });
    // A number that is none of the options, and anything that mentions the bot, is an answer that
    // missed: the question is asked again. Anything else said in the thread is a message of its own,
    // and routing decides below whether it is answered at all, as it does for every message.
    if (open && !pick && (number !== null || e.mentioned)) return again();
    // Only a pick answers the question. Its request is the one the question was asked about, now with
    // the work the owner picked; routing checks it like any message.
    const asked = pick ? open : null;
    const text = asked ? `${asked.request} #${pick}` : e.text;
    // A pick that may start its request (NM-3886): the question was asked about the request this
    // thread was opened under, and the number is that request's own sender's. `origin` is that
    // request as it was recorded when it arrived. A question about a later message in the thread is
    // answered as before: its number shows the route. So is a question that did not say its answer
    // starts the request (`OpenChoice.starts`): what stopped that request then (a tag or a role
    // mention before its end, a seal that changed it) is not all read again from its stored text.
    const origin = asked && asked.starts === true && bound && asked.messageId === bound.originMessageId && bound.discordThreadId === bound.originMessageId && e.authorId === bound.authorId
      ? d.store.origin(bound.originMessageId) : null;
    // Meant for the bot: it mentions the bot, or it answers the bot's own question.
    const meant = e.mentioned === true || !!pick;
    // The images of the request being routed: this message's, or the stored copies of the one a pick answers.
    const images = keptCount(d.intake.images.of(asked ? asked.messageId : e.id));
    let context: IntakeContext;
    try { context = await d.intake.context(signal); }
    catch (error) {
      if (signal.aborted) throw error;
      // Routing cannot run, so it cannot say whether this is chatter. Only a message meant for the bot is told.
      if (!meant) return { state: 'ignored', why: `${SETUP_UNAVAILABLE}, and the message was not addressed to the bot`, reply: null, label: none, row: null };
      // Fail closed, but say so: the sender is allowed here and would otherwise hear nothing.
      return { state: 'refused', why: SETUP_UNAVAILABLE, reply: early(say.setupUnavailable(on, reachFor(channel, !!bound)), text, channel, pick ? {} : roles), label: none, row: null };
    }
    const owner = d.current().owner || null;
    // A request that may start a run and tags a task is in its task's project unless it names one
    // itself. BB Tasks is asked before routing, so the channel's projects and the owner's access are
    // checked against that project and not against the channel's own. A task BB Tasks cannot give
    // leaves the channel's project standing, and the gate says what is wrong with the task. With
    // starting off nothing is asked.
    let taskProject: string | null = null;
    if (d.starts && starter && (!bound || origin)) {
      const { spec } = parseMessage(context.seal.text(text), { workKeys: Object.keys(context.registry.work), keywords: channel.keywords, roles: pick ? {} : roles });
      taskProject = await taskProjectOf(spec, signal);
    }
    const c = await classifyInTime(context, {
      text, images, channel, author: e.authorId, source: 'discord', id: `discord:${e.id}`, record: 'later', createdAt: now(), dry: true, taskProject,
      // A mention is meant for the bot, and so is a number that answers its open question. Any
      // other reply in its thread is not, by being there: it needs a mention, a hashtag or a keyword.
      addressed: meant, roles: pick ? {} : roles,
    }, signal);
    // Not an answer to the open question, and not addressed to the bot by a mention: what routing
    // reads as chatter gets no reply; anything else is told how to answer the question.
    if (open && !pick) return c.outcome.kind === 'ignore' ? { state: 'ignored', why: c.outcome.why.join('; '), reply: null, label: none, row: c.row } : again();
    // The run this thread's first message started, if it did: nothing said in the thread reaches it.
    const run = bound && d.starts ? d.starts.store.get(bound.originMessageId) : null;
    // Why this message starts nothing, when starting is on. Only the owner's own channel message may
    // start a run, and only one that holds a word of the owner's own before its tags (`hasRequest`),
    // is addressed to the bot, and has no tag anywhere but at its end: a tag typed before the end was
    // not read, so the message named something it would not get. No work tag is needed (NM-3854): the
    // run goes where routing sends it, a tag first, then a learned rule, then the classifier. A
    // message is addressed to the bot when it mentions the bot, names its work in a tag, or is in a
    // channel that reads every message (Peter, 2026-12-14): there a request needs no @, and what the
    // classifier reads as chatter is ignored by routing. The start gate reads all of it again.
    //
    // All of it is read from the stored text, which the seal may have changed: a link only this
    // machine opens, a secret, an escape. What the seal took out could be a `#dry` or a tag, so a
    // message it changed starts nothing, whatever is left of it reads as. That is said before
    // anything the remaining text would be told, since the rest could be wrong about what was typed.
    // The classification seals the stored text once more; under a setting changed since, that can
    // change it now, and then it is no longer the text that was typed either.
    const unchanged = d.store.unchanged(e.id) && c.text === text && (!origin || d.store.unchanged(origin.id));
    // A pick starts its request only as the route to the work it picked: the tag it added was read as that work.
    const picks = !!origin && c.outcome.kind === 'route' && c.outcome.work === pick;
    const why: say.DryWhy | null = !on ? null
      : !starter ? 'not-owner'
        : c.askedDry ? 'asked-dry'
          : run && !picks ? 'thread-run'
            : bound && !picks ? 'thread'
              : !unchanged ? 'redacted'
                : !hasRequest(c.parsed.text) ? 'no-request'
                  : c.parsed.misplaced.length ? 'tag-place'
                    : e.mentioned !== true && c.parsed.spec.work === undefined && channel.trigger !== 'every' ? 'unaddressed' : null;
    // A question, or a request the classifier could not place, that would start a run as it is: the
    // harness seat takes it while it is available (NM-3936). Otherwise, or when its spawn fails, as before.
    // Only the owner's own words reach it, with no tag but a work tag: the harness thread runs with
    // full permissions, held back by its brief alone (`harness.ts`). A Discord reply carries context
    // (NM-3934) the harness thread would not see, so it routes as before.
    const seatKind = why === null && !bound && !e.reply && e.authorId === owner && onlyWork(c.parsed.spec) && d.harness && !d.starts?.store.get(e.id) ? harnessKind(c, context) : null;
    if (seatKind) {
      const taken = await harnessFor(e, c, seatKind, channel, Object.keys(context.registry.work), signal);
      if (taken) return taken;
    }
    // A new question is about the request just classified: this message, or the one a pick was applied to.
    const about = asked ? { request: asked.request, messageId: asked.messageId } : { request: e.text, messageId: e.id };
    const plain = (work: string) => firstSentence(criteriaFor(context.criteria, work)?.what ?? work);
    // Only a message this would start, had it named one route, may be told that sending it again with its tag
    // starts it. One not addressed to the bot is exactly that message: the tag addresses it.
    // A question asked now about a request in the channel is answered in the thread under it, where the number starts it.
    const plan = await replyFor(c, e.authorId, about, { on, mayStart: on && (why === null || why === 'unaddressed'), numberStarts: !bound, why, plain, reach: reachFor(channel, !!bound) }, signal);
    // Only the owner's word in the owner's own thread teaches routing: a collaborator's reply in their
    // run's thread, and the owner's in a collaborator's, label nothing.
    if (bound && bound.authorId === owner && e.authorId === owner) {
      // A correction counts only once the work it names has passed the registry and every route check:
      // the reply shows a route for exactly that work. A refused or unknown `#work` teaches nothing.
      const named = pick ?? c.parsed.spec.work;
      if (named && c.outcome.kind === 'route' && c.outcome.work === named) {
        // A pick labels the request its question was asked about. `#work` relabels the thread's first request.
        plan.learn = { messageId: asked ? asked.messageId : bound.originMessageId, by: bound.authorId, kind: asked ? 'choice' : 'reroute', toWork: named };
        // The question is answered.
        if (asked) plan.choice = null;
      }
    }
    if (!d.starts) return plan;
    // A start already made for this message: an earlier pass was cut off after its spawn call. Read BB; never start again.
    // A pick's start is its request's (`StartAsk.pick`): made by this number in a pass that was cut
    // off, or by another number handled at the same time. Either way the request has its one run.
    const made = d.starts.store.get(picks ? origin!.id : e.id);
    if (made) {
      // Whatever this pass classified, the message is about the run that exists: it opens no question.
      const { choice: _choice, ...rest } = plan;
      return { ...rest, ...(picks ? { choice: null } : {}), label: { work: made.work, task: made.task }, start: { requestId: made.requestId, outcome: await reconcile(made, null, signal) }, ...notesOf(picks ? null : contextOf(e, null)) };
    }
    if (!on || why !== null || c.outcome.kind !== 'route') return plan;
    // A reply in the channel carries the message it replies to and what was said before it (NM-3934).
    // A pick's request is the one its question was asked about, which was no reply.
    const said = picks ? null : contextOf(e, null);
    const ask: StartAsk = {
      message: picks ? origin! : askedOf(e), channel: channel.id, channelUpdatedAt: channel.updatedAt,
      route: c.outcome, projectTagged: c.parsed.spec.project !== undefined,
      // A pick answers the bot's own question, so its request is addressed to the bot, as it was classified.
      classified: { text: c.text, jev: c.jev, jevError: c.jevError, images, taskProject: c.taskProject, addressed: picks || e.mentioned === true },
      // The roles a pick's request mentioned are not kept, and its work is the one picked.
      ...(e.roles && !picks ? { roles: e.roles } : {}),
      ...(picks ? { pick: { holder: askedOf(e) } } : {}),
      ...(said ? { context: said.brief } : {}),
    };
    if (!picks) return startFor(claim, ask, { ...plan, ...notesOf(said) }, signal, rateLimited);
    // The request is in the channel its thread was opened in: Discord's word for that id, as for a new request.
    const kind = await d.kinds.of(bound!.parentChannelId, signal, true);
    if (signal.aborted) throw new Stopped('stopped');
    // The question is answered, whatever the gate says of the start.
    return startFor(claim, ask, { ...plan, choice: null }, signal, kind === 'rate-limited');
  }

  /**
   * The project of the task a request tags, from BB Tasks, when it names no project itself: a start
   * is in its task's project. Null when there is none, or BB Tasks could not give it; the gate then
   * says what is wrong with the task.
   */
  async function taskProjectOf(spec: { task?: string | undefined; project?: string | undefined }, signal: AbortSignal): Promise<string | null> {
    if (!spec.task || spec.project) return null;
    try { return (await bounded(d.starts!.tasks.facts(spec.task, signal), signal, TASKS_MS))?.bbProjectId ?? null; }
    catch (error) { if (signal.aborted) throw error; return null; }
  }

  /** The owner's `start`: the word alone, as a mention of the bot may come with it. */
  const isStart = (text: string) => /^\/?start[.!]?$/i.test(text.replace(/<@!?\d{1,20}>/g, '').trim());
  /** A request that names its work at most: no project, task, seat, model or effort. (`#dry` is `asked-dry`, or `spec.dry` of a text parsed as it is.) */
  const onlyWork = (spec: Parsed['spec']) => spec.project === undefined && spec.task === undefined && spec.seat === undefined && spec.model === undefined && spec.effort === undefined;

  /**
   * What the harness seat would do with a classified request, or null when it is none of its: a
   * question (a route to the registry's question work), or a request the classifier read and scored
   * below its threshold (a question about the work, or a route only the fallback work gave).
   */
  function harnessKind(c: Classification, context: IntakeContext): HarnessKind | null {
    const o = c.outcome;
    const questionWork = context.registry.questionWork ?? context.criteria.questionWork;
    if (o.kind === 'route' && o.work === questionWork) return 'answer';
    if (!c.jev?.work) return null;
    if (o.kind === 'choose' && !o.kinds) return 'scope';
    return o.kind === 'route' && o.source === 'jev' && o.confidence < context.threshold ? 'scope' : null;
  }

  /**
   * Spawns the harness thread for a request (`harness.ts`), filed under the project it was routed in.
   * Null when the seat is not available now, or BB did not take the spawn: the request then routes as before.
   */
  async function harnessFor(e: Envelope, c: Classification, kind: HarnessKind, channel: Channel, works: string[], signal: AbortSignal): Promise<Plan | null> {
    const o = c.outcome;
    if (o.kind !== 'route' && o.kind !== 'choose') return null;
    const model = await d.harness!.available(signal);
    if (!model) return null;
    const args = harnessSpawn({
      projectId: o.projectId, title: requestTitle({ text: c.text, channel: channel.name, task: null }),
      brief: harnessBrief(kind, c.text, works), model, requestId: e.id, channel: channel.id,
    });
    let id: string;
    try { id = await d.harness!.spawn(args, signal); }
    catch (error) {
      if (signal.aborted) throw error;
      return null;
    }
    if (signal.aborted) throw new Stopped('stopped');
    return {
      state: 'replied', why: `harness seat: ${kind === 'answer' ? 'answering' : 'scoping'} on ${HARNESS_PROVIDER} as ${id}`, reply: say.seatTaken(kind),
      label: { work: o.kind === 'route' && kind === 'answer' ? o.work : null, task: null }, row: c.row, harness: { bind: { harnessThreadId: id, kind } },
    };
  }

  /**
   * A reply in a thread the harness seat took (NM-3936). `start` starts the request the harness
   * thread scoped, when it has scoped one (`scopedFor`); anything else goes to the harness thread as
   * its next message, and its answer is posted when it has one. Nothing is taken while an answer is
   * still due. Null when the harness is not available now: the reply routes as before.
   */
  async function harnessReply(e: Envelope, claim: string, channel: Channel, bound: BoundThread, seat: HarnessRow, signal: AbortSignal): Promise<Plan | null> {
    const none = { work: null, task: null };
    const busy: Plan = { state: 'refused', why: 'harness seat: an answer is still due', reply: say.seatBusy(), label: none, row: null };
    if (isStart(e.text)) {
      const made = d.starts!.store.get(bound.originMessageId);
      if (made) return { state: 'replied', why: 'started', reply: null, label: { work: made.work, task: made.task }, row: null, start: { requestId: made.requestId, outcome: await reconcile(made, null, signal) } };
      if (seat.waiting) return busy;
      if (!seat.proposal) return { state: 'replied', why: 'harness seat: there is no scoped request to start', reply: say.seatNothing(), label: none, row: null };
      return scopedFor(e, claim, channel, bound, seat.proposal, signal);
    }
    // A Discord reply is not sent on: the message it replies to would not reach the harness thread (as for a run, `steer.ts`).
    if (e.reply) return { state: 'refused', why: 'harness seat: a Discord reply, and the message it replies to would not reach the harness thread', reply: say.seatReply(), label: none, row: null };
    if (seat.waiting) return busy;
    if (!await d.harness!.available(signal)) return null;
    let since: number;
    try { since = await d.harness!.send(seat, e.text, signal); }
    catch (error) {
      if (signal.aborted) throw error;
      if (error instanceof HarnessBusy) return busy;
      return { state: 'refused', why: `harness seat: BB did not take the message: ${safeReason(error)}`, reply: say.steered('steer-refused'), label: none, row: null };
    }
    return { state: 'replied', why: `harness seat: sent to ${seat.harnessThreadId}`, reply: null, label: none, row: null, harness: { wait: since } };
  }

  /**
   * The requester's `start` under a request the harness seat scoped. The run is the request's own,
   * started as a pick is (`StartAsk.pick`): the start record, the thread and the card are keyed by
   * the request, `start` holds the claim, and the start gate decides it as it decides any start. Its
   * request is the scoped text, routed by the work tag it ends with, and that text is its brief. It
   * starts only once the answer that showed it went out in full, and only as a work tag and words:
   * no project, task, model or seat the harness thread wrote is taken.
   */
  async function scopedFor(e: Envelope, claim: string, channel: Channel, bound: BoundThread, scoped: { text: string; from: string }, signal: AbortSignal): Promise<Plan> {
    const none = { work: null, task: null };
    const reach = reachFor(channel, true);
    const origin = d.store.origin(bound.originMessageId);
    const proposal = scoped.text;
    if (formOf(seatEventId(scoped.from)) !== 'full') return { state: 'refused', why: 'harness seat: the scoped request was not shown in full', reply: say.seatUnseen(), label: none, row: null };
    const refused = (why: string[], route?: Parameters<typeof say.refused>[3]): Plan => ({ state: 'refused', why: why.join('; '), reply: say.refused(why, true, reach, route), label: none, row: null });
    if (!origin || bound.discordThreadId !== origin.id) return refused(['this thread no longer follows its request; send it again in the channel']);
    let context: IntakeContext;
    try { context = await d.intake.context(signal); }
    catch (error) {
      if (signal.aborted) throw error;
      return { state: 'refused', why: SETUP_UNAVAILABLE, reply: say.setupUnavailable(true, reach), label: none, row: null };
    }
    if (context.seal.text(proposal) !== proposal) return refused([REDACTED]);
    const read = parseMessage(proposal, { workKeys: Object.keys(context.registry.work), keywords: channel.keywords, roles: {} });
    if (read.spec.work === undefined || read.spec.dry || !onlyWork(read.spec) || read.misplaced.length || !hasRequest(read.text)) return refused(['the scoped request must be words that end in one work tag, and nothing else']);
    const taskProject = await taskProjectOf(read.spec, signal);
    const images = keptCount(d.intake.images.of(origin.id));
    const classified = { text: proposal, jev: null, jevError: null, images, taskProject, addressed: true };
    const o = routeNow(context, classified, { channel, author: e.authorId, images, taskProject, roles: {} });
    if (o.kind !== 'route') return refused(o.kind === 'refused' ? o.why : ['nothing routes the scoped request to one kind of work'], o.kind === 'refused' ? o.route : undefined);
    // The request is in the channel its thread was opened in: Discord's word for that id, as for a new request.
    const kind = await d.kinds.of(bound.parentChannelId, signal, true);
    if (signal.aborted) throw new Stopped('stopped');
    const ask: StartAsk = {
      message: origin, channel: channel.id, channelUpdatedAt: channel.updatedAt, route: o, projectTagged: read.spec.project !== undefined,
      classified, pick: { holder: askedOf(e) },
    };
    const plan: Plan = { state: 'refused', why: 'not started', reply: null, label: { work: o.work, task: null }, row: null };
    return startFor(claim, ask, plan, signal, kind === 'rate-limited');
  }

  /**
   * The owner's spawn command in a run's thread (`spawn.ts`). Nothing classifies it: its request is
   * routed as a channel message with those tags is, without its `model:`, and the start gate decides
   * it in spawn mode. A command handled again after its spawn call reads BB and never calls again.
   */
  async function spawnFor(e: Envelope, claim: string, channel: Channel, bound: BoundThread, body: string, signal: AbortSignal): Promise<Plan> {
    const s = d.starts!;
    const none = { work: null, task: null };
    const reach = reachFor(channel, true);
    const refuse = (why: say.SpawnWhy): Plan => ({ state: 'refused', why: `not spawned: ${why}`, reply: say.spawnRefused(why, reach), label: none, row: null });
    // What was said in the thread before the command, and the message it replies to (NM-3934).
    const said = contextOf(e, bound);
    const made = s.store.get(e.id);
    if (made) return withChild(e, bound, { state: 'replied', why: 'spawned', reply: null, label: { work: made.work, task: made.task }, row: null, start: { requestId: made.requestId, outcome: await reconcile(made, null, signal) }, ...notesOf(said) }, signal);
    const settings = s.settings();
    if (!settings.on || !settings.spawns || (e.authorId !== (d.current().owner || null) && !settings.collaborators)) return refuse('off');
    const parent = s.store.get(bound.originMessageId);
    if (parent?.state !== 'confirmed' || !parent.runThreadId || bound.authorId !== e.authorId) return refuse('no-run');
    if (asksApproval(body)) return refuse('approval');
    if (!d.store.unchanged(e.id)) return refuse('redacted');
    let context: IntakeContext;
    try { context = await d.intake.context(signal); }
    catch (error) {
      if (signal.aborted) throw error;
      return { state: 'refused', why: SETUP_UNAVAILABLE, reply: say.setupUnavailable(true, reach), label: none, row: null };
    }
    if (context.seal.text(body) !== body) return refuse('redacted');
    const roles = tagRoles(e.roles, view());
    const read = parseMessage(body, { workKeys: Object.keys(context.registry.work), keywords: channel.keywords, roles });
    if (read.spec.dry) return refuse('asked-dry');
    if (!hasRequest(read.text)) return refuse('no-request');
    if (read.misplaced.length) return refuse('tag-place');
    const taskProject = await taskProjectOf(read.spec, signal);
    const images = keptCount(d.intake.images.of(e.id));
    // No work tag is needed (NM-3856): an untagged command's request is read by the classifier, as a
    // channel message's is, within the same deadline. A tag routes on its own and asks it nothing.
    const was = read.spec.work === undefined ? await jevInTime(context, read, channel, images, signal) : { jev: null, jevError: null };
    const o = spawnRoute(context, body, { channel, author: e.authorId, images, taskProject, roles }, was).outcome;
    // A spawn starts one child: a route to one work type, or nothing. Nothing asks which.
    if (o.kind !== 'route') {
      const why = o.kind === 'refused' ? o.why : ['nothing picked one kind of work for it; add a work tag at its end, such as #ui'];
      return { state: 'refused', why: why.join('; '), reply: say.refused(why, true, reach, o.kind === 'refused' ? o.route : undefined), label: none, row: null };
    }
    // The child's thread is opened in the channel the parent's thread is in: Discord's word for it, as for a new request.
    const kind = await d.kinds.of(bound.parentChannelId, signal, true);
    if (signal.aborted) throw new Stopped('stopped');
    const ask: StartAsk = {
      message: askedOf(e), channel: channel.id, channelUpdatedAt: channel.updatedAt, route: o, projectTagged: read.spec.project !== undefined,
      classified: { text: body, jev: was.jev, jevError: was.jevError, images, taskProject, addressed: true },
      ...(e.roles ? { roles: e.roles } : {}),
      spawn: { thread: bound.discordThreadId, origin: bound.originMessageId, runId: parent.runThreadId, projectId: parent.projectId },
      ...(said ? { context: said.brief } : {}),
    };
    const plan: Plan = { state: 'refused', why: 'not spawned', reply: null, label: { work: o.work, task: null }, row: null, ...notesOf(said) };
    return withChild(e, bound, await startFor(claim, ask, plan, signal, kind === 'rate-limited'), signal);
  }

  /**
   * A Retry press on the card of a run that failed or was stopped (NM-3888). Nothing classifies it:
   * its request is the one that run was started for, routed as a channel message is, to the work it
   * ran as when it named none, and the start gate decides it in retry mode. A press handled again
   * after its spawn call reads BB and never calls again. One that starts nothing says why in one line.
   */
  async function retryFor(e: Envelope, claim: string, channel: Channel, bound: BoundThread, signal: AbortSignal): Promise<Plan> {
    const s = d.starts!;
    const none = { work: null, task: null };
    // A suggested next action (NM-3896) is stored marked as one, with its own text; a retry with the run's request.
    const next = e.retry!.next === true;
    const refuse = (why: string): Plan => next
      ? { state: 'refused', why: `not started: ${why}`, reply: say.notFollowed(why), label: none, row: null }
      : { state: 'refused', why: `not retried: ${why}`, reply: say.notRetried(why), label: none, row: null };
    const made = s.store.get(e.id);
    if (made) return withChild(e, bound, { state: 'replied', why: next ? 'followed up' : 'retried', reply: null, label: { work: made.work, task: made.task }, row: null, start: { requestId: made.requestId, outcome: await reconcile(made, null, signal) } }, signal, true, next);
    const before = s.store.get(bound.originMessageId);
    if (!retryPossible(bound) || !before || before.runThreadId !== e.retry!.runId || bound.authorId !== e.authorId) return refuse(next ? 'this run can no longer start a follow-up from Discord' : 'this run can no longer be retried from Discord');
    if (!d.store.unchanged(e.id)) return refuse(REDACTED);
    let context: IntakeContext;
    try { context = await d.intake.context(signal); }
    catch (error) {
      if (signal.aborted) throw error;
      return refuse('the routing setup could not be read');
    }
    const reading = { workKeys: Object.keys(context.registry.work), keywords: channel.keywords, roles: {} };
    // A retry: the run's own work stands for a request that named none, so what a pick, a rule or the
    // classifier gave it then is not asked again. A follow-up is new words, routed as a typed request
    // is: a tag on its own, and otherwise the classifier, within the same deadline. It carries no image.
    const tagged = (words: string) => parseMessage(words, reading).spec.work === undefined ? `${words} #${before.work}` : words;
    let text = next ? e.text : tagged(e.text);
    if (context.seal.text(text) !== text) return refuse(REDACTED);
    let read = parseMessage(text, reading);
    const taskProject = await taskProjectOf(read.spec, signal);
    const images = next ? 0 : keptCount(d.intake.images.of(bound.originMessageId));
    const was = next && read.spec.work === undefined ? await jevInTime(context, read, channel, images, signal) : { jev: null, jevError: null };
    let classified = { text, jev: was.jev, jevError: was.jevError, images, taskProject, addressed: true };
    const under = { channel, author: e.authorId, images, taskProject, roles: {} };
    let o = routeNow(context, classified, under);
    // A button cannot answer which kind of work it is: an untagged follow-up nothing routes to one goes
    // to the work the run it follows ran as, as a retry does.
    if (next && o.kind !== 'route' && o.kind !== 'refused' && read.spec.work === undefined) {
      text = tagged(e.text);
      read = parseMessage(text, reading);
      classified = { text, jev: null, jevError: null, images, taskProject, addressed: true };
      o = routeNow(context, classified, under);
    }
    if (o.kind !== 'route') return refuse(o.kind === 'refused' ? o.why.join('; ') : 'nothing routes it to one kind of work now');
    // The new run's thread is opened in the channel the old run's thread is in: Discord's word for it, as for a new request.
    const kind = await d.kinds.of(bound.parentChannelId, signal, true);
    if (signal.aborted) throw new Stopped('stopped');
    const ask: StartAsk = {
      message: askedOf(e), channel: channel.id, channelUpdatedAt: channel.updatedAt, route: o, projectTagged: read.spec.project !== undefined, classified,
      retry: { thread: bound.discordThreadId, origin: bound.originMessageId, runId: e.retry!.runId, ...(next ? { next } : {}) },
    };
    const plan: Plan = { state: 'refused', why: next ? 'not started' : 'not retried', reply: null, label: { work: o.work, task: null }, row: null };
    return withChild(e, bound, await startFor(claim, ask, plan, signal, kind === 'rate-limited'), signal, true, next);
  }

  /**
   * A spawn's or a retry's plan with the new run's own Discord thread: opened once BB confirmed the
   * start, while the command may still be answered. A start that waits (`later`) opens it when it has started.
   */
  async function withChild(e: Envelope, bound: BoundThread, plan: Plan, signal: AbortSignal, retry = false, next = false): Promise<Plan> {
    const later = plan.later;
    if (later) return { ...plan, later: async () => withChild(e, bound, await later(), signal, retry, next) };
    const as = { ...(retry ? { retry } : {}), ...(next ? { next } : {}) };
    if (plan.start?.outcome.kind !== 'confirmed' || allowed(askedOf(e), view()) || !d.openChild) return { ...plan, spawned: { parent: bound, child: null, ...as } };
    const name = say.threadName({ title: titleOf(e, homeOf(e)?.name ?? 'channel', plan.label.task) });
    const child = await d.openChild(e.id, bound.parentChannelId, name, signal);
    if (signal.aborted) throw new Stopped('stopped');
    return { ...plan, spawned: { parent: bound, child, ...as } };
  }

  /**
   * Asks Discord the time for the open start window when it has none yet. The call is made after the
   * window opened, so the time Discord answers with is not before the opening, by Discord's clock:
   * what a message's own Discord time is held against (`startGate`). Run when a window opens, and
   * again before a start is decided in case that first call got no answer.
   */
  async function anchor(signal: AbortSignal): Promise<void> {
    const open = d.store.windows.current();
    if (!d.starts || !open || open.discordAt !== null) return;
    const at = await d.starts.discordTime(signal);
    if (at !== null) d.store.windows.anchor(open.seq, at);
  }

  /** Reads what the start gate needs from outside, then decides and makes the spawn call in one turn. */
  async function startFor(claim: string, ask: StartAsk, plan: Plan, signal: AbortSignal, rateLimited: boolean): Promise<Plan> {
    await anchor(signal);
    await settleUnshown(signal);
    const first = await attempt(claim, ask, plan, signal, rateLimited);
    if (first.kind === 'plan') return first.plan;
    // A start on a spaced provider while its last spawn has not started: it waits (bounded) off the
    // worker, then reads and decides again, since everything the gate read may be old by then.
    return {
      ...plan,
      later: async () => {
        let next: Attempt = first;
        while (next.kind === 'wait') {
          await spacing.wait(next.provider, signal);
          next = await attempt(claim, ask, plan, signal, rateLimited);
        }
        return next.plan;
      },
    };
  }

  type Attempt = { kind: 'plan'; plan: Plan } | { kind: 'wait'; provider: string };
  /**
   * Reads, decides, and when the verdict is a start that need not wait, reserves it and makes the
   * spawn call. The gate's verdict, the wait check and the reservation are one synchronous step, so a
   * start waiting off the worker and one the worker is deciding can never both pass a cap or both
   * find a spaced provider free.
   */
  async function attempt(claim: string, ask: StartAsk, plan: Plan, signal: AbortSignal, rateLimited: boolean): Promise<Attempt> {
    const { facts, began } = await startFacts(ask.route.task, ask.message.authorId, ask.spawn?.runId ?? ask.retry?.runId ?? null, signal);
    if (signal.aborted) throw new Stopped('stopped');
    const verdict = decide(ask, facts, rateLimited);
    if (verdict.kind === 'start' && SPACED_PROVIDERS.has(verdict.plan.provider) && spacing.pending(verdict.plan.provider)) return { kind: 'wait', provider: verdict.plan.provider };
    return { kind: 'plan', plan: await launch(claim, ask, plan, { verdict, began }, signal) };
  }

  /** Reserves and makes the spawn call for a decided start, with nothing awaited between the decision and the call. */
  async function launch(claim: string, ask: StartAsk, plan: Plan, decided: { verdict: ReturnType<typeof startGate>; began: number }, signal: AbortSignal): Promise<Plan> {
    const s = d.starts!;
    const route = ask.route;
    // A suggested next action is refused in the words a typed request is (NM-3896); a retry in its own.
    const refused = (why: string, cap?: string): Plan => ({ ...plan, state: 'refused', why: `not started: ${why}${cap ? ` (cap: ${cap})` : ''}`, reply: ask.retry && !ask.retry.next ? say.notRetried(why) : say.notStarted(why, route, reachFor(d.intake.channels.get(ask.channel), !!ask.pick || !!placeOf(ask.message.channelId, view()).bound)) });
    const { verdict, began } = decided;
    if (verdict.kind === 'revoked') return { ...plan, state: verdict.state, why: verdict.why, reply: null };
    if (verdict.kind === 'refused') return refused(verdict.why, verdict.cap);
    const requestId = verdict.plan.requestId;
    const args = spawnRequest(verdict.plan);
    const reserved = s.store.reserve(verdict.plan, claim, ask.pick?.holder.id);
    if (reserved === 'lost') throw new Error('The message is no longer this pass\'s to settle');
    if (reserved === 'exists') return { ...plan, start: { requestId, outcome: await reconcile(s.store.get(requestId)!, null, signal) } };
    // The last thing before the call: how old the reading the gate decided on is now. The gate read
    // the registry and the reservation was written since it was taken, and either can be slow. Past
    // the limit no call is made, so the reservation is taken back. Nothing comes between this and the call.
    if (mono() - began > FRESH_MS) {
      s.store.unreserve(requestId);
      return refused(SLOW);
    }
    if (SPACED_PROVIDERS.has(verdict.plan.provider)) spacing.spawned(verdict.plan.provider);
    const call = s.threads.spawn(args);
    let outcome: SpawnOutcome;
    try {
      outcome = { kind: 'confirmed', threadId: (await bounded(call, signal, d.spawnMs ?? SPAWN_MS)).id };
      if (SPACED_PROVIDERS.has(verdict.plan.provider)) spacing.named(verdict.plan.provider, outcome.threadId);
    } catch (error) {
      // Stopping: the record stays `sent`, the message is handled again, and that pass reads BB.
      if (signal.aborted) throw error;
      outcome = await reconcile(s.store.get(requestId)!, error, signal);
    }
    return { ...plan, label: { work: route.work, task: verdict.plan.task }, start: { requestId, outcome } };
  }

  /**
   * Decides on what was just read, with nothing awaited between the gate and its caller's spawn
   * call: the gate reads every setting and record as it is now, and the request is routed again
   * under them, with the classifier's answer as given.
   */
  function decide(ask: StartAsk, facts: StartFacts, rateLimited: boolean) {
    const s = d.starts!;
    const routing = facts.projects && d.intake.routeContext(facts.projects);
    const channelNow = placeOf(ask.message.channelId, view()).channel;
    // The tagged task's project as BB Tasks just gave it. A task that cannot be read now, or is gone,
    // keeps the project it was routed under, so the gate's own check of the task says what is wrong with it.
    const taskNow = facts.task === undefined ? null : facts.task === null || facts.task === 'unreadable' ? ask.classified.taskProject : facts.task.bbProjectId;
    const under = channelNow && { channel: channelNow, author: ask.message.authorId, images: ask.classified.images, taskProject: taskNow, roles: tagRoles(ask.roles, view()) };
    const routeAgain = routing && under ? (ask.spawn ? spawnRoute(routing, ask.classified.text, under, ask.classified).outcome : routeNow(routing, ask.classified, under)) : null;
    // A spawn's thread is opened in the channel its parent's thread is in: that is the channel Discord's word is needed for.
    const where = ask.spawn || ask.retry ? placeOf(ask.message.channelId, view()).bound?.parentChannelId ?? ask.message.channelId : ask.message.channelId;
    const verdict = startGate(ask, facts, {
      routeNow: routeAgain, unchanged: d.store.unchanged(ask.message.id) && (!ask.pick || d.store.unchanged(ask.pick.holder.id)),
      settings: s.settings(), owner: d.current().owner || null, gate: view(),
      person: id => d.intake.people.get(id), registry: () => d.intake.registryNow(), starts: s.store, window: d.store.windows,
      running: d.current().running, kind: d.kinds.known(where) ?? (rateLimited ? 'rate-limited' : null),
    });
    return verdict;
  }

  /**
   * The last spawn on each spaced provider this load made (`SPACED_PROVIDERS`): when it went out, on the
   * forward-only clock, and the thread BB named for it. Kept in memory only: after a reload nothing
   * waits, and a wait never outlasts `SPACING_MS` from that spawn.
   */
  const spacing = (() => {
    const last = new Map<string, { at: number; threadId: string | null; started: boolean }>();
    const limit = () => d.spacingMs ?? SPACING_MS;
    return {
      spawned(provider: string) { last.set(provider, { at: mono(), threadId: null, started: false }); },
      named(provider: string, threadId: string) { const l = last.get(provider); if (l) l.threadId = threadId; },
      /** The provider's last spawn has not been seen started, and its wait has not run out. */
      pending(provider: string): boolean {
        const l = last.get(provider);
        return !!l && !l.started && mono() - l.at < limit();
      },
      /** Waits until BB shows the provider's last spawned thread started, gone, or the wait runs out. */
      async wait(provider: string, signal: AbortSignal) {
        const l = last.get(provider);
        while (l && !l.started && mono() - l.at < limit()) {
          if (l.threadId) {
            try {
              const t = await bounded(d.starts!.threads.get({ threadId: l.threadId }), signal, Math.max(1, limit() - (mono() - l.at))) as { status?: unknown };
              if (typeof t.status === 'string' && !NOT_STARTED.has(t.status)) { l.started = true; break; }
            } catch (error) {
              if (signal.aborted) throw error;
              if (isGone(error)) { l.started = true; break; }
            }
          }
          await sleep(Math.min(250, Math.max(1, limit() - (mono() - l.at))), undefined, { signal });
        }
        if (l) l.started = true;
      },
    };
  })();

  /** Which request each of this plugin's threads read so far was started for (`findRun`). Lasts this load. */
  const known = new Map<string, string>();

  /**
   * Settles a start whose answer this pass does not have by reading BB. `error` is what the spawn
   * call threw, or null when an earlier pass made the call. A thread BB shows confirms it. Anything
   * else leaves it unknown, an error included: nothing tells BB's refusal from a lost answer, and a
   * request still on its way can create the thread after this read (`starts.ts`).
   */
  async function reconcile(record: StartRecord, error: unknown, signal: AbortSignal): Promise<SpawnOutcome> {
    if (record.state === 'confirmed' && record.runThreadId) return { kind: 'confirmed', threadId: record.runThreadId };
    const found = await findRun(d.starts!.threads, record, signal, known);
    if (signal.aborted) throw new Stopped('stopped');
    if (found.kind === 'found') return { kind: 'confirmed', threadId: found.threadId };
    return { kind: 'unknown', detail: error === null ? 'an earlier pass was cut off after its spawn call' : `BB did not confirm it: ${safeReason(error)}` };
  }

  /**
   * Before a start is decided, each earlier start BB had not shown is looked for in BB again. One BB
   * shows now is confirmed: from then on it counts as a run going only while BB shows its thread
   * working. One BB still does not show keeps its place. A cleared start is not looked for: if its
   * thread appears, BB's working threads count it, by the request and channel written on it.
   */
  async function settleUnshown(signal: AbortSignal) {
    const s = d.starts!;
    for (const record of s.store.unshown()) {
      const found = await findRun(s.threads, record, signal, known);
      if (signal.aborted) throw new Stopped('stopped');
      if (found.kind === 'found') s.store.confirm(record.requestId, found.threadId, now());
    }
  }

  /**
   * Everything the gate needs from outside, read twice, one reading straight after the other, just
   * before it: the machine list, BB's projects, the logins on the sender's machine, the tagged task with the live
   * state of each thread attached to it, and this plugin's working threads, together.
   *
   * The gate decides on the second reading, and only when it shows what the first showed. A fact
   * that changed while another was still being read (a login that expired behind a slow machine
   * list, a task taken behind a slow login read) differs between the two, so it refuses. What two
   * readings cannot show is a change made after the second began: no read of BB is one step with the
   * spawn call. `began` is when the second reading began, on a clock that only goes forward. The
   * spawn call is made only while that reading is no older than `FRESH_MS` (`startFor`), so that is
   * the longest such a change can go unseen.
   */
  async function startFacts(taskKey: string | null, author: string, parentRun: string | null, signal: AbortSignal): Promise<{ facts: StartFacts; began: number }> {
    const s = d.starts!;
    const failed = <T>(fallback: T) => (e: unknown): T => { if (signal.aborted) throw e; return fallback; };
    const read = async () => {
      const began = mono();
      const late = () => mono() - began > FRESH_MS;
      const hostId = d.intake.people.get(author)?.hostId ?? null;
      // The task, then which of its attached threads BB shows working now: BB's word, not BB Tasks' record of it.
      const taskNow = async (key: string): Promise<StartFacts['task']> => {
        const task = await bounded(s.tasks.facts(key, signal), signal, TASKS_MS);
        if (!task) return null;
        const working = await workingAmong(s.threads, task.threads, signal);
        return working ? { ...task, working } : 'unreadable';
      };
      const [hosts, projects, logins, task, working, catalog, overLimit, parent] = await Promise.all([
        s.hosts(signal).catch(failed(null)),
        d.intake.projectsNow(signal).catch(failed(null)),
        hostId ? (d.logins ? d.logins(hostId, signal) : Promise.resolve(null)).then(l => ({ hostId, logins: l })) : Promise.resolve(null),
        taskKey ? taskNow(taskKey).catch(failed<'unreadable'>('unreadable')) : Promise.resolve(undefined),
        workingThreads(s.threads, signal, late),
        // Read for FV-42, and bounded by `FRESH_MS`: a reading that takes longer is too old to start
        // on, so the worker does not wait longer for either. Past it the list counts as unreadable and
        // the usage as no limit.
        bounded(s.catalog(signal), signal, FRESH_MS).catch(failed(null)),
        hostId && s.usage ? bounded(s.usage(hostId, signal), signal, FRESH_MS).then(u => [...(u ?? [])].sort()).catch(failed<string[]>([])) : Promise.resolve([] as string[]),
        // A spawn's parent run, as BB has it now (`Steering.runState`): read with the rest, so it is compared too.
        parentRun === null ? Promise.resolve(undefined) : d.steer ? d.steer.runState(parentRun, signal) : Promise.resolve(null),
      ]);
      if (signal.aborted) throw new Stopped('stopped');
      // What the gate reads of them, in one fixed order, so two readings compare as text.
      const shown = JSON.stringify({
        host: hosts && (hosts.find(h => h.id === hostId) ?? null),
        projects: projects && projects.map(p => [p.id, p.name]).sort(),
        logins: logins && [logins.hostId, logins.logins && [...logins.logins].map(([id, l]) => [id, l.status]).sort()],
        task: task === undefined ? 'untagged' : task === null || task === 'unreadable' ? task : [task.taskId, task.key, task.bbProjectId, [...task.working].sort()],
        working: working && working.map(w => [w.threadId, w.channel, w.taskId]).sort(),
        catalog: catalog && Object.entries(catalog).map(([id, p]) => [id, 'error' in p ? p.error : p.models.map(m => [m.model, m.efforts, m.defaultEffort ?? null, m.bbDefault ?? null])]).sort(),
        overLimit,
        parent: parent ?? 'none',
      });
      return { facts: { hosts, projects, logins, task, working, catalog, overLimit, ...(parent === undefined ? {} : { parent }) }, shown, began, took: mono() - began };
    };
    const first = await read();
    const second = await read();
    return { facts: { ...second.facts, changed: first.shown !== second.shown, stale: second.took > FRESH_MS }, began: second.began };
  }

  /** The classifier's answers for an untagged spawn command, within the deadline a classification has; none past it. */
  async function jevInTime(context: IntakeContext, parsed: Parsed, channel: Channel, images: number, signal: AbortSignal): Promise<{ jev: JevAnswers | null; jevError: string | null }> {
    const call = new AbortController();
    try {
      return await bounded(askJev(context, parsed, channel, images, AbortSignal.any([signal, call.signal])), signal, d.classifyMs ?? CLASSIFY_MS);
    } catch (error) {
      if (!(error instanceof Stopped) || error.reason !== 'deadline') throw error;
      call.abort();
      return { jev: null, jevError: 'Jev did not answer in time' };
    }
  }

  /**
   * Classifies within the deadline. A classifier that has not answered by then is cut off and the
   * message is classified again without it, exactly as when it is unavailable: the explicit `#work`,
   * a keyword question or a refusal.
   */
  async function classifyInTime(context: IntakeContext, input: Omit<Parameters<typeof classify>[1], 'signal'>, signal: AbortSignal): Promise<Classification> {
    const limit = d.classifyMs ?? CLASSIFY_MS;
    const call = new AbortController();
    try {
      return await bounded(classify(context, { ...input, signal: AbortSignal.any([signal, call.signal]) }), signal, limit);
    } catch (error) {
      if (!(error instanceof Stopped) || error.reason !== 'deadline') throw error;
      call.abort();
      const silent: JevClient = { ask: async () => { throw new JevError('Jev did not answer in time', 'unavailable'); } };
      return bounded(classify({ ...context, jev: context.jev ? silent : null }, { ...input, signal }), signal, limit);
    }
  }

  /**
   * The sender's machine, and each shown seat whose provider is not signed in there: a dry reply
   * names the login a start would need, so it is known before starting runs is on.
   */
  async function machineNote(author: string, shown: { work: string; seats: { seat: string; provider: string }[] }[], signal: AbortSignal): Promise<say.MachineNote> {
    const person = d.intake.people.get(author);
    if (!person) return { none: 'no-record' };
    if (!person.hostId) return { none: 'no-machine' };
    const hostId = person.hostId;
    if (!d.logins) return { hostId };
    const logins = await d.logins(hostId, signal);
    const needs = shown.flatMap(o => o.seats.map(s => loginProblem(logins, { provider: s.provider, seat: s.seat, work: o.work })));
    return { hostId, logins: [...new Set(needs.filter(n => n !== null))] };
  }

  /**
   * What the bot would say about this classification. Nothing here starts anything: a route that may
   * start gets this dry reply first, and `startFor` replaces it. A question's answer starts a run only
   * as a pick (`planFor`), which is routed and gated like any request.
   */
  async function replyFor(
    c: Classification, author: string, about: { request: string; messageId: string },
    live: { on: boolean; mayStart: boolean; numberStarts: boolean; why: say.DryWhy | null; plain: (work: string) => string; reach: say.Reach }, signal: AbortSignal,
  ): Promise<Plan> {
    const o = c.outcome;
    const row = c.row;
    // A tag before the end was not read, and every reply to such a message says so: a refusal and a
    // question here, a route in its own lines (`dryRoute`, and the route's `why`). A summary shows no
    // reason of a route, so a route's summary gets the line too.
    //
    // The name of the reply's thread is made of the route's work, a registry key, and of no task: a
    // `task:` tag's value is the message's until BB Tasks has given the task, which only a start
    // asks for (`startFor`), and nothing of a message is written into a name the bot posts.
    const placed = (reply: say.Reply) => say.withNotRead(reply, c.parsed.misplaced);
    if (o.kind === 'refused') return { state: 'refused', why: o.why.join('; '), reply: placed(say.refused(o.why, live.on, live.reach, o.route)), label: { work: null, task: null }, row };
    if (o.kind === 'choose') {
      const options = o.options.map(x => x.work);
      const base = { why: options.join(' or '), label: { work: null, task: null }, row };
      // Only the owner's replies are read in a thread that started no run, so only the owner is asked
      // for one. A collaborator who may start runs is told that sending it again with its tag starts it.
      const machine = await machineNote(author, o.options, signal);
      if (author !== (d.current().owner || null)) return { ...base, state: 'replied', reply: placed(say.twoRoutes(o.options, machine, live.on, live.reach, live.mayStart && o.options.every(x => x.seats.length === 1))) };
      // The owner's number under a question about their channel request starts it (NM-3886), and the
      // question says so only when every option runs on one seat: the start gate refuses paired work.
      // A question about a later message in the thread says the request sent again with its tag starts
      // it. Every channel starts every work type, so the channel is not asked.
      const startable = o.options.every(x => x.seats.length === 1);
      const does: say.AnswerDoes = !live.mayStart ? 'dry' : !startable ? 'paired' : live.numberStarts ? 'start' : 'resend';
      // Only a question that says its answer starts the request can be answered into a run (`OpenChoice.starts`).
      const choice = { options, ...about, ...(does === 'start' ? { starts: true } : {}) };
      // One button per option: a press is the owner's number (`choice.ts`).
      const buttons = workButtons(options, about.messageId);
      // Nothing read what the request means: the question names the kinds of work in plain words, and no classifier.
      if (o.kinds) return { ...base, state: 'asked', reply: placed(say.pickKind(o.options, live.plain, machine, does, live.on, live.reach)), choice, buttons };
      return { ...base, state: 'asked', reply: placed(live.on ? say.unsure(o.options, live.plain, live.reach, does) : say.question(o.options, machine, live.reach, does)), choice, buttons };
    }
    if (o.kind !== 'route') return { state: 'ignored', why: o.why.join('; '), reply: null, label: { work: null, task: null }, row };
    return {
      state: 'replied', why: `would route ${o.work} → ${o.seats.map(s => s.seat).join(' + ')}`,
      reply: say.notReadInSummary(say.dryRoute(o, await machineNote(author, [o], signal), live.why, live.reach, c.parsed.misplaced), c.parsed.misplaced, live.why), label: { work: o.work, task: null }, row,
    };
  }

  /**
   * The owner said which work an earlier request was, by picking from the question or by naming it
   * in a reply. The signal goes on that request, so learning reads it as the request's label.
   */
  function learn(given: NonNullable<Plan['learn']>) {
    const original = `discord:${given.messageId}`;
    const before = d.intake.ledger.get(original);
    if (!before) return;
    const o = before.outcomeValue;
    const fromWork = o.kind === 'route' ? o.work : o.kind === 'choose' ? o.options[0]?.work ?? null : null;
    if (given.kind === 'reroute' && fromWork === given.toWork) return;
    d.intake.ledger.signal(original, { kind: given.kind, toWork: given.toWork, fromWork, by: given.by, at: now() });
  }

  /**
   * Records a spawn call's outcome and returns what the message says and how it settles, from the
   * record as it stands after. The reply is fixed text made of the record's trusted fields: the
   * route, the task, the BB thread. Nothing the run writes is ever repeated into Discord.
   */
  function applyStart(start: NonNullable<Plan['start']>): { state: Settled; why: string; reply: say.Reply; record: StartRecord } {
    const s = d.starts!.store;
    const o = start.outcome;
    if (o.kind === 'confirmed') s.confirm(start.requestId, o.threadId, now());
    else s.unknown(start.requestId, o.detail);
    const r = s.get(start.requestId);
    if (!r) throw new Error('The start record is missing');
    s.prune(r.sentAt);
    if (r.state === 'confirmed' && r.runThreadId) {
      return {
        record: r, state: 'started', why: `started ${r.work} → ${r.seat} on ${r.hostId} as ${r.runThreadId}`,
        reply: say.started({ work: r.work, seat: r.seat, model: r.model, effort: r.effort, task: r.task, replies: d.starts!.settings().replies, moved: r.moved }),
      };
    }
    // Not `started`: nothing shows it did. Not `refused` either: it may have.
    // A seat on another provider than Claude Code and Codex had its tier and effort checked when it was saved, not now: name it.
    const check = FIRST_PROVIDERS.has(r.provider) ? null : { seat: r.seat, provider: r.provider };
    return {
      record: r, state: 'unconfirmed', why: `start not confirmed: ${r.detail ?? 'no answer from BB'}${check ? `; check seat ${check.seat} on ${check.provider} on the Seats page` : ''}`,
      reply: say.unconfirmed({ hostId: r.hostId, title: r.title, task: r.task, requestId: r.requestId, check }),
    };
  }

  /** What a confirmed spawn says where it was typed: what runs, and its own thread, or that it has none. */
  const spawnedReply = (r: StartRecord, child: { threadId: string; guildId: string } | null, retry = false, next = false): say.Reply => (next ? say.followed : retry ? say.retried : say.spawned)({
    work: r.work, seat: r.seat, model: r.model, effort: r.effort, task: r.task, moved: r.moved,
    link: child && { guildId: child.guildId, threadId: child.threadId, to: 'child' },
  });

  /**
   * Everything a handled message does, in one transaction. The gate's settings check runs again
   * here: a pause, a removed sender or a moved channel since the message arrived settles it with no
   * reply and no record, unless a start was made: its run exists, so its record and reply are kept,
   * and the reply row meets the same check again when it is sent. A throw undoes all of it and leaves
   * the message as it was.
   *
   * `place` is where the message was found when it was handled: its channel record, and the bot's
   * thread if it was sent in one. A reply goes to the thread that follows from it and nowhere else:
   * the thread the message was sent in, or a thread of its own under the message. The record is not
   * looked up again to decide it, so a record that moved while a start was in flight sends the reply
   * to no other place; and there is no case in which a reply is posted in the channel itself.
   */
  function commit(e: Envelope, claim: string, plan: Plan, place: { channel: Channel; bound: BoundThread | null } | null = null, enrollment?: RegisterEnrollment): Handled {
    let afterCommit: (() => void) | undefined;
    const result = d.store.transaction(() => {
      const revoked = plan.start ? null : allowed(askedOf(e), view());
      const started = plan.start ? applyStart(plan.start) : null;
      // A spawn BB confirmed is said where it was typed with a link to its own thread; its Started goes in that thread.
      const spawned = plan.spawned && started?.state === 'started' ? plan.spawned : null;
      const made = spawned && started ? spawnedReply(started.record, spawned.child, spawned.retry, spawned.next) : started ? started.reply : plan.reply;
      // What a start could not give its run is said with it (NM-3934).
      const reply = started?.state === 'started' && made && plan.notes ? { full: [...made.full, ...plan.notes.full], summary: [...made.summary, ...plan.notes.summary] } : made;
      // A retry that made no start gives the run its retry back, so Retry can be pressed again.
      if (e.retry && !plan.start) d.claims?.release(retryClaim(e.retry.runId), `retry:${e.id}`);
      const done: Handled = revoked ? { action: revoked.state, why: revoked.why } : started ? { action: started.state, why: started.why } : { action: plan.state, why: plan.why };
      if (!d.store.settle(e.id, claim, done.action, done.why, now())) throw new Error('The message is no longer this pass\'s to settle');
      const lane = e.where === 'channel' ? e.id : e.channelId;
      // A press is no Discord message: it got no 👀 and gets no ending.
      const ends = (mark: ReactionState | null) => { if (!e.press && !e.retry) end(e, lane, mark); };
      // No longer to be answered (a pause, a removed sender, a trigger set to mentions): nothing is
      // said, and the 👀 comes off, so the message does not look like it is still being read.
      if (revoked) { ends(null); return done; }
      if (plan.row) d.intake.ledger.record(plan.row);
      if (plan.learn) learn(plan.learn);
      // The harness seat (NM-3936): the request's thread follows the harness thread, or this message's answer is the one due.
      const seat = plan.harness;
      if (seat && 'bind' in seat && !place?.bound) d.harness?.bind({ discordThreadId: e.id, harnessThreadId: seat.bind.harnessThreadId, kind: seat.bind.kind, authorId: e.authorId });
      if (seat && 'wait' in seat && place?.bound) d.harness?.wait(place.bound.discordThreadId, e.id, seat.wait);
      // Nothing to say (read as chatter): the 👀 comes off.
      if (reply === null) { ends(null); return done; }
      if (!place) throw new Error('A reply was planned for a message with no place to reply in');
      // The thread is named for what the request asks: the name its run has in BB, when it has one.
      const target: ReplyTarget = place.bound
        ? { threadId: place.bound.discordThreadId, under: null }
        : { threadId: e.id, under: { channelId: e.channelId, label: { title: titleOf(e, place.channel.name, plan.label.task) } } };
      // A thread started on a message has the message's id, so the binding can be written before Discord is asked.
      if (!place.bound && plan.bind !== false && d.store.bind({ discordThreadId: e.id, originMessageId: e.id, channel: place.channel.id, parentChannelId: e.channelId, authorId: e.authorId, request: e.text }, now())) {
        afterCommit = enrollment?.([e.id]);
      }
      if (plan.choice !== undefined) d.store.setChoice(target.threadId, plan.choice);
      // A spawned run's own thread, bound to the command: its card, its replies and its final reply go there.
      const child = spawned?.child;
      if (child && started && d.store.bind({ discordThreadId: child.threadId, originMessageId: e.id, channel: place.channel.id, parentChannelId: spawned.parent.parentChannelId, authorId: e.authorId, request: e.text }, now())) {
        d.childBound?.(child.threadId);
        afterCommit = enrollment?.([child.threadId]);
        const first = say.childStarted(started.reply, { guildId: child.guildId, threadId: spawned.parent.discordThreadId, to: spawned.next ? 'followed' : spawned.retry ? 'retried' : 'parent' });
        d.delivery.postPayloads(childEventId(e.id), replyLane(child.threadId), BOT, replyPayloads(first, now(), { threadId: child.threadId, under: null }, d.intake.seal), new Map());
      }
      // A question's buttons go with the question itself, never with what a start says in its place.
      enqueue(e.id, reply, target, reply === plan.reply ? plan.buttons : []);
      // After the reply, in its lane: the reaction changes only once the reply went out.
      ends(ENDS[done.action]);
      return done;
    });
    afterCommit?.();
    if (plan.harness) d.harnessChanged?.();
    // The old run's card: Retry stays off it after a start, and comes back after a refusal.
    if (e.retry) void d.steer?.redraw(e.channelId).catch(() => undefined);
    return result;
  }

  /**
   * Queues the ending of every settled message that has its 👀 queued and no ending (`store.unended`):
   * one whose handling failed, was cut off too often, or whose stored form could not be read. None of
   * those passes through `commit`, so the service calls this after each, and when it starts. Returns
   * how many it ended.
   */
  function endUnended(): number {
    const ended = d.store.transaction(() => {
      const open = d.store.unended(now() - UNENDED_MS);
      for (const m of open) end(m, laneOf(m), ENDS[m.state]);
      return open.length;
    });
    if (ended) d.queued?.();
    return ended;
  }

  /**
   * Asked when a queued row is about to be sent: whether it goes. Null sends it. `refuse` fails it.
   *
   * Every row has to write where its request lives, whatever built it: a reply into the thread under
   * the request's own message or into the bot's thread it was posted in, or a reaction on the request
   * itself. Any other place is refused. A request in a channel has to be in one Discord has said is a
   * text or announcement channel: once Discord has said it is anything else, nothing is written
   * there, and until Discord has said, the queue has the transport ask and waits for the answer
   * before this is asked (`place`), so nothing is awaited between this answer and the request.
   *
   * A reply, and every reaction the bot puts on, then meets the gate's check on the message it
   * answers, with the channel as it is now: paused, the sender, the channel record and its trigger.
   * So nothing is said to, or put on, a message the bot would not read if it arrived now.
   *
   * Taking the bot's own 👀 off is the exception: it answers nobody, and it is how a message that
   * will not be answered stops looking as if it were being read. It goes whatever the settings are
   * now, and only if the 👀 may be on the message: a 👀 no request was ever made for needs no taking off.
   *
   * The final reply of the run a request started (`~run`, `run-replies.ts`) is a reply like any
   * other here: into the thread under the request, under the same checks, except that a pause that
   * has already ended does not stop it.
   *
   * `skip` settles a row nothing needs now, with no request. Which form of a reply goes is decided
   * here, once, when its first part is about to be posted (`levelOf`). And the mark for
   * how a request was answered goes only when its reply was delivered; otherwise `warned` goes.
   */
  function sendable(row: string | OutgoingRow): { refuse: string } | { skip: string } | null {
    const rowId = typeof row === 'string' ? row : row.id;
    const write = typeof row === 'string' ? null : row.write;
    const shows = typeof row === 'string' ? undefined : row.shows;
    const no = (refuse: string) => ({ refuse });
    const r = repliedTo(rowId);
    if (!r) return no('The message this reply answers is not recorded');
    const v = view();
    const origin = d.store.origin(r.messageId);
    if (!origin) return no('The message this reply answers is not recorded');
    const withdraws = r.kind === 'reaction' && write?.kind === 'reaction' && !write.add;
    // A pause that has ended stops nothing of a run's final reply: the request was answered long ago,
    // and what counts for the run's reply is whether intake is paused now.
    const refused = withdraws ? null : allowed(origin, r.kind === 'run' || r.kind === 'seat' ? { ...v, pausedSince: () => false } : v);
    if (refused) return no(`Not sent: ${refused.why}`);
    if (write && !aimsAtOrigin(write, origin, r.kind)) return no(ELSEWHERE);
    // A request outside the bot's own threads is a new request in a channel: Discord's word for that id.
    const kind = d.store.thread(origin.channelId) ? 'channel' : d.kinds.known(origin.channelId);
    if (kind !== null && kind !== 'channel') return no(NOT_A_CHANNEL);
    if (withdraws) {
      // Rows of one lane go in order, so the 👀 queued when the message was admitted is settled by now.
      // One that was refused before any request was made for it put nothing on the message.
      if (!d.delivery.status || !d.delivery.attempts) return null;
      const put = d.delivery.status(reactionEventId(r.messageId, 'seen'))[0];
      const never = !put || (put.status !== 'sent' && put.status !== 'unknown' && d.delivery.attempts(put.id) === 0);
      return never ? { skip: 'Not needed: no request ever put 👀 on this message' } : null;
    }
    if (r.kind === 'reaction') {
      // How the request ended, or that its reply was not delivered: one of the two goes, by how the reply went.
      if (r.step === 'answered' && write?.kind === 'reaction') {
        const delivered = replyDelivered(r.messageId);
        const state = d.store.stateOf(r.messageId);
        // ⚠️ is itself the ending of a start BB did not confirm and of a message whose handling failed, however the reply went.
        const warns = state !== null && state !== 'queued' && state !== 'handling' && ENDS[state] === 'warned';
        if (write.emoji === REACTION.warned && delivered && !warns) return { skip: 'Not needed: the reply it marks was delivered' };
        if (write.emoji !== REACTION.warned && !delivered) return { skip: 'Not sent: Discord did not confirm the reply it marks' };
      }
      return null;
    }
    // `allowed` passed, so the channel is found.
    return levelOf(rowId, write, shows, placeOf(origin.channelId, v).channel?.level ?? 'summary');
  }

  /**
   * Whether a part of a reply goes to a channel at `level` now. A reply goes in one form, fixed once:
   * when its first part is about to be posted, by what the channel shows then. Every part after that
   * uses the form that was fixed, whatever the channel shows by its turn, so a form that was
   * delivered, or may have been, is never followed by the other.
   *
   * Until then nothing is fixed. A reply none of which has been posted, even one whose thread was
   * being started at that moment, follows the channel as it is when its first part is posted: a
   * switch to summaries stops the full form that was still waiting.
   *
   * A part queued before parts carried their form is refused where only summaries are shown.
   */
  function levelOf(rowId: string, write: OutgoingRow['write'] | null, shows: OutgoingRow['shows'], level: Level): { refuse: string } | { skip: string } | null {
    if (write === null || write.kind === 'reaction') return null;
    if (!shows) return level === 'summary' ? { refuse: 'Not sent: this channel shows summaries only, and this message was queued without its summary' } : null;
    const fixed = formOf(rowId.slice(0, rowId.lastIndexOf('#')));
    if (shows === (fixed ?? level)) return null;
    if (shows === 'full') return { skip: FULL_SKIPPED };
    return { skip: fixed === 'full' ? 'Not needed: this reply went in its full form' : 'Not needed: this channel shows the full form' };
  }

  /**
   * The form a reply was fixed in, or null while none of it has been posted or left out. It is read
   * from the reply's own rows, so it holds across a restart: `full` once a full part was posted, or
   * may have been (a request whose outcome is unknown); `summary` once a full part was left out
   * because the channel showed summaries, or a summary part was posted.
   */
  function formOf(event: string): Level | null {
    for (const part of d.delivery.parts?.(event) ?? []) {
      if (part.status === 'skipped' && part.error === FULL_SKIPPED) return 'summary';
      if (part.shows && (part.status === 'sent' || part.status === 'unknown')) return part.shows;
    }
    return null;
  }

  /** Whether every part of the reply to a message was sent or not needed, and one was sent. */
  function replyDelivered(messageId: string): boolean {
    const rows = d.delivery.status?.(replyEventId(messageId)) ?? [];
    return rows.some(x => x.status === 'sent') && rows.every(x => x.status === 'sent' || x.status === 'skipped');
  }

  /**
   * Whether a row writes where request `origin` lives. A message in a channel is answered in the
   * thread on that message; a message in the bot's thread, in that thread. A reaction goes on the
   * message itself. What a spawn command started (`spawn.ts`) speaks in the thread the bot opened for
   * it: its first message there, and its run's final reply. A command that has no such thread
   * writes neither.
   */
  function aimsAtOrigin(write: OutgoingRow['write'], origin: { id: string; channelId: string }, kind: NonNullable<ReturnType<typeof repliedTo>>['kind']): boolean {
    if (kind === 'reaction') return write.kind === 'reaction' && write.channelId === origin.channelId && write.messageId === origin.id;
    if (write.kind !== 'thread') return false;
    const child = kind === 'run' || kind === 'child' ? d.store.childThread(origin.id) : null;
    if (child) return write.threadId === child.discordThreadId && write.under === null;
    if (kind === 'child') return false;
    if (d.store.thread(origin.channelId)) return write.threadId === origin.channelId && write.under === null;
    return write.threadId === origin.id && (write.under === null || write.under.channelId === origin.channelId);
  }

  return { admit, admitCommand, fetch, handle, interrupt, sendable, anchor, endUnended, view, press: { check: checkPress, admit: admitPress }, retry: { possible: retryPossible, admit: admitRetry } };
}
export type BotIntake = ReturnType<typeof createBotIntake>;
