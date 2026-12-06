/**
 * What the bot does with one Discord message. Only gateway fields decide who sent a message
 * (`gate.ts`); its text is only classified, and it never picks a machine, a permission mode or where
 * a reply goes. Its only Discord requests are the image downloads it asks `download` for.
 *
 * With starting runs off (the default) the bot replies with the route a message would take and
 * starts nothing, exactly as before. With it on, one kind of message can start one BB thread: the
 * owner's own typed message in a channel. Every other message, a reply in a thread included, gets
 * the dry reply, which says why nothing started. The bot says once what it started and follows the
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
import type { BbPluginApi } from '@get-bb/plugin-sdk';
import type { DiscordDelivery } from '../discord/delivery.ts';
import { requestLabel } from '../intake/brief.ts';
import type { Channel } from '../intake/channels.ts';
import { classify, routeNow, type Classification, type IntakeContext } from '../intake/classify.ts';
import { keptCount, MAX_WAITING_IMAGES, type MessageImage, type NewImage, type SkipReason } from '../intake/images.ts';
import { JevError, type JevClient } from '../intake/jev.ts';
import type { MessageRecord } from '../intake/ledger.ts';
import type { Intake } from '../intake/service.ts';
import { hasRequest, parseMessage } from '../intake/parse.ts';
import type { TaskSource } from '../intake/tasks.ts';
import { bounded, Stopped } from '../lifecycle.ts';
import type { Fetched } from './attachments.ts';
import type { DiscordMessage } from './discord.ts';
import { allowed, gate, placeOf, type Envelope, type GateView, type Refusal } from './gate.ts';
import { loginProblem, type LoginSource } from './logins.ts';
import type { Kinds } from './kinds.ts';
import * as say from './replies.ts';
import { safeReason } from './rest.ts';
import { own } from '../own.ts';
import { BOT, repliedMessageId, replyEventId, replyLane, replyPayloads, type ReplyTarget } from './seam.ts';
import { findRun, SLOW, spawnRequest, startGate, workingAmong, workingThreads, type StartAsk, type StartFacts, type StartRecord, type StartSettings, type StartStore } from './starts.ts';
import type { BotStore, BoundThread, OpenChoice, Settled } from './store.ts';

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
}

export interface BotIntakeDeps {
  intake: Pick<Intake, 'channels' | 'ledger' | 'people' | 'context' | 'routeContext' | 'projectsNow' | 'hosts' | 'seal' | 'registry' | 'registryNow' | 'images'>;
  store: BotStore;
  delivery: Pick<DiscordDelivery, 'postPayloads'>;
  /** Downloads one image link (`attachments.ts`). Rejects only when `signal` aborts. */
  download(source: string, maxBytes: number, signal: AbortSignal, timeoutMs: number): Promise<Fetched>;
  /** Called after reply rows were committed, so the delivery service need not wait for its next tick. */
  queued?: () => void;
  /**
   * Read on every decision, never cached: a setting changed mid-request applies to that request.
   * `running`: the bot's service is running with a usable token and Discord has not turned it away.
   */
  current(): { owner: string | null; paused: boolean; imageMaxBytes: number; running: boolean };
  /** What kind of Discord channel an id is (`kinds.ts`). */
  kinds: Kinds;
  starts?: StartDeps;
  /** Which providers are signed in on a machine. Without it no reply names a login, and nothing starts. */
  logins?: LoginSource;
  now?: () => number;
  /** A clock that only goes forward, for how long a read of BB took: the wall clock can be set back. */
  mono?: () => number;
  classifyMs?: number;
  /** How long all of one message's downloads get together. */
  imagesMs?: number;
  spawnMs?: number;
}

export type Handled = { action: Settled; why: string };

const SETUP_UNAVAILABLE = 'the routing registry or the project list could not be read';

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
  /** Markdown for the thread, or null to say nothing. */
  reply: string | null;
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
  const mono = d.mono ?? (() => performance.now());
  const view = (): GateView => {
    const s = d.current();
    return {
      paused: s.paused, owner: s.owner || null, pausedSince: ms => d.store.pauses.since(ms),
      channelByDiscordId: id => d.intake.channels.byDiscordId(id), channel: id => d.intake.channels.get(id),
      thread: id => d.store.thread(id), person: id => d.intake.people.get(id),
    };
  };
  /** Whether starting runs is on right now. Off without the start dependencies. */
  const live = () => !!d.starts && d.starts.settings().on;

  function enqueue(messageId: string, markdown: string, target: ReplyTarget) {
    d.delivery.postPayloads(replyEventId(messageId), replyLane(target.threadId), BOT, replyPayloads(markdown, now(), target, d.intake.seal), new Map());
  }

  /**
   * The gateway's entry. Synchronous, and its record is written before it returns, so the gateway
   * can only move its cursor past a message that is already stored or settled.
   */
  function admit(m: DiscordMessage): { kind: 'skip' | 'duplicate' | 'admitted' } | { kind: 'settled'; state: Settled; why: string } {
    const a = gate(m, view());
    if (a.kind === 'skip') return { kind: 'skip' };
    if (a.kind === 'admit') {
      // Its attachments are recorded with it, once: a duplicate delivery or a replay records and fetches nothing.
      const first = d.store.transaction(() => {
        if (!d.store.admit(a.envelope, now())) return false;
        d.intake.images.record(a.envelope.id, withinBacklog(a.files, d.intake.images.waiting()), now());
        return true;
      });
      if (first) {
        const pending = new Set(d.intake.images.pending(a.envelope.id));
        const waiting = new Map([...a.links].filter(([position]) => pending.has(position)));
        if (waiting.size) links.set(a.envelope.id, waiting);
      }
      return { kind: first ? 'admitted' : 'duplicate' };
    }
    const first = d.store.transaction(() => {
      if (!d.store.dispose({ id: m.id, channelId: m.channel_id, authorId: m.author.id }, a.state, a.why, now())) return false;
      if (a.notice) {
        const under = a.notice.under && { channelId: a.notice.under.channelId, name: requestLabel({ channel: a.notice.under.channel, work: null, task: null, messageId: m.id }) };
        // The message is not read, and the sender is told to send it again. A tag before its end is
        // named here too, so the message sent again is one whose tags are read: only the names of
        // the grammar's own tags are taken from it (`Parsed.misplaced`), and none of its text.
        const { channel } = placeOf(m.channel_id, view());
        enqueue(m.id, channel ? early(say.typedOnly(live()), m.content, channel) : say.typedOnly(live()), { threadId: a.notice.threadId, under });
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
    if (early) return settled(e.id, commit(e, claim, quiet(early)));
    // Found exactly as the gate finds it, so classification and every check read the same record.
    const { channel, bound } = placeOf(e.channelId, view());
    if (!channel) return settled(e.id, commit(e, claim, quiet({ state: 'ignored', why: 'not a channel the bot reads' })));
    // A message taken as a new request in a channel: Discord is asked what the id in the channel
    // record is. In a thread, or anything else that holds no thread under a message, it is not a new
    // request and gets no thread. While Discord has not said, nothing starts (`startGate`), and the
    // reply waits in the outbox until it has (`botTransport`).
    if (!bound) {
      const kind = await d.kinds.of(e.channelId, signal);
      if (signal.aborted) throw new Stopped('stopped');
      if (kind === 'thread' || kind === 'other') return settled(e.id, commit(e, claim, quiet({ state: 'ignored', why: 'the channel record points at a Discord thread or a channel that holds no threads, not at a text channel' })));
    }
    const plan = withSkipped(await planFor(e, claim, channel, bound, signal), d.intake.images.of(e.id));
    if (signal.aborted) throw new Stopped('stopped');
    const done = settled(e.id, commit(e, claim, plan, { channel, bound }));
    d.queued?.();
    return done;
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
      if (allowed(e, view())) { for (const p of d.intake.images.pending(e.id)) d.intake.images.skip(e.id, p, 'unread', now()); return; }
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
        if (allowed(e, view()) || deadline.aborted) { write(position, 'late'); continue; }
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

  /** A file the bot did not keep is named in the reply, whatever else it says. */
  function withSkipped(plan: Plan, own: MessageImage[]): Plan {
    const skipped = own.flatMap(i => (i.state === 'skipped' && i.reason !== null && i.reason !== 'retention' ? [{ name: i.name, reason: i.reason as SkipReason }] : []));
    const kept = keptCount(own);
    const tally = own.length ? `; images: ${kept} kept${skipped.length ? `, ${skipped.length} skipped` : ''}` : '';
    if (!skipped.length) return { ...plan, why: plan.why + tally };
    const note = say.skipped(skipped, d.current().imageMaxBytes);
    return { ...plan, why: plan.why + tally, reply: plan.reply === null ? note : `${plan.reply}\n\n${note}` };
  }

  /**
   * A reply made before the message is classified says the same about a tag before the end as one
   * made after (`replyFor`): the tags are found as classification finds them. With no registry to
   * read, the channel's keywords and the keys of the grammar are still known. What it adds to the
   * reply is names of the grammar's own tags, never a value or a word of the message.
   */
  function early(reply: string, text: string, channel: Channel): string {
    const reg = d.intake.registry();
    return say.withNotRead(reply, parseMessage(text, { workKeys: reg instanceof Error ? [] : Object.keys(reg.work), keywords: channel.keywords }).misplaced);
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
      if (!pick) return { state: 'asked', why: 'the answer was not one of the numbers', reply: early(say.pickAgain(asked.options.length), e.text, channel), label: none, row: null };
      // The request the question was asked about, now with the work the owner picked; routing checks it like any message.
      text = `${asked.request} #${pick}`;
    }
    // The images of the request being routed: this message's, or the stored copies of the one a pick answers.
    const images = keptCount(d.intake.images.of(asked ? asked.messageId : e.id));
    let context: IntakeContext;
    try { context = await d.intake.context(signal); }
    catch (error) {
      if (signal.aborted) throw error;
      // Fail closed, but say so: the sender is allowed here and would otherwise hear nothing.
      return { state: 'refused', why: SETUP_UNAVAILABLE, reply: early(say.setupUnavailable(on), text, channel), label: none, row: null };
    }
    const owner = d.current().owner || null;
    // A request that may start a run and tags a task is in its task's project unless it names one
    // itself. BB Tasks is asked before routing, so the channel's list and the owner's access are
    // checked against that project and not against the channel's own. A task BB Tasks cannot give
    // leaves the channel's project standing, and the gate says what is wrong with the task. With
    // starting off nothing is asked.
    let taskProject: string | null = null;
    if (on && d.starts && e.authorId === owner && !bound) {
      const { spec } = parseMessage(context.seal.text(text), { workKeys: Object.keys(context.registry.work), keywords: channel.keywords });
      if (spec.task && !spec.project) {
        try { taskProject = (await bounded(d.starts.tasks.facts(spec.task, signal), signal, TASKS_MS))?.bbProjectId ?? null; }
        catch (error) { if (signal.aborted) throw error; }
      }
    }
    const c = await classifyInTime(context, {
      text, images, channel, author: e.authorId, source: 'discord', id: `discord:${e.id}`, record: 'later', createdAt: now(), dry: true, taskProject,
    }, signal);
    // The run this thread's first message started, if it did: nothing said in the thread reaches it.
    const run = bound && d.starts ? d.starts.store.get(bound.originMessageId) : null;
    // Why this message starts nothing, when starting is on. Only the owner's own channel message may
    // start a run, and only one that holds a word of the owner's own before its tags (`hasRequest`),
    // names its work in a tag at its end, and has no tag anywhere else: a tag typed before the end was
    // not read, so the message named something it would not get. None of this is the classifier's to
    // decide: what it reads the words as is not asked. The start gate reads all of it again.
    //
    // All of it is read from the stored text, which the seal may have changed: a link only this
    // machine opens, a secret, an escape. What the seal took out could be a `#dry` or a tag, so a
    // message it changed starts nothing, whatever is left of it reads as. That is said before
    // anything the remaining text would be told, since the rest could be wrong about what was typed.
    // The classification seals the stored text once more; under a setting changed since, that can
    // change it now, and then it is no longer the text that was typed either.
    const unchanged = d.store.unchanged(e.id) && c.text === text;
    const why: say.DryWhy | null = !on ? null
      : e.authorId !== owner ? 'not-owner'
        : c.askedDry ? 'asked-dry'
          : run ? 'thread-run'
            : bound ? 'thread'
              : !unchanged ? 'redacted'
                : !hasRequest(c.parsed.text) ? 'no-request'
                  : c.parsed.misplaced.length ? 'tag-place'
                    : c.parsed.spec.work === undefined ? 'no-tag' : null;
    // A new question is about the request just classified: this message, or the one a pick was applied to.
    const about = asked ? { request: asked.request, messageId: asked.messageId } : { request: e.text, messageId: e.id };
    const plain = (work: string) => firstSentence(own(context.criteria.work, work)?.what ?? work);
    const plan = await replyFor(c, e.authorId, about, { on, why, plain }, signal);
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
    const made = d.starts.store.get(e.id);
    if (made) {
      // Whatever this pass classified, the message is about the run that exists: it opens no question.
      const { choice: _choice, ...rest } = plan;
      return { ...rest, label: { work: made.work, task: made.task }, start: { requestId: made.requestId, outcome: await reconcile(made, null, signal) } };
    }
    if (!on || why !== null || c.outcome.kind !== 'route') return plan;
    const ask: StartAsk = {
      message: { id: e.id, channelId: e.channelId, authorId: e.authorId }, channel: channel.id, channelUpdatedAt: channel.updatedAt,
      route: c.outcome, projectTagged: c.parsed.spec.project !== undefined,
      classified: { text: c.text, jev: c.jev, jevError: c.jevError, images, taskProject: c.taskProject },
    };
    return startFor(claim, ask, plan, signal);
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
  async function startFor(claim: string, ask: StartAsk, plan: Plan, signal: AbortSignal): Promise<Plan> {
    const s = d.starts!;
    const route = ask.route;
    const refused = (why: string, cap?: string): Plan => ({ ...plan, state: 'refused', why: `not started: ${why}${cap ? ` (cap: ${cap})` : ''}`, reply: say.notStarted(why, route) });
    await anchor(signal);
    await settleUnshown(signal);
    const { facts, began } = await startFacts(route.task, ask.message.authorId, signal);
    if (signal.aborted) throw new Stopped('stopped');
    // From here to the spawn call nothing is awaited: the gate reads every setting and record as it
    // is now, and the request is routed again under them, with the classifier's answer as given.
    const routing = facts.projects && d.intake.routeContext(facts.projects);
    const channelNow = placeOf(ask.message.channelId, view()).channel;
    // The tagged task's project as BB Tasks just gave it. A task that cannot be read now, or is gone,
    // keeps the project it was routed under, so the gate's own check of the task says what is wrong with it.
    const taskNow = facts.task === undefined ? null : facts.task === null || facts.task === 'unreadable' ? ask.classified.taskProject : facts.task.bbProjectId;
    const routeAgain = routing && channelNow ? routeNow(routing, ask.classified, { channel: channelNow, author: ask.message.authorId, images: ask.classified.images, taskProject: taskNow }) : null;
    const verdict = startGate(ask, facts, {
      routeNow: routeAgain, unchanged: d.store.unchanged(ask.message.id),
      settings: s.settings(), owner: d.current().owner || null, gate: view(),
      person: id => d.intake.people.get(id), registry: () => d.intake.registryNow(), starts: s.store, window: d.store.windows,
      running: d.current().running, kind: d.kinds.known(ask.message.channelId),
    });
    if (verdict.kind === 'revoked') return { ...plan, state: verdict.state, why: verdict.why, reply: null };
    if (verdict.kind === 'refused') return refused(verdict.why, verdict.cap);
    const requestId = verdict.plan.requestId;
    const args = spawnRequest(verdict.plan);
    const reserved = s.store.reserve(verdict.plan, claim);
    if (reserved === 'lost') throw new Error('The message is no longer this pass\'s to settle');
    if (reserved === 'exists') return { ...plan, start: { requestId, outcome: await reconcile(s.store.get(requestId)!, null, signal) } };
    // The last thing before the call: how old the reading the gate decided on is now. The gate read
    // the registry and the reservation was written since it was taken, and either can be slow. Past
    // the limit no call is made, so the reservation is taken back. Nothing comes between this and the call.
    if (mono() - began > FRESH_MS) {
      s.store.unreserve(requestId);
      return refused(SLOW);
    }
    const call = s.threads.spawn(args);
    let outcome: SpawnOutcome;
    try {
      outcome = { kind: 'confirmed', threadId: (await bounded(call, signal, d.spawnMs ?? SPAWN_MS)).id };
    } catch (error) {
      // Stopping: the record stays `sent`, the message is handled again, and that pass reads BB.
      if (signal.aborted) throw error;
      outcome = await reconcile(s.store.get(requestId)!, error, signal);
    }
    return { ...plan, label: { work: route.work, task: verdict.plan.task }, start: { requestId, outcome } };
  }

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
  async function startFacts(taskKey: string | null, author: string, signal: AbortSignal): Promise<{ facts: StartFacts; began: number }> {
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
      const [hosts, projects, logins, task, working] = await Promise.all([
        s.hosts(signal).catch(failed(null)),
        d.intake.projectsNow(signal).catch(failed(null)),
        hostId ? (d.logins ? d.logins(hostId, signal) : Promise.resolve(null)).then(l => ({ hostId, logins: l })) : Promise.resolve(null),
        taskKey ? taskNow(taskKey).catch(failed<'unreadable'>('unreadable')) : Promise.resolve(undefined),
        workingThreads(s.threads, signal, late),
      ]);
      if (signal.aborted) throw new Stopped('stopped');
      // What the gate reads of them, in one fixed order, so two readings compare as text.
      const shown = JSON.stringify({
        host: hosts && (hosts.find(h => h.id === hostId) ?? null),
        projects: projects && projects.map(p => [p.id, p.name]).sort(),
        logins: logins && [logins.hostId, logins.logins && [...logins.logins].map(([id, l]) => [id, l.status]).sort()],
        task: task === undefined ? 'untagged' : task === null || task === 'unreadable' ? task : [task.taskId, task.key, task.bbProjectId, [...task.working].sort()],
        working: working && working.map(w => [w.threadId, w.channel, w.taskId]).sort(),
      });
      return { facts: { hosts, projects, logins, task, working }, shown, began, took: mono() - began };
    };
    const first = await read();
    const second = await read();
    return { facts: { ...second.facts, changed: first.shown !== second.shown, stale: second.took > FRESH_MS }, began: second.began };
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
   * start gets this dry reply first, and `startFor` replaces it. No question's answer starts a run.
   */
  async function replyFor(
    c: Classification, author: string, about: { request: string; messageId: string },
    live: { on: boolean; why: say.DryWhy | null; plain: (work: string) => string }, signal: AbortSignal,
  ): Promise<Plan> {
    const o = c.outcome;
    const row = c.row;
    // A tag before the end was not read, and every reply to such a message says so: a refusal and a
    // question here, a route in its own lines (`dryRoute`, and the route's `why`).
    //
    // The name of the reply's thread is made of the route's work, a registry key, and of no task: a
    // `task:` tag's value is the message's until BB Tasks has given the task, which only a start
    // asks for (`startFor`), and nothing of a message is written into a name the bot posts.
    const placed = (reply: string) => say.withNotRead(reply, c.parsed.misplaced);
    if (o.kind === 'refused') return { state: 'refused', why: o.why.join('; '), reply: placed(say.refused(o.why, live.on)), label: { work: null, task: null }, row };
    if (o.kind === 'choose') {
      const options = o.options.map(x => x.work);
      const base = { why: options.join(' or '), label: { work: null, task: null }, row };
      // Only the owner's replies are read in a thread, so only the owner is asked for one.
      const machine = await machineNote(author, o.options, signal);
      if (author !== (d.current().owner || null)) return { ...base, state: 'replied', reply: placed(say.twoRoutes(o.options, machine, live.on)) };
      return { ...base, state: 'asked', reply: placed(live.on ? say.unsure(o.options, live.plain, machine) : say.question(o.options, machine)), choice: { options, ...about } };
    }
    if (o.kind !== 'route') return { state: 'ignored', why: o.why.join('; '), reply: null, label: { work: null, task: null }, row };
    return {
      state: 'replied', why: `would route ${o.work} → ${o.seats.map(s => s.seat).join(' + ')}`,
      reply: say.dryRoute(o, await machineNote(author, [o], signal), live.why), label: { work: o.work, task: null }, row,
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
  function applyStart(start: NonNullable<Plan['start']>): { state: Settled; why: string; reply: string } {
    const s = d.starts!.store;
    const o = start.outcome;
    if (o.kind === 'confirmed') s.confirm(start.requestId, o.threadId, now());
    else s.unknown(start.requestId, o.detail);
    const r = s.get(start.requestId);
    if (!r) throw new Error('The start record is missing');
    s.prune(r.sentAt);
    if (r.state === 'confirmed' && r.runThreadId) {
      return {
        state: 'started', why: `started ${r.work} → ${r.seat} on ${r.hostId} as ${r.runThreadId}`,
        reply: say.started({ work: r.work, seat: r.seat, model: r.model, effort: r.effort, hostId: r.hostId, task: r.task, title: r.title, threadId: r.runThreadId, permissionMode: r.permissionMode, pullRequest: r.pullRequest }),
      };
    }
    // Not `started`: nothing shows it did. Not `refused` either: it may have.
    return { state: 'unconfirmed', why: `start not confirmed: ${r.detail ?? 'no answer from BB'}`, reply: say.unconfirmed({ hostId: r.hostId, title: r.title, task: r.task, requestId: r.requestId }) };
  }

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
  function commit(e: Envelope, claim: string, plan: Plan, place: { channel: Channel; bound: BoundThread | null } | null = null): Handled {
    return d.store.transaction(() => {
      const revoked = plan.start ? null : allowed(e, view());
      const started = plan.start ? applyStart(plan.start) : null;
      const reply = started ? started.reply : plan.reply;
      const done: Handled = revoked ? { action: revoked.state, why: revoked.why } : started ? { action: started.state, why: started.why } : { action: plan.state, why: plan.why };
      if (!d.store.settle(e.id, claim, done.action, done.why, now())) throw new Error('The message is no longer this pass\'s to settle');
      if (revoked) return done;
      if (plan.row) d.intake.ledger.record(plan.row);
      if (plan.learn) learn(plan.learn);
      if (reply === null) return done;
      if (!place) throw new Error('A reply was planned for a message with no place to reply in');
      const target: ReplyTarget = place.bound
        ? { threadId: place.bound.discordThreadId, under: null }
        : { threadId: e.id, under: { channelId: e.channelId, name: requestLabel({ channel: place.channel.name, ...plan.label, messageId: e.id }) } };
      // A thread started on a message has the message's id, so the binding can be written before Discord is asked.
      if (!place.bound) d.store.bind({ discordThreadId: e.id, originMessageId: e.id, channel: place.channel.id, parentChannelId: e.channelId, authorId: e.authorId, request: e.text }, now());
      if (plan.choice !== undefined) d.store.setChoice(target.threadId, plan.choice);
      enqueue(e.id, reply, target);
      return done;
    });
  }

  /**
   * Asked when a queued reply row is about to be sent: why it must not go out now, or null. The
   * gate's settings check, on the message the reply answers.
   */
  function refusal(rowId: string): string | null {
    const id = repliedMessageId(rowId);
    const origin = id ? d.store.origin(id) : null;
    if (!origin) return 'The message this reply answers is not recorded';
    const no = allowed(origin, view());
    return no ? `Not sent: ${no.why}` : null;
  }

  return { admit, fetch, handle, interrupt, refusal, anchor };
}
export type BotIntake = ReturnType<typeof createBotIntake>;
