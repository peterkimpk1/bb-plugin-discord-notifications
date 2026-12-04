/**
 * The one place the bot touches the Discord formatter and delivery (FV-12, NM-3450). The bot hands
 * them Markdown; it writes no formatting of its own and makes no Discord request itself. A reply is
 * rows in the outbox, sent by the delivery service through `botTransport`.
 */
import { formatEvent } from '../discord/format.ts';
import { LIMITS } from '../discord/limits.ts';
import type { DeliveryCapabilities, DiscordPayload, FormatEvent, RunStatus, ScreenshotInput } from '../discord/types.ts';
import type { Sealer } from '../egress.ts';

/** The outbox destination the bot's replies are queued for. */
export const BOT = 'bot';

/** The bot can start a thread on a message and edit its own; it posts no forum post and sets no reaction. */
export const BOT_CAPABILITIES: DeliveryCapabilities = { runRoot: 'channel-message', threadFromMessage: true, reactions: false, maxFileBytes: LIMITS.fileBytes };

/** The thread a reply goes into. `under` is set when the thread has to be started on a channel message first. */
export interface ReplyTarget { threadId: string; under: { channelId: string; name: string } | null }

/** One reply per Discord message id: a message handled twice still queues one. */
export const replyEventId = (messageId: string) => `bot:${messageId}`;
/**
 * One message about a run started from request `requestId`: `what` names it (the turn it reports,
 * the question it relays), so a repeated event queues nothing more.
 */
export const runEventId = (requestId: string, what: string) => `bot:${requestId}:${what.replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 80)}`;
/** Replies in one Discord thread go out in the order they were queued. */
export const replyLane = (threadId: string) => `bot:${threadId}`;
/** The Discord message a queued row answers or reports on, from the row's id, and whether it reports on a run. */
export function repliedTo(rowId: string): { messageId: string; run: boolean } | null {
  const m = /^bot:(\d{1,20})(:[A-Za-z0-9_-]+)?#\d+$/.exec(rowId);
  return m ? { messageId: m[1]!, run: m[2] !== undefined } : null;
}

/**
 * A run's status card: one message in the request's Discord thread, created by the first status and
 * edited in place by each one after. It goes through the same formatter as a webhook run's card.
 */
export const cardRunId = (requestId: string) => `bot:${requestId}`;
export function cardPayloads(event: Extract<FormatEvent, { kind: 'run.status' }>, threadId: string, seal: Sealer): DiscordPayload[] {
  return formatEvent(event, { capabilities: BOT_CAPABILITIES, seal }).map(p => {
    if (p.write.kind !== 'run-root') throw new Error('A status card is a run root');
    return { ...p, write: { ...p.write, in: threadId }, rootReaction: null };
  });
}

/** One status of a run's card, ready to queue: once per `what`, in the request's thread lane. */
export function runCard(
  run: { requestId: string; title: string; task: string | null; seat: string; effort: string; discordThreadId: string },
  status: RunStatus, what: string, at: number, seal: Sealer,
  extra: { pullRequest?: { number: number; url: string } | null; summary?: string | null } = {},
): { eventId: string; lane: string; payloads: DiscordPayload[] } {
  const pr = extra.pullRequest ?? null;
  return {
    eventId: runEventId(run.requestId, `card-${what}`),
    lane: replyLane(run.discordThreadId),
    payloads: cardPayloads({
      kind: 'run.status', run: { id: cardRunId(run.requestId), title: run.title, taskKey: run.task, seat: `${run.seat} · ${run.effort}` },
      status, pullRequest: pr ? { number: pr.number, url: pr.url, title: null } : null, checks: null, summary: extra.summary ?? null, at,
    }, run.discordThreadId, seal),
  };
}

/** A run's result for the bot's thread, with the screenshots verified as that run's own. */
export function runPayloads(markdown: string, screenshots: ScreenshotInput[], at: number, threadId: string, seal: Sealer): DiscordPayload[] {
  return formatEvent({ kind: 'message', title: null, markdown, screenshots, at }, { capabilities: BOT_CAPABILITIES, seal })
    .map(p => ({ ...p, write: { kind: 'thread', threadId, under: null }, rootReaction: null }));
}

/** Formats one reply for the bot's thread. Intake replies carry no screenshots, so an image file is a contract break. */
export function replyPayloads(markdown: string, at: number, target: ReplyTarget, seal: Sealer): DiscordPayload[] {
  return formatEvent({ kind: 'message', title: null, markdown, screenshots: [], at }, { capabilities: BOT_CAPABILITIES, seal }).map(p => {
    if (p.files.some(f => f.source.kind !== 'text')) throw new Error('An intake reply carried a screenshot; the bot sends none.');
    return { ...p, write: { kind: 'thread', threadId: target.threadId, under: p.part === 0 ? target.under : null }, rootReaction: null };
  });
}
