/**
 * What the bot does with one Discord message. It replies with the route the message would take and
 * starts nothing: this module has no way to start a BB thread or to send into one. Only gateway
 * fields decide who sent a message; its text is only classified.
 *
 * - A message in a configured channel opens a thread under it and replies there: the route, the
 *   two-option question, or a refusal.
 * - A reply in one of the bot's threads continues there: the answer to the question, or a `#work`
 *   correction, shows the route for the original request. The thread is looked up from what the bot
 *   stored, never from the text.
 */
import { requestLabel } from '../intake/brief.ts';
import type { Channel } from '../intake/channels.ts';
import { classify, type Classification } from '../intake/classify.ts';
import type { Intake } from '../intake/service.ts';
import { PERSON_MESSAGE_TYPES, type DiscordMessage } from './discord.ts';
import * as say from './replies.ts';
import { safeReason, type DiscordRest } from './rest.ts';
import type { Outbound } from './seam.ts';
import type { BotStore, BoundThread, MessageState } from './store.ts';

export interface BotIntakeDeps {
  intake: Pick<Intake, 'channels' | 'ledger' | 'people' | 'context' | 'hosts' | 'seal'>;
  store: BotStore;
  rest: Pick<DiscordRest, 'startThread'>;
  outbound: Outbound;
  /** Read on every decision, never cached: a setting changed mid-request applies to that request. */
  current(): { owner: string | null; paused: boolean };
  now?: () => number;
}

export type Handled = { action: MessageState; why: string };

const SETUP_UNAVAILABLE = 'the routing registry or the project list could not be read';

/** The longest any one Discord, Jev or BB call may hold a message. */
const IO_MS = 60_000;

export function createBotIntake(d: BotIntakeDeps) {
  const now = d.now ?? Date.now;
  const owner = () => d.current().owner || null;
  /** The stop signal of the message being handled. Messages are handled one at a time, so one slot is enough. */
  let stop: AbortSignal = new AbortController().signal;
  const io = () => AbortSignal.any([stop, AbortSignal.timeout(IO_MS)]);
  const post = (thread: string, markdown: string) => d.outbound.post(thread, { kind: 'message', title: null, markdown, screenshots: [], at: now() }, io());

  /** Why the bot never looks at this message, or null when it is one to admit. Read from gateway fields only. */
  function skip(m: DiscordMessage): string | null {
    if (!d.intake.channels.byDiscordId(m.channel_id) && !d.store.thread(m.channel_id)) return 'not a channel or thread the bot reads';
    if (m.webhook_id) return 'a webhook posted it';
    if (m.author.bot || m.author.system) return 'a bot posted it';
    if (m.edited_timestamp) return 'it was edited';
    if (!PERSON_MESSAGE_TYPES.has(m.type)) return `message type ${m.type} is not a request`;
    if (m.message_reference || m.message_snapshots?.length) return 'it references another message';
    return null;
  }

  /**
   * Handles one admitted message (see `BotStore.admit`), which the caller has taken with `begin`. Every
   * path settles it, so it is never handled twice.
   */
  async function onMessage(m: DiscordMessage, signal: AbortSignal): Promise<Handled> {
    stop = signal;
    const skipped = skip(m);
    const settle = (h: Handled & { action: MessageState }) => { d.store.settle(m.id, h.action, h.why, now()); return h; };
    if (skipped) return settle({ action: 'ignored', why: skipped });
    const channel = d.intake.channels.byDiscordId(m.channel_id);
    const bound = channel ? null : d.store.thread(m.channel_id);
    if (d.current().paused) return settle({ action: 'paused', why: 'intake is paused' });
    try {
      return settle(channel ? await fromChannel(m, channel) : await fromThread(m, bound!));
    } catch (error) {
      settle({ action: 'failed', why: safeReason(error) });
      throw error;
    }
  }

  async function fromChannel(m: DiscordMessage, channel: Channel): Promise<Handled & { action: MessageState }> {
    const author = m.author.id;
    if (!channel.allowedUserIds.includes(author)) return { action: 'ignored', why: 'the author is not on this channel\'s list' };
    // In a shared channel, a sender without a People record here has their own BB, whose bot answers them.
    if (!d.intake.people.get(author) && channel.unknownSenders === 'silent') return { action: 'ignored', why: 'the sender has no People record and the channel stays silent for them' };
    const opened = async (work: string | null, task: string | null) => {
      const thread = await d.rest.startThread(m.channel_id, m.id, requestLabel({ channel: channel.name, work, task, messageId: m.id }), io());
      d.store.bind({ discordThreadId: thread.id, originMessageId: m.id, channel: channel.id, parentChannelId: m.channel_id, authorId: author, request: d.intake.seal.text(m.content) }, now());
      return thread;
    };
    const context = await readContext();
    if (!context) {
      // Fail closed, but say so: the sender is allowed here and would otherwise hear nothing.
      await post((await opened(null, null)).id, say.setupUnavailable);
      return { action: 'refused', why: SETUP_UNAVAILABLE };
    }
    const c = await classify(context, {
      text: m.content, channel, author, source: 'discord', id: `discord:${m.id}`, record: true, createdAt: now(), dry: true, signal: io(),
    });
    if (c.outcome.kind === 'ignore') return { action: 'ignored', why: c.outcome.why.join('; ') };
    const work = c.outcome.kind === 'route' ? c.outcome.work : null;
    const task = c.outcome.kind === 'route' || c.outcome.kind === 'choose' ? c.outcome.task : null;
    const thread = await opened(work, task);
    return act(c, thread.id, author);
  }

  async function fromThread(m: DiscordMessage, bound: BoundThread): Promise<Handled & { action: MessageState }> {
    const channel = d.intake.channels.get(bound.channel);
    if (!channel) return { action: 'ignored', why: 'the thread\'s channel was removed' };
    // Read now, not when the thread was opened: a moved channel or a removed person ends the thread.
    if (channel.discordChannelId !== bound.parentChannelId) return { action: 'ignored', why: 'the channel now points at another Discord channel' };
    if (!channel.allowedUserIds.includes(m.author.id)) return { action: 'ignored', why: 'the author is no longer on the channel\'s list' };
    if (m.author.id !== owner() || bound.authorId !== owner()) return { action: 'ignored', why: 'only the owner\'s replies in the owner\'s threads act' };

    let text = m.content;
    if (bound.choice) {
      const n = Number(m.content.trim().replace(/[.)]$/, ''));
      const pick = Number.isInteger(n) ? bound.choice[n - 1] : undefined;
      if (!pick) {
        await post(bound.discordThreadId, say.pickAgain(bound.choice.length));
        return { action: 'asked', why: 'the answer was not one of the numbers' };
      }
      learn(bound, 'choice', pick);
      // The original request, now with the work the owner picked; routing checks it like any message.
      text = `${bound.request} #${pick}`;
    }
    const context = await readContext();
    if (!context) {
      await post(bound.discordThreadId, say.setupUnavailable);
      return { action: 'refused', why: SETUP_UNAVAILABLE };
    }
    const c = await classify(context, {
      text, channel, author: m.author.id, source: 'discord', id: `discord:${m.id}`, record: true, createdAt: now(), dry: true, signal: io(),
    });
    // A `#work` reply corrects the route the bot gave the request.
    if (!bound.choice && c.parsed.spec.work) learn(bound, 'reroute', c.parsed.spec.work);
    if (c.outcome.kind === 'ignore') return { action: 'ignored', why: c.outcome.why.join('; ') };
    return act(c, bound.discordThreadId, m.author.id);
  }

  /** The routing context, or null when the registry or BB's project list cannot be read. */
  async function readContext() {
    try { return await d.intake.context(); } catch { return null; }
  }

  /**
   * The owner said which work their earlier request was, by picking from the question or by naming it
   * in a reply. The signal goes on that request, so learning reads it as the request's label.
   */
  function learn(bound: BoundThread, kind: 'choice' | 'reroute', toWork: string) {
    const original = `discord:${bound.originMessageId}`;
    const before = d.intake.ledger.get(original);
    if (!before) return;
    const o = before.outcomeValue;
    const fromWork = o.kind === 'route' ? o.work : o.kind === 'choose' ? o.options[0]?.work ?? null : null;
    if (kind === 'reroute' && fromWork === toWork) return;
    d.intake.ledger.signal(original, { kind, toWork, fromWork, by: bound.authorId, at: now() });
  }

  async function machineNote(author: string): Promise<say.MachineNote> {
    const person = d.intake.people.get(author);
    if (!person) return { none: 'no-record' };
    if (!person.hostId) return { none: 'no-machine' };
    const host = (await d.intake.hosts()).find(h => h.id === person.hostId);
    return { name: host?.name ?? person.hostId };
  }

  /** Replies with what the message would do. Nothing here starts anything. */
  async function act(c: Classification, thread: string, author: string): Promise<Handled & { action: MessageState }> {
    const o = c.outcome;
    if (o.kind === 'refused') {
      await post(thread, say.refused(o.why));
      return { action: 'refused', why: o.why.join('; ') };
    }
    if (o.kind === 'choose') {
      d.store.setChoice(thread, o.options.map(x => x.work));
      await post(thread, say.question(o.options, await machineNote(author)));
      return { action: 'asked', why: o.options.map(x => x.work).join(' or ') };
    }
    if (o.kind !== 'route') return { action: 'ignored', why: o.why.join('; ') };
    await post(thread, say.dryRoute(o, await machineNote(author)));
    return { action: 'replied', why: `would route ${o.work} → ${o.seats.map(s => s.seat).join(' + ')}` };
  }

  return { skip, onMessage };
}
export type BotIntake = ReturnType<typeof createBotIntake>;
