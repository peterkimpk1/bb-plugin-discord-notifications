/**
 * Discord API v10 constants and the gateway shapes the bot reads, from Discord's developer
 * documentation (Gateway, Gateway Events, Opcodes and Status Codes, Message, Channel, Guild,
 * Permissions, Rate Limits), read on 2026-12-01 and 2026-12-04. Every gateway payload is parsed
 * here, at the boundary.
 */
import { z } from 'zod';

export const API = 'https://discord.com/api/v10';
/** Appended to the gateway URL and to `resume_gateway_url`, which Discord returns without it. */
export const GATEWAY_QUERY = 'v=10&encoding=json';

const DISCORD_EPOCH_MS = 1_420_070_400_000;
/** When Discord created the message: the top bits of its id. A gateway field, not something the sender types. */
export const sentAt = (messageId: string) => Number(BigInt(messageId) >> 22n) + DISCORD_EPOCH_MS;

/** First snowflake in a millisecond, including messages from every Discord worker. */
export const firstIdAt = (at: number) => String(BigInt(at - DISCORD_EPOCH_MS) << 22n);

// These CF-Cache-Status values identify a response served from the origin for this request.
const ORIGIN_RESPONSE = new Set(['MISS', 'BYPASS', 'DYNAMIC', 'EXPIRED']);

/** Start of the Discord origin's Date second, if it overlaps this request. */
export function originDate(response: Response, requested: number, received: number): number | null {
  if (!response.ok || response.headers.has('age') || !ORIGIN_RESPONSE.has(response.headers.get('cf-cache-status') ?? '')) return null;
  const at = Date.parse(response.headers.get('date') ?? '');
  return at + 1000 > requested && at <= received ? at : null;
}

export const OP = {
  dispatch: 0, heartbeat: 1, identify: 2, resume: 6, reconnect: 7, invalidSession: 9, hello: 10, heartbeatAck: 11,
} as const;

/**
 * What the bot identifies with, always, as every build before this one did:
 * - GUILDS (1 << 0): servers, their roles and channels, and the bot's own member record.
 * - GUILD_MESSAGES (1 << 9): MESSAGE_CREATE in servers.
 * - MESSAGE_CONTENT (1 << 15), privileged: without it Discord sends empty `content` except in a
 *   message that mentions the bot (Gateway > Privileged Intents > Message Content Intent). It has to
 *   be turned on for the bot in the developer portal, or Discord closes the connection with 4014.
 *
 * A session's intents are set when it starts, and a new session gets nothing sent before it was
 * READY. So the intents never follow a channel's setting: whether a channel answers every message or
 * only a mention is a rule the gate applies to each message (`gate.ts`), on the one connection.
 */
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
/** Three quiet days before Discord's own auto-archive. */
export const THREAD_ARCHIVE_MINUTES = 4320;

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
  /** The application's id is the invite link's client id. */
  application: z.object({ id: snowflake }).optional(),
  /** Every server the bot is in, as unavailable stubs; GUILD_CREATE follows for each. */
  guilds: z.array(z.object({ id: snowflake })).optional(),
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
  /** `username` and `global_name` are kept only as the sender's name on the Channels page (`senders.ts`). */
  author: z.object({ id: snowflake, bot: z.boolean().optional(), system: z.boolean().optional(), username: z.string().optional(), global_name: z.string().nullish() }),
  /** The author's member record in the server; only its nickname is read, as their name (`senders.ts`). */
  member: z.object({ nick: z.string().nullish() }).passthrough().optional(),
  webhook_id: snowflake.optional(),
  type: z.number().int(),
  content: z.string(),
  timestamp: z.string().optional(),
  edited_timestamp: z.string().nullable().optional(),
  /** A reply (`type` 0) or a forward (`type` 1) points at another message. */
  message_reference: z.object({ type: z.number().int().optional(), message_id: snowflake.optional() }).optional(),
  /**
   * Present on a Discord reply: the message replied to, or null when it was deleted. Read on its own
   * (`repliedSchema`), so one this schema did not expect never drops the reply.
   */
  referenced_message: z.unknown().optional(),
  message_snapshots: z.array(z.unknown()).optional(),
  /**
   * The users the message mentions. Not message content: Discord sends it without the Message
   * Content intent (Message > Message Structure marks only content, embeds, attachments, components
   * and poll). A role mention is not in it, and Discord does not say a role mention delivers content.
   */
  mentions: z.array(z.object({ id: snowflake })).optional(),
  /**
   * The roles the message mentions, by id. A work-type role Claudia made is a tag in the run of tags
   * at the end of the text, read as its `#tag` (`gate.ts`, `roles.ts`); it is not a mention of the bot.
   */
  mention_roles: z.array(snowflake).optional(),
  /**
   * The files on the message. Each is read on its own in `attachments.ts`, so one this schema did
   * not expect is skipped and named, never a reason to drop the message.
   */
  attachments: z.array(z.unknown()).optional(),
});
export type DiscordMessage = z.infer<typeof messageSchema>;

/** The message a Discord reply replies to, as the reply carries it (NM-3934): who wrote it, and its text. */
export const repliedSchema = z.object({ id: snowflake, author: z.object({ id: snowflake }), content: z.string() });

export const gatewayBotSchema = z.object({
  url: z.string().url(),
  session_start_limit: z.object({
    total: z.number(), remaining: z.number(), reset_after: z.number(), max_concurrency: z.number(),
  }),
});
