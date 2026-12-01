/**
 * Discord limits, read on 2026-12-01 from discord/discord-api-docs at commit
 * 639452bd (2026-11-30) and Discord's help centre. The plugin skill lists the
 * page for each value. Where Discord counts characters we count UTF-16 code
 * units, which is never fewer than Discord's count.
 */
export const LIMITS = {
  /** Execute Webhook and Edit Webhook Message: `content` up to 2000 characters. */
  content: 2000,
  /** Execute Webhook: `embeds`, up to 10. */
  embedsPerMessage: 10,
  /** Embed Limits table. */
  embedTitle: 256,
  embedDescription: 4096,
  embedFields: 25,
  embedFieldName: 256,
  embedFieldValue: 1024,
  embedFooter: 2048,
  embedAuthor: 256,
  /** Embed Limits: title, description, field names and values, footer and author across all embeds. */
  embedTotal: 6000,
  /** Error 30015: maximum number of attachments in a message (10). */
  attachmentsPerMessage: 10,
  /** Attachment structure: `description` (alt text), max 1024 characters. */
  attachmentDescription: 1024,
  /** Uploading Files: the default per-file upload limit is 20 MiB. */
  fileBytes: 20 * 1024 * 1024,
  /** Create Message and Start Thread in Forum: maximum request size 25 MiB. */
  requestBytes: 25 * 1024 * 1024,
  /** Start Thread in Forum or Media Channel: `name`, 1-100 characters. */
  threadName: 100,
} as const;

/** Message flag `SUPPRESS_EMBEDS` (1 << 2); webhooks may set it on execute and edit. */
export const SUPPRESS_EMBEDS = 1 << 2;

/** Discord JSON error codes the sender acts on. */
export const DISCORD_ERRORS = {
  /** Webhooks posted to forum channels must have a thread_name or thread_id. */
  forumNeedsThread: 220001,
  /** Webhooks can only create threads in forum channels. */
  threadsOnlyInForums: 220003,
  /** A tag is required to create a forum post in this channel. */
  forumTagRequired: 40067,
  /** Unknown Message: the stored root was deleted. */
  unknownMessage: 10008,
} as const;

/** Policy, not Discord limits: past this many parts a reply becomes a Markdown file. */
export const POLICY = {
  maxTextParts: 3,
  /** Room left under `content` for a part marker such as `(2/3)`. */
  partMarkerRoom: 12,
  /** Bytes kept free under `requestBytes` for the JSON half of a multipart request. */
  requestHeadroom: 256 * 1024,
  /** Characters of an `inline-vis`, `ui` or `app` block's text version kept inline. */
  visualTextMax: 600,
} as const;
