/**
 * The images a Discord request carried, kept by the plugin itself. Discord's attachment links are
 * signed and expire in about a day, so each image is downloaded once, while its message is handled,
 * and every later read (a reply, a replay, the Learning page, a run) uses the stored copy and makes
 * no request to Discord.
 *
 * The copies live in the plugin's own database (`bb.storage.database()`): one row per attachment,
 * the bytes beside it. BB's plugin guide keeps plugin state in `bb.storage`, not in its data
 * directory, and BB's project attachments, the form a run takes an image in, have no remove
 * operation, so only this store can be held to a bound. A run's images are uploaded to its project
 * when it starts (`forRun`).
 *
 * One row per attachment, in the order Discord listed them:
 *
 *   admitted ──▶ pending ──▶ stored ──▶ removed       retention, when the store is over its bound
 *           │           └──▶ skipped                  too large, not an image type, download failed
 *           │           └──▶ skipped (unread)         its message settled first: a pause, a removal, a failure
 *           └──▶ skipped                              not an image type, more than ten, a link off Discord's hosts
 *
 * The signed link is a secret held only while its row is pending: the schema refuses a link on any
 * other state, and a trigger settles every pending image in the statement that settles its message.
 * A copy's bytes and its `stored` state are written in one transaction, so a copy is whole or absent.
 *
 * The sender's file name is display text. It is sealed when stored and never becomes a key, a path
 * or an option: a copy's name is generated from the message id and its position.
 */
import { createHash } from 'node:crypto';
import { z } from 'zod';
import type { Db } from '../db.ts';
import type { Sealer } from '../egress.ts';

/** Appended to the plugin's one migration list (`src/db.ts`), after the bot's tables the trigger reads. */
export const IMAGE_MIGRATIONS: string[] = [
  `CREATE TABLE intake_images (message_id TEXT NOT NULL, position INTEGER NOT NULL, name TEXT NOT NULL,
    state TEXT NOT NULL CHECK(state IN ('pending','stored','skipped','removed')), reason TEXT, source TEXT, declared_bytes INTEGER,
    file TEXT UNIQUE, type TEXT, bytes INTEGER, sha256 TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
    PRIMARY KEY (message_id, position),
    CHECK(source IS NULL OR state='pending'),
    CHECK(state NOT IN ('stored','removed') OR (file IS NOT NULL AND type IS NOT NULL AND bytes IS NOT NULL AND sha256 IS NOT NULL)))`,
  `CREATE TABLE intake_image_data (file TEXT PRIMARY KEY, data BLOB NOT NULL)`,
  // Whatever settles a message (its commit, a failure, giving up, an unreadable row), its images settle with it.
  `CREATE TRIGGER intake_images_unread AFTER UPDATE OF state ON bot_messages WHEN NEW.state NOT IN ('queued','handling')
    BEGIN UPDATE intake_images SET state='skipped', reason='unread', source=NULL, updated_at=NEW.updated_at WHERE message_id=NEW.id AND state='pending'; END`,
];

/** The four image types intake keeps, each known by its first bytes. */
export const IMAGE_TYPES = {
  png: { mime: 'image/png', ext: 'png' },
  jpeg: { mime: 'image/jpeg', ext: 'jpg' },
  webp: { mime: 'image/webp', ext: 'webp' },
  gif: { mime: 'image/gif', ext: 'gif' },
} as const;
export type ImageKind = keyof typeof IMAGE_TYPES;
export type ImageMime = typeof IMAGE_TYPES[ImageKind]['mime'];
export const IMAGE_MIMES = ['image/png', 'image/jpeg', 'image/webp', 'image/gif'] as const satisfies readonly ImageMime[];

/** Images read from one message. An eleventh and later are skipped and named. */
export const MAX_IMAGES = 10;
/**
 * The default for the largest image kept, in MiB: Discord's default upload limit per file
 * (20 MiB, `developers/reference.mdx`, Uploading Files), which is under the 35 MB a BB project
 * attachment, a run's image input, may be (BB plugin guide, `projects.attachments.upload`).
 */
export const DEFAULT_IMAGE_MAX_MIB = 20;
/** The most a setting may raise it to: under BB's 35 MB attachment cap. */
export const IMAGE_MAX_MIB_CEILING = 33;
/**
 * Every stored copy together stays under this. When a new copy passes it, the oldest copies whose
 * message the ledger does not record go first, then the oldest recorded ones. A removed copy keeps
 * its row, marked `removed`.
 */
export const STORE_BUDGET_BYTES = 512 * 1024 * 1024;

export type SkipReason = 'too-many' | 'not-image' | 'too-large' | 'failed' | 'unread';
export type ImageState = 'pending' | 'stored' | 'skipped' | 'removed';

/** One attachment as the bot recorded it when its message was admitted. */
export interface NewImage {
  position: number;
  name: string;
  state: 'pending' | 'skipped';
  reason: SkipReason | null;
  /** The signed Discord link, only while pending. */
  source: string | null;
  /** The size the sender's client declared. Only the bytes received are trusted. */
  declaredBytes: number | null;
}

export interface MessageImage {
  messageId: string;
  position: number;
  /** The sender's file name: sealed display text, never a key, a path or an option. */
  name: string;
  state: ImageState;
  reason: SkipReason | 'retention' | null;
  /** Set once stored, and kept after a removal: the generated name, the type of its bytes, their length and SHA-256. */
  file: string | null;
  type: ImageMime | null;
  bytes: number | null;
  sha256: string | null;
  createdAt: number;
}

/** A routed message's stored copy, as a run takes it. */
export interface RunImage { position: number; file: string; type: ImageMime; sha256: string; data: Uint8Array }

/** The type of these bytes, from their signature, or null. Nothing is decoded. */
export function sniff(b: Uint8Array): ImageKind | null {
  const ascii = (from: number, to: number) => (b.length >= to ? String.fromCharCode(...b.subarray(from, to)) : '');
  if (b.length >= 8 && [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a].every((x, i) => b[i] === x)) return 'png';
  if (b.length >= 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return 'jpeg';
  if (ascii(0, 6) === 'GIF87a' || ascii(0, 6) === 'GIF89a') return 'gif';
  if (ascii(0, 4) === 'RIFF' && ascii(8, 12) === 'WEBP') return 'webp';
  return null;
}

/** A stored copy's name: the message id, the position from one, and the extension of its bytes. */
export const GENERATED_NAME = /^\d{1,20}-\d{1,3}\.(?:png|jpg|webp|gif)$/;
const generatedName = (messageId: string, position: number, kind: ImageKind) => `${messageId}-${position + 1}.${IMAGE_TYPES[kind].ext}`;

/** Images the message carried that intake kept, now or before a removal. A classifier counts these, live and on replay alike. */
export const keptCount = (images: readonly MessageImage[]) => images.filter(i => i.state === 'stored' || i.state === 'removed').length;

/** A control character becomes a space and a direction or invisible one goes: a name is one short line. */
const cleanName = (name: string) => name.replace(/[\u0000-\u001f\u007f-\u009f]/g, ' ').replace(/[\u200b-\u200f\u202a-\u202e\u2060-\u2069\ufeff]/g, '').replace(/\s+/g, ' ').trim().slice(0, 200);

const row = z.object({
  message_id: z.string(), position: z.number(), name: z.string(), state: z.enum(['pending', 'stored', 'skipped', 'removed']),
  reason: z.enum(['too-many', 'not-image', 'too-large', 'failed', 'unread', 'retention']).nullable(),
  file: z.string().nullable(), type: z.enum(['image/png', 'image/jpeg', 'image/webp', 'image/gif']).nullable(),
  bytes: z.number().nullable(), sha256: z.string().nullable(), created_at: z.number(),
});
const toImage = (raw: unknown): MessageImage => {
  const r = row.parse(raw);
  return { messageId: r.message_id, position: r.position, name: r.name, state: r.state, reason: r.reason, file: r.file, type: r.type, bytes: r.bytes, sha256: r.sha256, createdAt: r.created_at };
};

/** A Discord message id, alone or as the ledger writes it (`discord:<id>`). Seeded and CLI records carry no images. */
const DISCORD_ID = /^(?:discord:)?(\d{1,20})$/;

export function createImageStore(db: Db, seal: Sealer, options: { budget?: number } = {}) {
  const budget = options.budget ?? STORE_BUDGET_BYTES;

  /**
   * The one read of a past message's images, in the order they were attached. A reply, a replay,
   * the Learning page and a run each read through here, so none of them can reach Discord.
   */
  function of(id: string): MessageImage[] {
    const m = DISCORD_ID.exec(id);
    if (!m) return [];
    return db.prepare('SELECT * FROM intake_images WHERE message_id=? ORDER BY position').all(m[1]).map(toImage);
  }

  /** A stored copy's bytes, by its generated name. Null once removed. */
  function read(file: string): { type: ImageMime; data: Uint8Array } | null {
    if (!GENERATED_NAME.test(file)) return null;
    const r = db.prepare("SELECT i.type, d.data FROM intake_image_data d JOIN intake_images i ON i.file=d.file WHERE d.file=? AND i.state='stored'").get(file) as { type: ImageMime; data: Uint8Array } | undefined;
    return r ? { type: r.type, data: r.data } : null;
  }

  return {
    of,
    read,

    /** Run in the transaction that admits the message, so a duplicate delivery records nothing twice. */
    record(messageId: string, files: readonly NewImage[], now = Date.now()) {
      const insert = db.prepare(`INSERT INTO intake_images(message_id,position,name,state,reason,source,declared_bytes,created_at,updated_at)
        VALUES(?,?,?,?,?,?,?,?,?) ON CONFLICT(message_id, position) DO NOTHING`);
      for (const f of files) {
        insert.run(messageId, f.position, seal.text(cleanName(f.name)), f.state, f.reason, f.state === 'pending' ? f.source : null, f.declaredBytes, now, now);
      }
    },

    /** The images of a message still to download, with their links. Only the pass handling the message asks. */
    pending(messageId: string): { position: number; source: string; declaredBytes: number | null }[] {
      return db.prepare("SELECT position, source, declared_bytes AS declaredBytes FROM intake_images WHERE message_id=? AND state='pending' AND source IS NOT NULL ORDER BY position")
        .all(messageId) as { position: number; source: string; declaredBytes: number | null }[];
    },

    /** The bytes and the `stored` state together, and the link is dropped. The caller holds the message. */
    keep(messageId: string, position: number, data: Uint8Array, kind: ImageKind, now = Date.now()): boolean {
      const file = generatedName(messageId, position, kind);
      const sha256 = createHash('sha256').update(data).digest('hex');
      return db.transaction(() => {
        const changed = db.prepare(`UPDATE intake_images SET state='stored', reason=NULL, source=NULL, file=?, type=?, bytes=?, sha256=?, updated_at=?
          WHERE message_id=? AND position=? AND state='pending'`).run(file, IMAGE_TYPES[kind].mime, data.byteLength, sha256, now, messageId, position).changes === 1;
        if (changed) db.prepare('INSERT INTO intake_image_data(file,data) VALUES(?,?) ON CONFLICT(file) DO UPDATE SET data=excluded.data').run(file, data);
        return changed;
      })();
    },

    /** Not kept, and the link is dropped. The caller holds the message. */
    skip(messageId: string, position: number, reason: Exclude<SkipReason, 'unread' | 'too-many'>, now = Date.now()): boolean {
      return db.prepare("UPDATE intake_images SET state='skipped', reason=?, source=NULL, updated_at=? WHERE message_id=? AND position=? AND state='pending'")
        .run(reason, now, messageId, position).changes === 1;
    },

    /**
     * For a routed message, its stored copies in the order they were attached: the bytes, their type
     * and their generated name. Slice 2 uploads each with `bb.sdk.projects.attachments.upload` to the
     * run's project and passes the returned path as a `localImage` input. A removed copy is left out.
     */
    forRun(messageId: string): RunImage[] {
      return of(messageId).flatMap(i => {
        const copy = i.state === 'stored' && i.file ? read(i.file) : null;
        return copy && i.file && i.sha256 ? [{ position: i.position, file: i.file, type: copy.type, sha256: i.sha256, data: copy.data }] : [];
      });
    },

    /**
     * Keeps every stored copy together under the bound. Copies of a message still waiting or being
     * handled are never removed. Returns how many were removed.
     */
    prune(now = Date.now()): number {
      const removed = db.transaction(() => {
        let total = (db.prepare("SELECT COALESCE(SUM(bytes),0) AS n FROM intake_images WHERE state='stored'").get() as { n: number }).n;
        if (total <= budget) return 0;
        const candidates = db.prepare(`SELECT i.message_id AS messageId, i.position, i.file, i.bytes,
            EXISTS (SELECT 1 FROM intake_messages m WHERE m.id='discord:' || i.message_id) AS kept
          FROM intake_images i
          WHERE i.state='stored' AND NOT EXISTS (SELECT 1 FROM bot_messages b WHERE b.id=i.message_id AND b.state IN ('queued','handling'))
          ORDER BY kept, i.created_at, i.message_id, i.position`).all() as { messageId: string; position: number; file: string; bytes: number }[];
        let count = 0;
        for (const c of candidates) {
          if (total <= budget) break;
          db.prepare('DELETE FROM intake_image_data WHERE file=?').run(c.file);
          db.prepare("UPDATE intake_images SET state='removed', reason='retention', updated_at=? WHERE message_id=? AND position=?").run(now, c.messageId, c.position);
          total -= c.bytes;
          count++;
        }
        return count;
      })();
      // A plugin database BB creates uses incremental auto-vacuum (SDK guide, Storage): this hands the
      // freed pages back to the disk. In an older file it does nothing, and the next copies reuse them.
      if (removed) db.exec('PRAGMA incremental_vacuum');
      return removed;
    },

    usage() {
      const r = db.prepare("SELECT count(*) AS stored, COALESCE(SUM(bytes),0) AS bytes FROM intake_images WHERE state='stored'").get() as { stored: number; bytes: number };
      return { ...r, budget };
    },
  };
}
export type ImageStore = ReturnType<typeof createImageStore>;
