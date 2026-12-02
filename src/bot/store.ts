import { createHash } from 'node:crypto';
import { z } from 'zod';
import type { Db } from '../db.ts';
import { messageSchema, type DiscordMessage } from './discord.ts';
import type { Session } from './gateway.ts';

/** Appended to the plugin's one migration list. Never edit a shipped statement. */
export const BOT_MIGRATIONS: string[] = [
  // One row per Discord message id, admitted with its body before the gateway's resume cursor moves past
  // it: a message is handled once, and one that was admitted is handled even after a crash. The body is
  // dropped once the message is settled.
  `CREATE TABLE bot_messages (id TEXT PRIMARY KEY, discord_channel_id TEXT NOT NULL, author_id TEXT NOT NULL,
    state TEXT NOT NULL, detail TEXT, body TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL)`,
  // The Discord thread the bot opened under a message and the Discord channel it was opened in. It is
  // bound to no BB thread: the bot starts none.
  `CREATE TABLE bot_threads (discord_thread_id TEXT PRIMARY KEY, origin_message_id TEXT NOT NULL, channel TEXT NOT NULL,
    parent_channel_id TEXT NOT NULL, author_id TEXT NOT NULL, request TEXT NOT NULL, choice TEXT, created_at INTEGER NOT NULL)`,
  `CREATE TABLE bot_session (id INTEGER PRIMARY KEY CHECK(id=1), token_hash TEXT NOT NULL, body TEXT NOT NULL)`,
  // When the bot last sent Identify, so reconnects and restarts keep Discord's 5-second spacing.
  `CREATE TABLE bot_identify (id INTEGER PRIMARY KEY CHECK(id=1), at INTEGER NOT NULL)`,
];

export type MessageState = 'queued' | 'handling' | 'paused' | 'ignored' | 'replied' | 'asked' | 'refused' | 'failed';

export interface BoundThread {
  discordThreadId: string;
  originMessageId: string;
  channel: string;
  /** The Discord channel the thread was opened in. A reply counts only while the channel still points there. */
  parentChannelId: string;
  authorId: string;
  request: string;
  /** The two work types offered when the route asked the person to pick. */
  choice: string[] | null;
}

const threadRow = z.object({
  discord_thread_id: z.string(), origin_message_id: z.string(), channel: z.string(), parent_channel_id: z.string(), author_id: z.string(), request: z.string(),
  choice: z.string().nullable(),
});
const sessionSchema = z.object({
  sessionId: z.string(), resumeUrl: z.string(), seq: z.number().nullable(),
  user: z.object({ id: z.string(), username: z.string() }),
});

const toThread = (row: unknown): BoundThread => {
  const r = threadRow.parse(row);
  return {
    discordThreadId: r.discord_thread_id, originMessageId: r.origin_message_id, channel: r.channel, parentChannelId: r.parent_channel_id,
    authorId: r.author_id, request: r.request,
    choice: r.choice ? z.array(z.string()).parse(JSON.parse(r.choice)) : null,
  };
};

export const tokenHash = (token: string) => createHash('sha256').update(token).digest('hex').slice(0, 16);

export function createBotStore(db: Db) {
  return {
    /**
     * Stores a new message before the gateway's resume cursor passes it. True only the first time a
     * message id arrives, across duplicates, resumes and restarts.
     */
    admit(m: DiscordMessage, now = Date.now()): boolean {
      return db.prepare(`INSERT INTO bot_messages(id,discord_channel_id,author_id,state,body,created_at,updated_at) VALUES(?,?,?,'queued',?,?,?)
        ON CONFLICT(id) DO NOTHING`).run(m.id, m.channel_id, m.author.id, JSON.stringify(m), now, now).changes === 1;
    },
    /** Admitted messages not yet handled, oldest first. */
    queued(): DiscordMessage[] {
      const rows = db.prepare("SELECT body FROM bot_messages WHERE state='queued' ORDER BY created_at, rowid").all() as { body: string | null }[];
      return rows.flatMap(r => { const m = messageSchema.safeParse(JSON.parse(r.body ?? 'null')); return m.success ? [m.data] : []; });
    },
    /** Takes a queued message to handle. False when another pass already took it. */
    begin(id: string, now = Date.now()): boolean {
      return db.prepare("UPDATE bot_messages SET state='handling', updated_at=? WHERE id=? AND state='queued'").run(now, id).changes === 1;
    },
    /**
     * Messages whose handling was cut off by a crash. Whether they were answered is unknown, so they
     * are never handled again: a message gets at most one reply.
     */
    interrupted(now = Date.now()): number {
      return db.prepare("UPDATE bot_messages SET state='failed', detail='interrupted while it was handled; not retried', body=NULL, updated_at=? WHERE state='handling'")
        .run(now).changes;
    },
    settle(id: string, state: MessageState, detail: string | null = null, now = Date.now()) {
      const done = state !== 'queued' && state !== 'handling';
      db.prepare(`UPDATE bot_messages SET state=?, detail=?, updated_at=?${done ? ', body=NULL' : ''} WHERE id=?`).run(state, detail?.slice(0, 500) ?? null, now, id);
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
      db.prepare(`INSERT INTO bot_threads(discord_thread_id,origin_message_id,channel,parent_channel_id,author_id,request,created_at) VALUES(?,?,?,?,?,?,?)
        ON CONFLICT(discord_thread_id) DO NOTHING`).run(t.discordThreadId, t.originMessageId, t.channel, t.parentChannelId, t.authorId, t.request, now);
    },
    thread(discordThreadId: string): BoundThread | null {
      const row = db.prepare('SELECT * FROM bot_threads WHERE discord_thread_id=?').get(discordThreadId);
      return row ? toThread(row) : null;
    },
    setChoice(discordThreadId: string, choice: string[] | null) {
      db.prepare('UPDATE bot_threads SET choice=? WHERE discord_thread_id=?').run(choice ? JSON.stringify(choice) : null, discordThreadId);
    },

    /** The gateway session, kept only for the token that opened it. */
    session(token: string) {
      const hash = tokenHash(token);
      return {
        load(): Session | null {
          const row = db.prepare('SELECT token_hash, body FROM bot_session WHERE id=1').get() as { token_hash: string; body: string } | undefined;
          if (!row || row.token_hash !== hash) return null;
          const parsed = sessionSchema.safeParse(JSON.parse(row.body));
          return parsed.success ? parsed.data : null;
        },
        save(session: Session | null) {
          if (!session) { db.prepare('DELETE FROM bot_session WHERE id=1').run(); return; }
          db.prepare('INSERT INTO bot_session(id,token_hash,body) VALUES(1,?,?) ON CONFLICT(id) DO UPDATE SET token_hash=excluded.token_hash, body=excluded.body')
            .run(hash, JSON.stringify(session));
        },
        saveSeq(seq: number) {
          db.prepare(`UPDATE bot_session SET body=json_set(body,'$.seq',?) WHERE id=1 AND token_hash=?`).run(seq, hash);
        },
      };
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
