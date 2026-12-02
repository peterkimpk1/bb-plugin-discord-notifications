/**
 * The one place the bot touches the Discord formatter and delivery (FV-12, NM-3450). The bot hands
 * them Markdown and typed events; it writes no formatting of its own.
 */
import { formatEvent } from '../discord/format.ts';
import { LIMITS } from '../discord/limits.ts';
import type { DeliveryCapabilities, DiscordTransport, FormatEvent, ScreenshotInput, WebhookBody } from '../discord/types.ts';
import { discordRequest, sent } from '../discord/webhook.ts';
import { API } from './discord.ts';
import type { DiscordRest } from './rest.ts';

export type { RunRef } from '../discord/types.ts';

/** A route, question or refusal (`message`), or news about a started run (`run.message`). */
export type ReplyEvent = Extract<FormatEvent, { kind: 'message' | 'run.message' }>;

/** The bot can start a thread on a message; it posts no forum post and sets no reaction. */
export const BOT_CAPABILITIES: DeliveryCapabilities = { runRoot: 'channel-message', threadFromMessage: true, reactions: false, maxFileBytes: LIMITS.fileBytes };

/** A Discord-started run's own thread: its status card is posted there and edited in place. */
export const RUN_CAPABILITIES: DeliveryCapabilities = { runRoot: 'thread', threadFromMessage: false, reactions: false, maxFileBytes: LIMITS.fileBytes };

export interface Outbound { post(discordThreadId: string, event: ReplyEvent, signal?: AbortSignal): Promise<void> }

/**
 * Sends each payload into the bot's own thread with the bot's token: every write kind means "that
 * thread" here. Intake replies carry no screenshots, so an image file is a contract break.
 */
export function createOutbound(rest: Pick<DiscordRest, 'createMessage'>, bbHosts: () => readonly string[]): Outbound {
  return {
    async post(discordThreadId, event, signal) {
      for (const payload of formatEvent(event, { capabilities: BOT_CAPABILITIES, bbHosts: bbHosts() })) {
        const { username: _webhookOnly, ...body } = payload.body;
        const files = payload.files.map(f => {
          if (f.source.kind !== 'text') throw new Error('An intake reply carried a screenshot; the bot sends none.');
          return { index: f.index, filename: f.filename, contentType: f.contentType, text: f.source.text };
        });
        // The bot never pings: no user is trusted to be mentioned from an intake reply.
        await rest.createMessage(discordThreadId, { ...body, allowed_mentions: { parse: [], users: [] } }, files, signal);
      }
    },
  };
}

/**
 * Status cards, stop reports, screenshots and questions of a Discord-started run go through FV-12's
 * queue to the run's own Discord thread, named `bot:<thread id>`, so they retry, keep their order and
 * edit one card in place.
 */
export interface RunFeed {
  /** Queues `event` for `destination`; a repeated `eventId` adds nothing. */
  post(eventId: string, destination: string, event: FormatEvent, images?: ReadonlyMap<string, Uint8Array>): unknown;
  /** The screenshots attached to the run's BB task, with their bytes. */
  screenshots(taskKey: string, signal: AbortSignal): Promise<{ shots: ScreenshotInput[]; images: Map<string, Uint8Array> }>;
}

const RUN_DESTINATION = /^bot:(\d{17,20})$/;
export const runDestination = (discordThreadId: string) => `bot:${discordThreadId}`;

/**
 * The queue's transport for a run's Discord thread, with the bot's token. It never pings, and like the
 * webhook it marks a request that may have reached Discord without an answer as ambiguous, so a status
 * card is never posted twice. Null for any other destination.
 */
export function botTransport(token: string, destination: string, fetchImpl?: typeof fetch): DiscordTransport | null {
  const m = RUN_DESTINATION.exec(destination);
  if (!m) return null;
  const channel = m[1]!;
  const auth = { headers: { Authorization: `Bot ${token}` }, ...(fetchImpl ? { fetch: fetchImpl } : {}) };
  const quiet = ({ username: _webhookOnly, ...body }: WebhookBody): WebhookBody => ({ ...body, allowed_mentions: { parse: [], users: [] } });
  return {
    capabilities: RUN_CAPABILITIES,
    async create({ body, files, threadId }, signal) {
      return sent(await discordRequest(new URL(`${API}/channels/${threadId ?? channel}/messages`), 'POST', quiet(body), files, signal, auth));
    },
    async edit({ messageId, threadId, body }, signal) {
      if (!/^\d+$/.test(messageId)) return { ok: false, retryMs: null, error: 'Stored message id is invalid', code: null };
      // Leaving out `attachments` keeps the files already on the message.
      const { attachments: _keep, ...rest } = quiet(body);
      return sent(await discordRequest(new URL(`${API}/channels/${threadId ?? channel}/messages/${messageId}`), 'PATCH', rest, [], signal, auth));
    },
  };
}
