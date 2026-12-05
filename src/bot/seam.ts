/**
 * The one place the bot touches the Discord formatter and delivery (FV-12, NM-3450). The bot hands
 * them Markdown; it writes no formatting of its own and makes no Discord request itself. A reply is
 * rows in the outbox, sent by the delivery service through `botTransport`.
 */
import { formatEvent } from '../discord/format.ts';
import { LIMITS } from '../discord/limits.ts';
import type { DeliveryCapabilities, DiscordPayload } from '../discord/types.ts';
import type { Sealer } from '../egress.ts';

/** The outbox destination the bot's replies are queued for. */
export const BOT = 'bot';

/** The bot can start a thread on a message; it posts no forum post and sets no reaction. */
export const BOT_CAPABILITIES: DeliveryCapabilities = { runRoot: 'channel-message', threadFromMessage: true, reactions: false, maxFileBytes: LIMITS.fileBytes };

/** The thread a reply goes into. `under` is set when the thread has to be started on a channel message first. */
export interface ReplyTarget { threadId: string; under: { channelId: string; name: string } | null }

/** One reply per Discord message id: a message handled twice still queues one. */
export const replyEventId = (messageId: string) => `bot:${messageId}`;
/** Replies in one Discord thread go out in the order they were queued. */
export const replyLane = (threadId: string) => `bot:${threadId}`;
/** The Discord message a queued reply row answers, from the row's id. */
export function repliedMessageId(rowId: string): string | null {
  return /^bot:(\d{1,20})#\d+$/.exec(rowId)?.[1] ?? null;
}

/** Formats one reply for the bot's thread. Intake replies carry no screenshots, so an image file is a contract break. */
export function replyPayloads(markdown: string, at: number, target: ReplyTarget, seal: Sealer): DiscordPayload[] {
  return formatEvent({ kind: 'message', title: null, markdown, screenshots: [], at }, { capabilities: BOT_CAPABILITIES, seal }).map(p => {
    if (p.files.some(f => f.source.kind !== 'text')) throw new Error('An intake reply carried a screenshot; the bot sends none.');
    return { ...p, write: { kind: 'thread', threadId: target.threadId, under: p.part === 0 ? target.under : null }, rootReaction: null };
  });
}
