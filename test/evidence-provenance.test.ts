/**
 * NM-3461 (FV-18): the plugin checks a preview provenance record exactly as npi-manager's own
 * `scripts/dev/lib/preview-provenance.mjs` does. That file is vendored unchanged in
 * `test/fixtures/preview-provenance.mjs`, pinned by its SHA-256 at npi-manager 47f6bbd (Canapa PR
 * #4519), and every case here runs through both: the same record and bytes give the same verdict and
 * the same reason codes.
 *
 * The vendored copy reads the media from a file; the plugin checks bytes it downloaded from BB Tasks.
 * A case with no file is a missing download.
 */
import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  CLIP_MAX_DURATION_MS, CLIP_UPLOAD_LIMIT_BYTES, MEDIA_KINDS, PROVENANCE_SCHEMA, PROVENANCE_VERSION, verifyProvenance,
} from '../src/evidence/provenance.ts';
import { PREVIEW_SEEDS } from '../src/evidence/seeds.ts';
import { syntheticScreenshot } from '../src/discord/png.ts';
import * as upstream from './fixtures/preview-provenance.mjs';

const UPSTREAM_SHA256 = 'b863ae58562ef559bb68037de05d688a3cf6d43e131f9f3b2b67fa1cbeacb136';
const UPSTREAM = new URL('./fixtures/preview-provenance.mjs', import.meta.url);

type Json = Record<string, unknown>;

const SEEDS = ['seedClients', 'seedLedgerCogs', 'seedNpiItems'];
const HEAD = 'a'.repeat(40);
const sha = (bytes: Uint8Array | string) => createHash('sha256').update(bytes).digest('hex');
const PNG = syntheticScreenshot('after', 64, 40);
function mp4(size = 96): Uint8Array {
  const bytes = new Uint8Array(size);
  new DataView(bytes.buffer).setUint32(0, 24);
  bytes.set(new TextEncoder().encode('ftypisom'), 4);
  return bytes;
}
const HTML = new TextEncoder().encode('<!doctype html><title>Demo</title><button>Save</button>');

function seeded(over: Json = {}): Json {
  return { kind: 'seeded-preview', seeds: ['seedClients'], leaseProjectId: 'npi-task-0123456789ab', origin: 'http://127.0.0.1:33123', target: 'web', sessionId: '463a52f6-b7e4-4bfa-9aa6-49bed3385b60', ...over };
}

/** A record as `writePreviewProvenance` writes it, signed by the vendored digest. */
function record(kind: 'screenshot' | 'clip' | 'demo', bytes: Uint8Array, over: { media?: Json; source?: Json; top?: Json } = {}): Json {
  const contentType = kind === 'screenshot' ? 'image/png' : kind === 'clip' ? 'video/mp4' : 'text/html';
  const media: Json = {
    kind, fileName: `capture.${kind === 'screenshot' ? 'png' : kind === 'clip' ? 'mp4' : 'html'}`, path: `/Users/someone/captures/capture-${kind}`,
    contentType, sha256: sha(bytes), bytes: bytes.length,
    ...(kind !== 'demo' ? { width: 1280, height: 800 } : {}),
    ...(kind === 'clip' ? { durationMs: 4200, trimmed: false, encoding: { codec: 'h264', crf: 28, maxWidth: 1920, fps: 15, attempt: 1 } } : {}),
    ...over.media,
  };
  const source = kind === 'screenshot' || (kind === 'clip' && !over.source?.demoSha256)
    ? seeded(over.source)
    : { kind: 'demo-file', origin: 'http://127.0.0.1:41234', demoFileName: 'demo.html', demoSha256: sha(HTML), ...over.source };
  const r: Json = { schema: upstream.PROVENANCE_SCHEMA, version: 1, media, source, headSha: HEAD, worktreeClean: true, hostId: 'host_pydcdtbarb', capturedAt: '2026-12-10T12:00:00.000Z', tool: 'scripts/dev/preview-capture.mjs', ...over.top };
  r.digest = upstream.provenanceDigest(r);
  return r;
}
/** The same record edited after it was signed. */
const edited = (r: Json, patch: (r: Json) => void): Json => { const copy = structuredClone(r); patch(copy); return copy; };

function workspace(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'evidence-parity-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('the vendored provenance module is npi-manager\'s, unchanged', () => {
  assert.equal(sha(readFileSync(UPSTREAM)), UPSTREAM_SHA256);
});

test('the plugin and npi-manager agree on the schema, its kinds and its limits', () => {
  assert.equal(PROVENANCE_SCHEMA, upstream.PROVENANCE_SCHEMA);
  assert.equal(PROVENANCE_VERSION, upstream.PROVENANCE_VERSION);
  assert.deepEqual([...MEDIA_KINDS], [...upstream.MEDIA_KINDS]);
  assert.equal(CLIP_UPLOAD_LIMIT_BYTES, upstream.CLIP_UPLOAD_LIMIT_BYTES);
  assert.equal(CLIP_MAX_DURATION_MS, upstream.CLIP_MAX_DURATION_MS);
});

test('every record, valid or not, gets the same verdict and reason codes from the plugin as from npi-manager', (t) => {
  const dir = workspace(t);
  const shot = record('screenshot', PNG);
  const clip = record('clip', mp4());
  const demo = record('demo', HTML);
  const demoClip = record('clip', mp4(128), { source: { demoSha256: sha(HTML) } });
  const cases: [string, unknown, Uint8Array | null, Json?][] = [
    ['a valid screenshot', shot, PNG],
    ['a valid clip', clip, mp4()],
    ['a valid demo', demo, HTML],
    ['a valid demo clip', demoClip, mp4(128)],
    ['no record', null, PNG],
    ['a record that is not an object', 'record', PNG],
    ['an empty object', {}, PNG],
    ['no file', shot, null],
    ['an edited record', edited(shot, r => { (r.source as Json).seeds = ['seedNpiItems']; }), PNG],
    ['another schema', record('screenshot', PNG, { top: { schema: 'someone/else' } }), PNG],
    ['another version', record('screenshot', PNG, { top: { version: 2 } }), PNG],
    ['other bytes', shot, syntheticScreenshot('before', 64, 40)],
    ['bytes one longer', shot, new Uint8Array([...PNG, 0])],
    ['a JPEG named as PNG', record('screenshot', new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 1, 2])), new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 1, 2])],
    ['an unknown kind', record('screenshot', PNG, { media: { kind: 'gif' } }), PNG],
    ['a screenshot from a demo file', record('screenshot', PNG, { source: { kind: 'demo-file' } }), PNG],
    ['no seeds', record('screenshot', PNG, { source: { seeds: [] } }), PNG],
    ['an unregistered seed', record('screenshot', PNG, { source: { seeds: ['seedProductionDump'] } }), PNG],
    ['a seed that is not a name', record('screenshot', PNG, { source: { seeds: [7] } }), PNG],
    ['a remote origin', record('screenshot', PNG, { source: { origin: 'https://app.example.com' } }), PNG],
    ['an origin with a path', record('screenshot', PNG, { source: { origin: 'http://127.0.0.1:33123/x' } }), PNG],
    ['localhost', record('screenshot', PNG, { source: { origin: 'http://localhost:4000' } }), PNG],
    ['IPv6 loopback', record('screenshot', PNG, { source: { origin: 'http://[::1]:4000' } }), PNG],
    ['an origin that is not text', record('screenshot', PNG, { source: { origin: ['http://127.0.0.1:1'] } }), PNG],
    ['a production lease', record('screenshot', PNG, { source: { leaseProjectId: 'npi-production' } }), PNG],
    ['a dirty worktree', record('screenshot', PNG, { top: { worktreeClean: false } }), PNG],
    ['a dirty worktree, allowed', record('screenshot', PNG, { top: { worktreeClean: false } }), PNG, { requireClean: false }],
    ['a stale head', shot, PNG, { expectedHeadSha: 'b'.repeat(40) }],
    ['the expected head', shot, PNG, { expectedHeadSha: HEAD }],
    ['no head', record('screenshot', PNG, { top: { headSha: 'main' } }), PNG],
    ['another host shape', record('screenshot', PNG, { top: { hostId: 'peters-mini' } }), PNG],
    ['no capture time', record('screenshot', PNG, { top: { capturedAt: 'yesterday' } }), PNG],
    ['no dimensions', record('screenshot', PNG, { media: { width: 0 } }), PNG],
    ['a clip with no duration', record('clip', mp4(), { media: { durationMs: undefined } }), mp4()],
    ['a clip over the upload limit', record('clip', mp4(), { media: { bytes: 9 * 1024 * 1024 } }), mp4()],
    ['a clip over the upload limit, with a higher limit', record('clip', mp4(), { media: { bytes: 9 * 1024 * 1024 } }), mp4(), { uploadLimitBytes: Number.POSITIVE_INFINITY }],
    ['a clip too long', record('clip', mp4(), { media: { durationMs: 61_000 } }), mp4()],
    ['a clip whose numbers are text', record('clip', mp4(), { media: { durationMs: '90000', bytes: '96' } }), mp4()],
    ['a demo whose source names other bytes', record('demo', HTML, { source: { demoSha256: 'c'.repeat(64) } }), HTML],
    ['a demo source with no digest', record('demo', HTML, { source: { demoSha256: 'nope' } }), HTML],
    ['a demo with a null byte', record('demo', new Uint8Array([60, 0, 62]), { source: { demoSha256: sha(new Uint8Array([60, 0, 62])) } }), new Uint8Array([60, 0, 62])],
  ];
  for (const [name, r, bytes, options = {}] of cases) {
    const file = bytes ? join(dir, `${name.replace(/\W+/g, '-')}.bin`) : join(dir, 'missing.bin');
    if (bytes) writeFileSync(file, bytes);
    const theirs = upstream.verifyPreviewProvenance(r, { registeredSeeds: SEEDS, file, ...options });
    const ours = verifyProvenance(r, bytes, { registeredSeeds: SEEDS, ...options });
    assert.deepEqual(ours, theirs, name);
  }
});

test('like npi-manager\'s, the check refuses to run without a fixture registry', () => {
  assert.throws(() => verifyProvenance(record('screenshot', PNG), PNG, { registeredSeeds: undefined as never }), /registeredSeeds/);
});

test('the plugin\'s fixture registry names only seed fixtures, and the ones a capture uses', () => {
  assert.ok(PREVIEW_SEEDS.length > 0);
  for (const seed of PREVIEW_SEEDS) assert.match(seed, /^seed[A-Z][A-Za-z0-9]+$/);
  for (const seed of SEEDS) assert.ok(PREVIEW_SEEDS.includes(seed), seed);
  assert.equal(new Set(PREVIEW_SEEDS).size, PREVIEW_SEEDS.length);
});
