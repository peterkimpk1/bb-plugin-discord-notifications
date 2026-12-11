/**
 * A run's evidence as Discord messages (NM-3461, FV-18). Pure: no network, no files.
 *
 * The first message says what was checked and what was not posted, in fixed sentences: counts and
 * reasons, never the name, path, seed, lease or host of a file it did not post. It carries the files,
 * a demo's clip first so a phone shows the clip, then the demo file, then other clips and screenshots.
 * Files that do not fit one message (ten at most, and Discord's request size) follow in more messages.
 * A file's name is the one its record gives, reduced to letters, digits, dots, dashes and underscores;
 * a name the sealer or the run-text rules would change goes under a fixed one instead (`clip.mp4`).
 * Its alt text is fixed.
 */
import { LIMITS, POLICY } from '../discord/limits.ts';
import { finalText } from '../discord/format.ts';
import { redactRunText } from '../discord/safety.ts';
import type { DiscordFile, DiscordPayload, PayloadWrite, WebhookBody } from '../discord/types.ts';
import type { Sealer } from '../egress.ts';
import type { Evidence, Held, Shown, Why } from './collect.ts';
import { sha256Hex, type MediaKind } from './provenance.ts';

const MIB = 1024 * 1024;
const EXTENSION: Record<string, string> = { 'image/png': 'png', 'image/jpeg': 'jpg', 'video/mp4': 'mp4', 'text/html': 'html' };
const NOUN: Record<MediaKind, string> = { screenshot: 'screenshot', clip: 'clip', demo: 'demo file' };

/** How many files a reason covers, as a reader says it: one, then more than one. */
const SAYS: Record<Exclude<Why, 'oversized'>, [string, string]> = {
  'no-record': ['has no provenance record', 'have no provenance record'],
  'invalid-record': ['has an invalid provenance record', 'have an invalid provenance record'],
  mismatch: ['does not match its provenance record', 'do not match their provenance records'],
  'not-seeded': ['is not from a seeded preview', 'are not from a seeded preview'],
  'not-local': ['is not from a local preview lease', 'are not from a local preview lease'],
  uncommitted: ['was captured from uncommitted changes', 'were captured from uncommitted changes'],
  'too-long': ['is longer than a minute', 'are longer than a minute'],
  // Never what the text was, or how it was written.
  unsealed: ['holds text that cannot be posted safely', 'hold text that cannot be posted safely'],
  unreadable: ['could not be read', 'could not be read'],
  pair: ['belongs with a clip or demo file that was withheld', 'belong with a clip or demo file that was withheld'],
};
const ORDER = Object.keys(SAYS) as Exclude<Why, 'oversized'>[];

/** Lines naming one re-encoded or skipped file each, before the rest are counted in one line. */
const EACH = 3;

const mib = (bytes: number) => `${Math.round((bytes / MIB) * 10) / 10} MiB`;
/** "a 9 MiB", "an 8 MiB", "an 11 MiB". */
const aSize = (bytes: number) => { const size = mib(bytes); return `${/^(?:8|1[18](?!\d))/.test(size) ? 'an' : 'a'} ${size}`; };
const seconds = (ms: number | null) => `${Math.max(1, Math.round((ms ?? 0) / 1000))} s`;

function description(s: Shown): string {
  if (s.kind === 'demo') return 'Self-contained HTML demo';
  if (s.kind === 'clip') return s.demo ? `Screen recording of the HTML demo, ${seconds(s.durationMs)}` : `Screen recording from a seeded local preview, ${seconds(s.durationMs)}`;
  return s.proof === 'visual-render' ? 'Screenshot checked by the visual-render attestation' : 'Screenshot from a seeded local preview';
}

/** The stem a file goes under when its own name is empty or holds anything the checks would change. */
const FALLBACK: Record<MediaKind, string> = { screenshot: 'screenshot', clip: 'clip', demo: 'demo' };

/**
 * The name a file is uploaded under: its own, reduced, with the extension its content type gives. A
 * name is never sent part redacted: when the sealer or the run-text rules would change it, before or
 * after it is reduced, the file goes under its kind's name.
 */
function fileName(s: Shown, used: Set<string>, seal: Sealer): string {
  const ext = EXTENSION[s.contentType] ?? 'bin';
  const clean = (text: string) => seal.text(text) === text && redactRunText(text) === text;
  const reduced = s.fileName.replace(/\.[A-Za-z0-9]{1,5}$/, '').replace(/[^A-Za-z0-9._-]+/g, '-').replace(/^[-.]+|[-.]+$/g, '').slice(0, 60);
  const stem = reduced && clean(s.fileName) && clean(reduced) ? reduced : FALLBACK[s.kind];
  let name = `${stem}.${ext}`;
  for (let n = 2; used.has(name.toLowerCase()); n++) name = `${stem}-${n}.${ext}`;
  used.add(name.toLowerCase());
  return name;
}

/**
 * A demo with its clips first, then each clip, then each screenshot: what goes in one message together.
 * A demo takes as many of its clips as one request holds; the rest follow on their own.
 */
function units(shown: Shown[], perRequest: number): Shown[][] {
  const demos = shown.filter(s => s.kind === 'demo').map(demo => {
    const unit = [demo];
    let bytes = demo.data.length;
    for (const clip of shown.filter(s => s.kind === 'clip' && s.demo === demo.sha256)) {
      if (unit.length >= LIMITS.attachmentsPerMessage || bytes + clip.data.length > perRequest) break;
      unit.splice(unit.length - 1, 0, clip);
      bytes += clip.data.length;
    }
    return unit;
  });
  const inDemo = new Set(demos.flat());
  const rest = shown.filter(s => !inDemo.has(s));
  return [...demos, ...rest.filter(s => s.kind === 'clip').map(s => [s]), ...rest.filter(s => s.kind !== 'clip').map(s => [s])];
}

function lines(evidence: Evidence): string[] {
  const { shown, held, limitBytes } = evidence;
  const out = ['**Run evidence**'];
  // A demo and its clip come from a demo file served on a loopback address, with no seed: not a seeded preview.
  const seeded = shown.some(s => s.proof === 'preview' && s.demo === null);
  const captured = shown.some(s => s.proof === 'preview' && s.demo !== null);
  const visual = shown.some(s => s.proof === 'visual-render');
  if (visual && (seeded || captured)) out.push('-# Each file was checked against its provenance record, or the visual-render attestation in the run\'s verification receipt.');
  else if (visual) out.push('-# Each screenshot was checked against the visual-render attestation in the run\'s verification receipt.');
  else if (seeded && captured) out.push('-# Each file came from a seeded local preview or a local capture of a demo file, and was checked against its provenance record.');
  else if (captured) out.push('-# Each file came from a local capture of a demo file and was checked against its provenance record.');
  else if (seeded) out.push('-# Each file came from a seeded local preview and was checked against its provenance record.');
  if (shown.some(s => s.kind === 'demo')) out.push('-# Open the HTML file to try the demo; the clip shows it running.');
  // One line per file up to `EACH`, then one for the rest, so the message stays one message.
  const reencoded = shown.filter(s => s.reencodedFrom !== null);
  for (const s of reencoded.slice(0, EACH)) out.push(`-# The clip was re-encoded from ${mib(s.reencodedFrom!)} to fit Discord's ${mib(limitBytes)} upload limit.`);
  if (reencoded.length > EACH) out.push(`-# ${reencoded.length - EACH} more clips were re-encoded to fit.`);
  const oversized = held.filter(h => h.why === 'oversized');
  for (const h of oversized.slice(0, EACH)) {
    out.push(`-# Skipped ${aSize(h.bytes)} ${NOUN[h.kind]}: it is over Discord's ${mib(limitBytes)} upload limit${h.kind === 'clip' ? ' and could not be re-encoded to fit' : ''}.`);
  }
  if (oversized.length > EACH) out.push(`-# Skipped ${oversized.length - EACH} more files over the upload limit.`);
  const withheld = held.filter((h): h is Held & { why: Exclude<Why, 'oversized'> } => h.why !== 'oversized');
  if (withheld.length > 0) {
    const parts = ORDER.flatMap(why => {
      const n = withheld.filter(h => h.why === why).length;
      return n === 0 ? [] : [`${n} ${SAYS[why][n === 1 ? 0 : 1]}`];
    });
    out.push(`-# Withheld ${withheld.length} file${withheld.length === 1 ? '' : 's'}: ${parts.join(', ')}. Only media with verified provenance is posted.`);
  }
  return out;
}

/** The messages for `evidence`, and the bytes each file's `ref` names; null when there is nothing to say. */
export function evidencePayloads(evidence: Evidence, write: PayloadWrite, seal: Sealer): { payloads: DiscordPayload[]; blobs: Map<string, Uint8Array> } | null {
  if (evidence.shown.length === 0 && evidence.held.length === 0) return null;
  const perRequest = LIMITS.requestBytes - POLICY.requestHeadroom;
  const used = new Set<string>();
  const blobs = new Map<string, Uint8Array>();
  const groups: Shown[][] = [];
  let group: Shown[] = [];
  let bytes = 0;
  for (const unit of units(evidence.shown, perRequest)) {
    const size = unit.reduce((n, s) => n + s.data.length, 0);
    if (group.length > 0 && (group.length + unit.length > LIMITS.attachmentsPerMessage || bytes + size > perRequest)) { groups.push(group); group = []; bytes = 0; }
    group.push(...unit);
    bytes += size;
  }
  if (group.length > 0) groups.push(group);

  const content = finalText(lines(evidence).join('\n'), { seal }).slice(0, LIMITS.content);
  const message = (part: number, files: Shown[], text: string | null): DiscordPayload => {
    const attached: DiscordFile[] = files.map((s, index) => {
      const ref = sha256Hex(s.data);
      blobs.set(ref, s.data);
      return { index, filename: fileName(s, used, seal), description: description(s), contentType: s.contentType, source: { kind: 'image', ref, bytes: s.data.length } };
    });
    const body: WebhookBody = {
      ...(text ? { content: text } : {}), allowed_mentions: { parse: [], users: [] },
      ...(attached.length > 0 ? { attachments: attached.map(f => ({ id: f.index, filename: f.filename, description: f.description! })) } : {}),
    };
    return { part, write, body, files: attached, rootReaction: null };
  };
  const payloads = [message(0, groups[0] ?? [], content), ...groups.slice(1).map((files, i) => message(i + 1, files, null))];
  return { payloads, blobs };
}
