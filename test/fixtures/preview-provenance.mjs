/**
 * Provenance records for preview evidence (NM-3461, FV-18).
 *
 * Text can be redacted; pixels cannot. So a screenshot, clip or demo file is
 * shared outside this machine only when a record written by
 * `scripts/dev/preview-capture.mjs` vouches that it came from a seeded local
 * preview (or from a self-contained demo file served on loopback). The record
 * sits beside the media as `<file>.provenance.json`.
 *
 * Schema `npi-manager/preview-provenance`, version 1:
 *
 *   {
 *     schema: 'npi-manager/preview-provenance', version: 1,
 *     media: {
 *       kind: 'screenshot' | 'clip' | 'demo',
 *       fileName, path, contentType, sha256, bytes,
 *       width, height,                       // screenshot and clip
 *       durationMs, trimmed, encoding,       // clip only
 *     },
 *     source:
 *       | { kind: 'seeded-preview', seeds: [fixture...], leaseProjectId: 'npi-task-<12 hex>',
 *           origin: 'http://127.0.0.1:<port>', target: 'web' | 'phone', sessionId }
 *       | { kind: 'demo-file', origin: 'http://127.0.0.1:<port>', demoFileName, demoSha256 },
 *     headSha, worktreeClean, hostId, capturedAt, tool,
 *     digest: 'sha256:<hex of the canonical record without digest>',
 *   }
 *
 * The digest catches an edited record; it is not a signature. Anyone who can
 * write the file can recompute it. The threat it answers is real data leaking
 * by accident, not a hostile local agent.
 *
 * This module imports only Node built-ins so another repository, such as the
 * Discord notifications plugin, can vendor it unchanged and run the same
 * checks. The caller supplies the fixture registry; verification refuses to
 * run without one.
 */

import { createHash } from 'node:crypto'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'

export const PROVENANCE_SCHEMA = 'npi-manager/preview-provenance'
export const PROVENANCE_VERSION = 1
export const PROVENANCE_TOOL = 'scripts/dev/preview-capture.mjs'
export const MEDIA_KINDS = Object.freeze(['screenshot', 'clip', 'demo'])
/** Under Discord's 10 MiB attachment limit, with room for the message and a demo file. */
export const CLIP_UPLOAD_LIMIT_BYTES = 8 * 1024 * 1024
/** The longest clip a record may describe; the recorder's own cap is lower. */
export const CLIP_MAX_DURATION_MS = 60_000

const CONTENT_TYPES = Object.freeze({
  screenshot: Object.freeze(['image/png', 'image/jpeg']),
  clip: Object.freeze(['video/mp4']),
  demo: Object.freeze(['text/html']),
})
const SOURCE_KINDS = Object.freeze({
  screenshot: Object.freeze(['seeded-preview']),
  clip: Object.freeze(['seeded-preview', 'demo-file']),
  demo: Object.freeze(['demo-file']),
})
const SHA256_RE = /^[a-f0-9]{64}$/
const HEAD_RE = /^[a-f0-9]{40}$/
const LEASE_PROJECT_RE = /^npi-task-[a-f0-9]{12}$/
const HOST_ID_RE = /^host_[a-z0-9]+$/
const LOOPBACK_HOSTNAMES = new Set(['127.0.0.1', 'localhost', '[::1]'])

export function provenancePathFor(mediaPath) {
  return `${mediaPath}.provenance.json`
}

export function sha256Hex(bytes) {
  return createHash('sha256').update(bytes).digest('hex')
}

/** Stable JSON: object keys sorted at every depth, so the digest never depends on key order. */
function canonicalJson(value) {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`
  if (value && typeof value === 'object') {
    return `{${Object.keys(value)
      .filter((key) => value[key] !== undefined)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`)
      .join(',')}}`
  }
  return JSON.stringify(value)
}

export function provenanceDigest(record) {
  const rest = { ...(record ?? {}) }
  delete rest.digest
  return `sha256:${sha256Hex(canonicalJson(rest))}`
}

/** True when the bytes start the way the content type says they should. */
function bytesMatchContentType(bytes, contentType) {
  switch (contentType) {
    case 'image/png':
      return bytes.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex'))
    case 'image/jpeg':
      return bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff
    case 'video/mp4':
      return bytes.subarray(4, 8).toString('latin1') === 'ftyp'
    case 'text/html':
      return !bytes.includes(0)
    default:
      return false
  }
}

function isLoopbackOrigin(origin) {
  try {
    const url = new URL(origin)
    return url.protocol === 'http:' && LOOPBACK_HOSTNAMES.has(url.hostname.toLowerCase()) && url.origin === origin
  } catch {
    return false
  }
}

const positiveInteger = (value) => Number.isInteger(value) && value > 0

/**
 * Check a record against its media file. Returns `{ ok, reasons }`, where each
 * reason is a stable code a reader can map to a message:
 * provenance-missing, schema, version, digest, kind, source-kind, file-missing,
 * bytes-mismatch, sha256-mismatch, content-type-mismatch, seed-missing,
 * seed-unregistered, source-not-local, lease-invalid, demo-mismatch,
 * head-invalid, head-stale, host-invalid, captured-at, worktree-dirty,
 * dimensions, clip-oversized, clip-too-long.
 *
 * `file` overrides `record.media.path`, for a copy that moved. `requireClean`
 * defaults to true: media from uncommitted code does not show the head it names.
 */
export function verifyPreviewProvenance(
  record,
  {
    file = record?.media?.path,
    registeredSeeds,
    expectedHeadSha = null,
    requireClean = true,
    uploadLimitBytes = CLIP_UPLOAD_LIMIT_BYTES,
    maxDurationMs = CLIP_MAX_DURATION_MS,
  } = {}
) {
  if (!Array.isArray(registeredSeeds)) {
    throw new Error('verifyPreviewProvenance needs registeredSeeds, the local preview fixture registry')
  }
  if (!record || typeof record !== 'object') return { ok: false, reasons: ['provenance-missing'] }
  const reasons = []
  const fail = (code) => {
    if (!reasons.includes(code)) reasons.push(code)
  }
  const media = record.media && typeof record.media === 'object' ? record.media : {}
  const source = record.source && typeof record.source === 'object' ? record.source : {}

  if (record.schema !== PROVENANCE_SCHEMA) fail('schema')
  if (record.version !== PROVENANCE_VERSION) fail('version')
  if (record.digest !== provenanceDigest(record)) fail('digest')
  const kindKnown = MEDIA_KINDS.includes(media.kind)
  if (!kindKnown) fail('kind')
  if (kindKnown && !SOURCE_KINDS[media.kind].includes(source.kind)) fail('source-kind')
  if (kindKnown && !CONTENT_TYPES[media.kind].includes(media.contentType)) fail('content-type-mismatch')

  if (typeof file !== 'string' || !existsSync(file)) {
    fail('file-missing')
  } else {
    const bytes = readFileSync(file)
    if (bytes.length !== media.bytes) fail('bytes-mismatch')
    if (!SHA256_RE.test(media.sha256 ?? '') || sha256Hex(bytes) !== media.sha256) fail('sha256-mismatch')
    if (!bytesMatchContentType(bytes, media.contentType)) fail('content-type-mismatch')
  }

  if (source.kind === 'seeded-preview') {
    const seeds = Array.isArray(source.seeds) ? source.seeds : []
    if (seeds.length === 0) fail('seed-missing')
    if (seeds.some((seed) => typeof seed !== 'string' || !registeredSeeds.includes(seed))) fail('seed-unregistered')
    if (!isLoopbackOrigin(source.origin)) fail('source-not-local')
    if (!LEASE_PROJECT_RE.test(source.leaseProjectId ?? '')) fail('lease-invalid')
  } else if (source.kind === 'demo-file') {
    if (!isLoopbackOrigin(source.origin)) fail('source-not-local')
    if (!SHA256_RE.test(source.demoSha256 ?? '')) fail('demo-mismatch')
    if (media.kind === 'demo' && source.demoSha256 !== media.sha256) fail('demo-mismatch')
  }

  if (!HEAD_RE.test(record.headSha ?? '')) fail('head-invalid')
  else if (expectedHeadSha !== null && record.headSha !== expectedHeadSha) fail('head-stale')
  if (!HOST_ID_RE.test(record.hostId ?? '')) fail('host-invalid')
  if (typeof record.capturedAt !== 'string' || Number.isNaN(Date.parse(record.capturedAt))) fail('captured-at')
  if (typeof record.worktreeClean !== 'boolean' || (requireClean && record.worktreeClean !== true)) fail('worktree-dirty')

  if (media.kind === 'screenshot' || media.kind === 'clip') {
    if (!positiveInteger(media.width) || !positiveInteger(media.height)) fail('dimensions')
  }
  if (media.kind === 'clip') {
    if (!positiveInteger(media.durationMs) || typeof media.trimmed !== 'boolean') fail('dimensions')
    if (media.bytes > uploadLimitBytes) fail('clip-oversized')
    if (media.durationMs > maxDurationMs) fail('clip-too-long')
  }
  return { ok: reasons.length === 0, reasons }
}

/**
 * Build the record for `file`, verify it, and write it beside the file once.
 * A record that would fail verification is never written. A dirty worktree
 * is recorded, not refused: the reader decides.
 */
export function writePreviewProvenance({
  kind,
  file,
  contentType,
  width,
  height,
  durationMs,
  trimmed,
  encoding,
  source,
  headSha,
  worktreeClean,
  hostId,
  capturedAt = new Date().toISOString(),
  registeredSeeds,
  uploadLimitBytes = CLIP_UPLOAD_LIMIT_BYTES,
}) {
  const absolute = path.resolve(file)
  const bytes = readFileSync(absolute)
  const media = {
    kind,
    fileName: path.basename(absolute),
    path: absolute,
    contentType,
    sha256: sha256Hex(bytes),
    bytes: bytes.length,
    ...(kind === 'screenshot' || kind === 'clip' ? { width, height } : {}),
    ...(kind === 'clip' ? { durationMs, trimmed, encoding } : {}),
  }
  const record = {
    schema: PROVENANCE_SCHEMA,
    version: PROVENANCE_VERSION,
    media,
    source,
    headSha,
    worktreeClean,
    hostId,
    capturedAt,
    tool: PROVENANCE_TOOL,
  }
  record.digest = provenanceDigest(record)
  const verdict = verifyPreviewProvenance(record, { file: absolute, registeredSeeds, requireClean: false, uploadLimitBytes })
  if (!verdict.ok) {
    throw new Error(`Refusing to write provenance for ${media.fileName}: ${verdict.reasons.join(', ')}`)
  }
  const recordPath = provenancePathFor(absolute)
  if (existsSync(recordPath)) throw new Error(`Provenance for ${media.fileName} already exists`)
  writeFileSync(recordPath, `${JSON.stringify(record, null, 2)}\n`, { mode: 0o644, flag: 'wx' })
  return { record, path: recordPath }
}

export function readPreviewProvenance(recordPath) {
  return JSON.parse(readFileSync(recordPath, 'utf8'))
}
