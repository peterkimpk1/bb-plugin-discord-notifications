/**
 * Run evidence as a run's BB task holds it (NM-3461, FV-18): media files and the provenance records
 * npi-manager's `preview:capture` writes beside them, and a fake BB Tasks that lists and serves them.
 * Records are signed with npi-manager's own module (`test/fixtures/preview-provenance.mjs`), so what
 * counts as a valid record is npi-manager's word, not the plugin's.
 */
import { createHash } from 'node:crypto';
import { crc32, deflateSync } from 'node:zlib';
import type { AttachmentSource, TaskAttachment } from '../../src/evidence/collect.ts';
import * as upstream from '../fixtures/preview-provenance.mjs';

type Json = Record<string, unknown>;

export const sha = (bytes: Uint8Array | string) => createHash('sha256').update(bytes).digest('hex');
/** Where the capture ran: a host path every record names, which must never reach Discord. */
export const CAPTURE_DIR = '/Users/peterkim/Projects/npi-manager/.preview-captures';
export const LEASE = 'npi-task-0123456789ab';
export const HOST_ID = 'host_pydcdtbarb';
export const ORIGIN = 'http://127.0.0.1:33123';
export const HEAD = 'a'.repeat(40);

/** An MP4's first box, then filler: what the check reads of a clip. */
export function mp4(size = 2048, fill = 7): Uint8Array {
  const bytes = new Uint8Array(size).fill(fill);
  new DataView(bytes.buffer).setUint32(0, 24);
  bytes.set(new TextEncoder().encode('ftypisom'), 4);
  return bytes;
}
export const page = (title: string) => new TextEncoder().encode(`<!doctype html><title>${title}</title><main><button>Save</button></main>`);

/**
 * `png` with one more chunk after its header: `tEXt` keeps its Latin-1 text as it is, `zTXt` compresses
 * it, and `iTXt` compresses UTF-8 text. `raw` is put in place of the compressed text as it is given.
 */
export function withPngText(png: Uint8Array, type: 'tEXt' | 'zTXt' | 'iTXt', keyword: string, text: string, raw?: Uint8Array): Uint8Array {
  const latin1 = (value: string) => Buffer.from(value, 'latin1');
  const packed = raw ?? deflateSync(Buffer.from(text, type === 'iTXt' ? 'utf8' : 'latin1'));
  const data = type === 'tEXt' ? Buffer.concat([latin1(keyword), Buffer.of(0), latin1(text)])
    : type === 'zTXt' ? Buffer.concat([latin1(keyword), Buffer.of(0, 0), packed])
    // Compressed, by deflate, with no language tag and no translated keyword.
    : Buffer.concat([latin1(keyword), Buffer.of(0, 1, 0, 0, 0), packed]);
  const head = Buffer.alloc(8);
  head.writeUInt32BE(data.length, 0);
  head.write(type, 4, 'latin1');
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([head.subarray(4), data])), 0);
  // The signature and the IHDR chunk are the first 33 bytes.
  return new Uint8Array(Buffer.concat([png.subarray(0, 33), head, data, crc, png.subarray(33)]));
}

export interface TaskFile { name: string; mime: string; data: Uint8Array; createdAt?: string }

const MIME: Record<string, string> = { screenshot: 'image/png', clip: 'video/mp4', demo: 'text/html' };

/** A record as `writePreviewProvenance` writes it. `over` changes it before it is signed. */
export function recordOf(kind: 'screenshot' | 'clip' | 'demo', name: string, bytes: Uint8Array, over: { media?: Json; source?: Json; top?: Json } = {}): Json {
  const media: Json = {
    kind, fileName: name, path: `${CAPTURE_DIR}/${name}`, contentType: MIME[kind], sha256: sha(bytes), bytes: bytes.length,
    ...(kind !== 'demo' ? { width: 1280, height: 800 } : {}),
    ...(kind === 'clip' ? { durationMs: 4200, trimmed: false, encoding: { codec: 'h264', crf: 28, maxWidth: 1920, fps: 15, attempt: 1 } } : {}),
    ...over.media,
  };
  const source: Json = over.source?.kind === 'demo-file'
    ? { origin: 'http://127.0.0.1:41234', ...over.source }
    : { kind: 'seeded-preview', seeds: ['seedClients'], leaseProjectId: LEASE, origin: ORIGIN, target: 'web', sessionId: '463a52f6-b7e4-4bfa-9aa6-49bed3385b60', ...over.source };
  return sign({
    schema: upstream.PROVENANCE_SCHEMA, version: 1, media, source, headSha: HEAD, worktreeClean: true, hostId: HOST_ID,
    capturedAt: '2026-12-10T12:00:00.000Z', tool: 'scripts/dev/preview-capture.mjs', ...over.top,
  });
}
export function sign(record: Json): Json {
  const { digest: _digest, ...rest } = record;
  return { ...rest, digest: upstream.provenanceDigest(rest) };
}
export const json = (value: unknown) => new TextEncoder().encode(`${JSON.stringify(value, null, 2)}\n`);
/** The record beside a media file: `<name>.provenance.json`. */
export const recordFile = (name: string, record: Json): TaskFile => ({ name: `${name}.provenance.json`, mime: 'application/json', data: json(record) });

/** A screenshot and its record. */
export function screenshot(name: string, bytes: Uint8Array, over: Parameters<typeof recordOf>[3] = {}): TaskFile[] {
  return [{ name, mime: 'image/png', data: bytes }, recordFile(name, recordOf('screenshot', name, bytes, over))];
}
/** A clip of a seeded preview and its record. */
export function clip(name: string, bytes: Uint8Array, over: Parameters<typeof recordOf>[3] = {}): TaskFile[] {
  return [{ name, mime: 'video/mp4', data: bytes }, recordFile(name, recordOf('clip', name, bytes, over))];
}
/** A self-contained HTML demo, its clip, and both records, as `preview:capture demo` writes them. */
export function demo(stem: string, html: Uint8Array, clipBytes: Uint8Array, over: { clip?: Parameters<typeof recordOf>[3]; demo?: Parameters<typeof recordOf>[3] } = {}): TaskFile[] {
  const source = { kind: 'demo-file', demoFileName: `${stem}.html`, demoSha256: sha(html) };
  return [
    { name: `${stem}.html`, mime: 'text/html', data: html },
    recordFile(`${stem}.html`, recordOf('demo', `${stem}.html`, html, { ...over.demo, source: { ...source, ...over.demo?.source } })),
    { name: `${stem}.mp4`, mime: 'video/mp4', data: clipBytes },
    recordFile(`${stem}.mp4`, recordOf('clip', `${stem}.mp4`, clipBytes, { ...over.clip, source: { ...source, ...over.clip?.source } })),
  ];
}

/** npi-manager's canonical JSON for a verification receipt (`scripts/dev/lib/verification-policy.mjs`). */
function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === 'object') return Object.fromEntries(Object.keys(value).sort().map(key => [key, canonical((value as Json)[key])]));
  return value;
}
const canonicalJson = (value: unknown) => `${JSON.stringify(canonical(value), null, 2)}\n`;

/**
 * A public verification receipt (`publicVerificationReceipt` in npi-manager) whose `visual-render`
 * attestation names `artifacts`, one attestation each. `patch` edits it after it was signed.
 */
export function receipt(artifacts: string[], patch: (r: Json) => void = () => undefined): Json {
  const attestations = artifacts.map(artifactSha256 => {
    const attestation = { requirement: 'visual-render', reason: 'Checked the saved state on the seeded preview', routes: ['/inventory'], scenarios: ['save flow'], artifactSha256, commandId: 'cmd-preview-1' };
    return { evidenceClass: 'visual-render', recordedAt: '2026-12-10T12:05:00.000Z', ...attestation, attestationSha256: sha(canonicalJson(attestation)) };
  });
  const unsigned = {
    version: 4, kind: 'npi-manager-verification-receipt', digestAlgorithm: 'sha256',
    digestCanonicalization: 'recursive-key-sort-indented-json-with-trailing-newline',
    sourceReceiptSha256: 'd'.repeat(64), sessionId: 'verify-session-1', createdAt: '2026-12-10T12:10:00.000Z', status: 'satisfied',
    candidate: { headSha: HEAD, baseSha: 'b'.repeat(40), treeSha: 'c'.repeat(40), policyDigest: 'p'.repeat(8), evidenceDigest: 'e'.repeat(8), provenanceDigest: 'f'.repeat(8) },
    requirements: { original: ['visual-render'], effective: ['visual-render'], satisfied: ['visual-render'], missing: [] },
    overrides: [], exceptedCommands: { failed: [], incomplete: [] }, commands: [], attestations, reviews: [],
    findings: { open: [], resolved: [] }, reuse: null, reusedEvidence: [],
    validation: { invalidReasons: [], reviewMissing: false, reviewAcceptance: null, findingStoreDigest: null },
    finalEventSha256: '9'.repeat(64),
  };
  const signed: Json = { ...unsigned, publicReceiptSha256: sha(canonicalJson(unsigned)) };
  patch(signed);
  return signed;
}
export const receiptFile = (value: Json, name = 'verification-receipt.json'): TaskFile => ({ name, mime: 'application/json', data: json(value) });

/**
 * BB Tasks for the tasks named in `files`, each attachment created at `createdAt` unless it says,
 * read when BB Tasks first lists it.
 * `lists` and `reads` record every call, so a test can tell what was downloaded.
 */
export function fakeTasks(files: Record<string, TaskFile[]>, createdAt: () => string) {
  const lists: string[] = [];
  const reads: string[] = [];
  const byId = new Map<string, Uint8Array>();
  const listed = new Map<string, (Omit<TaskAttachment, 'createdAt'> & { createdAt?: string })[]>();
  let n = 0;
  const add = (taskKey: string, more: TaskFile[]) => {
    const list = listed.get(taskKey) ?? [];
    for (const f of more) {
      const id = `att${String(++n).padStart(10, '0')}`;
      byId.set(id, f.data);
      list.push({ id, fileName: f.name, mime: f.mime, sizeBytes: f.data.length, ...(f.createdAt ? { createdAt: f.createdAt } : {}) });
    }
    listed.set(taskKey, list);
  };
  for (const [key, list] of Object.entries(files)) add(key, list);
  const source: AttachmentSource = {
    async list(taskKey) {
      lists.push(taskKey);
      const list = listed.get(taskKey);
      return list ? list.map(a => ({ ...a, createdAt: a.createdAt ??= createdAt() })) : null;
    },
    async read(id) {
      reads.push(id);
      const data = byId.get(id);
      if (!data) throw new Error('no such attachment');
      return new Uint8Array(data);
    },
  };
  /** The attachment id BB Tasks gave a file, by its name. */
  const idOf = (taskKey: string, name: string) => listed.get(taskKey)?.find(a => a.fileName === name)?.id ?? null;
  return { source, lists, reads, add, idOf };
}
