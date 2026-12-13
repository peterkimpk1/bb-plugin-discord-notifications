/**
 * The check a preview provenance record must pass before its media leaves for Discord (NM-3461,
 * FV-18). Text can be redacted; pixels cannot. npi-manager's `preview:capture` writes a record
 * beside each screenshot, clip and demo file it captures (`<file>.provenance.json`, schema
 * `npi-manager/preview-provenance` v1), and this is npi-manager's own check,
 * `scripts/dev/lib/preview-provenance.mjs` at 47f6bbd, run on bytes instead of a file: the plugin
 * has what it downloaded from BB Tasks, not a path. Every reason code and the order they are given in
 * are that module's; `test/evidence-provenance.test.ts` runs both on the same records.
 *
 * The record's digest catches an edited record; it is not a signature. The threat it answers is real
 * data leaking by accident, not a hostile local agent.
 */
import { createHash } from 'node:crypto';

export const PROVENANCE_SCHEMA = 'npi-manager/preview-provenance';
export const PROVENANCE_VERSION = 1;
export const MEDIA_KINDS = ['screenshot', 'clip', 'demo'] as const;
export type MediaKind = (typeof MEDIA_KINDS)[number];
/** Under Discord's 10 MiB attachment limit, with room for the message and a demo file. */
export const CLIP_UPLOAD_LIMIT_BYTES = 8 * 1024 * 1024;
/** The longest clip a record may describe. */
export const CLIP_MAX_DURATION_MS = 60_000;

export type Reason =
  | 'provenance-missing' | 'schema' | 'version' | 'digest' | 'kind' | 'source-kind' | 'file-missing' | 'bytes-mismatch'
  | 'sha256-mismatch' | 'content-type-mismatch' | 'seed-missing' | 'seed-unregistered' | 'source-not-local' | 'lease-invalid'
  | 'demo-mismatch' | 'head-invalid' | 'head-stale' | 'host-invalid' | 'captured-at' | 'worktree-dirty' | 'dimensions'
  | 'clip-oversized' | 'clip-too-long';
export interface Verdict { ok: boolean; reasons: Reason[] }

const CONTENT_TYPES: Record<MediaKind, readonly string[]> = { screenshot: ['image/png', 'image/jpeg'], clip: ['video/mp4'], demo: ['text/html'] };
const SOURCE_KINDS: Record<MediaKind, readonly string[]> = { screenshot: ['seeded-preview'], clip: ['seeded-preview', 'demo-file'], demo: ['demo-file'] };
const SHA256_RE = /^[a-f0-9]{64}$/;
const HEAD_RE = /^[a-f0-9]{40}$/;
const LEASE_PROJECT_RE = /^npi-task-[a-f0-9]{12}$/;
const HOST_ID_RE = /^host_[a-z0-9]+$/;
const LOOPBACK_HOSTNAMES = new Set(['127.0.0.1', 'localhost', '[::1]']);

export const sha256Hex = (bytes: Uint8Array | string) => createHash('sha256').update(bytes).digest('hex');

type Loose = Record<string, unknown>;
const isKind = (kind: unknown): kind is MediaKind => (MEDIA_KINDS as readonly unknown[]).includes(kind);
/** `RegExp.test` on any value, as JavaScript coerces it: the vendored module's `RE.test(value ?? '')`. */
const matches = (re: RegExp, value: unknown) => re.test(String(value ?? ''));

/** Stable JSON: object keys sorted at every depth, so the digest never depends on key order. */
function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (value && typeof value === 'object') {
    const object = value as Loose;
    return `{${Object.keys(object).filter(key => object[key] !== undefined).sort()
      .map(key => `${JSON.stringify(key)}:${canonicalJson(object[key])}`).join(',')}}`;
  }
  return JSON.stringify(value);
}

export function provenanceDigest(record: unknown): string {
  const rest: Loose = { ...((record ?? {}) as Loose) };
  delete rest.digest;
  return `sha256:${sha256Hex(canonicalJson(rest))}`;
}

const PNG_MAGIC = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];

/** True when the bytes start the way the content type says they should. */
function bytesMatchContentType(bytes: Uint8Array, contentType: unknown): boolean {
  switch (contentType) {
    case 'image/png': return PNG_MAGIC.every((b, i) => bytes[i] === b);
    case 'image/jpeg': return bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff;
    case 'video/mp4': return String.fromCharCode(...bytes.subarray(4, 8)) === 'ftyp';
    case 'text/html': return !bytes.includes(0);
    default: return false;
  }
}

function isLoopbackOrigin(origin: unknown): boolean {
  if (typeof origin !== 'string') return false;
  try {
    const url = new URL(origin);
    return url.protocol === 'http:' && LOOPBACK_HOSTNAMES.has(url.hostname.toLowerCase()) && url.origin === origin;
  } catch {
    return false;
  }
}

const positiveInteger = (value: unknown) => Number.isInteger(value) && (value as number) > 0;

export interface VerifyOptions {
  /** The local preview fixture registry. Required: verification refuses to run without one. */
  registeredSeeds: readonly string[];
  expectedHeadSha?: string | null;
  /** Default true: media from uncommitted code does not show the head it names. */
  requireClean?: boolean;
  uploadLimitBytes?: number;
  maxDurationMs?: number;
}

/**
 * Checks `record` against `bytes`, the media it describes; null bytes is media that could not be
 * read. Returns every reason it fails, each a stable code; `ok` only with none.
 */
export function verifyProvenance(record: unknown, bytes: Uint8Array | null, {
  registeredSeeds, expectedHeadSha = null, requireClean = true, uploadLimitBytes = CLIP_UPLOAD_LIMIT_BYTES, maxDurationMs = CLIP_MAX_DURATION_MS,
}: VerifyOptions): Verdict {
  if (!Array.isArray(registeredSeeds)) throw new Error('verifyProvenance needs registeredSeeds, the local preview fixture registry');
  if (!record || typeof record !== 'object') return { ok: false, reasons: ['provenance-missing'] };
  const reasons: Reason[] = [];
  const fail = (code: Reason) => { if (!reasons.includes(code)) reasons.push(code); };
  const r = record as Loose;
  const media = (r.media && typeof r.media === 'object' ? r.media : {}) as Loose;
  const source = (r.source && typeof r.source === 'object' ? r.source : {}) as Loose;
  const kind = isKind(media.kind) ? media.kind : null;

  if (r.schema !== PROVENANCE_SCHEMA) fail('schema');
  if (r.version !== PROVENANCE_VERSION) fail('version');
  if (r.digest !== provenanceDigest(r)) fail('digest');
  if (!kind) fail('kind');
  if (kind && !SOURCE_KINDS[kind].includes(source.kind as string)) fail('source-kind');
  if (kind && !CONTENT_TYPES[kind].includes(media.contentType as string)) fail('content-type-mismatch');

  if (bytes === null) {
    fail('file-missing');
  } else {
    if (bytes.length !== media.bytes) fail('bytes-mismatch');
    if (!matches(SHA256_RE, media.sha256) || sha256Hex(bytes) !== media.sha256) fail('sha256-mismatch');
    if (!bytesMatchContentType(bytes, media.contentType)) fail('content-type-mismatch');
  }

  if (source.kind === 'seeded-preview') {
    const seeds = Array.isArray(source.seeds) ? source.seeds as unknown[] : [];
    if (seeds.length === 0) fail('seed-missing');
    if (seeds.some(seed => typeof seed !== 'string' || !registeredSeeds.includes(seed))) fail('seed-unregistered');
    if (!isLoopbackOrigin(source.origin)) fail('source-not-local');
    if (!matches(LEASE_PROJECT_RE, source.leaseProjectId)) fail('lease-invalid');
  } else if (source.kind === 'demo-file') {
    if (!isLoopbackOrigin(source.origin)) fail('source-not-local');
    if (!matches(SHA256_RE, source.demoSha256)) fail('demo-mismatch');
    if (media.kind === 'demo' && source.demoSha256 !== media.sha256) fail('demo-mismatch');
  }

  if (!matches(HEAD_RE, r.headSha)) fail('head-invalid');
  else if (expectedHeadSha !== null && r.headSha !== expectedHeadSha) fail('head-stale');
  if (!matches(HOST_ID_RE, r.hostId)) fail('host-invalid');
  if (typeof r.capturedAt !== 'string' || Number.isNaN(Date.parse(r.capturedAt))) fail('captured-at');
  if (typeof r.worktreeClean !== 'boolean' || (requireClean && r.worktreeClean !== true)) fail('worktree-dirty');

  if (media.kind === 'screenshot' || media.kind === 'clip') {
    if (!positiveInteger(media.width) || !positiveInteger(media.height)) fail('dimensions');
  }
  if (media.kind === 'clip') {
    if (!positiveInteger(media.durationMs) || typeof media.trimmed !== 'boolean') fail('dimensions');
    // Loose comparisons, as the vendored module's: a number written as text still counts.
    if (Number(media.bytes) > uploadLimitBytes) fail('clip-oversized');
    if (Number(media.durationMs) > maxDurationMs) fail('clip-too-long');
  }
  return { ok: reasons.length === 0, reasons };
}
