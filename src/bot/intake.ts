/**
 * What the bot does with one Discord message. It replies with the route the message would take and
 * starts nothing: this module has no way to start a BB thread or to send into one. Its only Discord
 * requests are the image downloads it asks `download` for. Only gateway fields decide who sent a
 * message (`gate.ts`); its text is only classified.
 *
 * - `admit` runs when the gateway delivers a message, before the gateway's cursor moves past it. It
 *   asks the gate, and either stores a sealed envelope to handle or settles the message for good.
 * - `fetch` downloads an admitted message's images, apart from handling, so a slow download never
 *   holds up another message. Each image settles on its own as it ends. A message is handled only
 *   once none of its images still waits (`store.queued(…, 'ready')`).
 * - `handle` classifies it, then commits everything it does in one transaction: the ledger row, the
 *   learning signal, the thread binding, the reply rows in the outbox and the message's settled
 *   state. Before that commit nothing anyone can see has happened, so a stop or a crash only means
 *   it is handled again; after it, the message is settled and its reply is queued exactly once.
 *
 * An image's signed link is held only in this module's memory, from admission to its download. A
 * restart loses it: such an image is skipped as `lost` and named, never fetched from a stored link.
 *
 * A message in a configured channel gets its reply in a thread under it: the route, the two-option
 * question, or a refusal. The owner's reply in such a thread continues there: the answer to the
 * question, or a `#work` correction.
 */
import type { DiscordDelivery } from '../discord/delivery.ts';
import { requestLabel } from '../intake/brief.ts';
import type { Channel } from '../intake/channels.ts';
import { classify, type Classification, type IntakeContext } from '../intake/classify.ts';
import { keptCount, MAX_WAITING_IMAGES, type MessageImage, type NewImage, type SkipReason } from '../intake/images.ts';
import { JevError, type JevClient } from '../intake/jev.ts';
import type { MessageRecord } from '../intake/ledger.ts';
import type { Intake } from '../intake/service.ts';
import { bounded, Stopped } from '../lifecycle.ts';
import type { Fetched } from './attachments.ts';
import type { DiscordMessage } from './discord.ts';
import { allowed, gate, type Envelope, type GateView, type Refusal } from './gate.ts';
import * as say from './replies.ts';
import { BOT, repliedMessageId, replyEventId, replyLane, replyPayloads, type ReplyTarget } from './seam.ts';
import type { BotStore, BoundThread, OpenChoice, Settled } from './store.ts';

export interface BotIntakeDeps {
  intake: Pick<Intake, 'channels' | 'ledger' | 'people' | 'context' | 'hosts' | 'seal' | 'images'>;
  store: BotStore;
  delivery: Pick<DiscordDelivery, 'postPayloads'>;
  /** Downloads one image link (`attachments.ts`). Rejects only when `signal` aborts. */
  download(source: string, maxBytes: number, signal: AbortSignal, timeoutMs: number): Promise<Fetched>;
  /** Called after reply rows were committed, so the delivery service need not wait for its next tick. */
  queued?: () => void;
  /** Read on every decision, never cached: a setting changed mid-request applies to that request. */
  current(): { owner: string | null; paused: boolean; imageMaxBytes: number };
  now?: () => number;
  classifyMs?: number;
  /** How long all of one message's downloads get together. */
  imagesMs?: number;
}

export type Handled = { action: Settled; why: string };

const SETUP_UNAVAILABLE = 'the routing registry or the project list could not be read';

/**
 * How long the classifier gets for one message. After that the message is routed as if the
 * classifier were unavailable, so its sender still hears back and the next message is not held up.
 */
export const CLASSIFY_MS = 60_000;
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
}

export function createBotIntake(d: BotIntakeDeps) {
  const now = d.now ?? Date.now;
  const view = (): GateView => {
    const s = d.current();
    return {
      paused: s.paused, owner: s.owner || null, pausedSince: ms => d.store.pauses.since(ms),
      channelByDiscordId: id => d.intake.channels.byDiscordId(id), channel: id => d.intake.channels.get(id),
      thread: id => d.store.thread(id), person: id => d.intake.people.get(id),
    };
  };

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
        enqueue(m.id, say.typedOnly, { threadId: a.notice.threadId, under });
      }
      return true;
    });
    if (first && a.notice) d.queued?.();
    return first ? { kind: 'settled', state: a.state, why: a.why } : { kind: 'duplicate' };
  }

  /**
   * Handles one admitted message the caller took with `store.begin`. Resolves once it is settled.
   * Rejects, with nothing done, when `signal` aborts or something fails before the commit.
   */
  async function handle(e: Envelope, claim: string, signal: AbortSignal): Promise<Handled> {
    // Asked again at the commit; asked here first so a message that no longer counts costs no outside call.
    const early = allowed(e, view());
    if (early) return settled(e.id, commit(e, claim, quiet(early)));
    const bound = e.where === 'thread' ? d.store.thread(e.channelId) : null;
    const channel = bound ? d.intake.channels.get(bound.channel) : d.intake.channels.byDiscordId(e.channelId);
    if (!channel) return settled(e.id, commit(e, claim, quiet({ state: 'ignored', why: 'not a channel the bot reads' })));
    const plan = withSkipped(await planFor(e, channel, bound, signal), d.intake.images.of(e.id));
    if (signal.aborted) throw new Stopped('stopped');
    const done = settled(e.id, commit(e, claim, plan));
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

  async function planFor(e: Envelope, channel: Channel, bound: BoundThread | null, signal: AbortSignal): Promise<Plan> {
    const none = { work: null, task: null };
    let text = e.text;
    let pick: string | undefined;
    const asked = bound?.choice ?? null;
    if (asked) {
      const n = Number(e.text.trim().replace(/[.)]$/, ''));
      pick = Number.isInteger(n) ? asked.options[n - 1] : undefined;
      if (!pick) return { state: 'asked', why: 'the answer was not one of the numbers', reply: say.pickAgain(asked.options.length), label: none, row: null };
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
      return { state: 'refused', why: SETUP_UNAVAILABLE, reply: say.setupUnavailable, label: none, row: null };
    }
    const c = await classifyInTime(context, {
      text, images, channel, author: e.authorId, source: 'discord', id: `discord:${e.id}`, record: 'later', createdAt: now(), dry: true,
    }, signal);
    // A new question is about the request just classified: this message, or the one a pick was applied to.
    const plan = await replyFor(c, e.authorId, asked ? { request: asked.request, messageId: asked.messageId } : { request: e.text, messageId: e.id }, signal);
    if (!bound) return plan;
    // A correction counts only once the work it names has passed the registry and every route check:
    // the reply shows a route for exactly that work. A refused or unknown `#work` teaches nothing.
    const named = pick ?? c.parsed.spec.work;
    if (named && c.outcome.kind === 'route' && c.outcome.work === named) {
      // A pick labels the request its question was asked about. `#work` relabels the thread's first request.
      plan.learn = { messageId: asked ? asked.messageId : bound.originMessageId, by: bound.authorId, kind: asked ? 'choice' : 'reroute', toWork: named };
      // The question is answered.
      if (asked) plan.choice = null;
    }
    return plan;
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

  async function machineNote(author: string, signal: AbortSignal): Promise<say.MachineNote> {
    const person = d.intake.people.get(author);
    if (!person) return { none: 'no-record' };
    if (!person.hostId) return { none: 'no-machine' };
    const host = (await d.intake.hosts(signal)).find(h => h.id === person.hostId);
    return { name: host?.name ?? person.hostId };
  }

  /** What the bot would say about this classification. Nothing here starts anything. */
  async function replyFor(c: Classification, author: string, about: { request: string; messageId: string }, signal: AbortSignal): Promise<Plan> {
    const o = c.outcome;
    const row = c.row;
    if (o.kind === 'refused') return { state: 'refused', why: o.why.join('; '), reply: say.refused(o.why), label: { work: null, task: null }, row };
    if (o.kind === 'choose') {
      const options = o.options.map(x => x.work);
      const base = { why: options.join(' or '), label: { work: null, task: o.task }, row };
      // Only the owner's replies are read in a thread, so only the owner is asked for one.
      if (author !== (d.current().owner || null)) return { ...base, state: 'replied', reply: say.twoRoutes(o.options, await machineNote(author, signal)) };
      return { ...base, state: 'asked', reply: say.question(o.options, await machineNote(author, signal)), choice: { options, ...about } };
    }
    if (o.kind !== 'route') return { state: 'ignored', why: o.why.join('; '), reply: null, label: { work: null, task: null }, row };
    return {
      state: 'replied', why: `would route ${o.work} → ${o.seats.map(s => s.seat).join(' + ')}`,
      reply: say.dryRoute(o, await machineNote(author, signal)), label: { work: o.work, task: o.task }, row,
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
   * Everything a handled message does, in one transaction. The gate's settings check runs again
   * here: a pause, a removed sender or a moved channel since the message arrived settles it with no
   * reply and no record. A throw undoes all of it and leaves the message as it was.
   */
  function commit(e: Envelope, claim: string, plan: Plan): Handled {
    return d.store.transaction(() => {
      const revoked = allowed(e, view());
      const done: Handled = revoked ? { action: revoked.state, why: revoked.why } : { action: plan.state, why: plan.why };
      if (!d.store.settle(e.id, claim, done.action, done.why, now())) throw new Error('The message is no longer this pass\'s to settle');
      if (revoked) return done;
      if (plan.row) d.intake.ledger.record(plan.row);
      if (plan.learn) learn(plan.learn);
      if (plan.reply === null) return done;
      const channel = e.where === 'channel' ? d.intake.channels.byDiscordId(e.channelId) : null;
      const target: ReplyTarget = channel
        ? { threadId: e.id, under: { channelId: e.channelId, name: requestLabel({ channel: channel.name, ...plan.label, messageId: e.id }) } }
        : { threadId: e.channelId, under: null };
      // A thread started on a message has the message's id, so the binding can be written before Discord is asked.
      if (channel) d.store.bind({ discordThreadId: e.id, originMessageId: e.id, channel: channel.id, parentChannelId: e.channelId, authorId: e.authorId, request: e.text }, now());
      if (plan.choice !== undefined) d.store.setChoice(target.threadId, plan.choice);
      enqueue(e.id, plan.reply, target);
      return done;
    });
  }

  /**
   * Asked when a queued reply row is about to be sent: why it must not go out now, or null. The same
   * settings check as the gate, on the message the row answers.
   */
  function refusal(rowId: string): string | null {
    const id = repliedMessageId(rowId);
    const origin = id ? d.store.origin(id) : null;
    if (!origin) return 'The message this reply answers is not recorded';
    const no = allowed(origin, view());
    return no ? `Not sent: ${no.why}` : null;
  }

  return { admit, fetch, handle, interrupt, refusal };
}
export type BotIntake = ReturnType<typeof createBotIntake>;
