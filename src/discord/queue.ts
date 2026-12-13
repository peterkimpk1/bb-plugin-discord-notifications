import { z } from 'zod';
import type { BbPluginApi } from '@get-bb/plugin-sdk';
import { open, type Sealer } from '../egress.ts';
import { INTERRUPTED, outcomeOf, type SendOutcome } from './outcome.ts';
import { DISCORD_ERRORS } from './limits.ts';
import type { DiscordPayload, DiscordTransport, FormatEvent, PayloadWrite, ResolvedFile, TransportResult } from './types.ts';

/**
 * Formatted payloads go through the plugin's existing outbox: one row per
 * payload in the `notices` table, in the same state machine as today's alerts
 * (`src/outbox.ts`). Rows in one lane (a run, or one event) are sent strictly
 * in order, so a retry resumes at the payload that was not delivered and never
 * resends a part Discord already accepted, or may have accepted.
 */
export const DISCORD_MIGRATIONS = [
  `ALTER TABLE notices ADD COLUMN lane TEXT`,
  `CREATE INDEX notices_lane ON notices(lane, status)`,
  `CREATE TABLE discord_runs (run_id TEXT PRIMARY KEY, message_id TEXT NOT NULL, channel_id TEXT NOT NULL,
    thread_id TEXT, root_thread_id TEXT, thread_name TEXT NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL)`,
  `CREATE TABLE discord_blobs (ref TEXT PRIMARY KEY, data BLOB NOT NULL, created_at INTEGER NOT NULL)`,
];

/**
 * Appended last in `src/db.ts`. A claim is the record that something which may be queued only once
 * was queued. It is written in the transaction that queues it, and nothing deletes it: `notices` and
 * `discord_runs` are pruned by age, and a claim has to outlive both. Steering (`src/bot/steer.ts`)
 * also claims each call it makes to BB before it makes it, so a press or a reply handled again never
 * repeats one; it gives a claim back only when BB definitely refused that call.
 */
export const CLAIM_MIGRATIONS = [
  `CREATE TABLE discord_claims (key TEXT PRIMARY KEY, event_id TEXT NOT NULL, at INTEGER NOT NULL)`,
];
export interface Claim { eventId: string; at: number }

const DAY = 24 * 60 * 60 * 1000;

/** The outbox methods the queue shares with alerts. */
export interface OutboxRecorder {
  claim(id: string): boolean;
  record(id: string, outcome: SendOutcome, now?: number): void;
  /** Whether this load is sending the row right now, so a sweep leaves it alone. */
  holds?(id: string): boolean;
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
  z.object({ kind: z.literal('run-root'), runId: z.string(), threadName: z.string(), editOnly: z.boolean().optional(), threadId: z.string().optional() }),
  z.object({ kind: z.literal('thread'), threadId: z.string(), under: z.object({ channelId: z.string(), name: z.string() }).nullable() }),
  z.object({ kind: z.literal('reaction'), channelId: z.string(), messageId: z.string(), emoji: z.string(), add: z.boolean() }),
  z.object({ kind: z.literal('rename'), threadId: z.string(), name: z.string() }),
]);
const rowSchema = z.object({
  type: z.literal('payload'),
  destination: z.string(),
  payload: z.object({
    part: z.number(), write: writeSchema, files: z.array(fileSchema), rootReaction: z.string().nullable(),
    body: z.record(z.string(), z.unknown()), keep: z.array(z.string()).optional(), shows: z.enum(['full', 'summary']).optional(),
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

/**
 * A destination's sender right now. Null: not configured, so its rows wait. `refuse`: this
 * destination will not send what is queued for it, so each row fails with that reason instead of
 * waiting to go out later (the bot while intake is paused, or with its token removed). `skip`: this
 * row is not needed now, so it is settled as `skipped` with no request (the full form of a message
 * whose channel shows summaries only). `row` is the row about to be sent, where it writes and the
 * level it was written for, so a destination can refuse a row aimed anywhere else than it allows.
 */
export interface OutgoingRow { id: string; write: PayloadWrite; shows?: 'full' | 'summary' }
export type Answer = DiscordTransport | { refuse: string } | { skip: string };
export type Resolve = (destination: string, row?: OutgoingRow) => Answer | null;
/** A row's destination as it stands at the moment of asking: the transport to use, or why the row does not go. */
export type Current = () => Answer | null;
const NO_DESTINATION = 'Not sent: the destination is no longer set';

/**
 * A `discord_runs` row with an empty `message_id` marks a root create that was sent and never
 * confirmed. It is written before the create, so neither a lost answer nor a restart mid-request
 * leads to a second create: Discord may already show the root, so the run gets no other.
 */
const UNCONFIRMED = '';
const UNCONFIRMED_ERROR = 'Discord did not confirm the run\'s root message, which may already be posted, so it is not posted again';

export function createDiscordQueue(bb: Pick<BbPluginApi, 'storage'>, outbox: OutboxRecorder, seal: Sealer) {
  const db = bb.storage.database();
  /** By row: the tries of this load that ended waiting on a lookup, before any request (`attempts`). */
  const waits = new Map<string, number>();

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

  const claimOf = (key: string): Claim | null => {
    const row = db.prepare('SELECT event_id AS eventId, at FROM discord_claims WHERE key=?').get(key) as Claim | undefined;
    return row ?? null;
  };

  const queue = {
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
     * Queues an event that may be queued once per `key`, and writes the claim in the same
     * transaction: either both are stored or neither is, so a process that dies at any point leaves
     * no queued event without its claim. With a claim already there, nothing is queued unless
     * `again` is set, which queues and moves the claim to the new event.
     *
     * `inherited` is a claim an earlier build kept somewhere else. When there is none here yet it is
     * stored first, so it refuses from then on like any other.
     */
    enqueueOnce(key: string, again: boolean, inherited: Claim | null, eventId: string, lane: string, destination: string, payloads: DiscordPayload[], blobs: ReadonlyMap<string, Uint8Array>, now = Date.now()): { queued: true } | { queued: false; previous: Claim | null } {
      const put = db.prepare('INSERT INTO discord_claims(key,event_id,at) VALUES(?,?,?) ON CONFLICT(key) DO UPDATE SET event_id=excluded.event_id, at=excluded.at');
      return db.transaction((): { queued: true } | { queued: false; previous: Claim | null } => {
        let previous = claimOf(key);
        if (!previous && inherited) { put.run(key, inherited.eventId, inherited.at); previous = inherited; }
        if (previous && !again) return { queued: false, previous };
        if (!queue.enqueue(eventId, lane, destination, payloads, blobs, now)) return { queued: false, previous };
        put.run(key, eventId, now);
        return { queued: true };
      })();
    },

    /**
     * The oldest due payload that heads its lane. A lane is FIFO in insertion order (rowid), not by
     * clock: a row waits while an earlier row of its lane is pending or being sent. A lane whose
     * destination cannot send now (the webhook is unset, or its rate limit is running) waits without
     * holding up any other lane.
     */
    next(now = Date.now(), ready: (destination: string) => boolean = () => true): QueuedPayload | null {
      const heads = db.prepare(`SELECT n.id,n.notice,n.attempts FROM notices n WHERE n.lane IS NOT NULL AND n.status='pending' AND n.next_at<=?
        AND NOT EXISTS (SELECT 1 FROM notices e WHERE e.lane=n.lane AND e.status IN ('pending','sending')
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

    /**
     * Sends one queued payload: takes the row (`sending`) before the request leaves and settles it
     * after, whatever happened, including a stop mid-request. A result that cannot rule out delivery
     * settles as `unknown` unless repeating the request is harmless.
     *
     * `current` is asked immediately before every request the row makes. A row can make more than
     * one (start a thread, then post in it), and whoever may send it can change while the first is
     * out. Without `current`, `transport` is used for each.
     */
    async deliver(item: QueuedPayload, transport: DiscordTransport, signal: AbortSignal, now: () => number = Date.now, current: Current = () => transport): Promise<TransportResult> {
      if (!outbox.claim(item.id)) return { ok: false, retryMs: null, error: 'Another sender already took this message', code: null };
      let sent: Sent;
      try { sent = await send(item.payload, current, signal, now, transport); }
      // A throw past this point is a bug or a stored row that no longer parses; the request may be out.
      catch { sent = { result: { ok: false, retryMs: null, error: 'The send stopped unexpectedly', code: null, ambiguous: true }, repeatable: false }; }
      outbox.record(item.id, sent.skipped !== undefined ? { kind: 'skipped', reason: sent.skipped } : outcomeOf(sent.result, sent.repeatable), now());
      // Refused or not needed before any request of this try: the try made none, so it is not counted.
      if (sent.unsent) db.prepare('UPDATE notices SET attempts=max(attempts-1,0) WHERE id=? AND lane IS NOT NULL').run(item.id);
      // Ended waiting on a lookup: it made no request either. It stays counted, so the row is not
      // tried for ever, and is remembered here as a try that wrote nothing (`attempts`).
      if (sent.waited) {
        waits.set(item.id, (waits.get(item.id) ?? 0) + 1);
        if (waits.size > WAITS_KEPT) waits.delete(waits.keys().next().value!);
      }
      prune(now());
      return sent.result;
    },

    /** The claim under `key`, or null. */
    claimed: claimOf,

    /** Writes the claim under `key` unless there is one. True when this call wrote it. */
    claim(key: string, eventId: string, now = Date.now()): boolean {
      return db.prepare('INSERT INTO discord_claims(key,event_id,at) VALUES(?,?,?) ON CONFLICT(key) DO NOTHING').run(key, eventId, now).changes === 1;
    },

    /** Moves the claim under `key` from `from` to `to`; false when it is not `from`'s. */
    reclaim(key: string, from: string, to: string): boolean {
      return db.prepare('UPDATE discord_claims SET event_id=? WHERE key=? AND event_id=?').run(to, key, from).changes === 1;
    },

    /** Gives back the claim under `key` while it is still `eventId`'s: the call it stood for was definitely refused. */
    release(key: string, eventId: string) {
      db.prepare('DELETE FROM discord_claims WHERE key=? AND event_id=?').run(key, eventId);
    },

    /**
     * Settles every pending row whose id starts with `prefix` as skipped: a newer message replaces
     * them (a run's card, `src/bot/steer.ts`). A row being sent is left to finish.
     */
    supersede(prefix: string, reason: string): number {
      return db.prepare("UPDATE notices SET status='skipped', error=? WHERE lane IS NOT NULL AND status='pending' AND id LIKE ? ESCAPE '\\'")
        .run(reason, `${prefix.replace(/[\\%_]/g, c => `\\${c}`)}%`).changes;
    },

    /** Fails a pending row whose destination refuses to send it. It was never sent. */
    refuse(id: string, reason: string) {
      db.prepare("UPDATE notices SET status='failed', error=? WHERE id=? AND status='pending' AND lane IS NOT NULL").run(reason, id);
    },

    /** Settles a pending row its destination does not need now. It was never sent, and is not sent later. */
    skip(id: string, reason: string) {
      db.prepare("UPDATE notices SET status='skipped', error=? WHERE id=? AND status='pending' AND lane IS NOT NULL").run(reason, id);
    },

    /**
     * Run when the plugin loads and whenever delivery is idle. A row left `sending` that this load is
     * not sending was cut off by a stop or a crash with its request possibly out. An edit of a root that exists, and a reaction, are safe to repeat
     * and go back to `pending`; anything else becomes `unknown`. Returns how many became `unknown`.
     */
    recover(): number {
      let unknown = 0;
      const rows = db.prepare("SELECT id,notice FROM notices WHERE lane IS NOT NULL AND status='sending'").all() as { id: string; notice: string }[];
      for (const r of rows) {
        if (outbox.holds?.(r.id)) continue;
        const row = rowSchema.safeParse(JSON.parse(r.notice));
        const write = row.success ? row.data.payload.write : null;
        // An edit of a root that exists, and a reaction put on or taken off, land the same however often they are made.
        if (write?.kind === 'run-root' && run(write.runId)) {
          db.prepare("UPDATE notices SET status='pending', attempts=max(attempts-1,0) WHERE id=? AND status='sending'").run(r.id);
        } else if (write?.kind === 'reaction') {
          // Its request may be out, so the try stays counted: a row with no counted try has written nothing.
          db.prepare("UPDATE notices SET status='pending' WHERE id=? AND status='sending'").run(r.id);
        } else {
          unknown += db.prepare("UPDATE notices SET status='unknown', error=? WHERE id=? AND status='sending'").run(INTERRUPTED, r.id).changes;
        }
      }
      return unknown;
    },

    /**
     * How many tries of a row may have handed Discord a request, or null when there is no such row.
     * A try that ended before any request is not one: refused, not needed or held by a rate limit
     * (never counted), or ended waiting on a lookup (counted against the row's tries, and taken off
     * here). So zero means the row has written nothing. What this load remembers of lookups is lost
     * when the plugin loads again; after that such a try reads as one that may have written.
     */
    attempts(id: string): number | null {
      const row = db.prepare('SELECT attempts FROM notices WHERE id=? AND lane IS NOT NULL').get(id) as { attempts: number } | undefined;
      return row ? Math.max(row.attempts - (waits.get(id) ?? 0), 0) : null;
    },

    /**
     * Each row of an event, in order, with the form of the message it carries (`DiscordPayload.shows`),
     * for a destination that has to know which form of a message has already gone.
     */
    parts(eventId: string): { id: string; status: string; error: string | null; shows: 'full' | 'summary' | null }[] {
      const rows = z.array(z.object({ id: z.string(), status: z.string(), error: z.string().nullable(), notice: z.string() }))
        .parse(db.prepare("SELECT id,status,error,notice FROM notices WHERE id LIKE ? ESCAPE '\\' ORDER BY id")
          .all(`${eventId.replace(/[\\%_]/g, c => `\\${c}`)}#%`));
      return rows.map(({ notice, ...r }) => {
        const row = rowSchema.safeParse(JSON.parse(notice));
        return { ...r, shows: row.success ? row.data.payload.shows ?? null : null };
      });
    },

    /** Each row of an event, in order, for a command that reports what happened. */
    status(eventId: string) {
      return z.array(z.object({ id: z.string(), status: z.string(), error: z.string().nullable() }))
        .parse(db.prepare("SELECT id,status,error FROM notices WHERE id LIKE ? ESCAPE '\\' ORDER BY id")
          .all(`${eventId.replace(/[\\%_]/g, c => `\\${c}`)}#%`));
    },
  };
  return queue;

  function files(payload: DiscordPayload): { files: ResolvedFile[]; missing: string[] } {
    const out: ResolvedFile[] = [];
    const missing: string[] = [];
    for (const f of payload.files) {
      if (f.source.kind === 'text') {
        // Sealed here, as text, because bytes are opaque to the seal on the transport call. `send`
        // calls this when it builds the request, not before, so the seal is the one of that moment.
        out.push({ index: f.index, filename: f.filename, contentType: f.contentType, data: new TextEncoder().encode(seal.text(f.source.text)) });
        continue;
      }
      const blob = db.prepare('SELECT data FROM discord_blobs WHERE ref=?').get(f.source.ref) as { data: Uint8Array } | undefined;
      if (blob) out.push({ index: f.index, filename: f.filename, contentType: f.contentType, data: new Uint8Array(blob.data) });
      else missing.push(f.filename);
    }
    return { files: out, missing };
  }

  /**
   * `repeatable` says whether making the same request again could deliver it twice. It is true for
   * an edit and for a step that ended before any message was created.
   */
  async function send(payload: DiscordPayload, current: Current, signal: AbortSignal, now: () => number, taken: DiscordTransport): Promise<Sent> {
    const keep = payload.keep ?? [];
    /**
     * What a create or an edit hands over, built from the stored row at the moment it is handed over:
     * each call below is `to.create(seal.data(outgoing(), …))` or the same for an edit, with nothing
     * awaited between building, sealing and the request. A row is therefore sealed with the settings
     * of that moment, so a secret configured after it was stored, or while an earlier request of the
     * row (starting its thread) was out, is removed from the body and from a text attachment alike.
     * `files` seals attachment text before it becomes bytes, which no later seal can read.
     */
    const outgoing = () => {
      const resolved = files(payload);
      const body = { ...payload.body };
      if (resolved.missing.length > 0) {
        // An image that left the store is dropped with a note rather than holding the run's lane.
        body.attachments = (body.attachments ?? []).filter(a => !resolved.missing.includes(a.filename));
        const note = `-# ${resolved.missing.length} screenshot(s) were no longer available.`;
        body.content = body.content ? `${body.content}\n${note}`.slice(0, 2000) : note;
      }
      return { body, files: resolved.files };
    };
    /** Whether this send has handed a request to its destination. Until it has, the row has written nothing. */
    let wrote = false;
    /**
     * The destination, asked immediately before each request below: nothing is awaited between the
     * answer and the request, and whatever a write has to wait for was awaited before the answer
     * (`placed`). Intake may have been paused, the sender removed, the token changed, or the channel's
     * trigger or level changed while this row waited on a lookup or an earlier request of it was out.
     * A refusal or a skip ends the row here: this request is not made, and the row is not tried again.
     */
    const destination = (): DiscordTransport | Sent => {
      const to = current() ?? { refuse: NO_DESTINATION };
      if ('refuse' in to) return stop(to.refuse);
      if ('skip' in to) return { result: { ok: false, retryMs: null, error: to.skip, code: null }, repeatable: false, skipped: to.skip, ...(wrote ? {} : { unsent: true }) };
      wrote = true;
      return to;
    };
    const ended = (to: DiscordTransport | Sent): to is Sent => 'result' in to;
    const stop = (reason: string): Sent => ({ result: { ok: false as const, retryMs: null, error: reason, code: null }, repeatable: false, ...(wrote ? {} : { unsent: true }) });
    /**
     * Waits for what a write to a message in `channelId` needs to know first (`DiscordTransport.place`):
     * for the bot, what kind of channel it is, which can mean asking Discord. The destination the row
     * was taken for does the asking; it allows nothing. It comes before `destination`, never after:
     * an answer from `destination` is acted on with nothing awaited, so a row that was allowed before
     * a lookup is asked again after it. Null when the write can be asked for.
     */
    const placed = async (kind: 'reaction' | 'thread', channelId: string): Promise<Sent | null> => {
      const no = taken.place ? await taken.place(kind, channelId, signal) : null;
      return no ? { result: no, repeatable: true, waited: true } : null;
    };
    const create = async (to: DiscordTransport, threadId: string | null, threadName: string | null) =>
      ({ result: await to.create(seal.data({ ...outgoing(), threadId, threadName }, keep), signal), repeatable: false });
    const no = (error: string, retryMs: number | null = null) => ({ result: { ok: false as const, retryMs, error, code: null }, repeatable: true });
    const write = payload.write;
    if (write.kind === 'reaction') {
      const waited = await placed('reaction', write.channelId);
      if (waited) return waited;
      const to = destination();
      if (ended(to)) return to;
      const call = write.add ? to.react : to.unreact;
      if (!to.capabilities.reactions || !call) return no('This destination cannot react to a message');
      // Putting the same reaction on twice, or taking it off twice, changes nothing: always safe to repeat.
      return { result: await call.call(to, seal.data({ channelId: write.channelId, messageId: write.messageId, emoji: write.emoji }), signal), repeatable: true };
    }
    if (write.kind === 'rename') {
      const to = destination();
      if (ended(to)) return to;
      if (!to.renameThread) return no('This destination cannot rename a thread');
      // Naming a thread what it is already named changes nothing: always safe to repeat.
      return { result: await to.renameThread(seal.data({ threadId: write.threadId, name: write.name }), signal), repeatable: true };
    }
    if (write.kind === 'post') {
      const to = destination();
      return ended(to) ? to : create(to, null, null);
    }
    if (write.kind === 'thread') {
      if (write.under) {
        const waited = await placed('thread', write.under.channelId);
        if (waited) return waited;
        const first = destination();
        if (ended(first)) return first;
        if (!first.startThread) return no('This destination cannot start a thread on a message');
        // A message has one thread at most, so starting it again after an unknown outcome is harmless.
        const started = await first.startThread(seal.data({ channelId: write.under.channelId, messageId: write.threadId, name: write.under.name }), signal);
        if (!started.ok) return { result: started, repeatable: true };
      }
      const to = destination();
      return ended(to) ? to : create(to, write.threadId, null);
    }
    if (write.kind === 'post-in-run') {
      const root = run(write.runId);
      if (!root) return no(unconfirmed(write.runId) ? UNCONFIRMED_ERROR : 'The run has no root message');
      let threadId = root.threadId;
      if (!threadId) {
        const waited = await placed('thread', root.channelId);
        if (waited) return waited;
        const first = destination();
        if (ended(first)) return first;
        if (!first.capabilities.threadFromMessage || !first.startThread) return no('This destination cannot thread replies under a run');
        const started = await first.startThread(seal.data({ channelId: root.channelId, messageId: root.messageId, name: root.threadName }), signal);
        if (!started.ok) return { result: started, repeatable: true };
        threadId = started.message.channelId;
        saveRun(write.runId, { ...root, threadId }, now());
      }
      const to = destination();
      return ended(to) ? to : create(to, threadId, null);
    }
    const root = run(write.runId);
    if (!root && unconfirmed(write.runId)) return no(UNCONFIRMED_ERROR);
    if (!root && write.editOnly) return no('The run has no root message to edit');
    const to = destination();
    if (ended(to)) return to;
    let result: TransportResult;
    if (root) {
      result = await to.edit(seal.data({ messageId: root.messageId, threadId: root.rootThreadId, body: outgoing().body }, keep), signal);
      if (!result.ok && result.code === DISCORD_ERRORS.unknownMessage) {
        return { result: { ...result, error: 'The run\'s root message was deleted in Discord' }, repeatable: true };
      }
      if (!result.ok) return { result, repeatable: true };
      saveRun(write.runId, root, now());
    } else {
      if (!claimCreate(write.runId, write.threadName, now())) return no('Another send is creating the run\'s root', 1000);
      result = await to.create(seal.data({ ...outgoing(), threadId: write.threadId ?? null, threadName: write.threadName }, keep), signal);
      if (!result.ok) {
        // A definite failure posted nothing, so a retry may create. An unknown outcome keeps the claim:
        // Discord may already show the root, so the run gets no other.
        if (result.ambiguous) return { result: { ...result, retryMs: null, error: UNCONFIRMED_ERROR }, repeatable: false };
        db.prepare('DELETE FROM discord_runs WHERE run_id=? AND message_id=?').run(write.runId, UNCONFIRMED);
        return { result, repeatable: false };
      }
      const forum = to.capabilities.runRoot === 'forum-post';
      // A forum post's starter message shares its id with the post's thread. A root created in a
      // thread is edited in that thread.
      const inThread = write.threadId ?? (forum ? result.message.channelId : null);
      saveRun(write.runId, {
        messageId: result.message.id, channelId: result.message.channelId,
        threadId: inThread, rootThreadId: inThread,
        threadName: write.threadName,
      }, now());
    }
    if (payload.rootReaction) {
      // The root is out. Its reaction is one more request, so the destination is asked once more,
      // after what the reaction has to wait for.
      const saved = run(write.runId)!;
      const waited = await placed('reaction', saved.channelId);
      const last = waited ?? destination();
      if (!ended(last) && last.capabilities.reactions && last.react) {
        await last.react(seal.data({ channelId: saved.channelId, messageId: saved.messageId, emoji: payload.rootReaction }), signal).catch(() => undefined);
      }
    }
    return { result, repeatable: false };
  }
}

export type DiscordQueue = ReturnType<typeof createDiscordQueue>;

/** How many rows' lookup-only tries are remembered at once. Past it the oldest is forgotten, and reads as a try that may have written. */
const WAITS_KEPT = 10_000;

/**
 * What one send came to. `skipped` is set when the destination did not need the row: no request was
 * made. `unsent` is set when the destination refused or skipped the row before this send handed it
 * any request: the row wrote nothing in this try, and the try is not counted. `waited` is set when
 * the send ended on what it had to wait for first (`place`): no request was made, and the try counts.
 */
interface Sent { result: TransportResult; repeatable: boolean; skipped?: string; unsent?: true; waited?: true }
