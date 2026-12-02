/**
 * What the bot does with one Discord message. It replies with the route the message would take and
 * starts nothing: this module has no way to start a BB thread or to send into one. Its only Discord
 * requests are the image downloads it asks `download` for. Only gateway fields decide who sent a
 * message (`gate.ts`); its text is only classified.
 *
 * - `admit` runs when the gateway delivers a message, before the gateway's cursor moves past it. It
 *   asks the gate, and either stores a sealed envelope to handle or settles the message for good.
 * - `handle` downloads the message's images, classifies it, then commits everything it does in one
 *   transaction: the ledger row, the learning signal, the thread binding, the reply rows in the
 *   outbox and the message's settled state. Before that commit nothing anyone can see has happened,
 *   so a stop or a crash only means it is handled again; after it, the message is settled and its
 *   reply is queued exactly once. Each image settles on its own as it is downloaded, so handling
 *   again fetches only what is still pending (`src/intake/images.ts`).
 *
 * A message in a configured channel gets its reply in a thread under it: the route, the two-option
 * question, or a refusal. The owner's reply in such a thread continues there: the answer to the
 * question, or a `#work` correction.
 */
import type { DiscordDelivery } from '../discord/delivery.ts';
import { requestLabel } from '../intake/brief.ts';
import type { Channel } from '../intake/channels.ts';
import { classify, type Classification, type IntakeContext } from '../intake/classify.ts';
import { keptCount, type MessageImage, type SkipReason } from '../intake/images.ts';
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
  download(source: string, maxBytes: number, signal: AbortSignal): Promise<Fetched>;
  /** Called after reply rows were committed, so the delivery service need not wait for its next tick. */
  queued?: () => void;
  /** Read on every decision, never cached: a setting changed mid-request applies to that request. */
  current(): { owner: string | null; paused: boolean; imageMaxBytes: number };
  now?: () => number;
  classifyMs?: number;
}

export type Handled = { action: Settled; why: string };

const SETUP_UNAVAILABLE = 'the routing registry or the project list could not be read';

/**
 * How long the classifier gets for one message. After that the message is routed as if the
 * classifier were unavailable, so its sender still hears back and the next message is not held up.
 */
export const CLASSIFY_MS = 60_000;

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
        d.intake.images.record(a.envelope.id, a.files, now());
        return true;
      });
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
    if (early) return commit(e, claim, quiet(early));
    const bound = e.where === 'thread' ? d.store.thread(e.channelId) : null;
    const channel = bound ? d.intake.channels.get(bound.channel) : d.intake.channels.byDiscordId(e.channelId);
    if (!channel) return commit(e, claim, quiet({ state: 'ignored', why: 'not a channel the bot reads' }));
    await fetchImages(e, claim, signal);
    // A pause or a removal while the images were fetched: nothing more is asked of anyone.
    const late = allowed(e, view());
    if (late) return commit(e, claim, quiet(late));
    const plan = withSkipped(await planFor(e, channel, bound, signal), d.intake.images.of(e.id));
    if (signal.aborted) throw new Stopped('stopped');
    const done = commit(e, claim, plan);
    d.queued?.();
    return done;
  }

  const quiet = (no: { state: Refusal; why: string }): Plan => ({ state: no.state, why: no.why, reply: null, label: { work: null, task: null }, row: null });

  /**
   * Downloads the message's pending images, one at a time, each settled as it ends. The settings
   * check runs before each one, so a pause or a removal stops the rest; whatever is left settles
   * unread with the message. Only the pass holding the message writes, so a pass a reload took the
   * message from cannot store anything after it.
   */
  async function fetchImages(e: Envelope, claim: string, signal: AbortSignal) {
    const waiting = d.intake.images.pending(e.id);
    for (const p of waiting) {
      if (signal.aborted) throw new Stopped('stopped');
      if (allowed(e, view())) return;
      const max = d.current().imageMaxBytes;
      const got: Fetched = p.declaredBytes !== null && p.declaredBytes > max ? { ok: false, reason: 'too-large' } : await d.download(p.source, max, signal);
      if (signal.aborted) throw new Stopped('stopped');
      d.store.transaction(() => {
        if (!d.store.holds(e.id, claim)) throw new Error('The message is no longer this pass\'s to settle');
        if (got.ok) d.intake.images.keep(e.id, p.position, got.data, got.kind, now());
        else d.intake.images.skip(e.id, p.position, got.reason, now());
      });
    }
    if (waiting.length) d.intake.images.prune(now());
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

  return { admit, handle, refusal };
}
export type BotIntake = ReturnType<typeof createBotIntake>;
