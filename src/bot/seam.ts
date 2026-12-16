/**
 * The one place the bot touches the Discord formatter and delivery (FV-12, NM-3450). The bot hands
 * them Markdown; it writes no formatting of its own and makes no Discord request itself. A reply is
 * rows in the outbox, sent by the delivery service through `botTransport`.
 */
import { formatEvent } from '../discord/format.ts';
import { LIMITS } from '../discord/limits.ts';
import type { ActionRowBody, DeliveryCapabilities, DiscordPayload } from '../discord/types.ts';
import type { Sealer } from '../egress.ts';
import { renderSummary, threadName, type Reply, type ThreadLabel } from './replies.ts';

/** The outbox destination the bot's replies are queued for. */
export const BOT = 'bot';

/**
 * The bot can start a thread on a message and react to a message, and edit its own message in a
 * thread it opened (a run's card, `steer.ts`); it posts no forum post.
 */
export const BOT_CAPABILITIES: DeliveryCapabilities = { runRoot: 'channel-message', threadFromMessage: true, reactions: true, maxFileBytes: LIMITS.fileBytes };

/**
 * The bot's reaction on a request: `seen` the moment the message is admitted, before it is read,
 * then how it ended once it is settled. `warned` is the ending that asks for a look in BB: Discord
 * did not confirm the reply (it failed, or may not have been posted), BB did not confirm the start,
 * or handling the message failed.
 */
export const REACTION = { seen: '👀', replied: '✅', asked: '❓', refused: '🚫', warned: '⚠️' } as const;
export type ReactionState = keyof typeof REACTION;

/**
 * The thread a reply goes into. `under` is set when the thread has to be started on a channel message
 * first; its name is made from `label` by the summary renderer, the same for every channel.
 */
export interface ReplyTarget { threadId: string; under: { channelId: string; label: ThreadLabel } | null }

/** One reply per Discord message id: a message handled twice still queues one. */
export const replyEventId = (messageId: string) => `bot:${messageId}`;
/**
 * The reactions on one message: `seen` when it is admitted, `answered` when it is settled. `~` keeps
 * them apart from the message's reply rows (`bot:<id>#<part>`).
 */
export const reactionEventId = (messageId: string, step: 'seen' | 'answered') => `bot:${messageId}~${step}`;
/**
 * The final reply of the run a request started (FV-40), one per request. `~run` keeps it apart from
 * the request's own reply rows and reactions; it is sent and checked like a reply (`sendable`).
 */
export const runReplyEventId = (messageId: string) => `bot:${messageId}~run`;
/**
 * The first message in the Discord thread of a run spawned from another run's thread (FV-44,
 * `spawn.ts`), one per spawn command: what the command started, posted in the child's own thread.
 * `~child` keeps it apart from the command's reply in the parent's thread.
 */
export const childEventId = (messageId: string) => `bot:${messageId}~child`;
/**
 * The harness seat's answer to one Discord message (NM-3936, `harness.ts`): the request, or a
 * follow-up in its thread. `~seat` keeps it apart from the message's own reply, its reactions and the
 * final reply of the run the request may start later. It is sent and checked like a reply (`sendable`).
 */
export const seatEventId = (messageId: string) => `bot:${messageId}~seat`;
/** Replies in one Discord thread go out in the order they were queued, and so do the reactions on its messages. */
export const replyLane = (threadId: string) => `bot:${threadId}`;
/**
 * What a queued row is, from its id: a reply to a Discord message, a reaction on one, the final
 * reply of the run it started, the first message in the thread of the run it spawned, or the
 * harness seat's answer to it; and that message's id.
 */
export function repliedTo(rowId: string): { messageId: string; kind: 'reply' | 'reaction' | 'run' | 'child' | 'seat'; step?: 'seen' | 'answered' } | null {
  const m = /^bot:(\d{1,20})(?:~(seen|answered|run|child|seat))?#\d+$/.exec(rowId);
  if (!m) return null;
  if (m[2] === 'run' || m[2] === 'child' || m[2] === 'seat') return { messageId: m[1]!, kind: m[2] };
  return m[2] ? { messageId: m[1]!, kind: 'reaction', step: m[2] as 'seen' | 'answered' } : { messageId: m[1]!, kind: 'reply' };
}

/** Where a reaction goes: the message itself, in the channel or thread it was posted in. */
export interface ReactionTarget { channelId: string; messageId: string }

/**
 * Puts each of `on` on a message and takes each of `off` off it, in that order: one row per request.
 * Rows that depend on how the reply went are chosen when they are sent (`BotIntake.sendable`).
 */
export function reactionPayloads(target: ReactionTarget, on: ReactionState[], off: ReactionState[] = []): DiscordPayload[] {
  const steps = [...on.map(state => ({ emoji: REACTION[state], add: true })), ...off.map(state => ({ emoji: REACTION[state], add: false }))];
  return steps.map((step, part) => ({
    part, write: { kind: 'reaction', channelId: target.channelId, messageId: target.messageId, ...step },
    body: { allowed_mentions: { parse: [], users: [] } }, files: [], rootReaction: null,
  }));
}

/**
 * Both forms of one reply, queued together: its full parts, each for a channel that shows
 * everything, then every part of its summary, for a channel that shows summaries only. Neither is
 * picked here: the form is fixed once, by what the channel shows when the reply's first part is
 * about to be posted, and every part after it uses that form (`levelOf` in `intake.ts`). A summary is
 * whole like the full form: when its lines do not fit one message they go in more parts, or as one
 * attached file, exactly as the formatter split them. No part of it is ever left out.
 */
function bothForms(full: DiscordPayload[], summary: DiscordPayload[]): DiscordPayload[] {
  if (summary.length === 0 || full.length === 0) throw new Error('A bot message needs both of its forms');
  return [...full.map(p => ({ ...p, shows: 'full' as const })), ...summary.map((p, i) => ({ ...p, part: full.length + i, shows: 'summary' as const }))];
}

/**
 * Formats one reply for the bot's thread, in both forms. Each form starts the thread when it is the
 * first part to go: starting it again is harmless. The thread's name is a summary line whichever form
 * starts it, so no channel's thread carries a name someone wrote. Intake replies carry no
 * screenshots, so an image file is a contract break. `buttons` are a question's (`choice.ts`).
 */
export function replyPayloads(reply: Reply, at: number, target: ReplyTarget, seal: Sealer, buttons: ActionRowBody[] = []): DiscordPayload[] {
  const under = target.under && { channelId: target.under.channelId, name: threadName(target.under.label) };
  const one = (markdown: string) => formatEvent({ kind: 'message', title: null, markdown, screenshots: [], at }, { capabilities: BOT_CAPABILITIES, seal }).map((p): DiscordPayload => {
    if (p.files.some(f => f.source.kind !== 'text')) throw new Error('An intake reply carried a screenshot; the bot sends none.');
    return { ...p, write: { kind: 'thread', threadId: target.threadId, under: p.part === 0 ? under : null }, rootReaction: null };
  });
  // A question's buttons go on the last part of each form, under its options (`choice.ts`).
  const last = (parts: DiscordPayload[]) => (buttons.length ? parts.map((p, i) => (i === parts.length - 1 ? { ...p, body: { ...p.body, components: buttons } } : p)) : parts);
  return bothForms(last(one(reply.full.join('\n'))), last(one(renderSummary(reply.summary))));
}
