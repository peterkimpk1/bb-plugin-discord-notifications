import type { Db } from '../db.ts';
import { z } from 'zod';
import type { JevAnswers, JevCache } from './jev.ts';
import type { Parsed } from './parse.ts';
import type { Outcome, Rule } from './route.ts';

/**
 * One row per run a message started or is starting, reserved immediately before the spawn and dated
 * by the reservation, not by the message. A reservation whose spawn never reported back counts
 * against the caps: an uncertain start is a start. Appended after every earlier list (see db.ts).
 */
export const START_MIGRATIONS = [
  `CREATE TABLE intake_starts (message_id TEXT PRIMARY KEY, channel TEXT NOT NULL, author TEXT, reserved_at INTEGER NOT NULL,
    state TEXT NOT NULL CHECK(state IN ('reserved','spawned','released')), thread_id TEXT)`,
  `CREATE INDEX intake_starts_day ON intake_starts(channel, reserved_at)`,
];

export const LEDGER_MIGRATIONS = [
  `CREATE TABLE intake_messages (
    id TEXT PRIMARY KEY, source TEXT NOT NULL, channel TEXT NOT NULL, author TEXT, text TEXT NOT NULL,
    created_at INTEGER NOT NULL, parse TEXT NOT NULL, jev TEXT, outcome TEXT NOT NULL, version INTEGER NOT NULL,
    label_work TEXT, label_source TEXT, ran_provider TEXT, ran_model TEXT, ran_effort TEXT, thread_id TEXT,
    title TEXT, spawned INTEGER NOT NULL DEFAULT 0)`,
  `CREATE INDEX intake_messages_day ON intake_messages(channel, created_at)`,
  `CREATE TABLE intake_signals (
    id INTEGER PRIMARY KEY AUTOINCREMENT, message_id TEXT NOT NULL REFERENCES intake_messages(id) ON DELETE CASCADE,
    kind TEXT NOT NULL CHECK(kind IN ('override','reroute','escalation','choice')),
    from_work TEXT, to_work TEXT, from_seat TEXT, to_seat TEXT, at INTEGER NOT NULL, by TEXT, note TEXT,
    CHECK(to_work IS NOT NULL OR to_seat IS NOT NULL))`,
  `CREATE INDEX intake_signals_message ON intake_signals(message_id, at)`,
  `CREATE TABLE intake_versions (
    id INTEGER PRIMARY KEY, parent INTEGER, created_at INTEGER NOT NULL,
    kind TEXT NOT NULL CHECK(kind IN ('base','rules','examples','revert')),
    status TEXT NOT NULL CHECK(status IN ('active','retired','proposed','rejected')),
    summary TEXT NOT NULL, content TEXT NOT NULL, replay TEXT);
   INSERT INTO intake_versions(id,parent,created_at,kind,status,summary,content) VALUES(0,NULL,0,'base','active','Base criteria from the routing skill','{"examples":{},"rules":[]}')`,
  `CREATE TABLE jev_cache (key TEXT PRIMARY KEY, answers TEXT NOT NULL, at INTEGER NOT NULL)`,
  `CREATE TABLE seed_cursor (
    thread_id TEXT PRIMARY KEY, last_seq INTEGER NOT NULL, kind TEXT NOT NULL, first_seq INTEGER, first_text TEXT,
    provider TEXT, model TEXT, effort TEXT, title TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL)`,
  `CREATE TABLE intake_kv (key TEXT PRIMARY KEY, value TEXT NOT NULL)`,
];

export const SIGNAL_KINDS = ['override', 'reroute', 'escalation', 'choice'] as const;
export type SignalKind = typeof SIGNAL_KINDS[number];
export type LabelSource = 'test-set' | 'hand' | 'signal';

export interface Learned { examples: Record<string, { id: string; text: string }[]>; rules: Rule[] }
export const EMPTY_LEARNED: Learned = { examples: {}, rules: [] };
const learnedSchema = z.object({
  examples: z.record(z.string(), z.array(z.object({ id: z.string(), text: z.string() }))),
  rules: z.array(z.object({ phrase: z.string(), work: z.string(), support: z.number(), precision: z.number() })),
});

export interface Score { total: number; correct: number; wrong: number; asked: number; byWork: Record<string, { total: number; correct: number }> }
/** Discord messages and seeded thread briefs read differently, so they are scored apart. Only Discord gates an automatic change. */
export interface ReplayScore { discord: Score; seed: Score }
export interface Replay { before: ReplayScore; after: ReplayScore; gate: 'discord' | 'seed-only'; reason: string }
export type VersionStatus = 'active' | 'retired' | 'proposed' | 'rejected';
export interface Version {
  id: number; parent: number | null; createdAt: number; kind: 'base' | 'rules' | 'examples' | 'revert';
  status: VersionStatus; summary: string; content: Learned; replay: Replay | null;
}

export interface MessageRecord {
  id: string; source: 'discord' | 'seed' | 'cli'; channel: string; author: string | null; text: string; createdAt: number;
  parsed: Parsed; jev: JevAnswers | null; outcome: Outcome; version: number;
  labelWork?: string | null; labelSource?: LabelSource | null;
  ran?: { provider: string; model: string; effort: string } | null; threadId?: string | null; title?: string | null;
}
export interface LabelledMessage {
  id: string; source: MessageRecord['source']; text: string; channel: string; createdAt: number; jev: JevAnswers | null; outcome: Outcome;
  label: string; labelSource: LabelSource; parsed: Parsed;
  /** Jev's top work before any correction, for picking examples. */
  predicted: string | null;
}

const messageRow = z.object({
  id: z.string(), source: z.string(), channel: z.string(), author: z.string().nullable(), text: z.string(), created_at: z.number(),
  parse: z.string(), jev: z.string().nullable(), outcome: z.string(), version: z.number(), label_work: z.string().nullable(),
  label_source: z.string().nullable(), ran_provider: z.string().nullable(), ran_model: z.string().nullable(), ran_effort: z.string().nullable(),
  thread_id: z.string().nullable(), title: z.string().nullable(), spawned: z.number(),
});
const versionRow = z.object({
  id: z.number(), parent: z.number().nullable(), created_at: z.number(), kind: z.enum(['base', 'rules', 'examples', 'revert']),
  status: z.enum(['active', 'retired', 'proposed', 'rejected']), summary: z.string(), content: z.string(), replay: z.string().nullable(),
});

function startOfLocalDay(now: number) { const d = new Date(now); d.setHours(0, 0, 0, 0); return d.getTime(); }

export function createLedger(db: Db) {
  const toVersion = (raw: unknown): Version => {
    const r = versionRow.parse(raw);
    return {
      id: r.id, parent: r.parent, createdAt: r.created_at, kind: r.kind, status: r.status, summary: r.summary,
      content: learnedSchema.parse(JSON.parse(r.content)), replay: r.replay ? JSON.parse(r.replay) : null,
    };
  };
  const ledger = {
    db,
    record(m: MessageRecord) {
      db.prepare(`INSERT INTO intake_messages(id,source,channel,author,text,created_at,parse,jev,outcome,version,label_work,label_source,ran_provider,ran_model,ran_effort,thread_id,title)
        VALUES(@id,@source,@channel,@author,@text,@createdAt,@parse,@jev,@outcome,@version,@labelWork,@labelSource,@ranProvider,@ranModel,@ranEffort,@threadId,@title)
        ON CONFLICT(id) DO UPDATE SET parse=excluded.parse, jev=excluded.jev, outcome=excluded.outcome, version=excluded.version,
          label_work=COALESCE(excluded.label_work, intake_messages.label_work), label_source=COALESCE(excluded.label_source, intake_messages.label_source),
          ran_provider=excluded.ran_provider, ran_model=excluded.ran_model, ran_effort=excluded.ran_effort, title=excluded.title, text=excluded.text`)
        .run({
          id: m.id, source: m.source, channel: m.channel, author: m.author, text: m.text, createdAt: m.createdAt,
          parse: JSON.stringify(m.parsed), jev: m.jev ? JSON.stringify(m.jev) : null, outcome: JSON.stringify(m.outcome), version: m.version,
          labelWork: m.labelWork ?? null, labelSource: m.labelSource ?? null,
          ranProvider: m.ran?.provider ?? null, ranModel: m.ran?.model ?? null, ranEffort: m.ran?.effort ?? null,
          threadId: m.threadId ?? null, title: m.title ?? null,
        });
    },
    setLabel(id: string, work: string, source: LabelSource) {
      return db.prepare('UPDATE intake_messages SET label_work=?, label_source=? WHERE id=?').run(work, source, id).changes > 0;
    },
    /**
     * A later signal: a person's override, a re-route, a pick from a choice, or an escalation to a stronger seat.
     * Only a signal that names a work type teaches the classifier. An escalation moves the seat, which the
     * registry owns, so it is recorded but never becomes a label.
     */
    signal(messageId: string, s: { kind: SignalKind; toWork?: string | null; fromWork?: string | null; toSeat?: string | null; fromSeat?: string | null; by?: string | null; note?: string | null; at?: number }) {
      if (s.kind !== 'escalation' && !s.toWork && !s.toSeat) throw new Error('A signal names the work type or the seat it moved to');
      db.prepare('INSERT INTO intake_signals(message_id,kind,from_work,to_work,from_seat,to_seat,at,by,note) VALUES(?,?,?,?,?,?,?,?,?)')
        .run(messageId, s.kind, s.fromWork ?? null, s.kind === 'escalation' ? null : (s.toWork ?? null), s.fromSeat ?? null, s.toSeat ?? null, s.at ?? Date.now(), s.by ?? null, s.note ?? null);
    },
    signals(limit = 50) {
      return z.array(z.object({ id: z.number(), message_id: z.string(), kind: z.enum(SIGNAL_KINDS), from_work: z.string().nullable(), to_work: z.string().nullable(), from_seat: z.string().nullable(), to_seat: z.string().nullable(), at: z.number(), by: z.string().nullable(), note: z.string().nullable(), text: z.string() }))
        .parse(db.prepare('SELECT s.*, m.text FROM intake_signals s JOIN intake_messages m ON m.id=s.message_id ORDER BY s.at DESC, s.id DESC LIMIT ?').all(limit));
    },
    get(id: string) {
      const row = db.prepare('SELECT * FROM intake_messages WHERE id=?').get(id);
      if (!row) return null;
      const r = messageRow.parse(row);
      return { ...r, parsed: JSON.parse(r.parse) as Parsed, jevAnswers: r.jev ? JSON.parse(r.jev) as JevAnswers : null, outcomeValue: JSON.parse(r.outcome) as Outcome };
    },
    /**
     * Messages with a known work type. A signal wins over a seeded label because it is what a person said later.
     * Messages routed by an explicit specifier are left out: nothing was classified.
     */
    labelled(): LabelledMessage[] {
      const rows = db.prepare(`SELECT m.*, (SELECT to_work FROM intake_signals s WHERE s.message_id=m.id AND s.kind<>'escalation' AND s.to_work IS NOT NULL
          ORDER BY at DESC, id DESC LIMIT 1) AS signal_work
        FROM intake_messages m ORDER BY m.created_at, m.id`).all() as (z.infer<typeof messageRow> & { signal_work: string | null })[];
      const out: LabelledMessage[] = [];
      for (const raw of rows) {
        const r = messageRow.parse(raw);
        const label = raw.signal_work ?? r.label_work;
        if (!label) continue;
        const parsed = JSON.parse(r.parse) as Parsed;
        if (parsed.spec.work || parsed.spec.seat || parsed.spec.model) continue;
        const jev = r.jev ? JSON.parse(r.jev) as JevAnswers : null;
        out.push({
          id: r.id, source: r.source as MessageRecord['source'], text: r.text, channel: r.channel, createdAt: r.created_at, jev, outcome: JSON.parse(r.outcome) as Outcome,
          label, labelSource: raw.signal_work ? 'signal' : (r.label_source as LabelSource ?? 'hand'), parsed,
          predicted: jev?.work?.choice ?? null,
        });
      }
      return out;
    },
    all(limit = 5000) {
      return (db.prepare('SELECT * FROM intake_messages ORDER BY created_at DESC LIMIT ?').all(limit)).map(r => messageRow.parse(r));
    },
    /** Runs reserved today, by reservation time. Released reservations (a spawn that definitely failed) do not count. */
    usageToday(channel: string, author: string | null, now = Date.now()) {
      const since = startOfLocalDay(now);
      const until = new Date(since);
      until.setDate(until.getDate() + 1);
      const count = (sql: string, ...args: unknown[]) => (db.prepare(sql).get(...args) as { n: number }).n;
      const day = "state<>'released' AND reserved_at>=? AND reserved_at<?";
      return {
        channelToday: count(`SELECT count(*) AS n FROM intake_starts WHERE channel=? AND ${day}`, channel, since, until.getTime()),
        userToday: author === null ? 0 : count(`SELECT count(*) AS n FROM intake_starts WHERE channel=? AND author=? AND ${day}`, channel, author, since, until.getTime()),
      };
    },
    /**
     * Reserves one run against today's caps, atomically, right before a spawn. Returns why not when a
     * cap is used up; a second reservation for the same message is refused.
     */
    reserve(r: { messageId: string; channel: string; author: string; perUserCap: number; channelCap: number; now?: number }): string | null {
      const now = r.now ?? Date.now();
      let refused: string | null = null;
      db.transaction(() => {
        const usage = ledger.usageToday(r.channel, r.author, now);
        if (usage.userToday >= r.perUserCap) { refused = `today's ${r.perUserCap} runs for you here are used`; return; }
        if (usage.channelToday >= r.channelCap) { refused = `today's ${r.channelCap} runs for this channel are used`; return; }
        const added = db.prepare("INSERT INTO intake_starts(message_id,channel,author,reserved_at,state) VALUES(?,?,?,?,'reserved') ON CONFLICT(message_id) DO NOTHING")
          .run(r.messageId, r.channel, r.author, now).changes === 1;
        if (!added) refused = 'this message already started a run';
      })();
      return refused;
    },
    /** The spawn definitely failed: the reservation stops counting. */
    release(messageId: string) {
      db.prepare("UPDATE intake_starts SET state='released' WHERE message_id=? AND state='reserved'").run(messageId);
    },
    markSpawned(id: string, threadId: string) {
      db.transaction(() => {
        db.prepare('UPDATE intake_messages SET spawned=1, thread_id=? WHERE id=?').run(threadId, id);
        db.prepare("UPDATE intake_starts SET state='spawned', thread_id=? WHERE message_id=?").run(threadId, id);
      })();
    },
    counts() {
      return z.object({ messages: z.number(), labelled: z.number(), signals: z.number() }).parse(db.prepare(`SELECT
        (SELECT count(*) FROM intake_messages) AS messages,
        (SELECT count(*) FROM intake_messages WHERE label_work IS NOT NULL OR id IN (SELECT message_id FROM intake_signals WHERE to_work IS NOT NULL AND kind<>'escalation')) AS labelled,
        (SELECT count(*) FROM intake_signals) AS signals`).get());
    },

    activeVersion(): Version {
      return toVersion(db.prepare("SELECT * FROM intake_versions WHERE status='active' ORDER BY id DESC LIMIT 1").get());
    },
    versions(): Version[] {
      return db.prepare('SELECT * FROM intake_versions ORDER BY id DESC').all().map(toVersion);
    },
    version(id: number): Version | null {
      const row = db.prepare('SELECT * FROM intake_versions WHERE id=?').get(id);
      return row ? toVersion(row) : null;
    },
    /** Add a version. An active one retires the previous active version in the same transaction. */
    addVersion(v: { kind: Version['kind']; status: 'active' | 'proposed' | 'rejected'; summary: string; content: Learned; replay: Replay | null; now?: number }): Version {
      let id = 0;
      db.transaction(() => {
        const parent = ledger.activeVersion().id;
        if (v.status === 'active') db.prepare("UPDATE intake_versions SET status='retired' WHERE status='active'").run();
        id = Number(db.prepare('INSERT INTO intake_versions(parent,created_at,kind,status,summary,content,replay) VALUES(?,?,?,?,?,?,?)')
          .run(parent, v.now ?? Date.now(), v.kind, v.status, v.summary, JSON.stringify(learnedSchema.parse(v.content)), v.replay ? JSON.stringify(v.replay) : null).lastInsertRowid);
      })();
      return ledger.version(id)!;
    },
    /** The owner applies a proposal that passed its replay. */
    apply(id: number): Version {
      const target = ledger.version(id);
      if (!target) throw Object.assign(new Error(`Version ${id} does not exist`), { code: 'not_found' });
      if (target.status !== 'proposed') throw Object.assign(new Error(`Version ${id} is ${target.status}; only a proposal can be applied`), { code: 'invalid' });
      if (target.parent !== ledger.activeVersion().id) throw Object.assign(new Error(`Version ${id} was proposed against version ${target.parent}, which is no longer active. Run learning again.`), { code: 'conflict' });
      db.transaction(() => {
        db.prepare("UPDATE intake_versions SET status='retired' WHERE status='active'").run();
        db.prepare("UPDATE intake_versions SET status='active' WHERE id=?").run(id);
      })();
      return ledger.version(id)!;
    },
    /** Reverting is itself a version, so it can be reverted too. */
    revertTo(targetId: number, now = Date.now()): Version {
      const target = ledger.version(targetId);
      if (!target) throw Object.assign(new Error(`Version ${targetId} does not exist`), { code: 'not_found' });
      if (target.status !== 'retired') throw Object.assign(new Error(`Version ${targetId} is ${target.status}; only a version that was once active can come back`), { code: 'invalid' });
      return ledger.addVersion({ kind: 'revert', status: 'active', summary: `Back to version ${targetId}`, content: target.content, replay: null, now });
    },
    /** Proposals made against an older active version can no longer be applied. */
    staleProposals(): number[] {
      const active = ledger.activeVersion().id;
      return (db.prepare("SELECT id FROM intake_versions WHERE status='proposed' AND parent<>?").all(active) as { id: number }[]).map(r => r.id);
    },

    cache(): JevCache {
      return {
        get(key) {
          const row = db.prepare('SELECT answers FROM jev_cache WHERE key=?').get(key) as { answers: string } | undefined;
          return row ? JSON.parse(row.answers) as JevAnswers : undefined;
        },
        set(key, value) {
          db.prepare('INSERT OR REPLACE INTO jev_cache(key,answers,at) VALUES(?,?,?)').run(key, JSON.stringify(value), Date.now());
        },
      };
    },
  };
  return ledger;
}
export type Ledger = ReturnType<typeof createLedger>;
