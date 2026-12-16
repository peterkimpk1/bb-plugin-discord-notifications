/**
 * The one gate in. Whether the bot reads a Discord message is decided here and nowhere else, from
 * gateway fields and current settings only, never from the message's text, with one exception: a
 * pasted `@<bot name>` at the very start stands for the mention it names (`namedBy`). The gateway calls it when
 * a message arrives, before its resume cursor moves past the message, and the answer is recorded
 * then: a message that arrived while intake was paused, or from someone not allowed, is settled for
 * good and cannot be picked up later. The handler calls `allowed` once more when it commits, so a
 * setting changed while a message waited still applies.
 */
import type { Channel } from '../intake/channels.ts';
import type { NewImage } from '../intake/images.ts';
import type { Person } from '../intake/people.ts';
import { admitFiles, carriesFile } from './attachments.ts';
import { PERSON_MESSAGE_TYPES, repliedSchema, sentAt, type DiscordMessage } from './discord.ts';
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
  /** The text as typed, without the mention that addresses the bot (`withoutMention`). */
  text: string;
  /** It mentioned the bot's user. In a channel that reads every message, a mention addresses the bot. */
  mentioned?: boolean;
  /** The work-type roles it mentioned that counted when it arrived (`workRolesOf`). A role mention is not a mention of the bot. */
  roles?: RoleMentions;
  /**
   * Not a Discord message: a press of a button on the bot's question (`choice.ts`, NM-3886). `id` is
   * the press's own Discord id, `text` the option's number, `choice` the request the question
   * was asked about, and `work` the option's work when it was pressed. The bot reacts to no such id, and it answers only that question.
   */
  press?: { choice: string; work: string };
  /**
   * Not a Discord message: a press of Retry on the card of a run that failed or was stopped
   * (`steer.ts`, NM-3888). `id` is the press's own Discord id, `channelId` the run's Discord thread,
   * `authorId` the run's starter, whoever pressed, and `text` the request that run was started for.
   * `runId` is the run it retries. It asks for one new start, keyed by its own id.
   */
  retry?: { runId: string; next?: boolean };
  /**
   * A Discord reply that mentions the bot (NM-3934): the message it replies to, as the reply carried
   * it when it arrived. Nothing asks Discord for it later. `quoted` holds its author and text, sealed
   * when the reply was stored; `changed` is one the seal changed, kept without its text; `deleted` is
   * one Discord said is gone; `unreadable` one whose form was not the one expected.
   */
  reply?: RepliedTo;
}

export type RepliedTo =
  | { state: 'quoted'; messageId: string; authorId: string; text: string }
  | { state: 'changed' | 'deleted' | 'unreadable'; messageId: string | null };

/**
 * The work-type roles a message mentioned: its server and the role ids, and nothing else. Every later
 * read resolves each id again (`tagRoles`), so a role that stopped counting since names no work.
 */
export interface RoleMentions { guildId: string; ids: string[] }

/** Of the work-type roles a message mentioned, the ones that count now (`GateView.workRole`): role id to the work it names. */
export function tagRoles(roles: RoleMentions | undefined, view: Pick<GateView, 'workRole'>): Record<string, string> {
  const out: Record<string, string> = {};
  if (!roles || !view.workRole) return out;
  for (const id of roles.ids) {
    const work = view.workRole(roles.guildId, id);
    if (work !== null) out[id] = work;
  }
  return out;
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
  /** The bot's own username, from the gateway: the name a pasted `@<name>` must give (`namedBy`). */
  selfName?: string | null;
  channelByDiscordId(id: string): Channel | null;
  channel(id: string): Channel | null;
  thread(discordThreadId: string): BoundThread | null;
  person(discordUserId: string): Person | null;
  /**
   * The registry work type a role is a tag for now, or null: Claudia recorded it for that work type
   * in that server, it is still in the server with no permissions, and the work type is in the
   * registry (`roles.ts`). Without it no role is a tag.
   */
  workRole?(guildId: string, roleId: string): string | null;
  /**
   * The runs this plugin started (NM-3455): whether collaborators may start runs now
   * (`discordCollaboratorStarts`), and whether the request a bot thread is bound to started a run
   * (a start record is kept for it). Without it only the owner's replies in the owner's threads are read.
   */
  runs?: { collaborators: boolean; started(originMessageId: string): boolean };
  /**
   * A text channel's name in a server, as the gateway last sent it in this session, or null
   * (`directory.ts`). Discord turns a typed `#general` into a mention of a channel named general
   * (`<#id>`); this is how the gate gives back what was typed (`typedChannelTags`).
   */
  channelName?(guildId: string, channelId: string): string | null;
  /**
   * Whether a role is the one Discord made for the bot when it joined the server (`directory.ts`).
   * That role is named like the bot, so typing `@Claudia` can pick it instead of the bot's user.
   */
  botRole?(guildId: string, roleId: string): boolean;
}

/**
 * Whose reply in a bot thread is read: the owner's in the owner's own thread, as always. While
 * collaborators may start runs (NM-3455), in the thread of a run a collaborator started, that
 * collaborator's own and the owner's. Nobody else's, and nothing in a thread that started no run.
 * With collaborator starts off, a thread someone other than the owner started is read for nobody,
 * exactly as before: that includes the runs of a previous owner after the owner setting changed.
 */
export function mayReply(authorId: string, bound: BoundThread, view: Pick<GateView, 'owner' | 'runs'>): boolean {
  if (!view.owner) return false;
  if (bound.authorId === view.owner) return authorId === view.owner;
  if (!view.runs?.collaborators || !view.runs.started(bound.originMessageId)) return false;
  return authorId === view.owner || authorId === bound.authorId;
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
/** Whether text quotes someone (a `>` line outside code): words its sender may not have written. Such a message is refused, typed or sent with the `start` command. */
export const quotesText = (text: string) => QUOTE_LINE.test(stripCode(text));
const DEFAULT_TYPE = 0;
const FORWARD = 1;

export { sentAt } from './discord.ts';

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

/** Said of a message that does not mention the bot, in a channel that answers only a mention, or in a thread there from someone the bot does not read. */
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
  // A channel's trigger is read now. In a thread the bot opened, the people whose replies are read
  // (`mayReply`) need no mention: the thread is already theirs with the bot (NM-3885).
  if (!bound && channel.trigger === 'mention' && !at.mentioned) return { state: 'ignored', why: NOT_MENTIONED };
  if (bound) {
    if (!mayReply(at.authorId, bound, view)) return { state: 'ignored', why: 'only the owner\'s replies in the owner\'s threads, and a collaborator\'s in their own run\'s thread, are read' };
    return null;
  }
  // Who is read is set per person, not per channel (Peter, 2026-12-14): the owner, and anyone with a
  // People record. In a shared channel, a sender without one has their own BB, whose bot answers them.
  if (at.authorId !== view.owner && !view.person(at.authorId) && channel.unknownSenders === 'silent') return { state: 'ignored', why: 'the sender has no People record and the channel stays silent for them' };
  return null;
}

/** Whether the message mentions the bot's own user. Unknown before READY, so nothing counts as one. */
export const mentions = (m: Pick<DiscordMessage, 'mentions'>, self: string | null) => !!self && (m.mentions ?? []).some(u => u.id === self);

/** A mention of the bot's own user typed in the text: `<@id>` or the older `<@!id>`, anywhere in it. */
const typedMention = (content: string, self: string | null) => !!self && new RegExp(`<@!?${self}>`).test(content);

/** What a reply carries of the message it replies to, read on its own so nothing in it can drop the reply. */
function repliedTo(m: DiscordMessage): RepliedTo {
  const messageId = m.message_reference?.message_id ?? null;
  if (m.referenced_message === null) return { state: 'deleted', messageId };
  const read = repliedSchema.safeParse(m.referenced_message);
  return read.success ? { state: 'quoted', messageId: read.data.id, authorId: read.data.author.id, text: read.data.content } : { state: 'unreadable', messageId };
}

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

/**
 * A pasted mention of the bot: the bot's username at the very start of the text, in any case, after
 * optional whitespace. With `@` it is followed by whitespace, a comma, a colon or the end; without
 * it, by a comma or a colon (`Claudia, fix this`). The spaces after it go too. Pasted, a mention is
 * plain text and Discord sends no mention data with it. Anyone may address the bot this way; who is
 * read is still `allowed`'s to say. The name anywhere else is part of what they wrote.
 */
const literal = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const namePrefix = (name: string) => new RegExp(`^\\s*(?:@${literal(name)}(?=[\\s,:]|$)|${literal(name)}(?=[,:]))[,:]?[ \\t]*`, 'i');
function namedBy(m: Pick<DiscordMessage, 'content'>, view: Pick<GateView, 'selfName'>): RegExp | null {
  if (!view.selfName) return null;
  const prefix = namePrefix(view.selfName);
  return prefix.test(m.content) ? prefix : null;
}

/**
 * A mention of the role Discord made for the bot (`GateView.botRole`), which `@Claudia` can pick
 * instead of the bot's user: the prefix that takes it and the spaces around it off the start, or a
 * pattern that takes nothing when it is elsewhere in the text. Null when no such role is mentioned.
 */
function botRoleMention(m: Pick<DiscordMessage, 'mention_roles' | 'guild_id'>, view: Pick<GateView, 'botRole'>): RegExp | null {
  if (!m.guild_id || !view.botRole) return null;
  const id = (m.mention_roles ?? []).find(r => view.botRole!(m.guild_id!, r));
  return id ? new RegExp(`^[ \\t]*(?:<@&${id}>[ \\t]*)?`) : null;
}

/** The work-type roles a message mentions that count now, by id (`mention_roles`). Undefined when none. */
export function workRolesOf(m: Pick<DiscordMessage, 'mention_roles' | 'guild_id'>, view: Pick<GateView, 'workRole'>): RoleMentions | undefined {
  if (!m.guild_id || !view.workRole) return undefined;
  const ids = [...new Set(m.mention_roles ?? [])].filter(id => view.workRole!(m.guild_id!, id) !== null);
  return ids.length ? { guildId: m.guild_id, ids } : undefined;
}

const CHANNEL_MENTION = /^<#(\d{1,20})>$/;
/** A token that may stand in the run of tags at the end (`parseMessage`): a hashtag, a mention of a channel or a role, or a key and its value. */
const TAG_SHAPED = /^(?:#\S+|<#\d{1,20}>|<@&\d{1,20}>|[A-Za-z]+:\S+)$/;
/** A channel name that reads back as one whole hashtag. */
const CHANNEL_NAME = /^[\p{L}\p{N}_-]{1,100}$/u;
/** `#dry` and the names it goes by (`parse.ts`). A channel with one of these names was typed as a dry run, wherever it stands. */
const DRY_NAMES = new Set(['dry', 'dry-run', 'dry_run', 'dryrun']);

/**
 * The text as it was typed, where Discord turned a hashtag into a channel mention. Discord replaces a
 * typed `#general` with `<#id>` when the server has a channel named general, so the message the bot
 * gets has lost its tag. Two places give the hashtag back, `#<name>` for a channel this session's
 * directory names in the message's server:
 * - a channel mention in the run of tag-shaped tokens at the end of the text, where tags are read;
 * - a channel named like `#dry`, wherever it stands, since a dry run counts anywhere.
 * Any other channel mention is a link to a channel in the sentence, and stays as it is. A channel
 * name holds no colon, so it never becomes a key the channel ceiling owns. Which hashtag is a work tag
 * is still the grammar's to say (`parseMessage`).
 */
export function typedChannelTags(text: string, guildId: string | null | undefined, view: Pick<GateView, 'channelName'>): string {
  if (!guildId || !view.channelName || !text.includes('<#')) return text;
  const nameOf = (token: string): string | null => {
    const id = CHANNEL_MENTION.exec(token)?.[1];
    const name = id === undefined ? null : view.channelName!(guildId, id);
    return name !== null && CHANNEL_NAME.test(name) ? name.toLowerCase() : null;
  };
  const tokens = [...text.matchAll(/\S+/g)];
  let first = tokens.length;
  while (first > 0 && TAG_SHAPED.test(tokens[first - 1]![0])) first--;
  let out = '';
  let at = 0;
  tokens.forEach((t, i) => {
    const name = nameOf(t[0]);
    if (name === null || (i < first && !DRY_NAMES.has(name))) return;
    out += `${text.slice(at, t.index)}#${name}`;
    at = t.index + t[0].length;
  });
  return out + text.slice(at);
}

export function gate(m: DiscordMessage, view: GateView): Admission {
  // The same order as `placeOf`: a thread the bot opened first, so its id is never read as a channel's.
  const bound = view.thread(m.channel_id);
  const channel = bound ? null : view.channelByDiscordId(m.channel_id);
  if (!channel && !bound) return { kind: 'skip', why: 'not a channel or thread the bot reads' };
  if (m.webhook_id) return { kind: 'skip', why: 'a webhook posted it' };
  if (m.author.bot || m.author.system) return { kind: 'skip', why: 'a bot posted it' };
  if (!PERSON_MESSAGE_TYPES.has(m.type)) return { kind: 'skip', why: `message type ${m.type} is not a request` };
  // A thread's channel sets the trigger. A thread whose channel was removed is read as the default.
  const home = channel ?? view.channel(bound!.channel);
  const named = namedBy(m, view);
  // A mention of the bot's user typed in the text wins over its role. A reply's ping alone is no
  // typed mention, so a role mention in a reply to the bot's own message is still read (NM-3934).
  const byRole = mentions(m, view.self) && typedMention(m.content, view.self) ? null : botRoleMention(m, view);
  const mentioned = mentions(m, view.self) || !!named || !!byRole;
  // In a thread the bot opened, a reply from someone it reads there needs no mention (NM-3885).
  const inOwnThread = !!bound && mayReply(m.author.id, bound, view);
  if ((home?.trigger ?? 'mention') === 'mention' && !mentioned && !inOwnThread) return { kind: 'skip', why: NOT_MENTIONED };
  const typed = named ? m.content.replace(named, '') : byRole ? m.content.replace(byRole, '') : withoutMention(m.content, view.self);
  const content = typedChannelTags(typed, m.guild_id, view);

  const settle = (state: Refusal, why: string, notice: Extract<Admission, { kind: 'settle' }>['notice'] = null): Admission => ({ kind: 'settle', state, why, mentioned, notice });
  const no = allowed({ id: m.id, channelId: m.channel_id, authorId: m.author.id, mentioned }, view);
  if (no) return settle(no.state, no.why);
  if (m.edited_timestamp) return settle('ignored', 'it was edited');

  // Only a message its author typed is read as the request. A forward and a quote carry words
  // someone else may have written as if they were the sender's, so neither is read, whoever they
  // point at. The sender is told so only when the message mentions the bot. Nothing reads such a
  // message, so nothing else can tell one meant for the bot from people talking to each other, and
  // where the channel reads every message the bot stays out of that.
  const here = !mentioned ? null : bound ? { threadId: m.channel_id, under: null } : { threadId: m.id, under: { channelId: m.channel_id } };
  if (m.message_snapshots?.length || m.message_reference?.type === FORWARD) return settle('refused', 'it forwards another message', here);
  // A Discord reply is read when its sender typed a mention of the bot in it (NM-3934): its own text
  // is the request, and the message it replies to goes to the run as context, never as the request.
  // Discord's reply ping puts the author replied to in `mentions` with nothing typed, so a reply to
  // the bot's own message is no mention of it. People reply to each other in a channel all day; the
  // bot stays out of that. In its own thread it says why. Discord sends `referenced_message` only on
  // a reply, as null when the message replied to was deleted.
  const replying = m.type !== DEFAULT_TYPE || !!m.message_reference || m.referenced_message !== undefined;
  if (replying && !typedMention(m.content, view.self) && !named && !byRole) return settle('refused', 'it is a Discord reply to another message and does not mention the bot', bound ? here : null);
  if (quotesText(content)) return settle('refused', 'it quotes text', here);
  // A screenshot with no words is a request too: its bytes decide whether it is one. Anything refused above downloads nothing.
  if (!content.trim() && !carriesFile(m.attachments)) return settle('ignored', 'it has no text and no attachment');

  // A work-type role is read as its #tag at the end of the text (`parseMessage`). It is not a mention of the bot.
  const roles = workRolesOf(m, view);
  return {
    kind: 'admit',
    envelope: { id: m.id, channelId: m.channel_id, authorId: m.author.id, where: bound ? 'thread' : 'channel', text: content, ...(mentioned ? { mentioned } : {}), ...(roles ? { roles } : {}), ...(replying ? { reply: repliedTo(m) } : {}) },
    ...admitFiles(m.attachments),
  };
}
