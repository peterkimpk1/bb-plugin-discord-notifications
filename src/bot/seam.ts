/**
 * The one place the bot touches the Discord formatter and delivery (FV-12, NM-3450). The bot hands
 * them Markdown and typed events; it writes no formatting of its own.
 */
import { formatEvent } from '../discord/format.ts';
import { open, type Sealer } from '../egress.ts';
import { LIMITS } from '../discord/limits.ts';
import type { DeliveryCapabilities, FormatEvent } from '../discord/types.ts';
import type { DiscordRest } from './rest.ts';

/** A route, a question or a refusal. */
export type ReplyEvent = Extract<FormatEvent, { kind: 'message' }>;

/** The bot can start a thread on a message; it posts no forum post and sets no reaction. */
export const BOT_CAPABILITIES: DeliveryCapabilities = { runRoot: 'channel-message', threadFromMessage: true, reactions: false, maxFileBytes: LIMITS.fileBytes };

export interface Outbound { post(discordThreadId: string, event: ReplyEvent, signal?: AbortSignal): Promise<void> }

/**
 * Sends each payload into the bot's own thread with the bot's token: every write kind means "that
 * thread" here. Intake replies carry no screenshots, so an image file is a contract break.
 */
export function createOutbound(rest: Pick<DiscordRest, 'createMessage'>, seal: Sealer): Outbound {
  return {
    async post(discordThreadId, event, signal) {
      for (const payload of formatEvent(event, { capabilities: BOT_CAPABILITIES, seal }).map(p => open(seal.data(p)))) {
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
