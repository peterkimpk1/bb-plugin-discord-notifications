/**
 * A run's evidence in Discord (NM-3461, FV-18): the screenshots, screen recordings and
 * self-contained HTML demos attached to its BB task while it worked, uploaded where the run is
 * followed. Text can be redacted; pixels cannot. So a file is uploaded only with proof that it came
 * from a seeded local preview, or from a local capture of a demo file (a demo and its clip):
 *
 * - a `<file>.provenance.json` record on the same task (`provenance.ts`) that verifies against the
 *   file's own bytes, or
 * - for a screenshot, a verified `visual-render` attestation in a verification receipt on the task
 *   (`receipt.ts`) that names the file's SHA-256.
 *
 * A record binds bytes, not a name: a file is matched to a record by its SHA-256, and only when none
 * names it, by its file name, so a file whose bytes changed is reported as not matching its record. A
 * demo file and its clip go together or not at all, as `preview:capture demo` writes them. A file over
 * the upload limit is re-encoded to fit when it is a clip and ffmpeg is here (`clip.ts`), and skipped
 * with a note otherwise. A file leaves as its bytes, which the sealer never reads, so one holding text
 * the sealer would change, or hiding text from it, is withheld too (`sealed.ts`). Everything else is
 * withheld, and the message says how many and why, never naming a file it did not post or what its
 * text was.
 *
 * Each place a run's evidence is shown (a team feed post, a Discord run thread) remembers what it
 * showed (`run_evidence`): a file is uploaded there once, by its SHA-256 and its attachment, and a
 * withheld file is noted once. A withheld file is checked again each time, so one whose record came
 * later is posted then.
 */
import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { z } from 'zod';
import type { BbPluginApi } from '@get-bb/plugin-sdk';
import type { Db } from '../db.ts';
import type { Sealer } from '../egress.ts';
import type { DeliveryCapabilities, DiscordPayload, PayloadWrite } from '../discord/types.ts';
import type { ClipShrinker } from './clip.ts';
import { evidencePayloads } from './message.ts';
import { CLIP_UPLOAD_LIMIT_BYTES, PROVENANCE_SCHEMA, sha256Hex, verifyProvenance, type MediaKind, type Reason } from './provenance.ts';
import { isReceipt, visualRenderArtifacts } from './receipt.ts';
import { passesSealer } from './sealed.ts';
import { PREVIEW_SEEDS } from './seeds.ts';

export type { ClipShrinker } from './clip.ts';

/**
 * Appended last in `db.ts`; it can run again and change nothing. One row per file a place showed
 * (`posted`) or noted it withheld (`withheld`), keyed by the file's SHA-256, `attachment:<id>` for a
 * posted attachment, or `demo-clip:<demo SHA-256>` for a demo whose clip was posted.
 */
export const EVIDENCE_MIGRATIONS: string[] = [
  `CREATE TABLE IF NOT EXISTS run_evidence (place TEXT NOT NULL, item TEXT NOT NULL, outcome TEXT NOT NULL, at INTEGER NOT NULL, PRIMARY KEY(place, item))`,
];

/** An attachment on a BB task, as the tasks plugin lists it. */
export interface TaskAttachment { id: string; fileName: string; mime: string; sizeBytes: number; createdAt: string }

export interface AttachmentSource {
  /** The task's attachments; null when there is no such task. Throws when BB Tasks cannot be read. */
  list(taskKey: string, signal: AbortSignal): Promise<TaskAttachment[] | null>;
  read(attachmentId: string, signal: AbortSignal): Promise<Uint8Array>;
}

/** Why a file is not uploaded. Each is said in words a reader can act on (`message.ts`). */
export type Why = 'no-record' | 'invalid-record' | 'mismatch' | 'not-seeded' | 'not-local' | 'uncommitted' | 'too-long' | 'unsealed' | 'unreadable' | 'pair' | 'oversized';

/** A file to upload: its proof verified, and within the upload limit. */
export interface Shown {
  kind: MediaKind;
  /** The SHA-256 its proof names, by which it is remembered. */
  sha256: string;
  attachmentId: string;
  /** What is uploaded: the verified bytes, or their re-encoding. */
  data: Uint8Array;
  /** The name its record gives it, or the attachment's. Untrusted: sealed and reduced before it is sent. */
  fileName: string;
  contentType: string;
  durationMs: number | null;
  /** The verified clip's size when `data` is its re-encoding. */
  reencodedFrom: number | null;
  proof: 'preview' | 'visual-render';
  /** A demo file's SHA-256, for the demo and its clips: what pairs them. */
  demo: string | null;
}
/** A file that is not uploaded. `key` is its SHA-256, or null when it could not be read. */
export interface Held { kind: MediaKind; key: string | null; why: Why; bytes: number }
export interface Evidence { shown: Shown[]; held: Held[]; limitBytes: number }

/** What a place is sent for a run's evidence, and what it remembers once that is queued. */
export interface EvidenceMessage {
  payloads: DiscordPayload[];
  /** The bytes of each uploaded file, by the `ref` its payload names. */
  blobs: Map<string, Uint8Array>;
  outcomes: { item: string; outcome: 'posted' | 'withheld' }[];
}

export interface EvidenceInput {
  taskKey: string;
  /** When the run began: an attachment made before belongs to earlier work and is not read. */
  since: number;
  /** Where the evidence is shown, which remembers what it showed. */
  place: string;
  write: PayloadWrite;
  capabilities: DeliveryCapabilities;
}

/** The most media files and JSON documents looked at per task, newest first. */
const MAX_MEDIA = 12;
const MAX_DOCUMENTS = 24;
/** A provenance record or receipt is small; a larger JSON file is neither. */
const MAX_DOCUMENT_BYTES = 1024 * 1024;
/** BB Tasks holds attachments up to 35 MB; nothing larger is downloaded. */
const MAX_DOWNLOAD_BYTES = 40 * 1024 * 1024;

/** The first reason that names a cause, in the order a reader would fix them. */
const WHY_OF: [readonly Reason[], Why][] = [
  [['provenance-missing'], 'no-record'],
  [['file-missing'], 'unreadable'],
  [['schema', 'version', 'digest', 'kind', 'source-kind', 'head-invalid', 'host-invalid', 'captured-at', 'dimensions'], 'invalid-record'],
  [['bytes-mismatch', 'sha256-mismatch', 'content-type-mismatch', 'demo-mismatch'], 'mismatch'],
  [['seed-missing', 'seed-unregistered'], 'not-seeded'],
  [['source-not-local', 'lease-invalid'], 'not-local'],
  [['worktree-dirty', 'head-stale'], 'uncommitted'],
  [['clip-too-long', 'clip-oversized'], 'too-long'],
];
const whyOf = (reasons: readonly Reason[]): Why => WHY_OF.find(([codes]) => codes.some(code => reasons.includes(code)))?.[1] ?? 'invalid-record';

type Class = 'image' | 'video' | 'html' | 'json';
const KIND_OF: Record<Exclude<Class, 'json'>, MediaKind> = { image: 'screenshot', video: 'clip', html: 'demo' };
const EXTENSIONS: Record<string, Class> = {
  png: 'image', jpg: 'image', jpeg: 'image', gif: 'image', webp: 'image', mp4: 'video', m4v: 'video', mov: 'video', webm: 'video',
  html: 'html', htm: 'html', json: 'json',
};

/** What an attachment is, by its type or its extension; null for anything that is neither media nor JSON. */
function classOf(a: TaskAttachment): Class | null {
  const mime = a.mime.toLowerCase().split(';')[0]!.trim();
  const ext = EXTENSIONS[/\.([A-Za-z0-9]+)$/.exec(a.fileName)?.[1]?.toLowerCase() ?? ''];
  if (mime === 'application/json' || ext === 'json') return 'json';
  if (mime.startsWith('image/')) return 'image';
  if (mime.startsWith('video/')) return 'video';
  if (mime === 'text/html') return 'html';
  return ext ?? null;
}

type Loose = Record<string, unknown>;
const field = (value: unknown, key: string): unknown => (value && typeof value === 'object' ? (value as Loose)[key] : undefined);
const isRecord = (value: unknown) => field(value, 'schema') === PROVENANCE_SCHEMA;
const imageType = (bytes: Uint8Array) => (bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47 ? 'image/png'
  : bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff ? 'image/jpeg' : null);
const isMp4 = (bytes: Uint8Array) => bytes.length > 8 && String.fromCharCode(...bytes.subarray(4, 8)) === 'ftyp';

type Proof = { ok: true; shown: Omit<Shown, 'attachmentId' | 'reencodedFrom'> } | { ok: false; why: Why; kind: MediaKind | null };

/** The file's proof: a record that verifies against its bytes, or a verified visual-render attestation. */
function prove(bytes: Uint8Array, sha: string, a: TaskAttachment, records: readonly unknown[], attested: ReadonlySet<string>, seeds: readonly string[]): Proof {
  const bySha = records.filter(r => field(field(r, 'media'), 'sha256') === sha);
  const candidates = bySha.length > 0 ? bySha : records.filter(r => field(field(r, 'media'), 'fileName') === a.fileName);
  let first: Reason[] | null = null;
  for (const record of candidates) {
    // Integrity and source only: whether it fits an upload is decided after, where a clip can be re-encoded.
    const verdict = verifyProvenance(record, bytes, { registeredSeeds: seeds, uploadLimitBytes: Number.POSITIVE_INFINITY });
    if (!verdict.ok) { first ??= verdict.reasons; continue; }
    const media = field(record, 'media') as Loose;
    const source = field(record, 'source') as Loose;
    return {
      ok: true,
      shown: {
        kind: media.kind as MediaKind, sha256: sha, data: bytes, contentType: String(media.contentType),
        fileName: typeof media.fileName === 'string' && media.fileName ? media.fileName : a.fileName,
        durationMs: media.kind === 'clip' ? Number(media.durationMs) : null, proof: 'preview',
        demo: source.kind === 'demo-file' ? String(source.demoSha256) : null,
      },
    };
  }
  const image = imageType(bytes);
  if (attested.has(sha) && image) {
    return { ok: true, shown: { kind: 'screenshot', sha256: sha, data: bytes, contentType: image, fileName: a.fileName, durationMs: null, proof: 'visual-render', demo: null } };
  }
  const kind = field(field(candidates[0], 'media'), 'kind');
  return { ok: false, why: whyOf(first ?? ['provenance-missing']), kind: MEDIA_KIND.has(kind) ? kind as MediaKind : null };
}
const MEDIA_KIND = new Set<unknown>(['screenshot', 'clip', 'demo']);

export function createRunEvidence(d: {
  db: Db; seal: Sealer; attachments: AttachmentSource; shrink: ClipShrinker | null;
  /** The setting: whether evidence is read and posted at all. */
  on(): boolean;
  /** The fixture registry; npi-manager's (`seeds.ts`) unless a test names one. */
  seeds?: readonly string[];
}) {
  const seeds = d.seeds ?? PREVIEW_SEEDS;
  const known = (place: string, item: string) =>
    (d.db.prepare('SELECT outcome FROM run_evidence WHERE place=? AND item=?').get(place, item) as { outcome: string } | undefined)?.outcome ?? null;

  /** What the run's task holds that `place` has not shown or noted yet. */
  async function collect(input: EvidenceInput, signal: AbortSignal): Promise<Evidence> {
    const limitBytes = Math.min(CLIP_UPLOAD_LIMIT_BYTES, input.capabilities.maxFileBytes);
    const listed = await d.attachments.list(input.taskKey, signal);
    const recent = (listed ?? [])
      .map((a, order) => ({ a, order, at: Date.parse(a.createdAt), kind: classOf(a) }))
      .filter(x => x.kind !== null && x.at >= input.since)
      .sort((x, y) => y.at - x.at || y.order - x.order);
    const documents = recent.filter(x => x.kind === 'json' && x.a.sizeBytes <= MAX_DOCUMENT_BYTES).slice(0, MAX_DOCUMENTS);
    const media = recent.filter(x => x.kind !== 'json').slice(0, MAX_MEDIA).sort((x, y) => x.at - y.at || x.order - y.order);

    const records: unknown[] = [];
    const attested = new Set<string>();
    for (const { a } of documents) {
      let value: unknown;
      // A document that cannot be read or parsed vouches for nothing.
      try { value = JSON.parse(new TextDecoder().decode(await d.attachments.read(a.id, signal))); } catch { signal.throwIfAborted(); continue; }
      if (isRecord(value)) records.push(value);
      else if (isReceipt(value)) for (const sha of visualRenderArtifacts(value)) attested.add(sha);
    }

    let shown: Shown[] = [];
    const held: Held[] = [];
    for (const { a, kind: cls } of media) {
      if (known(input.place, `attachment:${a.id}`) === 'posted') continue;
      const guess = KIND_OF[cls as Exclude<Class, 'json'>];
      if (a.sizeBytes > MAX_DOWNLOAD_BYTES) { held.push({ kind: guess, key: null, why: 'oversized', bytes: a.sizeBytes }); continue; }
      let bytes: Uint8Array;
      try { bytes = await d.attachments.read(a.id, signal); } catch { signal.throwIfAborted(); held.push({ kind: guess, key: null, why: 'unreadable', bytes: a.sizeBytes }); continue; }
      const sha = sha256Hex(bytes);
      if (known(input.place, sha) === 'posted') continue;
      const proof = prove(bytes, sha, a, records, attested, seeds);
      if (proof.ok) shown.push({ ...proof.shown, attachmentId: a.id, reencodedFrom: null });
      else held.push({ kind: proof.kind ?? guess, key: sha, why: proof.why, bytes: bytes.length });
    }

    // Over the limit: a clip is re-encoded when that works here; anything else is skipped.
    const fits: Shown[] = [];
    for (const s of shown) {
      if (s.data.length <= limitBytes) { fits.push(s); continue; }
      const smaller = s.kind === 'clip' && d.shrink ? await d.shrink(s.data, limitBytes, signal).catch(() => null) : null;
      signal.throwIfAborted();
      if (smaller && smaller.length <= limitBytes && isMp4(smaller)) fits.push({ ...s, data: smaller, reencodedFrom: s.data.length });
      else held.push({ kind: s.kind, key: s.sha256, why: 'oversized', bytes: s.data.length });
    }
    shown = fits;

    // What is uploaded is these bytes, unchanged: any text in them must be text the sealer leaves as it is.
    const sealed: Shown[] = [];
    for (const s of shown) {
      if (passesSealer(s.data, s.contentType, d.seal)) sealed.push(s);
      else held.push({ kind: s.kind, key: s.sha256, why: 'unsealed', bytes: s.data.length });
      // A large file takes the sealer a few seconds: the plugin's other work goes on between files.
      await new Promise(resolve => setImmediate(resolve));
      signal.throwIfAborted();
    }
    shown = sealed;

    // A demo file and its clip go together: each needs the other here now, or already posted here.
    const demos = new Set(shown.filter(s => s.kind === 'demo').map(s => s.sha256));
    const filmed = new Set(shown.filter(s => s.kind === 'clip' && s.demo).map(s => s.demo));
    const paired = (s: Shown) => (s.kind === 'demo' ? filmed.has(s.sha256) || known(input.place, `demo-clip:${s.sha256}`) === 'posted'
      : !s.demo || demos.has(s.demo) || known(input.place, s.demo) === 'posted');
    for (const s of shown) if (!paired(s)) held.push({ kind: s.kind, key: s.sha256, why: 'pair', bytes: s.data.length });
    shown = shown.filter(paired);

    // A file noted as withheld here is not noted again.
    return { shown, held: held.filter(h => h.key === null || known(input.place, h.key) !== 'withheld'), limitBytes };
  }

  return {
    on: () => d.on(),
    /**
     * The message showing what the run's task holds that `input.place` has not shown or noted, or null
     * when there is nothing new. Nothing is remembered until the caller commits it with `record`.
     * Throws when BB Tasks cannot list the task.
     */
    async gather(input: EvidenceInput, signal: AbortSignal): Promise<EvidenceMessage | null> {
      const evidence = await collect(input, signal);
      const sent = evidencePayloads(evidence, input.write, d.seal);
      return sent && { ...sent, outcomes: outcomesOf(evidence) };
    },
    /** Remembers what a committed message showed and noted. A posted file stays posted. */
    record(place: string, message: EvidenceMessage, now = Date.now()) {
      const put = d.db.prepare(`INSERT INTO run_evidence(place, item, outcome, at) VALUES(?,?,?,?)
        ON CONFLICT(place, item) DO UPDATE SET outcome=excluded.outcome, at=excluded.at WHERE run_evidence.outcome<>'posted'`);
      for (const { item, outcome } of message.outcomes) put.run(place, item, outcome, now);
    },
  };
}
export type RunEvidence = ReturnType<typeof createRunEvidence>;

/** What remembering a message's files means: each posted file by its SHA-256 and its attachment, each noted one by its SHA-256. */
function outcomesOf(evidence: Evidence): EvidenceMessage['outcomes'] {
  return [
    ...evidence.shown.flatMap(s => [
      { item: s.sha256, outcome: 'posted' as const },
      { item: `attachment:${s.attachmentId}`, outcome: 'posted' as const },
      ...(s.kind === 'clip' && s.demo ? [{ item: `demo-clip:${s.demo}`, outcome: 'posted' as const }] : []),
    ]),
    // One that could not be read is tried again next time.
    ...evidence.held.flatMap(h => (h.key && h.why !== 'unreadable' ? [{ item: h.key, outcome: 'withheld' as const }] : [])),
  ];
}

const attachmentSchema = z.object({ id: z.string(), fileName: z.string(), mime: z.string(), sizeBytes: z.number(), createdAt: z.string() });

/**
 * A task's attachments through the tasks plugin's RPC, as the Factory plugin reads them, and their
 * bytes with `bb tasks attachment get`, the supported download path.
 */
export function bbTaskAttachmentSource(bb: Pick<BbPluginApi, 'sdk'>, cli = process.env.BB_CLI || 'bb'): AttachmentSource {
  return {
    async list(taskKey, signal) {
      const { task } = await bb.sdk.plugins.callRpc({ pluginId: 'tasks', method: 'getTaskByKey', input: { taskKey } as never, signal,
        outputSchema: z.object({ task: z.object({ id: z.string() }).passthrough().nullable() }) });
      if (!task) return null;
      const { attachments } = await bb.sdk.plugins.callRpc({ pluginId: 'tasks', method: 'listAttachments', input: { taskId: task.id } as never, signal,
        outputSchema: z.object({ attachments: z.array(attachmentSchema.passthrough()) }) });
      return attachments.map(a => ({ id: a.id, fileName: a.fileName, mime: a.mime, sizeBytes: a.sizeBytes, createdAt: a.createdAt }));
    },
    async read(attachmentId, signal) {
      if (!/^[0-9A-Za-z]{10,40}$/.test(attachmentId)) throw new Error('Invalid attachment id');
      const dir = await mkdtemp(join(tmpdir(), 'bb-discord-evidence-'));
      try {
        const out = join(dir, 'file');
        await new Promise<void>((resolve, reject) => {
          execFile(cli, ['tasks', 'attachment', 'get', attachmentId, '--out', out, '--json'], { signal, timeout: 60_000, maxBuffer: 1 << 20 },
            error => (error ? reject(new Error('bb tasks attachment get failed')) : resolve()));
        });
        return new Uint8Array(await readFile(out));
      } finally { await rm(dir, { recursive: true, force: true }); }
    },
  };
}
