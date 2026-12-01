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
/** Message flag: no link previews in the bot's replies. */
export const SUPPRESS_EMBEDS = 1 << 2;

const snowflake = z.string().regex(/^\d{1,20}$/);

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
});
export type DiscordMessage = z.infer<typeof messageSchema>;

export const gatewayBotSchema = z.object({
  url: z.string().url(),
  session_start_limit: z.object({
    total: z.number(), remaining: z.number(), reset_after: z.number(), max_concurrency: z.number(),
  }),
});

export const errorBodySchema = z.object({ code: z.number().optional(), message: z.string().optional() }).passthrough();
export const rateLimitBodySchema = z.object({ retry_after: z.number().optional(), global: z.boolean().optional() }).passthrough();
