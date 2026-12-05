/**
 * The images a Discord request carried, kept by the plugin itself. Discord's attachment links are
 * signed and expire in about a day, so each image is downloaded once, soon after its message
 * arrives, and every later read (a reply, a replay, the Learning page, a run) uses the stored copy
 * and makes no request to Discord.
 *
 * The copies live in the plugin's own database (`bb.storage.database()`): one row per attachment,
 * the bytes beside it. BB's plugin guide keeps plugin state in `bb.storage`, not in its data
 * directory, and BB's project attachments, the form a run takes an image in, have no remove
 * operation, so only this store can be held to a bound. A run's images are uploaded to its project
 * when it starts (`forRun`).
 *
 * One row per attachment, in the order Discord listed them:
 *
 *   admitted ──▶ pending ──▶ stored ──▶ removed       to stay under the bound, oldest first
 *           │           └──▶ skipped                  too large, not an image, failed, lost in a restart, no room
 *           │           └──▶ skipped (unread)         its message settled first: a pause, a removal, a failure
 *           └──▶ skipped                              more than ten, a name with path characters, a link off
 *                                                     Discord's hosts, too many images already waiting
 *
 * The signed link is never written here: there is no column for it. The bot holds it in memory
 * until the download (`src/bot/intake.ts`). A copy's bytes and its `stored` state are written in one
 * transaction, which first makes room for them, so a copy is whole or absent and the bound holds
 * after every write. A message's rows go once nothing can read them again: it is settled and the
 * learning ledger does not record it.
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
    state TEXT NOT NULL CHECK(state IN ('pending','stored','skipped','removed')), reason TEXT,
    file TEXT UNIQUE, type TEXT, bytes INTEGER, width INTEGER, height INTEGER, sha256 TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
    PRIMARY KEY (message_id, position),
    CHECK(state NOT IN ('stored','removed') OR (file IS NOT NULL AND type IS NOT NULL AND bytes IS NOT NULL AND width IS NOT NULL AND height IS NOT NULL AND sha256 IS NOT NULL)))`,
  `CREATE TABLE intake_image_data (file TEXT PRIMARY KEY, data BLOB NOT NULL)`,
  // Whatever settles a message (its commit, a failure, giving up, an unreadable row), its images settle with it.
  `CREATE TRIGGER intake_images_unread AFTER UPDATE OF state ON bot_messages WHEN NEW.state NOT IN ('queued','handling')
    BEGIN UPDATE intake_images SET state='skipped', reason='unread', updated_at=NEW.updated_at WHERE message_id=NEW.id AND state='pending'; END`,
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

/** Attachments read from one message. An eleventh and later are skipped and named. */
export const MAX_IMAGES = 10;
/**
 * Images waiting to be downloaded, across every message. A message admitted past it has the rest
 * skipped and named, so a burst cannot queue unbounded downloads (or links held in memory).
 */
export const MAX_WAITING_IMAGES = 30;
/**
 * The most pixels an image kept may have, read from its header. A small file can declare a huge
 * picture; anything that shows or sends it later decodes every pixel. 40 megapixels holds an 8K
 * screenshot (33 MP) and is 160 MB once decoded.
 */
export const MAX_PIXELS = 40_000_000;
/**
 * The default for the largest image kept, in MiB: Discord's default upload limit per file
 * (20 MiB, `developers/reference.mdx`, Uploading Files), which is under the 35 MB a BB project
 * attachment, a run's image input, may be (BB plugin guide, `projects.attachments.upload`).
 */
export const DEFAULT_IMAGE_MAX_MIB = 20;
/** The most a setting may raise it to: under BB's 35 MB attachment cap. */
export const IMAGE_MAX_MIB_CEILING = 33;
/**
 * Every stored copy together stays under this, after every write. To make room, the oldest copies
 * of settled messages go first; a message still waiting or being handled keeps its own.
 */
export const STORE_BUDGET_BYTES = 512 * 1024 * 1024;

export type SkipReason =
  | 'too-many' | 'bad-name' | 'busy'
  | 'not-image' | 'too-large' | 'oversize' | 'failed' | 'lost' | 'no-room'
  | 'unread';
const SKIP_REASONS = ['too-many', 'bad-name', 'busy', 'not-image', 'too-large', 'oversize', 'failed', 'lost', 'no-room', 'unread'] as const satisfies readonly SkipReason[];
export type ImageState = 'pending' | 'stored' | 'skipped' | 'removed';

/** One attachment as the bot recorded it when its message was admitted. Its link is not part of it. */
export interface NewImage {
  position: number;
  name: string;
  state: 'pending' | 'skipped';
  reason: SkipReason | null;
}

export interface MessageImage {
  messageId: string;
  position: number;
  /** The sender's file name: sealed display text, never a key, a path or an option. */
  name: string;
  state: ImageState;
  reason: SkipReason | 'retention' | null;
  /** Set once stored, and kept after a removal: the generated name, the type of its bytes, their length, size in pixels and SHA-256. */
  file: string | null;
  type: ImageMime | null;
  bytes: number | null;
  width: number | null;
  height: number | null;
  sha256: string | null;
  createdAt: number;
}

/** A routed message's stored copy, as a run takes it. */
export interface RunImage { position: number; file: string; type: ImageMime; width: number; height: number; sha256: string; data: Uint8Array }

/** What an image's header says: its type and its size in pixels. */
export interface ImageInfo { kind: ImageKind; width: number; height: number }

/** The type of these bytes, from their signature, or null. Nothing is decoded. */
export function sniff(b: Uint8Array): ImageKind | null {
  const ascii = (from: number, to: number) => (b.length >= to ? String.fromCharCode(...b.subarray(from, to)) : '');
  if (b.length >= 8 && [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a].every((x, i) => b[i] === x)) return 'png';
  if (b.length >= 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return 'jpeg';
  if (ascii(0, 6) === 'GIF87a' || ascii(0, 6) === 'GIF89a') return 'gif';
  if (ascii(0, 4) === 'RIFF' && ascii(8, 12) === 'WEBP') return 'webp';
  return null;
}
/** Bytes `sniff` needs to decide. A download that has this many and no signature is cut. */
export const SNIFF_BYTES = 12;

/**
 * The type and the pixel size a decoder allocates for it, read from headers alone; no pixel data is
 * read. PNG's IHDR, WebP's VP8, VP8L or VP8X canvas and JPEG's first frame header each fix the size:
 * decoders refuse an APNG or animated WebP frame outside that canvas, a still VP8X whose bitstream
 * differs from it, and a second JPEG frame header. A GIF's logical screen does not (`gifCanvas`).
 * Null when the header is missing or says zero.
 */
export function imageInfo(b: Uint8Array): ImageInfo | null {
  const kind = sniff(b);
  if (!kind) return null;
  const v = new DataView(b.buffer, b.byteOffset, b.byteLength);
  const has = (n: number) => b.length >= n;
  const ascii = (from: number, to: number) => (has(to) ? String.fromCharCode(...b.subarray(from, to)) : '');
  const size = (width: number, height: number): ImageInfo | null => (width > 0 && height > 0 ? { kind, width, height } : null);
  switch (kind) {
    case 'png': return has(24) && ascii(12, 16) === 'IHDR' ? size(v.getUint32(16), v.getUint32(20)) : null;
    case 'gif': { const canvas = gifCanvas(b, v); return canvas && size(canvas.width, canvas.height); }
    case 'webp': {
      const chunk = ascii(12, 16);
      if (chunk === 'VP8 ' && has(30)) return size(v.getUint16(26, true) & 0x3fff, v.getUint16(28, true) & 0x3fff);
      if (chunk === 'VP8L' && has(25) && b[20] === 0x2f) { const bits = v.getUint32(21, true); return size((bits & 0x3fff) + 1, ((bits >>> 14) & 0x3fff) + 1); }
      if (chunk === 'VP8X' && has(30)) return size(1 + (b[24]! | b[25]! << 8 | b[26]! << 16), 1 + (b[27]! | b[28]! << 8 | b[29]! << 16));
      return null;
    }
    case 'jpeg': {
      for (let at = 2; at + 4 <= b.length;) {
        if (b[at] !== 0xff) return null;
        const marker = b[at + 1]!;
        if (marker === 0xff) { at++; continue; }
        if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd8)) { at += 2; continue; }
        // The end, or image data before any frame header.
        if (marker === 0xd9 || marker === 0xda) return null;
        const length = v.getUint16(at + 2);
        if (length < 2) return null;
        const frame = marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc;
        if (frame) return has(at + 9) ? size(v.getUint16(at + 7), v.getUint16(at + 5)) : null;
        at += 2 + length;
      }
      return null;
    }
  }
}

/**
 * The canvas a GIF decoder allocates, which its logical screen does not bound. Chromium's GIF reader
 * (descended from Mozilla's) grows the screen to fit the first frame's offset plus its size, and a
 * frame that says zero width or height takes the screen's. Every frame counts here, so no GIF passes
 * as smaller than a decoder could make it. The walk reads only the bytes received, each block once,
 * and stops where a decoder would: at the trailer, at a block it does not know, or at one cut off.
 * Null when no frame descriptor is whole: there is nothing to decode.
 */
function gifCanvas(b: Uint8Array, v: DataView): { width: number; height: number } | null {
  if (b.length < 13) return null;
  const screen = { width: v.getUint16(6, true), height: v.getUint16(8, true) };
  const canvas = { ...screen };
  let frames = 0;
  /** A colour table's length from a packed field: 3 bytes for each of 2^(n+1) entries, when its flag is set. */
  const table = (packed: number) => (packed & 0x80 ? 3 << ((packed & 7) + 1) : 0);
  /** Data sub-blocks from `from`: a length byte and that many bytes, until a zero length. Where they end, or -1 when cut off. */
  const subBlocks = (from: number) => {
    for (let at = from; at < b.length; at += 1 + b[at]!) if (b[at] === 0) return at + 1;
    return -1;
  };
  for (let at = 13 + table(b[10]!); at >= 0 && at < b.length;) {
    if (b[at] === 0x21) { at = subBlocks(at + 2); continue; } // an extension: its label, then sub-blocks
    if (b[at] !== 0x2c || at + 10 > b.length) break; // the trailer, a block a decoder does not know, or a cut-off descriptor
    const left = v.getUint16(at + 1, true);
    const top = v.getUint16(at + 3, true);
    const sized = v.getUint16(at + 5, true) > 0 && v.getUint16(at + 7, true) > 0;
    canvas.width = Math.max(canvas.width, left + (sized ? v.getUint16(at + 5, true) : screen.width));
    canvas.height = Math.max(canvas.height, top + (sized ? v.getUint16(at + 7, true) : screen.height));
    frames++;
    // Past the descriptor, its colour table and the LZW code size byte to the image data's sub-blocks.
    at = subBlocks(at + 10 + table(b[at + 9]!) + 1);
  }
  return frames ? canvas : null;
}

/** A stored copy's name: the message id, the position from one, and the extension of its bytes. */
export const GENERATED_NAME = /^\d{1,20}-\d{1,3}\.(?:png|jpg|webp|gif)$/;
const generatedName = (messageId: string, position: number, kind: ImageKind) => `${messageId}-${position + 1}.${IMAGE_TYPES[kind].ext}`;

/** Images the message carried that intake kept, now or before a removal. A classifier counts these, live and on replay alike. */
export const keptCount = (images: readonly MessageImage[]) => images.filter(i => i.state === 'stored' || i.state === 'removed').length;

/** A control character becomes a space and a direction or invisible one goes: a name is one short line. */
const cleanName = (name: string) => name.replace(/[\u0000-\u001f\u007f-\u009f]/g, ' ').replace(/[​-‏‪-‮⁠-⁩﻿]/g, '').replace(/\s+/g, ' ').trim().slice(0, 200);

const row = z.object({
  message_id: z.string(), position: z.number(), name: z.string(), state: z.enum(['pending', 'stored', 'skipped', 'removed']),
  reason: z.enum([...SKIP_REASONS, 'retention']).nullable(),
  file: z.string().nullable(), type: z.enum(IMAGE_MIMES).nullable(),
  bytes: z.number().nullable(), width: z.number().nullable(), height: z.number().nullable(), sha256: z.string().nullable(), created_at: z.number(),
});
const toImage = (raw: unknown): MessageImage => {
  const r = row.parse(raw);
  return {
    messageId: r.message_id, position: r.position, name: r.name, state: r.state, reason: r.reason,
    file: r.file, type: r.type, bytes: r.bytes, width: r.width, height: r.height, sha256: r.sha256, createdAt: r.created_at,
  };
};

/** A Discord message id, alone or as the ledger writes it (`discord:<id>`). Seeded and CLI records carry no images. */
const DISCORD_ID = /^(?:discord:)?(\d{1,20})$/;

/** A message still waiting or being handled: its copies are never removed. */
const IN_FLIGHT = "EXISTS (SELECT 1 FROM bot_messages b WHERE b.id=i.message_id AND b.state IN ('queued','handling'))";
/** A message the learning ledger records: the Learning page, a replay or a run may read its images. */
const RECORDED = "EXISTS (SELECT 1 FROM intake_messages m WHERE m.id='discord:' || i.message_id)";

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

  const storedBytes = () => (db.prepare("SELECT COALESCE(SUM(bytes),0) AS n FROM intake_images WHERE state='stored'").get() as { n: number }).n;

  /**
   * Removes the oldest copies of settled messages until `need` more bytes fit under the bound.
   * Run inside the transaction that writes them. False when they cannot fit even then.
   */
  function makeRoom(need: number, now: number): boolean {
    let total = storedBytes();
    if (total + need <= budget) return true;
    const candidates = db.prepare(`SELECT i.message_id AS messageId, i.position, i.file, i.bytes FROM intake_images i
      WHERE i.state='stored' AND NOT ${IN_FLIGHT} ORDER BY ${RECORDED}, i.created_at, i.message_id, i.position`).all() as { messageId: string; position: number; file: string; bytes: number }[];
    for (const c of candidates) {
      if (total + need <= budget) break;
      db.prepare('DELETE FROM intake_image_data WHERE file=?').run(c.file);
      db.prepare("UPDATE intake_images SET state='removed', reason='retention', updated_at=? WHERE message_id=? AND position=?").run(now, c.messageId, c.position);
      total -= c.bytes;
    }
    return total + need <= budget;
  }

  /** Hands freed pages back to the disk where the file allows it. */
  function vacuum() {
    // A plugin database BB creates uses incremental auto-vacuum (SDK guide, Storage). In an older
    // file this does nothing, and SQLite reuses the freed pages for the next copies, so the file
    // still never grows past the bound plus the rows.
    db.exec('PRAGMA incremental_vacuum');
  }

  return {
    of,
    read,

    /** Run in the transaction that admits the message, so a duplicate delivery records nothing twice. */
    record(messageId: string, files: readonly NewImage[], now = Date.now()) {
      const insert = db.prepare(`INSERT INTO intake_images(message_id,position,name,state,reason,created_at,updated_at)
        VALUES(?,?,?,?,?,?,?) ON CONFLICT(message_id, position) DO NOTHING`);
      for (const f of files) insert.run(messageId, f.position, seal.text(cleanName(f.name)), f.state, f.reason, now, now);
    },

    /** Positions of a message's images still to download. */
    pending(messageId: string): number[] {
      return (db.prepare("SELECT position FROM intake_images WHERE message_id=? AND state='pending' ORDER BY position").all(messageId) as { position: number }[]).map(r => r.position);
    },

    /** Images waiting to be downloaded across every message. */
    waiting(): number {
      return (db.prepare("SELECT count(*) AS n FROM intake_images WHERE state='pending'").get() as { n: number }).n;
    },

    /**
     * Stores one downloaded image: makes room under the bound, then writes the bytes and the
     * `stored` state, all in one transaction. When even removing every copy it may does not make
     * room, the image is skipped as `no-room` instead. Null when the image no longer waits.
     */
    keep(messageId: string, position: number, data: Uint8Array, info: ImageInfo, now = Date.now()): 'stored' | 'no-room' | null {
      return db.transaction(() => {
        if (!db.prepare("SELECT 1 FROM intake_images WHERE message_id=? AND position=? AND state='pending'").get(messageId, position)) return null;
        if (!makeRoom(data.byteLength, now)) {
          db.prepare("UPDATE intake_images SET state='skipped', reason='no-room', updated_at=? WHERE message_id=? AND position=?").run(now, messageId, position);
          return 'no-room' as const;
        }
        const file = generatedName(messageId, position, info.kind);
        const sha256 = createHash('sha256').update(data).digest('hex');
        db.prepare(`UPDATE intake_images SET state='stored', reason=NULL, file=?, type=?, bytes=?, width=?, height=?, sha256=?, updated_at=?
          WHERE message_id=? AND position=?`).run(file, IMAGE_TYPES[info.kind].mime, data.byteLength, info.width, info.height, sha256, now, messageId, position);
        db.prepare('INSERT INTO intake_image_data(file,data) VALUES(?,?) ON CONFLICT(file) DO UPDATE SET data=excluded.data').run(file, data);
        return 'stored' as const;
      })();
    },

    /** Not kept. False when the image no longer waits. */
    skip(messageId: string, position: number, reason: Exclude<SkipReason, 'too-many' | 'bad-name' | 'busy' | 'no-room'>, now = Date.now()): boolean {
      return db.prepare("UPDATE intake_images SET state='skipped', reason=?, updated_at=? WHERE message_id=? AND position=? AND state='pending'")
        .run(reason, now, messageId, position).changes === 1;
    },

    /**
     * For a routed message, its stored copies in the order they were attached: the bytes, their type
     * and size, and their generated name. Slice 2 uploads each with `bb.sdk.projects.attachments.upload`
     * to the run's project and passes the returned path as a `localImage` input. A removed copy is left out.
     */
    forRun(messageId: string): RunImage[] {
      return of(messageId).flatMap(i => {
        const copy = i.state === 'stored' && i.file ? read(i.file) : null;
        return copy && i.file && i.sha256 && i.width && i.height
          ? [{ position: i.position, file: i.file, type: copy.type, width: i.width, height: i.height, sha256: i.sha256, data: copy.data }] : [];
      });
    },

    /**
     * Drops the rows and copies of every message nothing can read again: settled, and not in the
     * learning ledger (a pause, a quiet refusal, a failure). Run after each message settles and when
     * the bot starts. Returns how many messages went.
     */
    tidy(): number {
      const gone = db.transaction(() => {
        const ids = (db.prepare(`SELECT DISTINCT i.message_id AS id FROM intake_images i WHERE NOT ${IN_FLIGHT} AND NOT ${RECORDED}`).all() as { id: string }[]).map(r => r.id);
        for (const id of ids) {
          db.prepare('DELETE FROM intake_image_data WHERE file IN (SELECT file FROM intake_images WHERE message_id=? AND file IS NOT NULL)').run(id);
          db.prepare('DELETE FROM intake_images WHERE message_id=?').run(id);
        }
        return ids.length;
      })();
      if (gone) vacuum();
      return gone;
    },

    usage() {
      const r = db.prepare("SELECT count(*) AS stored, COALESCE(SUM(bytes),0) AS bytes FROM intake_images WHERE state='stored'").get() as { stored: number; bytes: number };
      return { ...r, budget };
    },
  };
}
export type ImageStore = ReturnType<typeof createImageStore>;
