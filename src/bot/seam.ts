/**
 * The one place the bot touches FV-12's Discord formatter (NM-3450). The bot hands it Markdown and a
 * typed event and sends the payloads it returns; it writes no formatting of its own.
 *
 * The types mirror the subset of FV-12's `src/discord/types.ts` the bot uses, and `formatEvent` has
 * its signature. Until FV-12's pull request merges, `formatEvent` here is a stand-in that converts
 * nothing: it keeps a reply inside one message and turns every mention off. When it merges, replace
 * the stand-in with `import { formatEvent } from '../discord/format.ts'`.
 */
import { SUPPRESS_EMBEDS } from './discord.ts';
import type { DiscordRest, MessageBody } from './rest.ts';

export interface RunRef { id: string; title: string; taskKey: string | null; seat: string | null }

export type ReplyEvent =
  /** A standalone reply in the bot's thread: a route, a two-option question, a refusal. */
  | { kind: 'message'; title: string | null; markdown: string; screenshots: []; at: number }
  /** A reply about a started run: started, stopped, its pull request and task. */
  | { kind: 'run.message'; run: RunRef; markdown: string; screenshots: []; at: number };

export interface DeliveryCapabilities {
  runRoot: 'forum-post' | 'channel-message';
  threadFromMessage: boolean;
  reactions: boolean;
  maxFileBytes: number;
}
export interface FormatOptions { capabilities: DeliveryCapabilities; bbHosts: readonly string[] }
export type FileSource = { kind: 'text'; text: string } | { kind: 'image'; ref: string; bytes: number };
export interface DiscordPayload {
  part: number;
  write: { kind: 'post' } | { kind: 'post-in-run'; runId: string } | { kind: 'run-root'; runId: string; threadName: string };
  body: MessageBody & { username?: string };
  files: { index: number; filename: string; description: string | null; contentType: string; source: FileSource }[];
  rootReaction: string | null;
}

/** The bot can start a thread on a message; it posts no forum post and sets no reaction. */
export const BOT_CAPABILITIES: DeliveryCapabilities = { runRoot: 'channel-message', threadFromMessage: true, reactions: false, maxFileBytes: 10 * 1024 * 1024 };

const MESSAGE_LIMIT = 2000;

/** Stand-in for FV-12's `formatEvent`. */
export function formatEvent(event: ReplyEvent, _options: FormatOptions): DiscordPayload[] {
  const text = event.markdown.length > MESSAGE_LIMIT ? `${event.markdown.slice(0, MESSAGE_LIMIT - 1)}…` : event.markdown;
  const write = event.kind === 'run.message' ? { kind: 'post-in-run' as const, runId: event.run.id } : { kind: 'post' as const };
  return [{ part: 0, write, body: { content: text, allowed_mentions: { parse: [] }, flags: SUPPRESS_EMBEDS }, files: [], rootReaction: null }];
}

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
        await rest.createMessage(discordThreadId, { ...body, allowed_mentions: { parse: [] } }, files, signal);
      }
    },
  };
}
