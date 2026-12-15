/**
 * The Discord formatter's contract: typed events in, webhook payloads out.
 *
 * Every string an agent or a task wrote is untrusted. It is converted, redacted
 * and stripped of mentions before it reaches a payload, and it never chooses a
 * destination: only `PayloadWrite` does, and the formatter builds that from
 * typed ids, never from text.
 */
import type { Sealed, Sealer } from '../egress.ts';

/** Where a run stands. The status card's colour and label come from this. */
export type RunStatus =
  | 'started'
  | 'working'
  | 'needs_input'
  | 'pr_ready'
  | 'checks_failing'
  | 'merged'
  | 'done'
  | 'failed'
  | 'stopped';

/** One factory run. `id` keys the run's root message and its thread. */
export interface RunRef {
  id: string;
  title: string;
  /** Task key such as `NM-3450`, or null. */
  taskKey: string | null;
  /** The seat that runs it, such as `Opus 5.5 · xhigh`, or null. */
  seat: string | null;
}

export interface PullRequestRef {
  number: number;
  /** Kept as a link only when it is a GitHub URL. */
  url: string;
  title: string | null;
}

export interface ChecksSummary {
  passed: number;
  failed: number;
  pending: number;
}

/**
 * A screenshot to upload. Resolve it before formatting: the formatter reads no
 * file, it only decides from `bytes` and `contentType` whether to attach or
 * skip with a note. It never links an image.
 */
export interface ScreenshotInput {
  /** Opaque handle the sender turns into bytes: an outbox blob id, or a path in preview. */
  ref: string;
  fileName: string;
  contentType: string;
  /** Size in bytes, or null when the image could not be read. */
  bytes: number | null;
  /** Alt text. Untrusted: redacted and clipped. */
  alt: string;
  /** Marks one half of a before and after pair. */
  label: 'before' | 'after' | null;
}

/** A ping the operator configured in settings. Never derived from message text. */
export interface TrustedPing {
  userId: string;
}

export type AlertKind = 'question' | 'approval' | 'completed' | 'stopped' | 'failed' | 'test';

export type FormatEvent =
  /** Creates the run's status card, or edits it in place once it exists. */
  | {
      kind: 'run.status';
      run: RunRef;
      status: RunStatus;
      pullRequest: PullRequestRef | null;
      checks: ChecksSummary | null;
      /** Short Markdown shown on the card, or null. */
      summary: string | null;
      at: number;
    }
  /** A reply under the run's root: a handoff, an agent message, a UI change with screenshots. */
  | {
      kind: 'run.message';
      run: RunRef;
      markdown: string;
      screenshots: ScreenshotInput[];
      at: number;
    }
  /** A standalone message in the destination, outside any run (intake replies). */
  | {
      kind: 'message';
      title: string | null;
      markdown: string;
      screenshots: ScreenshotInput[];
      at: number;
    }
  /** Today's question, stop and failure alerts. `link` and `ping` come from settings. */
  | {
      kind: 'alert';
      alert: AlertKind;
      title: string;
      detail: string;
      threadId: string;
      link: string | null;
      ping: TrustedPing | null;
      at: number;
    };

/**
 * What the sender can do. A webhook can post, upload, post into a thread and
 * edit its own message. Reactions and starting a thread on a text channel
 * message need the Phase B bot.
 */
export interface DeliveryCapabilities {
  /** Where a run's root is created. `forum-post` needs a forum or media channel. */
  runRoot: 'forum-post' | 'channel-message';
  /** The sender can start a thread on a channel message (bot only). */
  threadFromMessage: boolean;
  /** The sender can set a status reaction on the run's root (bot only). */
  reactions: boolean;
  /** Largest upload the destination accepts per file, in bytes. */
  maxFileBytes: number;
}

/** Where a payload goes and whether it edits an earlier message. */
export type PayloadWrite =
  /** A new message in the destination's channel, or the thread its webhook URL names. */
  | { kind: 'post' }
  /** A new message in the run's thread. Waits until the run's root exists. */
  | { kind: 'post-in-run'; runId: string }
  /**
   * The run's root. Edited in place when it exists; otherwise created as a
   * forum post named `threadName` (when `capabilities.runRoot` is
   * `forum-post`) or as a channel message, and its id stored. With `editOnly`
   * it never creates: a run with no stored root fails the write. A create that
   * comes back `ambiguous` is never repeated: the run's root stays unconfirmed
   * and every later write for that run fails instead of posting a second root.
   */
  | {
      kind: 'run-root'; runId: string; threadName: string; editOnly?: boolean;
      /**
       * Create the root as a message in this thread (bot only: a run's card in the Discord thread the
       * bot opened for it), and edit it there. Without it the root goes where the destination points.
       */
      threadId?: string;
    }
  /**
   * A new message in the thread `threadId` (bot only). With `under`, the thread is the one on the
   * channel message with that same id, and it is started first when it does not exist yet. Starting
   * it is safe to repeat: a message has at most one thread, and its id is the message's id.
   */
  | { kind: 'thread'; threadId: string; under: { channelId: string; name: string } | null }
  /**
   * The bot's own reaction on message `messageId` in channel `channelId` (bot only): `add` puts it
   * on, otherwise it is taken off. Both are safe to repeat, so an unknown outcome is tried again.
   */
  | { kind: 'reaction'; channelId: string; messageId: string; emoji: string; add: boolean }
  /**
   * A new name for thread `threadId`, one the bot opened (bot only). Safe to repeat: naming a thread
   * what it is already named changes nothing.
   */
  | { kind: 'rename'; threadId: string; name: string };

export interface EmbedField {
  name: string;
  value: string;
  inline: boolean;
}

export interface Embed {
  title?: string;
  description?: string;
  url?: string;
  color?: number;
  fields?: EmbedField[];
  footer?: { text: string };
  author?: { name: string };
  timestamp?: string;
  image?: { url: string };
}

/** Attachment metadata; `id` is the `files[n]` index. */
export interface AttachmentMeta {
  id: number;
  filename: string;
  description?: string;
}

/** The JSON half of a webhook request (`payload_json` when files are attached). */
export interface WebhookBody {
  content?: string;
  embeds?: Embed[];
  /** `parse` is always empty. `users` holds only a `TrustedPing`. */
  allowed_mentions: { parse: []; users: string[] };
  flags?: number;
  attachments?: AttachmentMeta[];
  username?: string;
  /** Rows of buttons (bot only): a run's card (`src/bot/card.ts`). An edit with an empty list takes every button off. */
  components?: ActionRowBody[];
}

/**
 * One row of a message's buttons. A button that acts names something of this plugin's in its
 * `custom_id`. A link button (style 5) only opens its `url`: the run's pull request on GitHub, or
 * its thread in BB (NM-3887).
 */
export interface ActionRowBody {
  type: 1;
  components: ({ type: 2; style: 1 | 3 | 4; label: string; custom_id: string; disabled?: boolean } | { type: 2; style: 5; label: string; url: string })[];
}

export type FileSource =
  /** Generated text, such as a long reply attached as Markdown. */
  | { kind: 'text'; text: string }
  /**
   * Stored bytes the sender resolves through `ref`: a screenshot, or a run's verified evidence (a clip
   * or a demo file, `src/evidence/`). The name is the one rows were first stored with. The sealer never
   * reads these bytes, so whoever stores them checks first that any text in them passes it unchanged
   * (`passesSealer` in `src/evidence/sealed.ts`).
   */
  | { kind: 'image'; ref: string; bytes: number };

export interface DiscordFile {
  /** The `files[n]` index, equal to its `AttachmentMeta.id`. */
  index: number;
  filename: string;
  /** Alt text. */
  description: string | null;
  contentType: string;
  source: FileSource;
}

export interface DiscordPayload {
  /** Position within its event, from 0. Stable across retries. */
  part: number;
  write: PayloadWrite;
  body: WebhookBody;
  files: DiscordFile[];
  /** Emoji for the run's root when the sender has `reactions`; a webhook ignores it. */
  rootReaction: string | null;
  /**
   * Strings the sealer keeps exactly as they are. Only the formatter sets it, and only to the BB
   * thread link an alert shows on purpose, which is built from settings and typed ids.
   */
  keep?: string[];
  /**
   * The channel level this part is written for (bot only). A message queued for a channel holds its
   * full parts, then its summary part; which of them go is decided by the destination when each is
   * about to be sent, from the channel as it is then (`skip` in `Resolve`).
   */
  shows?: 'full' | 'summary';
}

export interface FormatOptions {
  capabilities: DeliveryCapabilities;
  /**
   * The plugin's one sealer (`src/egress.ts`). The formatter's last pass on every string is
   * `seal.text`, so what it measures is what is sent; `seal.bbHosts()` names the hosts whose links
   * need BB to open and become plain labels.
   */
  seal: Sealer;
}

/** A message Discord confirmed. For a new forum post, `channelId` is the post's thread id. */
export interface SentMessage {
  id: string;
  channelId: string;
}

export interface ResolvedFile {
  index: number;
  filename: string;
  contentType: string;
  data: Uint8Array;
}

export type TransportResult =
  | { ok: true; message: SentMessage; pauseMs?: number }
  /**
   * `retryMs` null means retrying cannot help. `code` is Discord's JSON error
   * code when it sent one. `pauseMs`, when set, holds every send to this
   * destination because Discord reported its rate-limit bucket empty. `ambiguous` is true when the
   * request may have reached Discord without an answer (the connection dropped or timed out after
   * sending), so repeating a create could post it twice. A transport sets it on every such `create`,
   * and on a success status whose body named no message, and on a 5xx, which an intermediary can
   * return after Discord accepted the request. It leaves it unset for a 4xx and for a failure before
   * the request left (no address, connection refused, already aborted). `held` is true when no
   * request was made at all: the scope's rate limit is still running, or the sender was stopping.
   */
  | { ok: false; retryMs: number | null; error: string; code: number | null; pauseMs?: number; ambiguous?: boolean; held?: boolean };

/**
 * One Discord destination. The webhook transport implements `create` and
 * `edit`; the Phase B bot adds `react` and `startThread` and sets the matching
 * capabilities.
 */
export interface CreateRequest {
  body: WebhookBody;
  files: ResolvedFile[];
  /** Post inside this thread; null posts where the destination points. */
  threadId: string | null;
  /** Create a forum post with this name; only with `runRoot: 'forum-post'`. */
  threadName: string | null;
}
export interface EditRequest {
  messageId: string;
  threadId: string | null;
  body: WebhookBody;
}
export interface ThreadRequest { channelId: string; messageId: string; name: string }
export interface ReactionRequest { channelId: string; messageId: string; emoji: string }
export interface RenameRequest { threadId: string; name: string }

/**
 * Every request is `Sealed`: a transport sends nothing the sealer did not clean, and it opens the
 * seal with `open`, which throws for anything else.
 */
export interface DiscordTransport {
  readonly capabilities: DeliveryCapabilities;
  /** How long this destination's whole scope is rate limited. The queue leaves its rows alone until then. */
  blockedMs?(): number;
  create(request: Sealed<CreateRequest>, signal: AbortSignal): Promise<TransportResult>;
  edit(request: Sealed<EditRequest>, signal: AbortSignal): Promise<TransportResult>;
  react?(request: Sealed<ReactionRequest>, signal: AbortSignal): Promise<TransportResult>;
  /** Takes the sender's own reaction off a message. */
  unreact?(request: Sealed<ReactionRequest>, signal: AbortSignal): Promise<TransportResult>;
  startThread?(request: Sealed<ThreadRequest>, signal: AbortSignal): Promise<TransportResult>;
  /** Renames a thread the sender opened. */
  renameThread?(request: Sealed<RenameRequest>, signal: AbortSignal): Promise<TransportResult>;
  /**
   * Learns what a write to a message in `channelId` has to wait for: for the bot, Discord's word on
   * what kind of channel that is. Null when the write can be asked for; a failure ends this try of
   * the row. It is awaited before the write is authorized, so that `react`, `unreact` and
   * `startThread` await nothing between being called and making their request: whoever allowed the
   * write allowed it with nothing in between.
   */
  place?(write: 'reaction' | 'thread', channelId: string, signal: AbortSignal): Promise<TransportResult | null>;
}
