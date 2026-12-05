/**
 * What the bot does with one Discord message. Only gateway fields decide who sent a message
 * (`gate.ts`); its text is only classified, and it never picks a machine, a permission mode or where
 * a reply goes.
 *
 * With starting runs off (the default) the bot replies with the route a message would take and
 * starts nothing, exactly as before. With it on, two messages can start one BB thread each: the
 * owner's own typed message in a channel, and the owner's answer to a question that said its answer
 * starts the run. Every other message gets the dry reply, which says why nothing started.
 *
 * - `admit` runs when the gateway delivers a message, before the gateway's cursor moves past it. It
 *   asks the gate, and either stores a sealed envelope to handle or settles the message for good.
 * - `handle` classifies one admitted message, then commits everything it does in one transaction:
 *   the ledger row, the learning signal, the thread binding, the reply rows in the outbox and the
 *   message's settled state. Before that commit nothing has happened, so a stop or a crash only
 *   means it is handled again; after it, the message is settled and its reply is queued exactly once.
 *   A start is the one effect made before the commit: its record is written under the message's
 *   claim in the same turn as the spawn call (`starts.ts`). A message handled again finds the record
 *   and reads BB. It never starts a second run.
 *
 * Every admitted message gets the bot's 👀 reaction in the same transaction that admits it, before it
 * is classified; the commit queues the change to ✅, ❓ or 🚫 after the reply, in the same lane, so it
 * goes out only after the reply did. Each reaction is a row in the outbox like a reply, sent through
 * the same transport and rate limiter.
 */
import type { BbPluginApi } from '@get-bb/plugin-sdk';
import type { DiscordDelivery } from '../discord/delivery.ts';
import { requestLabel } from '../intake/brief.ts';
import type { Channel, Level } from '../intake/channels.ts';
import { classify, type Classification, type IntakeContext } from '../intake/classify.ts';
import { JevError, type JevClient } from '../intake/jev.ts';
import type { MessageRecord } from '../intake/ledger.ts';
import type { Outcome } from '../intake/route.ts';
import type { Intake } from '../intake/service.ts';
import { hasRequest } from '../intake/parse.ts';
import { taskKeysIn, type TaskFacts, type TaskSource } from '../intake/tasks.ts';
import { bounded, Stopped } from '../lifecycle.ts';
import type { BotUser, DiscordMessage } from './discord.ts';
import { allowed, gate, placeOf, type Envelope, type GateView } from './gate.ts';
import { loginProblem, type LoginSource } from './logins.ts';
import * as say from './replies.ts';
import { safeReason } from './rest.ts';
import type { OutgoingRow } from '../discord/queue.ts';
import { BOT, cardRunId, REACTION, reactionEventId, reactionPayloads, repliedTo, replyEventId, replyLane, replyPayloads, runCard, type ReactionState, type ReplyTarget } from './seam.ts';
import { findRun, spawnRequest, startGate, type StartAsk, type StartFacts, type StartRecord, type StartSettings, type StartStore } from './starts.ts';
import type { BotStore, BoundThread, OpenChoice, Settled } from './store.ts';

/** What starting a run needs. Absent, the bot starts nothing whatever the settings say. */
export interface StartDeps {
  store: StartStore;
  /** Read on every decision, never cached. */
  settings(): StartSettings;
  threads: Pick<BbPluginApi['sdk']['threads'], 'spawn' | 'list' | 'getPluginMetadata'>;
  /** BB's machines, read now; null when they could not be read. */
  hosts(signal: AbortSignal): Promise<StartFacts['hosts']>;
  tasks: TaskSource;
}

export interface BotIntakeDeps {
  intake: Pick<Intake, 'channels' | 'ledger' | 'people' | 'context' | 'hosts' | 'seal' | 'registry'>;
  store: BotStore;
  /** `status` tells whether a reply went out, so its reaction changes only after it did. */
  delivery: Pick<DiscordDelivery, 'postPayloads'> & Partial<Pick<DiscordDelivery, 'status'>>;
  /** Called after reply rows were committed, so the delivery service need not wait for its next tick. */
  queued?: () => void;
  /**
   * Read on every decision, never cached: a setting changed mid-request applies to that request.
   * `bot` is the bot's own Discord user, from the gateway: whom a mention must name.
   */
  current(): { owner: string | null; paused: boolean; bot?: BotUser | null };
  starts?: StartDeps;
  /** Which providers are signed in on a machine. Without it no reply names a login, and nothing starts. */
  logins?: LoginSource;
  now?: () => number;
  classifyMs?: number;
  spawnMs?: number;
}

export type Handled = { action: Settled; why: string };

const SETUP_UNAVAILABLE = 'the routing registry or the project list could not be read';
const ELSEWHERE = 'Not sent: it is aimed somewhere other than the request\'s own channel and thread';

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
 * The longest the reading a start is decided on may take: the machine, its logins, the tasks and who
 * holds them. One that took longer refuses the start.
 */
export const FRESH_MS = 5_000;

/** What became of a spawn call, as far as this pass knows. The commit applies it to the start record. */
type SpawnOutcome =
  | { kind: 'confirmed'; run: { threadId: string; environmentId: string | null; title: string | null } }
  | { kind: 'unknown'; detail: string };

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
  /** The owner said which work the request in message `messageId` was. */
  learn?: { messageId: string; by: string; kind: 'choice' | 'reroute'; toWork: string };
  /**
   * A spawn call was made for request `requestId`. The commit records the outcome, and the reply and
   * settled state come from the record as it then stands: an event may have confirmed it meanwhile.
   */
  start?: { requestId: string; outcome: SpawnOutcome };
}

const firstSentence = (s: string) => /^[^.!?]*[.!?]?/.exec(s.trim())?.[0] ?? s;

export function createBotIntake(d: BotIntakeDeps) {
  const now = d.now ?? (() => Date.now());
  const view = (): GateView => {
    const s = d.current();
    return {
      paused: s.paused, owner: s.owner || null, self: s.bot?.id ?? null, pausedSince: ms => d.store.pauses.since(ms),
      channelByDiscordId: id => d.intake.channels.byDiscordId(id), channel: id => d.intake.channels.get(id),
      thread: id => d.store.thread(id), person: id => d.intake.people.get(id),
    };
  };
  /** Whether starting runs is on right now. Off without the start dependencies. */
  const live = () => !!d.starts && d.starts.settings().on;

  /** The channel a message counts under: its own, or the one its thread was opened in. */
  function homeOf(at: { channelId: string; where: 'channel' | 'thread' }): Channel | null {
    if (at.where === 'channel') return d.intake.channels.byDiscordId(at.channelId);
    const bound = d.store.thread(at.channelId);
    return bound ? d.intake.channels.get(bound.channel) : null;
  }
  /**
   * In a channel that answers only when mentioned, every reply that asks for a message says the
   * message has to mention the bot. A thread follows its channel; a channel no longer found, the default.
   */
  const reachFor = (home: Channel | null): say.Reach => say.reachOf((home?.trigger ?? 'mention') === 'mention', d.current().bot?.username ?? null);

  /**
   * Queues a reply for the thread in both of its forms. Which goes is decided when it is sent, from
   * the channel as it is then (`sendable`), never here.
   */
  function enqueue(messageId: string, reply: say.Reply, target: ReplyTarget) {
    d.delivery.postPayloads(replyEventId(messageId), replyLane(target.threadId), BOT, replyPayloads(reply, now(), target, d.intake.seal), new Map());
  }

  /**
   * Queues the bot's reaction on a message, in the lane of the thread its replies go to: `seen` when
   * it is admitted; `answered` when it is settled, after its reply, swapping 👀 for how it ended. The
   * mark for how it ended is queued with `undelivered` beside it, and which of the two goes is decided
   * when they are sent, from how the reply went (`sendable`).
   */
  function react(m: { id: string; channelId: string }, lane: string, step: 'seen' | 'answered', on: ReactionState | null, off: ReactionState[] = []) {
    const marks: ReactionState[] = !on ? [] : step === 'answered' ? [on, 'undelivered'] : [on];
    const rows = reactionPayloads({ channelId: m.channelId, messageId: m.id }, marks, off);
    if (rows.length) d.delivery.postPayloads(reactionEventId(m.id, step), replyLane(lane), BOT, rows, new Map());
  }
  const answered = (state: Settled): ReactionState | null =>
    state === 'refused' ? 'refused' : state === 'asked' ? 'asked' : state === 'replied' || state === 'started' ? 'replied' : null;

  /**
   * The gateway's entry. Synchronous, and its record is written before it returns, so the gateway
   * can only move its cursor past a message that is already stored or settled. `carriesContent` says
   * whether the connection it came on has the Message Content intent.
   */
  function admit(m: DiscordMessage, carriesContent = true): { kind: 'skip' | 'duplicate' | 'admitted' } | { kind: 'settled'; state: Settled; why: string } {
    const a = gate(m, view(), carriesContent);
    if (a.kind === 'skip') return { kind: 'skip' };
    if (a.kind === 'admit') {
      const e = a.envelope;
      // Stored and acknowledged together: the 👀 is queued the moment the message is admitted, before anything reads it.
      const first = d.store.transaction(() => {
        if (!d.store.admit(e, now())) return false;
        react(e, e.where === 'channel' ? e.id : e.channelId, 'seen', 'seen');
        return true;
      });
      if (first) d.queued?.();
      return { kind: first ? 'admitted' : 'duplicate' };
    }
    const first = d.store.transaction(() => {
      if (!d.store.dispose({ id: m.id, channelId: m.channel_id, authorId: m.author.id }, a.state, a.why, now())) return false;
      if (a.notice) {
        const under = a.notice.under && { channelId: a.notice.under.channelId, name: requestLabel({ channel: a.notice.under.channel, work: null, task: null, messageId: m.id }) };
        const home = homeOf({ channelId: m.channel_id, where: a.notice.under ? 'channel' : 'thread' });
        enqueue(m.id, say.typedOnly(live(), reachFor(home)), { threadId: a.notice.threadId, under });
        react({ id: m.id, channelId: m.channel_id }, a.notice.threadId, 'answered', 'refused');
      }
      return true;
    });
    if (first && a.notice) d.queued?.();
    return first ? { kind: 'settled', state: a.state, why: a.why } : { kind: 'duplicate' };
  }

  /**
   * Handles one admitted message the caller took with `store.begin`. Resolves once it is settled.
   * Rejects when `signal` aborts or something fails before the commit; then nothing was done, except
   * a start record, which the next pass finds.
   */
  async function handle(e: Envelope, claim: string, signal: AbortSignal): Promise<Handled> {
    // Asked again at the commit; asked here first so a message that no longer counts costs no outside call.
    const early = allowed(e, view());
    if (early) return commit(e, claim, { state: early.state, why: early.why, reply: null, label: { work: null, task: null }, row: null });
    // Found exactly as the gate finds it, so classification and every check read the same record.
    const { channel, bound } = placeOf(e.channelId, view());
    if (!channel) return commit(e, claim, { state: 'ignored', why: 'not a channel the bot reads', reply: null, label: { work: null, task: null }, row: null });
    const plan = await planFor(e, claim, channel, bound, signal);
    if (signal.aborted) throw new Stopped('stopped');
    const done = commit(e, claim, plan);
    d.queued?.();
    return done;
  }

  async function planFor(e: Envelope, claim: string, channel: Channel, bound: BoundThread | null, signal: AbortSignal): Promise<Plan> {
    const none = { work: null, task: null };
    const on = live();
    let text = e.text;
    let pick: string | undefined;
    const asked = bound?.choice ?? null;
    if (asked) {
      const n = Number(e.text.trim().replace(/[.)]$/, ''));
      pick = Number.isInteger(n) ? asked.options[n - 1] : undefined;
      if (!pick) return { state: 'asked', why: 'the answer was not one of the numbers', reply: say.pickAgain(asked.options.length, reachFor(channel)), label: none, row: null };
      // The request the question was asked about, now with the work the owner picked; routing checks it like any message.
      text = `${asked.request} #${pick}`;
    }
    let context: IntakeContext;
    try { context = await d.intake.context(signal); }
    catch (error) {
      if (signal.aborted) throw error;
      // Fail closed, but say so: the sender is allowed here and would otherwise hear nothing.
      return { state: 'refused', why: SETUP_UNAVAILABLE, reply: say.setupUnavailable(on, reachFor(channel)), label: none, row: null };
    }
    const c = await classifyInTime(context, {
      text, channel, author: e.authorId, source: 'discord', id: `discord:${e.id}`, record: 'later', createdAt: now(), dry: true,
      // A mention is meant for the bot. A reply in its thread is not, by being there: an answer to
      // its open question was read above, and anything else needs a mention, a hashtag or a keyword.
      addressed: e.mentioned === true,
    }, signal);
    const owner = d.current().owner || null;
    const run = bound && d.starts ? d.starts.store.forThread(bound.discordThreadId) : null;
    // Only the owner's own channel message, or the answer to a question that promised a start, may start one.
    // Words of its own, read apart from the classifier: a mention or a tag alone asks for nothing.
    const request = hasRequest(c.parsed.text);
    const mayStart = on && e.authorId === owner && !c.askedDry && request && !run && (bound ? asked?.starts === true : true);
    const why: say.DryWhy | null = !on ? null
      : e.authorId !== owner ? 'not-owner'
        : c.askedDry ? 'asked-dry'
          : run ? 'thread-run'
            : bound && asked?.starts !== true ? (channel.startWork.length === 0 ? 'starts-nothing' : 'thread')
              : !request ? 'no-request' : null;
    // A new question is about the request just classified: this message, or the one a pick was applied to.
    const about = asked ? { request: asked.request, messageId: asked.messageId } : { request: e.text, messageId: e.id };
    const plain = (work: string) => firstSentence(context.criteria.work[work]?.what ?? work);
    const plan = await replyFor(c, e.authorId, about, { on, mayStart, why, plain, reach: reachFor(channel), channel }, signal);
    if (bound) {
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
    const made = d.starts.store.byVia(e.id);
    if (made) {
      // Whatever this pass classified, the message is about the run that exists: no new question, and a pick's question is answered.
      return { ...plan, label: { work: made.work, task: made.task }, choice: asked ? null : undefined, start: { requestId: made.requestId, outcome: await reconcile(made, null, signal) } };
    }
    if (!mayStart || c.outcome.kind !== 'route') return plan;
    const ask: StartAsk = {
      requestId: about.messageId, via: { id: e.id, channelId: e.channelId, authorId: e.authorId },
      discordThreadId: bound ? bound.discordThreadId : e.id, parentChannelId: bound ? bound.parentChannelId : e.channelId, channel: channel.id, request: about.request, route: c.outcome,
      prose: c.parsed.text, askedDry: c.askedDry, named: [],
    };
    return startFor(e, claim, ask, c, context, plan, signal);
  }

  /** Reads what the start gate needs from outside, then decides and makes the spawn call in one turn. */
  async function startFor(e: Envelope, claim: string, ask: StartAsk, c: Classification, context: IntakeContext, plan: Plan, signal: AbortSignal): Promise<Plan> {
    const s = d.starts!;
    const route = ask.route;
    const facts = await startFacts(route, ask.prose, e.authorId, signal);
    ask.named = facts.named;
    if (signal.aborted) throw new Stopped('stopped');
    // From here to the spawn call nothing is awaited: the gate reads settings as they are now.
    const verdict = startGate(ask, facts, {
      settings: s.settings(), owner: d.current().owner || null, gate: view(),
      person: id => d.intake.people.get(id), registry: () => d.intake.registry(),
      projectName: id => context.projects.find(p => p.id === id)?.name ?? id, starts: s.store, window: d.store.windows, now: now(),
    });
    if (verdict.kind === 'revoked') return { ...plan, state: verdict.state, why: verdict.why, reply: null };
    if (verdict.kind === 'refused') {
      return { ...plan, state: 'refused', why: `not started: ${verdict.why}${verdict.cap ? ` (cap: ${verdict.cap})` : ''}`, reply: say.notStarted(verdict.why, route, reachFor(d.intake.channels.get(ask.channel))) };
    }
    const reserved = s.store.reserve(verdict.plan, { messageId: e.id, claim }, now());
    if (reserved === 'lost') throw new Error('The message is no longer this pass\'s to settle');
    if (reserved === 'exists') {
      const record = s.store.get(verdict.plan.requestId)!;
      return { ...plan, start: { requestId: record.requestId, outcome: await reconcile(record, null, signal) } };
    }
    const call = s.threads.spawn(spawnRequest(verdict.plan, d.intake.seal));
    const record = s.store.get(verdict.plan.requestId)!;
    let outcome: SpawnOutcome;
    try {
      const t = await bounded(call, signal, d.spawnMs ?? SPAWN_MS);
      outcome = { kind: 'confirmed', run: { threadId: t.id, environmentId: t.environmentId ?? null, title: t.title ?? null } };
    } catch (error) {
      // Stopping: the record stays `sent`, the message is handled again, and that pass reads BB.
      if (signal.aborted) throw error;
      outcome = await reconcile(record, error, signal);
    }
    return { ...plan, label: { work: route.work, task: verdict.plan.task }, start: { requestId: record.requestId, outcome } };
  }

  /**
   * Settles a start whose answer this pass does not have by reading BB. `error` is what the spawn
   * call threw, or null when an earlier pass made the call. A thread BB shows confirms it. Anything
   * else leaves it unknown, an error included: nothing tells BB's refusal from a lost answer, and a
   * request still on its way can create the thread after this read (`starts.ts`).
   */
  async function reconcile(record: StartRecord, error: unknown, signal: AbortSignal): Promise<SpawnOutcome> {
    if (record.state === 'confirmed' && record.runThreadId) {
      return { kind: 'confirmed', run: { threadId: record.runThreadId, environmentId: record.environmentId, title: record.title } };
    }
    const found = await findRun(d.starts!.threads, record, signal);
    if (signal.aborted) throw new Stopped('stopped');
    if (found.kind === 'found') return { kind: 'confirmed', run: { threadId: found.threadId, environmentId: found.environmentId, title: found.title } };
    return { kind: 'unknown', detail: error === null ? 'an earlier pass was cut off after its spawn call' : `BB did not confirm it: ${safeReason(error)}` };
  }

  /**
   * Everything the gate needs from outside, read twice, one reading straight after the other, just
   * before it. A reading asks the trackers first, since they say which words are task keys, then
   * the machine list, the logins on the sender's machine and each named task together.
   *
   * The gate decides on the second reading, and only when it shows what the first showed. A fact
   * that changed while another was still being read (a login that expired behind a slow machine
   * list, a task taken behind a slow login read) differs between the two, so it refuses. What two
   * readings cannot show is a change made while the second itself is on its way: no read of BB is
   * one step with the spawn call. That reading is refused when it takes longer than `FRESH_MS`.
   */
  async function startFacts(route: Extract<Outcome, { kind: 'route' }>, prose: string, author: string, signal: AbortSignal): Promise<StartFacts & { named: string[] }> {
    const s = d.starts!;
    const failed = <T>(fallback: T) => (e: unknown): T => { if (signal.aborted) throw e; return fallback; };
    const read = async () => {
      const began = now();
      const hostId = d.intake.people.get(author)?.hostId ?? null;
      const prefixes = await bounded(s.tasks.prefixes(signal), signal, TASKS_MS).catch(failed<readonly string[] | null>(null));
      const named = prefixes ? taskKeysIn(prose, prefixes) : [];
      const keys = [...new Set([...(route.task ? [route.task] : []), ...named])];
      const [hosts, logins, tasks] = await Promise.all([
        s.hosts(signal).catch(failed(null)),
        hostId ? (d.logins ? d.logins(hostId, signal) : Promise.resolve(null)).then(l => ({ hostId, logins: l })) : Promise.resolve(null),
        Promise.all(keys.map(key => bounded(s.tasks.facts(key, signal), signal, TASKS_MS).catch(failed<'unreadable'>('unreadable')))),
      ]);
      const facts = { prefixes, hosts, logins, tasks: new Map<string, TaskFacts | null | 'unreadable'>(keys.map((k, i) => [k, tasks[i]!])), named };
      // What the gate reads of them, in one fixed order, so two readings compare as text.
      const shown = JSON.stringify({
        prefixes: prefixes && [...prefixes].sort(), named,
        host: hosts && (hosts.find(h => h.id === hostId) ?? null),
        logins: logins && [logins.hostId, logins.logins && [...logins.logins].map(([id, l]) => [id, l.status]).sort()],
        tasks: [...facts.tasks].map(([key, t]) => [key, t === null || t === 'unreadable' ? t : [t.taskId, t.bbProjectId, t.working.map(w => w.threadId).sort()]]),
      });
      return { facts, shown, took: now() - began };
    };
    const first = await read();
    const second = await read();
    return { ...second.facts, changed: first.shown !== second.shown, stale: second.took > FRESH_MS };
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
    const host = (await d.intake.hosts(signal)).find(h => h.id === person.hostId);
    const name = host?.name ?? person.hostId;
    if (!d.logins) return { name };
    const logins = await d.logins(person.hostId, signal);
    const needs = shown.flatMap(o => o.seats.map(s => loginProblem(logins, { provider: s.provider, seat: s.seat, work: o.work, machine: name })));
    return { name, logins: [...new Set(needs.filter(n => n !== null))] };
  }

  /**
   * What the bot would say about this classification. Nothing here starts anything: a route that may
   * start gets this dry reply first, and `startFor` replaces it.
   */
  async function replyFor(
    c: Classification, author: string, about: { request: string; messageId: string },
    live: { on: boolean; mayStart: boolean; why: say.DryWhy | null; plain: (work: string) => string; reach: say.Reach; channel: Channel }, signal: AbortSignal,
  ): Promise<Plan> {
    const o = c.outcome;
    const row = c.row;
    if (o.kind === 'refused') return { state: 'refused', why: o.why.join('; '), reply: say.refused(o.why, live.on, live.reach), label: { work: null, task: null }, row };
    if (o.kind === 'choose') {
      const options = o.options.map(x => x.work);
      const base = { why: options.join(' or '), label: { work: null, task: o.task }, row };
      // Only the owner's replies are read in a thread, so only the owner is asked for one.
      const machine = await machineNote(author, o.options, signal);
      if (author !== (d.current().owner || null)) return { ...base, state: 'replied', reply: say.twoRoutes(o.options, machine, live.on, live.reach) };
      // An answer starts the run only when this channel starts every option on its own seat: the start
      // gate refuses any other, so the question promises a start only then and says why when it does not.
      const ch = live.channel;
      const startable = o.options.every(x => ch.startWork.includes(x.work) && x.seats.length === 1);
      const starts = live.mayStart && startable;
      const does: say.AnswerDoes = starts ? 'starts' : !live.mayStart ? 'dry'
        : ch.startWork.length === 0 ? { startsNothing: true, channel: ch.name } : { startsOnly: ch.startWork, channel: ch.name };
      const choice = { options, ...about, ...(starts ? { starts: true } : {}) };
      // Nothing read what the request means: the question names the kinds of work in plain words, and no classifier.
      if (o.kinds) return { ...base, state: 'asked', reply: say.pickKind(o.options, live.plain, machine, does, live.on, live.reach), choice };
      if (starts) return { ...base, state: 'asked', reply: say.startQuestion(o.options, live.plain, machine, live.reach), choice };
      return { ...base, state: 'asked', reply: say.question(o.options, machine, live.reach, does), choice };
    }
    if (o.kind !== 'route') return { state: 'ignored', why: o.why.join('; '), reply: null, label: { work: null, task: null }, row };
    return {
      state: 'replied', why: `would route ${o.work} → ${o.seats.map(s => s.seat).join(' + ')}`,
      reply: say.dryRoute(o, await machineNote(author, [o], signal), live.why, live.reach), label: { work: o.work, task: o.task }, row,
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
   * record as it stands after: an event may have confirmed the run while this pass waited.
   */
  function applyStart(start: NonNullable<Plan['start']>): { state: Settled; why: string; reply: say.Reply; run: StartRecord | null } {
    const s = d.starts!.store;
    const o = start.outcome;
    if (o.kind === 'confirmed') s.confirm(start.requestId, o.run, now());
    else s.unknown(start.requestId, o.detail);
    const r = s.get(start.requestId);
    if (!r) throw new Error('The start record is missing');
    if (r.state === 'confirmed') {
      return {
        state: 'started', why: `started ${r.work} → ${r.seat} on ${r.hostName}`, run: r,
        reply: say.started({ work: r.work, seat: r.seat, model: r.model, effort: r.effort, machine: r.hostName, title: r.title, task: r.task, permissionMode: r.permissionMode, pullRequest: r.pullRequest }),
      };
    }
    // Not `started`: nothing shows it did. Not `refused` either: it may have.
    return { state: 'unconfirmed', why: `start not confirmed: ${r.detail ?? 'no answer from BB'}`, reply: say.unconfirmed(r.hostName, Math.round(r.maxRunMs / 60_000), r.requestId), run: null };
  }

  /**
   * Everything a handled message does, in one transaction. The gate's settings check runs again
   * here: a pause, a removed sender or a moved channel since the message arrived settles it with no
   * reply and no record, unless a start was made: its run exists, so its record and reply are kept,
   * and the reply row meets the same check again when it is sent. A throw undoes all of it and leaves
   * the message as it was.
   */
  function commit(e: Envelope, claim: string, plan: Plan): Handled {
    return d.store.transaction(() => {
      const revoked = plan.start ? null : allowed(e, view());
      const started = plan.start ? applyStart(plan.start) : null;
      const reply = started ? started.reply : plan.reply;
      const done: Handled = revoked ? { action: revoked.state, why: revoked.why } : started ? { action: started.state, why: started.why } : { action: plan.state, why: plan.why };
      if (!d.store.settle(e.id, claim, done.action, done.why, now())) throw new Error('The message is no longer this pass\'s to settle');
      if (revoked) return done;
      if (plan.row) d.intake.ledger.record(plan.row);
      if (plan.learn) learn(plan.learn);
      const lane = e.where === 'channel' ? e.id : e.channelId;
      // Nothing to say (read as chatter): the 👀 comes off, so the message does not look like it is still being read.
      if (reply === null) { react(e, lane, 'answered', null, ['seen']); return done; }
      const channel = e.where === 'channel' ? d.intake.channels.byDiscordId(e.channelId) : null;
      const target: ReplyTarget = channel
        ? { threadId: e.id, under: { channelId: e.channelId, name: requestLabel({ channel: channel.name, ...plan.label, messageId: e.id }) } }
        : { threadId: e.channelId, under: null };
      // A thread started on a message has the message's id, so the binding can be written before Discord is asked.
      if (channel) d.store.bind({ discordThreadId: e.id, originMessageId: e.id, channel: channel.id, parentChannelId: e.channelId, authorId: e.authorId, request: e.text }, now());
      if (plan.choice !== undefined) d.store.setChoice(target.threadId, plan.choice);
      enqueue(e.id, reply, target);
      // A confirmed run gets its status card right after the reply, in the same lane.
      if (started?.run) {
        const card = runCard(started.run, 'started', 'started', now(), d.intake.seal);
        d.delivery.postPayloads(card.eventId, card.lane, BOT, card.payloads, new Map());
      }
      // After the reply, in its lane: the reaction changes only once the reply went out.
      react(e, lane, 'answered', answered(done.action), ['seen']);
      return done;
    });
  }

  /**
   * Asked when a queued row is about to be sent: whether it goes. Null sends it. `refuse` fails it: a
   * reply meets the gate's settings check on the message it answers, and a report on a run is sent
   * only while starting runs is on, intake is not paused, and the run's owner may still be answered
   * in the run's channel and Discord thread.
   *
   * Every row also has to write where its request lives, whatever built it: a reply into the thread
   * under the request's own message or into the bot's thread it was posted in, a reaction on the
   * request itself, a run's report or status card into the run's thread. Any other place is refused.
   *
   * `skip` settles a row nothing needs now, with no request. What a message shows is decided here,
   * from the channel as it is at this moment, never when it was queued (`levelOf`). And the mark for
   * how a request was answered goes only when its reply was delivered; otherwise `undelivered` goes.
   */
  function sendable(row: string | OutgoingRow): { refuse: string } | { skip: string } | null {
    const rowId = typeof row === 'string' ? row : row.id;
    const write = typeof row === 'string' ? null : row.write;
    const shows = typeof row === 'string' ? undefined : row.shows;
    const no = (refuse: string) => ({ refuse });
    const r = repliedTo(rowId);
    if (!r) return no('The message this reply answers is not recorded');
    const v = view();
    if (r.kind === 'run') {
      const run = d.starts?.store.get(r.messageId) ?? null;
      if (!run) return no('The run this reports on is not recorded');
      if (!live()) return no('Not sent: starting runs from Discord is off');
      if (v.paused) return no('Not sent: intake is paused');
      // From the start record, not the thread's binding: a report may be ready before the request's commit wrote it.
      const channel = placeOf(run.parentChannelId, v).channel;
      if (!channel) return no('Not sent: the run\'s channel was removed');
      if (channel.id !== run.channel) return no('Not sent: the channel settings for this Discord channel changed since the run started');
      if (!v.owner || run.authorId !== v.owner || !channel.allowedUserIds.includes(run.authorId)) return no('Not sent: the run\'s owner may no longer be answered here');
      // A report goes into the run's own thread: a message, or the run's status card.
      const home = write === null
        || (write.kind === 'thread' && write.threadId === run.discordThreadId && write.under === null)
        || (write.kind === 'run-root' && write.in === run.discordThreadId && write.runId === cardRunId(run.requestId));
      if (!home) return no(ELSEWHERE);
      return levelOf(rowId, write, shows, channel.level);
    }
    const origin = d.store.origin(r.messageId);
    if (!origin) return no('The message this reply answers is not recorded');
    const refused = allowed(origin, v);
    if (refused) return no(`Not sent: ${refused.why}`);
    if (write && !aimsAtOrigin(write, origin, r.kind === 'reaction')) return no(ELSEWHERE);
    if (r.kind === 'reaction') {
      // How the request was answered, or that its reply was not delivered: one of the two goes, by how the reply went.
      if (r.step === 'answered' && write?.kind === 'reaction' && write.add) {
        const delivered = replyDelivered(r.messageId);
        if (write.emoji === REACTION.undelivered && delivered) return { skip: 'Not needed: the reply it marks was delivered' };
        if (write.emoji !== REACTION.undelivered && !delivered) return { skip: 'Not sent: Discord did not confirm the reply it marks' };
      }
      return null;
    }
    // `allowed` passed, so the channel is found.
    return levelOf(rowId, write, shows, placeOf(origin.channelId, v).channel?.level ?? 'summary');
  }

  /**
   * Whether a part of a message goes to a channel at `level` now. A full part goes only to a full
   * channel. A summary part goes to a summary channel, and to a full one only to stand in for a full
   * part that was skipped because the channel showed summaries when that part's turn came. A part
   * queued before parts carried their level is refused where only summaries are shown.
   */
  function levelOf(rowId: string, write: OutgoingRow['write'] | null, shows: OutgoingRow['shows'], level: Level): { refuse: string } | { skip: string } | null {
    if (write === null || write.kind === 'reaction') return null;
    if (!shows) return level === 'summary' ? { refuse: 'Not sent: this channel shows summaries only, and this message was queued without its summary' } : null;
    if (shows === level) return null;
    if (shows === 'full') return { skip: 'Not sent in full: this channel shows summaries only' };
    const event = rowId.slice(0, rowId.lastIndexOf('#'));
    const earlier = (d.delivery.status?.(event) ?? []).filter(x => x.id < rowId);
    return earlier.some(x => x.status === 'skipped') ? null : { skip: 'Not needed: this channel shows the full form' };
  }

  /** Whether every part of the reply to a message was sent or not needed, and one was sent. */
  function replyDelivered(messageId: string): boolean {
    const rows = d.delivery.status?.(replyEventId(messageId)) ?? [];
    return rows.some(x => x.status === 'sent') && rows.every(x => x.status === 'sent' || x.status === 'skipped');
  }

  /**
   * Whether a row writes where request `origin` lives. A message in a channel is answered in the
   * thread on that message; a message in the bot's thread, in that thread. A reaction goes on the
   * message itself.
   */
  function aimsAtOrigin(write: OutgoingRow['write'], origin: { id: string; channelId: string }, reaction: boolean): boolean {
    if (reaction) return write.kind === 'reaction' && write.channelId === origin.channelId && write.messageId === origin.id;
    if (write.kind !== 'thread') return false;
    if (d.store.thread(origin.channelId)) return write.threadId === origin.channelId && write.under === null;
    return write.threadId === origin.id && (write.under === null || write.under.channelId === origin.channelId);
  }

  return { admit, handle, sendable };
}
export type BotIntake = ReturnType<typeof createBotIntake>;
