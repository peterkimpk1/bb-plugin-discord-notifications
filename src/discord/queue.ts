import { z } from 'zod';
import type { BbPluginApi } from '@get-bb/plugin-sdk';
import { open, type Sealer } from '../egress.ts';
import type { Delivery } from '../notification.ts';
import { DISCORD_ERRORS } from './limits.ts';
import type { DiscordPayload, DiscordTransport, FormatEvent, ResolvedFile, TransportResult } from './types.ts';

/**
 * Formatted payloads go through the plugin's existing outbox: one row per
 * payload in the `notices` table, the same retry policy and the same
 * rate-limit gate as today's alerts. Rows in one lane (a run, or one event)
 * are sent strictly in order, so a retry resumes at the failed payload and
 * never resends a part Discord already accepted.
 */
export const DISCORD_MIGRATIONS = [
  `ALTER TABLE notices ADD COLUMN lane TEXT`,
  `CREATE INDEX notices_lane ON notices(lane, status)`,
  `CREATE TABLE discord_runs (run_id TEXT PRIMARY KEY, message_id TEXT NOT NULL, channel_id TEXT NOT NULL,
    thread_id TEXT, root_thread_id TEXT, thread_name TEXT NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL)`,
  `CREATE TABLE discord_blobs (ref TEXT PRIMARY KEY, data BLOB NOT NULL, created_at INTEGER NOT NULL)`,
];

const DAY = 24 * 60 * 60 * 1000;

/** The outbox methods the queue shares with alerts. */
export interface OutboxRecorder {
  record(id: string, attempts: number, result: Delivery, now?: number): void;
}

const fileSchema = z.object({
  index: z.number().int().nonnegative(), filename: z.string(), description: z.string().nullable(), contentType: z.string(),
  source: z.discriminatedUnion('kind', [
    z.object({ kind: z.literal('text'), text: z.string() }),
    z.object({ kind: z.literal('image'), ref: z.string(), bytes: z.number() }),
  ]),
});
const writeSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('post') }),
  z.object({ kind: z.literal('post-in-run'), runId: z.string() }),
  z.object({ kind: z.literal('run-root'), runId: z.string(), threadName: z.string(), editOnly: z.boolean().optional() }),
]);
const rowSchema = z.object({
  type: z.literal('payload'),
  destination: z.string(),
  payload: z.object({
    part: z.number(), write: writeSchema, files: z.array(fileSchema), rootReaction: z.string().nullable(),
    body: z.record(z.string(), z.unknown()), keep: z.array(z.string()).optional(),
  }),
});
type Row = z.infer<typeof rowSchema>;

export interface QueuedPayload {
  id: string;
  attempts: number;
  destination: string;
  payload: DiscordPayload;
}

export interface RunRoot {
  messageId: string;
  channelId: string;
  /** Thread for the run's replies; null until one exists. */
  threadId: string | null;
  /** The `thread_id` an edit of the root needs; null when the destination's own applies. */
  rootThreadId: string | null;
  threadName: string;
}

export function laneFor(event: FormatEvent, eventId: string): string {
  return event.kind === 'run.status' || event.kind === 'run.message' ? `run:${event.run.id}` : `event:${eventId}`;
}

export function rowId(eventId: string, part: number): string {
  return `${eventId}#${String(part).padStart(3, '0')}`;
}

export type Resolve = (destination: string) => DiscordTransport | null;

/**
 * A `discord_runs` row with an empty `message_id` marks a root create that was sent and never
 * confirmed. It is written before the create, so neither a lost answer nor a restart mid-request
 * leads to a second create: Discord may already show the root, so the run gets no other.
 */
const UNCONFIRMED = '';
const UNCONFIRMED_ERROR = 'Discord did not confirm the run\'s root message, which may already be posted, so it is not posted again';

export function createDiscordQueue(bb: Pick<BbPluginApi, 'storage'>, outbox: OutboxRecorder, seal: Sealer) {
  const db = bb.storage.database();

  function run(runId: string): RunRoot | null {
    const row = db.prepare('SELECT message_id,channel_id,thread_id,root_thread_id,thread_name FROM discord_runs WHERE run_id=? AND message_id<>?').get(runId, UNCONFIRMED);
    if (!row) return null;
    const r = z.object({ message_id: z.string(), channel_id: z.string(), thread_id: z.string().nullable(), root_thread_id: z.string().nullable(), thread_name: z.string() }).parse(row);
    return { messageId: r.message_id, channelId: r.channel_id, threadId: r.thread_id, rootThreadId: r.root_thread_id, threadName: r.thread_name };
  }

  function unconfirmed(runId: string): boolean {
    return !!db.prepare('SELECT 1 FROM discord_runs WHERE run_id=? AND message_id=?').get(runId, UNCONFIRMED);
  }

  /** Records that the run's root create is about to be sent. False when the run already has a row. */
  function claimCreate(runId: string, threadName: string, now: number): boolean {
    return db.prepare(`INSERT INTO discord_runs(run_id,message_id,channel_id,thread_id,root_thread_id,thread_name,created_at,updated_at)
      VALUES(?,?,?,NULL,NULL,?,?,?) ON CONFLICT(run_id) DO NOTHING`).run(runId, UNCONFIRMED, UNCONFIRMED, threadName, now, now).changes > 0;
  }

  function saveRun(runId: string, root: RunRoot, now: number) {
    db.prepare(`INSERT INTO discord_runs(run_id,message_id,channel_id,thread_id,root_thread_id,thread_name,created_at,updated_at)
      VALUES(?,?,?,?,?,?,?,?) ON CONFLICT(run_id) DO UPDATE SET message_id=excluded.message_id, channel_id=excluded.channel_id,
      thread_id=excluded.thread_id, root_thread_id=excluded.root_thread_id, thread_name=excluded.thread_name, updated_at=excluded.updated_at`)
      .run(runId, root.messageId, root.channelId, root.threadId, root.rootThreadId, root.threadName, now, now);
  }

  function prune(now: number) {
    db.prepare(`DELETE FROM discord_blobs WHERE NOT EXISTS (SELECT 1 FROM notices WHERE notices.status='pending'
      AND notices.lane IS NOT NULL AND instr(notices.notice, discord_blobs.ref) > 0)`).run();
    db.prepare('DELETE FROM discord_runs WHERE updated_at<?').run(now - 30 * DAY);
  }

  function pause(ms: number | undefined, now: number) {
    if (ms && ms > 0) db.prepare('UPDATE delivery_state SET blocked_until=max(blocked_until,?) WHERE id=1').run(now + ms);
  }

  return {
    /**
     * Queues an event's payloads under `eventId`. A second call with the same
     * id adds nothing. Every image ref in the payloads needs its bytes in `blobs`.
     * Every string in a payload is sealed before it is stored.
     */
    enqueue(eventId: string, lane: string, destination: string, payloads: DiscordPayload[], blobs: ReadonlyMap<string, Uint8Array>, now = Date.now()): boolean {
      for (const p of payloads) for (const f of p.files) {
        if (f.source.kind === 'image' && !blobs.has(f.source.ref)) throw new Error(`No bytes for screenshot ${f.filename}`);
      }
      let added = false;
      db.transaction(() => {
        for (const given of payloads) {
          const p = open(seal.data(given, given.keep));
          const row: Row = { type: 'payload', destination, payload: { ...p, body: { ...p.body } } };
          added = db.prepare('INSERT OR IGNORE INTO notices(id,notice,next_at,created_at,lane) VALUES(?,?,?,?,?)')
            .run(rowId(eventId, p.part), JSON.stringify(row), now, now, lane).changes > 0 || added;
          for (const f of p.files) {
            if (f.source.kind === 'image') {
              db.prepare('INSERT OR IGNORE INTO discord_blobs(ref,data,created_at) VALUES(?,?,?)').run(f.source.ref, Buffer.from(blobs.get(f.source.ref)!), now);
            }
          }
        }
      })();
      return added;
    },

    /**
     * The oldest due payload that heads its lane, unless Discord asked to wait. A lane is FIFO in
     * insertion order (rowid), not by clock. A lane whose destination cannot send now (the bot is off,
     * the webhook is unset) waits without holding up any other lane.
     */
    next(now = Date.now(), ready: (destination: string) => boolean = () => true): QueuedPayload | null {
      const state = z.object({ blocked_until: z.number() }).parse(db.prepare('SELECT blocked_until FROM delivery_state WHERE id=1').get());
      if (now < state.blocked_until) return null;
      const heads = db.prepare(`SELECT n.id,n.notice,n.attempts FROM notices n WHERE n.lane IS NOT NULL AND n.status='pending' AND n.next_at<=?
        AND NOT EXISTS (SELECT 1 FROM notices e WHERE e.lane=n.lane AND e.status='pending'
          AND e.rowid<n.rowid)
        ORDER BY n.created_at,n.rowid LIMIT 200`).all(now);
      for (const raw of heads) {
        const r = z.object({ id: z.string(), notice: z.string(), attempts: z.number() }).parse(raw);
        const row = rowSchema.parse(JSON.parse(r.notice));
        if (ready(row.destination)) return { id: r.id, attempts: r.attempts, destination: row.destination, payload: row.payload as unknown as DiscordPayload };
      }
      return null;
    },

    run,

    /** Sends one queued payload and records the outcome in the outbox. */
    async deliver(item: QueuedPayload, transport: DiscordTransport, signal: AbortSignal, now: () => number = Date.now): Promise<TransportResult> {
      const result = await send(item.payload, transport, signal, now);
      if (signal.aborted) return result;
      pause(result.pauseMs, now());
      outbox.record(item.id, item.attempts, result.ok ? { ok: true } : { ok: false, retryMs: result.retryMs, error: result.error }, now());
      prune(now());
      return result;
    },

    /** Each row of an event, in order, for a command that reports what happened. */
    status(eventId: string) {
      return z.array(z.object({ id: z.string(), status: z.string(), error: z.string().nullable() }))
        .parse(db.prepare("SELECT id,status,error FROM notices WHERE id LIKE ? ESCAPE '\\' ORDER BY id")
          .all(`${eventId.replace(/[\\%_]/g, c => `\\${c}`)}#%`));
    },
  };

  function files(payload: DiscordPayload): { files: ResolvedFile[]; missing: string[] } {
    const out: ResolvedFile[] = [];
    const missing: string[] = [];
    for (const f of payload.files) {
      if (f.source.kind === 'text') {
        out.push({ index: f.index, filename: f.filename, contentType: f.contentType, data: new TextEncoder().encode(f.source.text) });
        continue;
      }
      const blob = db.prepare('SELECT data FROM discord_blobs WHERE ref=?').get(f.source.ref) as { data: Uint8Array } | undefined;
      if (blob) out.push({ index: f.index, filename: f.filename, contentType: f.contentType, data: new Uint8Array(blob.data) });
      else missing.push(f.filename);
    }
    return { files: out, missing };
  }

  async function send(stored: DiscordPayload, transport: DiscordTransport, signal: AbortSignal, now: () => number): Promise<TransportResult> {
    // Sealed again on the way out: a secret configured after the row was stored is removed too.
    const payload = open(seal.data(stored, stored.keep));
    const keep = payload.keep ?? [];
    const resolved = files(payload);
    const body = { ...payload.body };
    if (resolved.missing.length > 0) {
      // An image that left the store is dropped with a note rather than holding the run's lane.
      body.attachments = (body.attachments ?? []).filter(a => !resolved.missing.includes(a.filename));
      const note = `-# ${resolved.missing.length} screenshot(s) were no longer available.`;
      body.content = body.content ? `${body.content}\n${note}`.slice(0, 2000) : note;
    }
    const write = payload.write;
    if (write.kind === 'post') {
      return transport.create(seal.data({ body, files: resolved.files, threadId: null, threadName: null }, keep), signal);
    }
    if (write.kind === 'post-in-run') {
      const root = run(write.runId);
      if (!root) return { ok: false, retryMs: null, error: unconfirmed(write.runId) ? UNCONFIRMED_ERROR : 'The run has no root message', code: null };
      let threadId = root.threadId;
      if (!threadId) {
        if (!transport.capabilities.threadFromMessage || !transport.startThread) {
          return { ok: false, retryMs: null, error: 'This destination cannot thread replies under a run', code: null };
        }
        const started = await transport.startThread(seal.data({ channelId: root.channelId, messageId: root.messageId, name: root.threadName }), signal);
        if (!started.ok) return started;
        threadId = started.message.channelId;
        saveRun(write.runId, { ...root, threadId }, now());
      }
      return transport.create(seal.data({ body, files: resolved.files, threadId, threadName: null }, keep), signal);
    }
    const root = run(write.runId);
    if (!root && unconfirmed(write.runId)) return { ok: false, retryMs: null, error: UNCONFIRMED_ERROR, code: null };
    if (!root && write.editOnly) return { ok: false, retryMs: null, error: 'The run has no root message to edit', code: null };
    let result: TransportResult;
    if (root) {
      result = await transport.edit(seal.data({ messageId: root.messageId, threadId: root.rootThreadId, body }, keep), signal);
      if (!result.ok && result.code === DISCORD_ERRORS.unknownMessage) {
        return { ...result, error: 'The run\'s root message was deleted in Discord' };
      }
      if (result.ok) saveRun(write.runId, root, now());
    } else {
      if (!claimCreate(write.runId, write.threadName, now())) return { ok: false, retryMs: 1000, error: 'Another send is creating the run\'s root', code: null };
      result = await transport.create(seal.data({ body, files: resolved.files, threadId: null, threadName: write.threadName }, keep), signal);
      if (!result.ok) {
        // A definite failure posted nothing, so a retry may create; an ambiguous one keeps the claim.
        if (result.ambiguous) return { ...result, retryMs: null, error: UNCONFIRMED_ERROR };
        db.prepare('DELETE FROM discord_runs WHERE run_id=? AND message_id=?').run(write.runId, UNCONFIRMED);
      } else {
        const forum = transport.capabilities.runRoot === 'forum-post';
        // A forum post's starter message shares its id with the post's thread.
        saveRun(write.runId, {
          messageId: result.message.id, channelId: result.message.channelId,
          threadId: forum ? result.message.channelId : null, rootThreadId: forum ? result.message.channelId : null,
          threadName: write.threadName,
        }, now());
      }
    }
    if (result.ok && payload.rootReaction && transport.capabilities.reactions && transport.react) {
      const root2 = run(write.runId)!;
      await transport.react(seal.data({ channelId: root2.channelId, messageId: root2.messageId, emoji: payload.rootReaction }), signal).catch(() => undefined);
    }
    return result;
  }
}

export type DiscordQueue = ReturnType<typeof createDiscordQueue>;
