/**
 * Discord API v10 constants and the gateway shapes the bot reads, from Discord's developer
 * documentation (Gateway, Gateway Events, Opcodes and Status Codes, Message, Channel, Rate Limits),
 * read on 2026-12-01. Every gateway payload is parsed here, at the boundary.
 */
import { z } from 'zod';

export const API = 'https://discord.com/api/v10';
/** Appended to the gateway URL and to `resume_gateway_url`, which Discord returns without it. */
export const GATEWAY_QUERY = 'v=10&encoding=json';

export const OP = {
  dispatch: 0, heartbeat: 1, identify: 2, resume: 6, reconnect: 7, invalidSession: 9, hello: 10, heartbeatAck: 11,
} as const;

/** GUILDS (1 << 0) | GUILD_MESSAGES (1 << 9) | MESSAGE_CONTENT (1 << 15). Message Content is privileged. */
export const INTENTS = (1 << 0) | (1 << 9) | (1 << 15);

/** Close codes after which reconnecting cannot help; the bot stops until its token changes. */
export const FATAL_CLOSE: Readonly<Record<number, string>> = {
  4004: 'Discord rejected the bot token',
  4010: 'Discord reported an invalid shard',
  4011: 'Discord requires sharding for this bot',
  4012: 'Discord rejected the gateway version',
  4013: 'Discord rejected the requested intents',
  4014: 'The Message Content intent is not enabled for this bot in the Discord developer portal',
};
/** Close codes that end the session: the next connection identifies again instead of resuming. */
export const NEW_SESSION_CLOSE: ReadonlySet<number> = new Set([4007, 4009]);
/**
 * Our own close code when we reconnect. 1000 and 1001 end the session on Discord's side; any other
 * code keeps it resumable.
 */
export const RESUMABLE_CLOSE = 4000;

/** DEFAULT and REPLY: the message types a person types. Joins, pins, thread notices and commands are not requests. */
export const PERSON_MESSAGE_TYPES: ReadonlySet<number> = new Set([0, 19]);
/** "A thread has already been created for this message". That thread's id is the message id. */
export const THREAD_ALREADY_EXISTS = 160004;
/** One week; a thread stays open while a run is likely to report into it. */
export const THREAD_ARCHIVE_MINUTES = 10080;

const snowflake = z.string().regex(/^\d{1,20}$/);

/**
 * A bot token as Discord issues it: three base64url parts. Checked before the token is used, so a
 * pasted token with a stray newline or a second copied line never reaches an HTTP header, whose
 * validation error would quote it.
 */
export const BOT_TOKEN_SHAPE = /^[A-Za-z0-9_-]{18,}\.[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]{20,}$/;
export const isBotToken = (value: string) => value.length <= 200 && BOT_TOKEN_SHAPE.test(value);

export const gatewayPayloadSchema = z.object({
  op: z.number().int(),
  d: z.unknown().optional(),
  s: z.number().int().nullable().optional(),
  t: z.string().nullable().optional(),
});
export type GatewayPayload = z.infer<typeof gatewayPayloadSchema>;

export const helloSchema = z.object({ heartbeat_interval: z.number().positive() });

export const readySchema = z.object({
  session_id: z.string().min(1),
  resume_gateway_url: z.string().url(),
  user: z.object({ id: snowflake, username: z.string() }),
});
export type BotUser = z.infer<typeof readySchema>['user'];

/**
 * A MESSAGE_CREATE. The author comes from here and nowhere else: never from the message text.
 * `webhook_id` marks a webhook post, whose `author` is the webhook, not a person.
 */
export const messageSchema = z.object({
  id: snowflake,
  channel_id: snowflake,
  guild_id: snowflake.optional(),
  author: z.object({ id: snowflake, bot: z.boolean().optional(), system: z.boolean().optional() }),
  webhook_id: snowflake.optional(),
  type: z.number().int(),
  content: z.string(),
  timestamp: z.string().optional(),
  edited_timestamp: z.string().nullable().optional(),
  attachments: z.array(z.unknown()).default([]),
  embeds: z.array(z.unknown()).default([]),
  sticker_items: z.array(z.unknown()).optional(),
  /** A reply (`type` 0) or a forward (`type` 1) points at another message. */
  message_reference: z.object({ type: z.number().int().optional(), message_id: snowflake.optional() }).optional(),
  referenced_message: z.object({ author: z.object({ id: snowflake }) }).nullable().optional(),
  message_snapshots: z.array(z.unknown()).optional(),
});
export type DiscordMessage = z.infer<typeof messageSchema>;

const FORWARD = 1;
/** Code is never read as a quote: a `>` shell prompt inside a fence is not someone else's words. */
const QUOTE_LINE = /^\s*>{1,3}\s/m;
const stripCode = (text: string) => text.replace(/```[\s\S]*?(?:```|$)/g, '').replace(/`[^`\n]*`/g, '');

/**
 * Why a message is more than its author's own typed text, or null when it is only that. A run starts
 * (or hears a reply) only from the owner's own words: nothing forwarded, quoted, attached, embedded or
 * taken from a message someone else wrote. A reply to one of the bot's own messages is still typed text.
 */
export function notOwnTypedText(m: DiscordMessage, botUserId: string | null): string | null {
  if (m.attachments.length) return 'it has an attachment';
  if (m.embeds.length) return 'it carries an embed';
  if (m.sticker_items?.length) return 'it has a sticker';
  if (m.message_snapshots?.length || m.message_reference?.type === FORWARD) return 'it forwards another message';
  if (m.message_reference) {
    const to = m.referenced_message?.author.id ?? null;
    if (!to || to !== botUserId) return 'it replies to someone else\'s message';
  }
  if (QUOTE_LINE.test(stripCode(m.content))) return 'it quotes text';
  return null;
}

export const gatewayBotSchema = z.object({
  url: z.string().url(),
  session_start_limit: z.object({
    total: z.number(), remaining: z.number(), reset_after: z.number(), max_concurrency: z.number(),
  }),
});

export const errorBodySchema = z.object({ code: z.number().optional(), message: z.string().optional() }).passthrough();
export const rateLimitBodySchema = z.object({ retry_after: z.number().optional(), global: z.boolean().optional() }).passthrough();
