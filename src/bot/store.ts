import { createHash, randomUUID } from 'node:crypto';
import { z } from 'zod';
import type { Db } from '../db.ts';
import { open, type Sealer } from '../egress.ts';
import { INTENTS } from './discord.ts';
import type { Asked, Envelope } from './gate.ts';
import type { Session } from './gateway.ts';

/** Appended to the plugin's one migration list. Never edit a shipped statement. */
export const BOT_MIGRATIONS: string[] = [
  // One row per Discord message id the gate recorded, written before the gateway's resume cursor moves
  // past the message. `state` is the inbound state machine below. `body` is the sealed envelope of a
  // message still waiting to be handled; a settled message has none.
  `CREATE TABLE bot_messages (id TEXT PRIMARY KEY, discord_channel_id TEXT NOT NULL, author_id TEXT NOT NULL,
    state TEXT NOT NULL, detail TEXT, body TEXT, attempts INTEGER NOT NULL DEFAULT 0, claim TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL)`,
  // The Discord thread under a message the bot answered, and the Discord channel it is in. Its id is
  // the message's id. It is bound to no BB thread: the bot starts none.
  `CREATE TABLE bot_threads (discord_thread_id TEXT PRIMARY KEY, origin_message_id TEXT NOT NULL, channel TEXT NOT NULL,
    parent_channel_id TEXT NOT NULL, author_id TEXT NOT NULL, request TEXT NOT NULL, choice TEXT, created_at INTEGER NOT NULL)`,
  `CREATE TABLE bot_session (id INTEGER PRIMARY KEY CHECK(id=1), token_hash TEXT NOT NULL, body TEXT NOT NULL)`,
  // When the bot last sent Identify, so reconnects and restarts keep Discord's 5-second spacing.
  `CREATE TABLE bot_identify (id INTEGER PRIMARY KEY CHECK(id=1), at INTEGER NOT NULL)`,
  // When intake was paused. A message is answered only if no pause has been in effect since Discord
  // says it was sent: not one sent during a pause and delivered late, and not one that was waiting
  // (to be handled, or for its reply to go out) while a pause came and went.
  `CREATE TABLE bot_pauses (started_at INTEGER PRIMARY KEY, ended_at INTEGER)`,
];

/** Appended after every other statement of the plugin's one list (`db.ts`). Never edit a shipped statement. */
export const SEAL_MIGRATIONS: string[] = [
  // Whether the seal changed the message's text when it was stored: 0 for no, 1 for yes. It is all
  // that is kept of the text as typed. A row from before this column has none, and reads as changed.
  `ALTER TABLE bot_messages ADD COLUMN seal_changed INTEGER`,
];

/**
 * Appended after every other statement (`src/db.ts`). Whether a message mentioned the bot, kept on
 * its row for as long as the row is: every check made after it arrived reads it there (`gate.ts`,
 * `allowed`), a settled message's reply and reactions included. A row from before this column did
 * not record it and reads as not mentioning the bot.
 */
export const MENTION_MIGRATIONS: string[] = [
  `ALTER TABLE bot_messages ADD COLUMN mentioned INTEGER NOT NULL DEFAULT 0`,
];

/**
 * Every inbound message moves through one state machine and is answered at most once:
 *
 *   (arrives) ──▶ paused | ignored | refused         settled by the gate on arrival, for good
 *            └──▶ queued ──▶ handling ──▶ replied | asked | refused | ignored | paused | failed
 *                    ▲           │
 *                    └───────────┘   a stop or a crash before the commit: nothing was done yet
 *
 * Everything a handled message does (its reply rows in the outbox, its thread binding, its learning
 * signal and its own settled state) is written in one transaction. So `handling` means "no effect
 * yet", and such a message can safely be handled again after a stop or a crash, with one exception:
 * a start. Its record (`starts.ts`) is written under the message's claim in the same turn as the
 * spawn call, before the commit, so a message handled again finds it and reads BB instead of
 * starting a second run.
 * Its images are downloaded while it is still `queued`, before it is handled, each settling on its
 * own (`src/intake/images.ts`). Whatever is still pending when the message settles, however it
 * settles, is settled with it.
 */
export type MessageState = 'queued' | 'handling' | 'paused' | 'ignored' | 'replied' | 'asked' | 'refused' | 'started' | 'unconfirmed' | 'failed';
export type Settled = Exclude<MessageState, 'queued' | 'handling'>;

/** A message whose handling was cut off this many times is not tried again. */
export const MAX_HANDLING_ATTEMPTS = 3;

export interface BoundThread {
  discordThreadId: string;
  originMessageId: string;
  channel: string;
  /** The Discord channel the thread was opened in. A reply counts only while the channel still points there. */
  parentChannelId: string;
  authorId: string;
  request: string;
  /** The question open in the thread, when the route asked the owner to pick. */
  choice: OpenChoice | null;
}

/**
 * A question the bot asked: the work types on offer, and the request they were offered for. A
 * thread can hold a follow-up as well as its first message, so the question names its own request;
 * a pick is applied to that one and labels that one. `starts` is set only on a question that said
 * its answer starts the request (NM-3886): the request, read whole when it was asked, with its role
 * mentions and under the seal of that moment, was one a start could be made for. A question that
 * said anything else is never answered into a run, whatever its request reads as later.
 */
export interface OpenChoice { options: string[]; request: string; messageId: string; starts?: boolean }
const choiceSchema = z.object({ options: z.array(z.string()).min(1), request: z.string(), messageId: z.string().regex(/^\d{1,20}$/), starts: z.boolean().optional() });
export const toChoice = (stored: string | null): OpenChoice | null => {
  if (!stored) return null;
  try { const parsed = choiceSchema.safeParse(JSON.parse(stored)); return parsed.success ? parsed.data : null; } catch { return null; }
};

/** Ids only: Discord's snowflakes. A role's work is read again each time (`tagRoles`), never stored. */
const roleMentionsSchema = z.object({ guildId: z.string().regex(/^\d{1,20}$/), ids: z.array(z.string().regex(/^\d{1,20}$/)) });
const messageIdSchema = z.string().regex(/^\d{1,20}$/);
const repliedSchema = z.union([
  z.object({ state: z.literal('quoted'), messageId: messageIdSchema, authorId: messageIdSchema, text: z.string() }),
  z.object({ state: z.enum(['changed', 'deleted', 'unreadable']), messageId: messageIdSchema.nullable() }),
]);
const envelopeSchema = z.object({ id: z.string(), channelId: z.string(), authorId: z.string(), where: z.enum(['channel', 'thread']), text: z.string(), mentioned: z.boolean().optional(), roles: roleMentionsSchema.optional(), press: z.object({ choice: z.string().regex(/^\d{1,20}$/), work: z.string() }).optional(), retry: z.object({ runId: z.string().min(1).max(128), next: z.boolean().optional() }).optional(), reply: repliedSchema.optional() });
const threadRow = z.object({
  discord_thread_id: z.string(), origin_message_id: z.string(), channel: z.string(), parent_channel_id: z.string(), author_id: z.string(), request: z.string(),
  choice: z.string().nullable(),
});
const sessionSchema = z.object({
  retry: z.object({ since: z.number(), attempts: z.number().int().nonnegative() }).optional(),
  sessionId: z.string(), resumeUrl: z.string(), seq: z.number().nullable(),
  user: z.object({ id: z.string(), username: z.string() }),
  /** What the session identified with. A session saved before this was recorded had `INTENTS`. */
  intents: z.number().int().optional(),
});

const toThread = (row: unknown): BoundThread => {
  const r = threadRow.parse(row);
  return {
    discordThreadId: r.discord_thread_id, originMessageId: r.origin_message_id, channel: r.channel, parentChannelId: r.parent_channel_id,
    authorId: r.author_id, request: r.request,
    choice: toChoice(r.choice),
  };
};

export const tokenHash = (token: string) => createHash('sha256').update(token).digest('hex').slice(0, 16);

/** Every write seals its text first (`src/egress.ts`): the envelope, the bound request and each detail. */
export function createBotStore(db: Db, seal: Sealer) {
  return {
    /** Runs `work` in one database transaction; a throw undoes all of it. */
    transaction<T>(work: () => T): T { return db.transaction(work)(); },

    /**
     * Stores an admitted message, sealed, to be handled. True only the first time a message id is
     * recorded, across duplicates, resumes and restarts.
     */
    admit(given: Envelope, now = Date.now()): boolean {
      const sealed = open(seal.data(given));
      // The one moment both texts are in hand. Whether they differ is kept, and the typed one is not:
      // a message the seal changed starts no run (`unchanged`), so the stored text is the typed text
      // wherever a start is decided.
      const changed = sealed.text === given.text ? 0 : 1;
      // The message a reply replies to is context, never the request (NM-3934). One the seal changed
      // is kept without its text, so what reaches a run is only ever words as they were written.
      const e = sealed.reply?.state === 'quoted' && given.reply?.state === 'quoted' && sealed.reply.text !== given.reply.text
        ? { ...sealed, reply: { state: 'changed' as const, messageId: sealed.reply.messageId } } : sealed;
      // The start window open at this moment goes on the row, in the same statement: whether starting
      // runs was on when the message arrived is read from the message, never worked out from clocks.
      return db.prepare(`INSERT INTO bot_messages(id,discord_channel_id,author_id,state,body,created_at,updated_at,start_window,seal_changed,mentioned)
        VALUES(?,?,?,'queued',?,?,?,(SELECT seq FROM bot_start_windows WHERE closed_at IS NULL),?,?)
        ON CONFLICT(id) DO NOTHING`).run(e.id, e.channelId, e.authorId, JSON.stringify(e), now, now, changed, e.mentioned === true ? 1 : 0).changes === 1;
    },
    /**
     * Whether the message's stored text is the text its sender typed: the seal changed nothing in
     * it. False for a message the seal changed, for one stored before this was recorded, and for
     * one that is not there. Only a true lets a run start.
     */
    unchanged(id: string): boolean {
      const row = db.prepare('SELECT seal_changed AS changed FROM bot_messages WHERE id=?').get(id) as { changed: number | null } | undefined;
      return row?.changed === 0;
    },
    /**
     * Records a message the gate settled on arrival. Nothing of its content is stored. True only the
     * first time, so a duplicate delivery cannot tell its sender twice.
     */
    dispose(m: Asked, state: Settled, why: string, now = Date.now()): boolean {
      return db.prepare(`INSERT INTO bot_messages(id,discord_channel_id,author_id,state,detail,created_at,updated_at,mentioned) VALUES(?,?,?,?,?,?,?,?)
        ON CONFLICT(id) DO NOTHING`).run(m.id, m.channelId, m.authorId, state, seal.text(why).slice(0, 500), now, now, m.mentioned ? 1 : 0).changes === 1;
    },
    /**
     * Up to `limit` admitted messages not yet handled, oldest first: `ready` ones have no image still
     * to download, `fetching` ones do. A stored body that no longer parses is settled as failed and
     * skipped, so one bad row never hides the messages behind it.
     */
    queued(now = Date.now(), limit = 1000, which: 'all' | 'ready' | 'fetching' = 'all'): Envelope[] {
      const images = "EXISTS (SELECT 1 FROM intake_images i WHERE i.message_id=bot_messages.id AND i.state='pending')";
      const filter = which === 'ready' ? `AND NOT ${images}` : which === 'fetching' ? `AND ${images}` : '';
      for (;;) {
        const rows = db.prepare(`SELECT id, body FROM bot_messages WHERE state='queued' ${filter} ORDER BY created_at, rowid LIMIT ?`).all(limit) as { id: string; body: string | null }[];
        const readable = rows.flatMap(r => {
          let parsed: ReturnType<typeof envelopeSchema.safeParse>;
          try { parsed = envelopeSchema.safeParse(JSON.parse(r.body ?? 'null')); } catch { parsed = envelopeSchema.safeParse(null); }
          if (parsed.success && parsed.data.id === r.id) return [parsed.data];
          db.prepare("UPDATE bot_messages SET state='failed', detail='its stored form could not be read', body=NULL, updated_at=? WHERE id=?").run(now, r.id);
          return [];
        });
        // Every unreadable row just left the queue, so asking again makes progress.
        if (readable.length > 0 || rows.length === 0) return readable;
      }
    },
    /**
     * Takes a queued message to handle and counts the attempt. Null when another pass already took
     * it. The claim it returns is what `settle` and `release` must present, so a pass that lost the
     * message (a reload took it over) can no longer change it. A message taken too many times without
     * ever committing is settled as failed instead.
     */
    begin(id: string, now = Date.now()): { claim: string } | 'gave-up' | null {
      const claim = randomUUID();
      const taken = db.prepare("UPDATE bot_messages SET state='handling', attempts=attempts+1, claim=?, updated_at=? WHERE id=? AND state='queued'").run(claim, now, id).changes === 1;
      if (!taken) return null;
      const { attempts } = db.prepare('SELECT attempts FROM bot_messages WHERE id=?').get(id) as { attempts: number };
      if (attempts <= MAX_HANDLING_ATTEMPTS) return { claim };
      db.prepare("UPDATE bot_messages SET state='failed', detail=?, body=NULL, claim=NULL, updated_at=? WHERE id=?")
        .run(`handling was cut off ${MAX_HANDLING_ATTEMPTS} times; it is not tried again`, now, id);
      return 'gave-up';
    },
    /** A stop cut the handling off before its commit: nothing was done, so the message waits for the next start. */
    release(id: string, claim: string, now = Date.now()) {
      db.prepare("UPDATE bot_messages SET state='queued', attempts=max(attempts-1,0), claim=NULL, updated_at=? WHERE id=? AND state='handling' AND claim=?").run(now, id, claim);
    },
    /**
     * Run once when the plugin loads. A message left `handling` by a crash did nothing yet (see
     * `MessageState`), so it is queued again, except `except`: messages this load still holds. Returns how many.
     */
    recover(now = Date.now(), except: readonly string[] = []): number {
      const held = JSON.stringify(except);
      return db.prepare("UPDATE bot_messages SET state='queued', claim=NULL, updated_at=? WHERE state='handling' AND id NOT IN (SELECT value FROM json_each(?))").run(now, held).changes;
    },
    /** Settles a message being handled, and drops its body. False when this claim no longer holds it. */
    settle(id: string, claim: string, state: Settled, detail: string, now = Date.now()): boolean {
      return db.prepare("UPDATE bot_messages SET state=?, detail=?, body=NULL, claim=NULL, updated_at=? WHERE id=? AND state='handling' AND claim=?")
        .run(state, seal.text(detail).slice(0, 500), now, id, claim).changes === 1;
    },
    /**
     * Up to `limit` messages stored before `before` in `place`, newest last (NM-3934): the ones in the
     * channel or bot thread `channelId`, and the message `origin` a thread was opened under. Each is
     * the copy the ledger kept, sealed when it was handled, with whether the seal changed it: nothing
     * here asks Discord. `except` is left out (the message a reply replies to, quoted on its own).
     */
    earlier(place: { channelId: string; origin: string | null }, before: string, except: string | null, limit: number): { id: string; authorId: string; text: string; changed: boolean }[] {
      const rows = db.prepare(`SELECT m.id, m.author_id AS authorId, m.seal_changed AS changed, i.text FROM bot_messages m
        JOIN intake_messages i ON i.id = 'discord:' || m.id
        WHERE (m.discord_channel_id = ? OR m.id = ?) AND m.id IS NOT ?
          AND (length(m.id) < length(?) OR (length(m.id) = length(?) AND m.id < ?))
        ORDER BY length(m.id) DESC, m.id DESC LIMIT ?`).all(place.channelId, place.origin, except, before, before, before, limit) as { id: string; authorId: string; changed: number | null; text: string }[];
      return rows.reverse().map(r => ({ id: r.id, authorId: r.authorId, text: r.text, changed: r.changed !== 0 }));
    },
    /** Whether the message still waits to be handled: an image download writes only then. */
    waits(id: string): boolean {
      return !!db.prepare("SELECT 1 FROM bot_messages WHERE id=? AND state='queued'").get(id);
    },
    /** A recorded message as every later check reads it: where it came from, and whether it mentioned the bot. */
    origin(id: string): Asked | null {
      const row = db.prepare('SELECT id, discord_channel_id AS channelId, author_id AS authorId, mentioned FROM bot_messages WHERE id=?').get(id) as { id: string; channelId: string; authorId: string; mentioned: number } | undefined;
      return row ? { id: row.id, channelId: row.channelId, authorId: row.authorId, mentioned: row.mentioned === 1 } : null;
    },
    /**
     * Messages settled since `since` whose 👀 was queued and whose ending was not: each still shows
     * as being read. The commit queues a message's ending with its settled state; this finds the ones
     * settled any other way (handling failed, or was cut off too often, or its stored form could not
     * be read), and any a crash left between the two.
     */
    unended(since: number, limit = 50): { id: string; channelId: string; state: Settled }[] {
      return db.prepare(`SELECT m.id, m.discord_channel_id AS channelId, m.state FROM bot_messages m
        WHERE m.state NOT IN ('queued','handling') AND m.updated_at>=?
          AND EXISTS (SELECT 1 FROM notices n WHERE n.id = 'bot:' || m.id || '~seen#000')
          AND NOT EXISTS (SELECT 1 FROM notices n WHERE n.id = 'bot:' || m.id || '~answered#000')
        ORDER BY m.updated_at LIMIT ?`).all(since, limit) as { id: string; channelId: string; state: Settled }[];
    },
    stateOf(id: string): MessageState | null {
      const row = db.prepare('SELECT state FROM bot_messages WHERE id=?').get(id) as { state: MessageState } | undefined;
      return row?.state ?? null;
    },
    counts(since: number) {
      const rows = db.prepare('SELECT state, count(*) AS n FROM bot_messages WHERE created_at>=? GROUP BY state').all(since) as { state: string; n: number }[];
      return Object.fromEntries(rows.map(r => [r.state, r.n])) as Partial<Record<MessageState, number>>;
    },

    bind(t: { discordThreadId: string; originMessageId: string; channel: string; parentChannelId: string; authorId: string; request: string }, now = Date.now()) {
      return db.prepare(`INSERT INTO bot_threads(discord_thread_id,origin_message_id,channel,parent_channel_id,author_id,request,created_at) VALUES(?,?,?,?,?,?,?)
        ON CONFLICT(discord_thread_id) DO NOTHING`).run(t.discordThreadId, t.originMessageId, t.channel, t.parentChannelId, t.authorId, seal.text(t.request), now).changes === 1;
    },
    thread(discordThreadId: string): BoundThread | null {
      const row = db.prepare('SELECT * FROM bot_threads WHERE discord_thread_id=?').get(discordThreadId);
      return row ? toThread(row) : null;
    },
    /**
     * The thread the bot opened for the run a spawn command started (`spawn.ts`): bound to the
     * command's message, which is in another thread. Null for any other message, a request in a
     * channel included: its thread has its own id.
     */
    childThread(originMessageId: string): BoundThread | null {
      const row = db.prepare('SELECT * FROM bot_threads WHERE origin_message_id=? AND discord_thread_id<>origin_message_id').get(originMessageId);
      return row ? toThread(row) : null;
    },
    setChoice(discordThreadId: string, choice: OpenChoice | null) {
      db.prepare('UPDATE bot_threads SET choice=? WHERE discord_thread_id=?').run(choice ? JSON.stringify(open(seal.data(choice))) : null, discordThreadId);
    },

    pauses: {
      /**
       * Brings the record in line with the pause setting. Called when the plugin loads and when the
       * setting changes. A pause found still open at load ends then: the time the plugin was not
       * running counts as paused.
       */
      sync(paused: boolean, now = Date.now()) {
        const open = db.prepare('SELECT started_at FROM bot_pauses WHERE ended_at IS NULL').get();
        if (paused && !open) db.prepare('INSERT OR IGNORE INTO bot_pauses(started_at,ended_at) VALUES(?,NULL)').run(now);
        if (!paused && open) db.prepare('UPDATE bot_pauses SET ended_at=? WHERE ended_at IS NULL').run(now);
        db.prepare('DELETE FROM bot_pauses WHERE ended_at<?').run(now - 30 * 24 * 60 * 60 * 1000);
      },
      /** Whether intake has been paused at any time from `at` until now. */
      since(at: number): boolean {
        return !!db.prepare('SELECT 1 FROM bot_pauses WHERE ended_at IS NULL OR ended_at>? LIMIT 1').get(at);
      },
    },

    /**
     * Start windows: each stretch during which this load of the plugin has seen starting runs on,
     * intake not paused and the bot with a usable token, without a break (`startsOpen` in
     * `service.ts`). They are numbered in order and never reused. A message
     * carries the number of the window it arrived in (`admit`), and it may start a run only in that
     * same window, so the order of events decides. What order cannot tell, a message sent before a
     * window opened and delivered in it, is told by Discord's own time for both (`anchor`), never by
     * this machine's clock: `opened_at` and `closed_at` are kept for reading and decide nothing.
     */
    windows: {
      /** When the plugin loads: whatever was open ends, since no load was watching in between. */
      load(open: boolean, now = Date.now()) {
        db.prepare('UPDATE bot_start_windows SET closed_at=? WHERE closed_at IS NULL').run(now);
        if (open) db.prepare('INSERT INTO bot_start_windows(opened_at) VALUES(?)').run(now);
        db.prepare('DELETE FROM bot_start_windows WHERE closed_at<?').run(now - 30 * 24 * 60 * 60 * 1000);
      },
      /** When a setting changes: a window opens when both allow starts and none is open, and ends when either stops allowing them. */
      sync(open: boolean, now = Date.now()) {
        const current = db.prepare('SELECT seq FROM bot_start_windows WHERE closed_at IS NULL').get();
        if (open && !current) db.prepare('INSERT INTO bot_start_windows(opened_at) VALUES(?)').run(now);
        if (!open && current) db.prepare('UPDATE bot_start_windows SET closed_at=? WHERE closed_at IS NULL').run(now);
      },
      /** The window open now, with Discord's time for it once that is known, or null. */
      current(): { seq: number; discordAt: number | null } | null {
        const row = db.prepare('SELECT seq, discord_at AS discordAt FROM bot_start_windows WHERE closed_at IS NULL').get() as { seq: number; discordAt: number | null } | undefined;
        return row ?? null;
      },
      /**
       * Records Discord's time for window `seq`, once, while it is still the open one. The caller asked
       * Discord after the window opened, so this time is not before the opening, by Discord's clock.
       */
      anchor(seq: number, discordAt: number) {
        db.prepare('UPDATE bot_start_windows SET discord_at=? WHERE seq=? AND closed_at IS NULL AND discord_at IS NULL').run(discordAt, seq);
      },
      /** The window message `id` arrived in; null when none was open then, or the message is not recorded. */
      of(id: string): number | null {
        const row = db.prepare('SELECT start_window AS seq FROM bot_messages WHERE id=?').get(id) as { seq: number | null } | undefined;
        return row?.seq ?? null;
      },
    },

    /**
     * The gateway session, kept only for the token that opened it. A resume keeps the intents a
     * session identified with, so one saved with other intents is not resumed: the next connection
     * identifies with the ones the bot asks for (`INTENTS`).
     */
    session(token: string) {
      const hash = tokenHash(token);
      return {
        load(): Session | null {
          const row = db.prepare('SELECT token_hash, body FROM bot_session WHERE id=1').get() as { token_hash: string; body: string } | undefined;
          if (!row || row.token_hash !== hash) return null;
          const parsed = sessionSchema.safeParse(JSON.parse(row.body));
          if (!parsed.success || (parsed.data.intents ?? INTENTS) !== INTENTS) return null;
          const { intents: _intents, ...session } = parsed.data;
          return session;
        },
        save(session: Session | null) {
          if (!session) { db.prepare('DELETE FROM bot_session WHERE id=1').run(); return; }
          db.prepare('INSERT INTO bot_session(id,token_hash,body) VALUES(1,?,?) ON CONFLICT(id) DO UPDATE SET token_hash=excluded.token_hash, body=excluded.body')
            .run(hash, JSON.stringify({ ...session, intents: INTENTS }));
        },
        saveSeq(seq: number) {
          db.prepare(`UPDATE bot_session SET body=json_set(body,'$.seq',?) WHERE id=1 AND token_hash=?`).run(seq, hash);
        },
      };
    },
    /** Drops the stored gateway session, whatever token it is for: the next connection identifies. */
    forgetSession() { db.prepare('DELETE FROM bot_session WHERE id=1').run(); },
    /** The bot's user from the stored session for this token. */
    sessionUser(token: string): { id: string; username: string } | null {
      const row = db.prepare('SELECT token_hash, body FROM bot_session WHERE id=1').get() as { token_hash: string; body: string } | undefined;
      if (!row || row.token_hash !== tokenHash(token)) return null;
      try { const parsed = sessionSchema.safeParse(JSON.parse(row.body)); return parsed.success ? parsed.data.user : null; } catch { return null; }
    },
    identified: {
      last(): number | null {
        const row = db.prepare('SELECT at FROM bot_identify WHERE id=1').get() as { at: number } | undefined;
        return row?.at ?? null;
      },
      mark(at: number) {
        db.prepare('INSERT INTO bot_identify(id,at) VALUES(1,?) ON CONFLICT(id) DO UPDATE SET at=excluded.at').run(at);
      },
    },
  };
}
export type BotStore = ReturnType<typeof createBotStore>;
