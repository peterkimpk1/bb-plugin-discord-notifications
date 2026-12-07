/**
 * The one gate in. Whether the bot reads a Discord message is decided here and nowhere else, from
 * gateway fields and current settings only, never from the message's text. The gateway calls it when
 * a message arrives, before its resume cursor moves past the message, and the answer is recorded
 * then: a message that arrived while intake was paused, or from someone not allowed, is settled for
 * good and cannot be picked up later. The handler calls `allowed` once more when it commits, so a
 * setting changed while a message waited still applies.
 */
import type { Channel } from '../intake/channels.ts';
import type { NewImage } from '../intake/images.ts';
import type { Person } from '../intake/people.ts';
import { admitFiles, carriesFile } from './attachments.ts';
import { PERSON_MESSAGE_TYPES, type DiscordMessage } from './discord.ts';
import type { BoundThread } from './store.ts';

/**
 * What the bot keeps of an admitted message until it is handled: who, where, and the text. The text
 * goes through the sealer when it is stored. Nothing else of the gateway event is kept.
 */
export interface Envelope {
  id: string;
  /** The Discord channel the message is in, or the bot's thread. */
  channelId: string;
  authorId: string;
  where: 'channel' | 'thread';
  /**
   * The text as typed, without the mention that addresses the bot (`withoutMention`), and with each
   * work-type role mentioned at its start or end written as that work's tag at its end (`withWorkRoles`).
   */
  text: string;
  /**
   * It mentioned the bot's user, or a work-type role the bot holds. In a channel that reads every
   * message, a mention addresses the bot.
   */
  mentioned?: boolean;
}

/**
 * What every later check knows of a message: where it is, who sent it, and whether it mentioned the
 * bot. Recorded when it arrived (`store.admit`, `store.dispose`) and read back for each check, so the
 * answer never depends on which step is asking.
 */
export interface Asked { id: string; channelId: string; authorId: string; mentioned: boolean }
export const askedOf = (e: Envelope): Asked => ({ id: e.id, channelId: e.channelId, authorId: e.authorId, mentioned: e.mentioned === true });

export interface GateView {
  paused: boolean;
  /** Whether intake has been paused at any time from that moment (epoch ms) until now. */
  pausedSince(ms: number): boolean;
  owner: string | null;
  /** The bot's own Discord user id, from the gateway; null before the first READY. */
  self: string | null;
  channelByDiscordId(id: string): Channel | null;
  channel(id: string): Channel | null;
  thread(discordThreadId: string): BoundThread | null;
  person(discordUserId: string): Person | null;
  /**
   * The registry work type a role names, when the bot holds that role in this server and its name is
   * a registry work key; otherwise null. Any other role mention is never a tag.
   */
  workRole?(guildId: string, roleId: string): string | null;
}

export type Refusal = 'paused' | 'ignored' | 'refused';

export type Admission =
  /** Not a message the bot keeps any record of: another channel, or not written by a person. */
  | { kind: 'skip'; why: string }
  /**
   * Settled on arrival and never handled. `notice` is set when the sender is told, with fixed text,
   * in `thread`; `under` is set when that thread has to be started under their message first.
   */
  | { kind: 'settle'; state: Refusal; why: string; mentioned: boolean; notice: { threadId: string; under: { channelId: string } | null } | null }
  /**
   * `files` is what is recorded for each attachment. `links` are the signed links of those that wait
   * to be downloaded, by position: secrets the bot holds in memory until then, never stored.
   */
  | { kind: 'admit'; envelope: Envelope; files: NewImage[]; links: Map<number, string> };

/** Code is never read as a quote: a `>` shell prompt inside a fence is not someone else's words. */
const QUOTE_LINE = /^\s*>{1,3}\s/m;
const stripCode = (text: string) => text.replace(/```[\s\S]*?(?:```|$)/g, '').replace(/`[^`\n]*`/g, '');
const DEFAULT_TYPE = 0;
const FORWARD = 1;

const DISCORD_EPOCH_MS = 1_420_070_400_000;
/** When Discord created the message: the top bits of its id. A gateway field, not something the sender types. */
export const sentAt = (messageId: string) => Number(BigInt(messageId) >> 22n) + DISCORD_EPOCH_MS;

/**
 * The channel record a Discord channel or bot thread is in right now, found the one way every check
 * finds it: by the Discord channel, or for a bot thread by its record, which must still point at the
 * Discord channel the thread was opened in. A record moved elsewhere ends its threads.
 */
export function placeOf(discordChannelId: string, view: Pick<GateView, 'channelByDiscordId' | 'thread' | 'channel'>):
  { channel: Channel; bound: BoundThread | null } | { channel: null; bound: BoundThread | null; why: string } {
  // A thread the bot opened is a thread, whatever a channel record says about its id: a record
  // pointed at a thread's id never makes a message in that thread a new request in a channel.
  const bound = view.thread(discordChannelId);
  const direct = bound ? null : view.channelByDiscordId(discordChannelId);
  if (direct) return { channel: direct, bound: null };
  const channel = bound ? view.channel(bound.channel) : null;
  if (!channel) return { channel: null, bound, why: bound ? 'the thread\'s channel was removed' : 'not a channel the bot reads' };
  // Read now, not when the thread was opened.
  if (channel.discordChannelId !== bound!.parentChannelId) return { channel: null, bound, why: 'the channel now points at another Discord channel' };
  return { channel, bound };
}

/** Said of a message that does not mention the bot, in a channel or thread that answers only a mention. */
export const NOT_MENTIONED = 'the channel answers only when the bot is mentioned';

/**
 * Whether this message may be read, answered or reacted to in this place right now. Null when it
 * may. Reads current settings, the message's id and what was recorded when it arrived, so it gives
 * the same answer for a message at admission, for its envelope when it is classified, at the start
 * gate and at the commit, and for each reply and reaction row when that is sent. The channel's
 * trigger is one of those settings: a message that did not mention the bot counts only while its
 * channel reads every message, however it was admitted.
 */
export function allowed(at: Asked, view: GateView): { state: Refusal; why: string } | null {
  if (view.paused) return { state: 'paused', why: 'intake is paused' };
  // A pause is not undone by ending it. A message sent during one and delivered late (the connection
  // was down, or Discord replayed it), or one still waiting when a pause came and went, stays unanswered.
  if (view.pausedSince(sentAt(at.id))) return { state: 'paused', why: 'intake was paused after it was sent' };
  const place = placeOf(at.channelId, view);
  if (!place.channel) return { state: 'ignored', why: place.why };
  const { channel, bound } = place;
  if (!channel.allowedUserIds.includes(at.authorId)) return { state: 'ignored', why: 'the author is not on this channel\'s list' };
  // A thread follows its channel's trigger, read now.
  if (channel.trigger === 'mention' && !at.mentioned) return { state: 'ignored', why: NOT_MENTIONED };
  if (bound) {
    if (at.authorId !== view.owner || bound.authorId !== view.owner) return { state: 'ignored', why: 'only the owner\'s replies in the owner\'s threads are read' };
    return null;
  }
  // In a shared channel, a sender without a People record here has their own BB, whose bot answers them.
  if (!view.person(at.authorId) && channel.unknownSenders === 'silent') return { state: 'ignored', why: 'the sender has no People record and the channel stays silent for them' };
  return null;
}

/** Whether the message mentions the bot's own user. Unknown before READY, so nothing counts as one. */
export const mentions = (m: Pick<DiscordMessage, 'mentions'>, self: string | null) => !!self && (m.mentions ?? []).some(u => u.id === self);

/**
 * The message without the mention that addresses the bot: one mention of the bot's own user, `<@id>`
 * or the older `<@!id>`, at the very start, with the spaces around it. Nothing else is taken out or
 * changed. A mention anywhere else is part of what the sender wrote, in a code span or outside one,
 * and stays as typed: the owner's words reach the owner's run as they are.
 */
export function withoutMention(content: string, self: string | null): string {
  if (!self) return content;
  return content.replace(new RegExp(`^[ \\t]*<@!?${self}>[ \\t]*`), '');
}

/** The work-type roles a message mentions, by role id: each one the bot holds that names a registry work type. */
export function workRolesOf(m: Pick<DiscordMessage, 'mention_roles' | 'guild_id'>, view: Pick<GateView, 'workRole'>): Map<string, string> {
  const out = new Map<string, string>();
  if (!m.guild_id || !view.workRole) return out;
  for (const id of m.mention_roles ?? []) {
    const work = view.workRole(m.guild_id, id);
    if (work) out.set(id, work);
  }
  return out;
}

/**
 * The text the bot reads: as typed, without the mention that addresses it (`withoutMention`), and
 * with each work-type role mentioned at the start or the end of the message, as Discord's
 * autocomplete puts it (`@chore Fix the login`, `@bot @chore Fix the login`, `Fix the login @chore`),
 * written as that work's tag at the end, where tags are read: every rule a typed tag meets applies to
 * it. A work-type role mentioned anywhere else stays as typed and names nothing, like a tag before
 * the end. With no work-type role mentioned this is `withoutMention`, exactly.
 */
export function withWorkRoles(content: string, self: string | null, roles: ReadonlyMap<string, string>): string {
  if (roles.size === 0) return withoutMention(content, self);
  const lead: string[] = [];
  const tail: string[] = [];
  let text = content;
  let bot = false;
  // The leading run: work-type roles and, once, the bot's own mention, in any order.
  for (;;) {
    const m = /^[ \t]*<@([!&]?)(\d{1,20})>[ \t]*/.exec(text);
    if (m?.[1] === '&' && roles.has(m[2]!)) lead.push(roles.get(m[2]!)!);
    else if (m && m[1] !== '&' && m[2] === self && !bot) bot = true;
    else break;
    text = text.slice(m[0].length);
  }
  for (let m = /[ \t]*<@&(\d{1,20})>\s*$/.exec(text); m && roles.has(m[1]!); m = /[ \t]*<@&(\d{1,20})>\s*$/.exec(text)) {
    tail.unshift(roles.get(m[1]!)!);
    text = text.slice(0, m.index);
  }
  const tags = [...new Set([...lead, ...tail])].map(w => `#${w}`);
  if (tags.length === 0) return withoutMention(content, self);
  const body = text.trimEnd();
  return body ? `${body} ${tags.join(' ')}` : tags.join(' ');
}

export function gate(m: DiscordMessage, view: GateView): Admission {
  // The same order as `placeOf`: a thread the bot opened first, so its id is never read as a channel's.
  const bound = view.thread(m.channel_id);
  const channel = bound ? null : view.channelByDiscordId(m.channel_id);
  if (!channel && !bound) return { kind: 'skip', why: 'not a channel or thread the bot reads' };
  if (m.webhook_id) return { kind: 'skip', why: 'a webhook posted it' };
  if (m.author.bot || m.author.system) return { kind: 'skip', why: 'a bot posted it' };
  if (!PERSON_MESSAGE_TYPES.has(m.type)) return { kind: 'skip', why: `message type ${m.type} is not a request` };
  // A thread follows its channel's setting. A thread whose channel was removed is read as the default.
  const home = channel ?? view.channel(bound!.channel);
  // A work-type role the bot holds addresses it as its own mention does (`roles.ts`).
  const roles = workRolesOf(m, view);
  const mentioned = mentions(m, view.self) || roles.size > 0;
  if ((home?.trigger ?? 'mention') === 'mention' && !mentioned) return { kind: 'skip', why: NOT_MENTIONED };
  const content = withWorkRoles(m.content, view.self, roles);

  const settle = (state: Refusal, why: string, notice: Extract<Admission, { kind: 'settle' }>['notice'] = null): Admission => ({ kind: 'settle', state, why, mentioned, notice });
  const no = allowed({ id: m.id, channelId: m.channel_id, authorId: m.author.id, mentioned }, view);
  if (no) return settle(no.state, no.why);
  if (m.edited_timestamp) return settle('ignored', 'it was edited');

  // Only a message its author typed is read. A Discord reply, a forward and a quote all carry or
  // point at words someone else may have written, so none of them is read, whoever they point at.
  // The sender is told so only when the message mentions the bot. Nothing reads such a message, so
  // nothing else can tell one meant for the bot from people talking to each other, and where the
  // channel reads every message the bot stays out of that.
  const here = !mentioned ? null : bound ? { threadId: m.channel_id, under: null } : { threadId: m.id, under: { channelId: m.channel_id } };
  if (m.message_snapshots?.length || m.message_reference?.type === FORWARD) return settle('refused', 'it forwards another message', here);
  // People reply to each other in a channel all day; the bot stays out of that. In its own thread it says why.
  // Discord sends `referenced_message` only on a reply, as null when the message replied to was deleted.
  if (m.type !== DEFAULT_TYPE || m.message_reference || m.referenced_message !== undefined) return settle('refused', 'it is a Discord reply to another message', bound ? here : null);
  if (QUOTE_LINE.test(stripCode(content))) return settle('refused', 'it quotes text', here);
  // A screenshot with no words is a request too: its bytes decide whether it is one. Anything refused above downloads nothing.
  if (!content.trim() && !carriesFile(m.attachments)) return settle('ignored', 'it has no text and no attachment');

  return {
    kind: 'admit',
    envelope: { id: m.id, channelId: m.channel_id, authorId: m.author.id, where: bound ? 'thread' : 'channel', text: content, ...(mentioned ? { mentioned } : {}) },
    ...admitFiles(m.attachments),
  };
}
