/**
 * NM-3461 (FV-18): a run's screen recording, screenshots and self-contained HTML demo reach the team
 * feed's post for that run, but only media that proves it came from a seeded local preview or a local
 * capture of a demo file. Text can be redacted; pixels cannot. Everything else is withheld, and the
 * post says so.
 *
 * Factory, BB Tasks and Discord are fakes. Factory's `runs_list` answer is built here in its
 * contract's shape, the run's task attachments come from `fakes/evidence.ts`, and every Discord
 * request goes to a fake `fetch` that reads multipart bodies, so a test sees the bytes uploaded.
 */
import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createFakePluginHost } from '@get-bb/plugin-sdk/testing';
import { openDatabase } from '../src/db.ts';
import { createOutbox } from '../src/outbox.ts';
import { createDiscordDelivery } from '../src/discord/delivery.ts';
import { createLimiter } from '../src/discord/limiter.ts';
import { syntheticScreenshot } from '../src/discord/png.ts';
import { webhookId } from '../src/discord/webhook.ts';
import { createRunEvidence, type ClipShrinker } from '../src/evidence/collect.ts';
import { ffmpegShrinker } from '../src/evidence/clip.ts';
import { passesSealer } from '../src/evidence/sealed.ts';
import { createTeamFeed, teamFeedTarget } from '../src/team-feed/store.ts';
import { sealer } from './fakes/seal.ts';
import {
  CAPTURE_DIR, HOST_ID, LEASE, ORIGIN, RUN_TEXT_LEAKS, SHOPIFY_TOKEN, clip, demo, designDemo, fakeTasks, mp4, page, receipt, receiptFile,
  recordFile, recordOf, screenshot, sha, sign, withPngText, type TaskFile,
} from './fakes/evidence.ts';

const HOOK_ID = '223456789012345678';
const HOOK_TOKEN = 'team-feed-hook-token-0123456789abcdef';
const HOOK = `https://discord.com/api/webhooks/${HOOK_ID}/${HOOK_TOKEN}`;
const PR_URL = 'https://github.com/peterkimpk1/NPI-manager/pull/4519';
const T0 = 1_800_000_000_000;
const MIB = 1024 * 1024;
const signal = new AbortController().signal;
/** Every attachment on a task was made while its run worked. */
const DURING_RUN = new Date(T0 + 2_000).toISOString();

type Json = Record<string, unknown>;
/** The host's ffmpeg, for the one test that runs it; the others never need it. */
const FFMPEG = (process.env.PATH ?? '').split(':').map(dir => join(dir, 'ffmpeg')).find(file => existsSync(file)) ?? null;

/** One run in the shape of Factory's `RunSummary`. */
function run(over: Json = {}): Json {
  return {
    rootId: 'thr_a1', title: 'Show the save flow', taskKey: 'NM-3461', projectId: 'proj_npi', projectName: 'npi-manager', hostLabel: 'mini',
    startedAt: T0 + 1_000, lastActiveAt: T0 + 2_000, lastEventAt: T0 + 2_000, starter: { kind: 'you', label: 'Peter' },
    status: 'running', statusReason: 'Now in Build', since: null, failedAt: null, endedAt: null, threadCount: 1, stage: 'build',
    pr: null, workItems: null, partOf: null, outcome: null, reviewRounds: 0,
    seats: [{ model: 'claude-opus-5-5', reasoning: 'xhigh', agents: 1 }], branch: 'feat/NM-3461-evidence', requestedBy: null,
    ...over,
  };
}
const pr = (state = 'open') => ({ number: 4519, url: PR_URL, title: 'Capture preview evidence', state, inMergeQueue: false, updatedAt: null,
  checks: { state: 'passing', total: 3, passed: 3, failed: 0, pending: 0 } });
function factory(runs: Json[], now: number): Json {
  return {
    now, runs, sources: { indexedAt: now, threads: runs.length, pendingThreads: 0, unavailable: [] },
    checkIns: { decisions: [], inProgress: [], statusMoves: [], gatesKnown: false, gatesCheckedAt: null },
  };
}

interface Upload { name: string; type: string; bytes: Uint8Array }
interface Call { method: string; threadId: string | null; body: Json; uploads: Upload[]; raw: string; id: string | null }

/** A forum channel's webhook as Discord answers it, reading each multipart body whole. */
function fakeForum() {
  const calls: Call[] = [];
  let next = 900_000_000_000_000_000n;
  const fetch = async (url: string | URL | Request, init?: RequestInit) => {
    const u = new URL(String(url));
    let body: Json = {};
    const uploads: Upload[] = [];
    if (typeof init?.body === 'string') body = JSON.parse(init.body) as Json;
    else if (init?.body instanceof FormData) {
      for (const [key, value] of init.body.entries()) {
        if (key === 'payload_json') body = JSON.parse(typeof value === 'string' ? value : await value.text()) as Json;
        else if (typeof value !== 'string') uploads.push({ name: value.name, type: value.type, bytes: new Uint8Array(await value.arrayBuffer()) });
      }
    }
    // What Discord is told: the body and the file names. The URL carries the webhook's own token.
    const raw = `${JSON.stringify(body)} ${uploads.map(f => f.name).join(' ')}`;
    const call: Call = { method: init?.method ?? 'GET', threadId: u.searchParams.get('thread_id'), body, uploads, raw, id: null };
    calls.push(call);
    if (init?.method === 'PATCH') return Response.json({ id: /messages\/(\d+)/.exec(u.pathname)![1], channel_id: call.threadId ?? '1' });
    call.id = String(++next);
    return Response.json({ id: call.id, channel_id: body.thread_name ? call.id : call.threadId ?? '1' });
  };
  /** The run's forum post: the create that named a thread. Its thread shares its id. */
  const post = () => calls.find(c => c.method === 'POST' && typeof c.body.thread_name === 'string');
  /** Messages posted in the run's post, after its create. */
  const inPost = () => { const p = post(); return p ? calls.filter(c => c.method === 'POST' && c.threadId === p.id) : []; };
  return { calls, fetch, post, inPost };
}

/**
 * The team feed on the plugin's real database and outbox, its forum webhook resolved as the plugin
 * resolves it, with evidence read from `files` on each run's task.
 */
async function setup(t: TestContext, files: Record<string, TaskFile[]>, options: { on?: boolean; shrink?: ClipShrinker | null } = {}) {
  const { bb, harness } = createFakePluginHost({ pluginId: 'discord-notifications' });
  t.after(() => harness.lifecycle.dispose());
  const db = openDatabase(bb);
  const seal = sealer([], [HOOK_TOKEN]);
  const outbox = createOutbox(bb, seal);
  const forum = fakeForum();
  t.mock.method(globalThis, 'fetch', forum.fetch);
  const limiter = createLimiter(db);
  const current = { enabled: true, url: HOOK };
  const delivery = createDiscordDelivery(bb, outbox, { seal, resolve: name => teamFeedTarget(name, current, limiter) });
  const tasks = fakeTasks(files, () => DURING_RUN);
  const shrinks: number[] = [];
  const shrink: ClipShrinker | null = options.shrink === undefined ? null
    : options.shrink && (async (bytes, limit, s) => { shrinks.push(limit); return options.shrink!(bytes, limit, s); });
  const evidence = createRunEvidence({ db, seal, attachments: tasks.source, shrink, on: () => options.on ?? true });
  const feed = createTeamFeed({ db, seal, delivery, webhookId: () => webhookId(current.url), evidence });
  const drain = async () => {
    for (let i = 0; i < 100; i++) if ((await delivery.deliverNext(signal)).id === null) return;
    throw new Error('the queue did not drain');
  };
  /** One read of Factory, the evidence pass the plugin runs after it, and every send it queued. */
  const poll = async (runs: Json[], now: number) => {
    feed.observe(factory(runs, now));
    const queued = await feed.evidence(signal);
    await drain();
    return queued;
  };
  const rows = () => db.prepare("SELECT id, status, error FROM notices WHERE lane LIKE 'run:team-feed:%' ORDER BY rowid").all() as { id: string; status: string; error: string | null }[];
  return { db, feed, forum, tasks, poll, rows, shrinks, drain };
}

/** The baseline, then the run starting after it: its forum post is created. */
async function started(s: Awaited<ReturnType<typeof setup>>, over: Json = {}) {
  await s.poll([], T0);
  await s.poll([run(over)], T0 + 5_000);
  assert.ok(s.forum.post(), 'the run has its post');
}

/** The messages in the run's post that carry its evidence. */
const evidenceIn = (s: Awaited<ReturnType<typeof setup>>) => s.forum.inPost().filter(c => /Run evidence/.test(String(c.body.content ?? '')));

/** Nothing a record holds about where it was captured reaches Discord: no host path, lease, host, origin or token. */
function assertNothingLeaks(s: Awaited<ReturnType<typeof setup>>) {
  for (const call of s.forum.calls) {
    for (const leak of [CAPTURE_DIR, '/Users/', LEASE, HOST_ID, ORIGIN, '127.0.0.1', HOOK_TOKEN, 'provenance.json', 'seedClients']) {
      assert.ok(!call.raw.includes(leak), `Discord was sent "${leak}": ${call.raw}`);
    }
  }
}

test('media with no provenance, or with a tampered or invalid record, is never uploaded, and the run\'s post says it was withheld', async (t) => {
  const shotA = syntheticScreenshot('after', 320, 200);
  const shotB = syntheticScreenshot('before', 320, 200);
  const flow = mp4(4096);
  const tampered = recordOf('clip', 'flow.mp4', flow);
  (tampered.source as Json).seeds = ['seedNpiItems'];
  const s = await setup(t, {
    'NM-3461': [
      // No record at all.
      { name: 'plain.png', mime: 'image/png', data: syntheticScreenshot('after', 340, 200) },
      // A record edited after it was written: its digest no longer matches.
      { name: 'flow.mp4', mime: 'video/mp4', data: flow }, recordFile('flow.mp4', tampered),
      // Other pixels than the record names.
      { name: 'swapped.png', mime: 'image/png', data: shotB }, recordFile('swapped.png', recordOf('screenshot', 'swapped.png', shotA)),
      // Valid records that vouch for the wrong source.
      ...screenshot('unseeded.png', syntheticScreenshot('after', 300, 200), { source: { seeds: ['seedProductionDump'] } }),
      ...screenshot('remote.png', syntheticScreenshot('after', 310, 200), { source: { origin: 'https://npi.example.com' } }),
      ...screenshot('dirty.png', syntheticScreenshot('after', 330, 200), { top: { worktreeClean: false } }),
    ],
  });
  await started(s);
  const [message, ...more] = evidenceIn(s);
  assert.ok(message, 'the post says what happened to the run\'s media');
  assert.equal(more.length, 0);
  assert.deepEqual(s.forum.calls.flatMap(c => c.uploads), [], 'nothing was uploaded');
  const content = String(message.body.content);
  assert.match(content, /Withheld 6 files/);
  assert.match(content, /1 has no provenance record/);
  assert.match(content, /1 has an invalid provenance record/);
  assert.match(content, /1 does not match its provenance record/);
  assert.match(content, /1 is not from a seeded preview/);
  assert.match(content, /1 is not from a local preview/);
  assert.match(content, /1 was captured from uncommitted changes/);
  assert.match(content, /Only media with verified provenance is posted/);
  for (const name of ['plain', 'flow', 'swapped', 'unseeded', 'remote', 'dirty']) assert.ok(!content.includes(name), `a withheld file is named: ${name}`);
  assertNothingLeaks(s);
  assert.deepEqual(s.rows().map(r => r.status), ['sent', 'sent'], 'the card and the evidence note went');
});

test('a verified screenshot and clip from a seeded local preview are uploaded with their bytes unchanged', async (t) => {
  const shot = syntheticScreenshot('after', 480, 300);
  const flow = mp4(6000);
  const s = await setup(t, { 'NM-3461': [...screenshot('save-flow.png', shot), ...clip('save-flow.mp4', flow)] });
  await started(s);
  const [message] = evidenceIn(s);
  assert.ok(message);
  assert.deepEqual(message.uploads.map(u => [u.name, u.type]), [['save-flow.mp4', 'video/mp4'], ['save-flow.png', 'image/png']], 'the clip leads, so a phone shows it first');
  assert.deepEqual(message.uploads[0]!.bytes, flow);
  assert.deepEqual(message.uploads[1]!.bytes, shot);
  const meta = message.body.attachments as { id: number; filename: string; description?: string }[];
  assert.deepEqual(meta.map(a => a.filename), ['save-flow.mp4', 'save-flow.png']);
  assert.match(meta[0]!.description!, /^Screen recording from a seeded local preview, 4 s$/);
  assert.match(meta[1]!.description!, /^Screenshot from a seeded local preview$/);
  assert.match(String(message.body.content), /^\*\*Run evidence\*\*\n/);
  assert.match(String(message.body.content), /^-# Each file came from a seeded local preview and was checked against its provenance record\.$/m);
  assert.doesNotMatch(String(message.body.content), /Withheld/);
  assert.deepEqual(message.body.allowed_mentions, { parse: [], users: [] });
  assertNothingLeaks(s);
});

test('a record vouches for bytes, not a name: a renamed copy of a verified screenshot goes under its record\'s name', async (t) => {
  const shot = syntheticScreenshot('after', 480, 300);
  const s = await setup(t, { 'NM-3461': [
    { name: 'copy of upload.png', mime: 'image/png', data: shot }, recordFile('saved.png', recordOf('screenshot', 'saved.png', shot)),
  ] });
  await started(s);
  const [message] = evidenceIn(s);
  assert.ok(message);
  assert.deepEqual(message.uploads.map(u => u.name), ['saved.png']);
  assert.deepEqual(message.uploads[0]!.bytes, shot);
  assert.doesNotMatch(String(message.body.content), /Withheld/);
});

test('a self-contained HTML demo is attached with its verified clip, so a phone shows the clip without opening the file', async (t) => {
  const html = page('Save flow demo');
  const film = mp4(5000, 3);
  const s = await setup(t, { 'NM-3461': demo('save-demo', html, film) });
  await started(s);
  const [message] = evidenceIn(s);
  assert.ok(message);
  assert.deepEqual(message.uploads.map(u => [u.name, u.type]), [['save-demo.mp4', 'video/mp4'], ['save-demo.html', 'text/html']]);
  assert.deepEqual(message.uploads[0]!.bytes, film);
  assert.deepEqual(message.uploads[1]!.bytes, html);
  const meta = message.body.attachments as { filename: string; description?: string }[];
  assert.match(meta[0]!.description!, /^Screen recording of the HTML demo, 4 s$/);
  assert.match(meta[1]!.description!, /^Self-contained HTML demo$/);
  assert.match(String(message.body.content), /Open the HTML file to try the demo; the clip shows it running\./);
  // A demo file is served on a loopback address to be captured: it is not a seeded preview (review read 2).
  assert.match(String(message.body.content), /^-# Each file came from a local capture of a demo file and was checked against its provenance record\.$/m);
  assert.doesNotMatch(String(message.body.content), /seeded/);
  assertNothingLeaks(s);
});

test('a demo whose clip fails its check is withheld with the clip, and so is a clip whose demo fails', async (t) => {
  const html = page('Broken pair');
  const goodClip = mp4(5000, 3);
  const pairA = demo('pair-a', html, goodClip);
  // The clip's bytes were replaced after its record was written.
  pairA[2] = { ...pairA[2]!, data: mp4(5000, 9) };
  const otherHtml = page('Unrecorded demo');
  const pairB = demo('pair-b', otherHtml, mp4(5200, 4));
  // The demo has no record.
  pairB.splice(1, 1);
  const s = await setup(t, { 'NM-3461': [...pairA, ...pairB] });
  await started(s);
  const [message] = evidenceIn(s);
  assert.ok(message);
  assert.deepEqual(s.forum.calls.flatMap(c => c.uploads), [], 'no half of either pair was uploaded');
  const content = String(message.body.content);
  assert.match(content, /Withheld 4 files/);
  assert.match(content, /1 does not match its provenance record/);
  assert.match(content, /1 has no provenance record/);
  assert.match(content, /2 belong with a clip or demo file that was withheld/);
  assertNothingLeaks(s);
});

/** A demo's page with `body` in it. */
const htmlWith = (body: string) => new TextEncoder().encode(`<!doctype html><title>Demo</title><main>${body}</main>`);
const bytesOf = (...parts: (Uint8Array | number[] | string)[]) =>
  new Uint8Array(Buffer.concat(parts.map(p => (typeof p === 'string' ? Buffer.from(p, 'latin1') : Buffer.from(p)))));
const HOME = '/Users/peterkim/Projects/npi-manager';
const BEARER = `Bearer ${'Zm9vYmFyYmF6'.repeat(2)}`;
/** A backslash, to write JavaScript escapes out in a test's HTML. */
const BS = String.fromCharCode(92);
const utf16le = (text: string) => Buffer.from(text, 'utf16le');
/** Words in the note that would say what the withheld text was. */
const TELLS = ['peterkim', 'Users', 'Bearer', 'Zm9v', HOOK_TOKEN, 'UTF', 'NUL', 'secret', 'path', 'token', 'encod'];

/**
 * A file is uploaded as its bytes, which the sealer never reads, so text in them must be text the
 * sealer leaves as it is. Each demo here holds text it would change, or hides text from it. HTML with
 * a NUL byte, which all UTF-16 has, already fails npi-manager's own check of its record
 * (`bytesMatchContentType`); `evidence-sealed.test.ts` shows the sealer check refuses it too.
 */
const UNSAFE = 'holds text that cannot be posted safely';
const MISMATCH = 'does not match its provenance record';
const UNSAFE_DEMOS: [string, Uint8Array, string][] = [
  ['a configured secret', htmlWith(`<a href="${HOOK}">The team feed</a>`), UNSAFE],
  ['a home path', htmlWith(`<code>${HOME}/.env.local</code>`), UNSAFE],
  ['a Bearer token', htmlWith(`<pre>Authorization: ${BEARER}</pre>`), UNSAFE],
  ['a home path behind HTML entities', htmlWith('<code>&#47;Users&#47;peterkim&#47;Projects</code>'), UNSAFE],
  ['a home path behind percent escapes', htmlWith('<a href="https://example.com/?from=%2FUsers%2Fpeterkim%2FProjects">notes</a>'), UNSAFE],
  ['a home path behind JavaScript escapes', htmlWith(`<script>const root = "${['', 'Users', 'peterkim', 'Projects'].join(`${BS}u002F`)}";</script>`), UNSAFE],
  ['a home path behind JSON-escaped slashes', htmlWith(String.raw`<script>const root = "\/Users\/peterkim\/Projects";</script>`), UNSAFE],
  ['a UTF-8 byte order mark', bytesOf([0xef, 0xbb, 0xbf], page('Demo')), UNSAFE],
  ['bytes that are not UTF-8', bytesOf('<!doctype html><code>', [0xc0, 0xaf], 'Users', [0xc0, 0xaf], 'peterkim</code>'), UNSAFE],
  ['UTF-16LE text and its byte order mark', bytesOf([0xff, 0xfe], utf16le(`<!doctype html><main>${HOME}</main>`)), MISMATCH],
  ['UTF-16BE text and its byte order mark', bytesOf([0xfe, 0xff], utf16le(`<!doctype html><main>${HOME}</main>`).swap16()), MISMATCH],
  ['UTF-16 text without a byte order mark', bytesOf(utf16le('<!doctype html><main>Save</main>')), MISMATCH],
  ['a NUL byte inside a home path', htmlWith('<code>/Us\0ers/peterkim/Projects</code>'), MISMATCH],
  // Review read 2: what the run's own text never shows (`redactRunText`) is withheld too.
  ...RUN_TEXT_LEAKS.map(([what, snippet]): [string, Uint8Array, string] => [what, htmlWith(snippet), UNSAFE]),
];
for (const [what, html, reason] of UNSAFE_DEMOS) {
  test(`a verified demo holding ${what} is withheld with its clip, under a note that does not say why`, async (t) => {
    const s = await setup(t, { 'NM-3461': demo('unsafe-demo', html, mp4(5000, 3)) });
    await started(s);
    const [message] = evidenceIn(s);
    assert.ok(message);
    assert.deepEqual(s.forum.calls.flatMap(c => c.uploads), [], 'neither the demo nor its clip was uploaded');
    const content = String(message.body.content);
    assert.equal(content, `**Run evidence**\n-# Withheld 2 files: 1 ${reason}, 1 belongs with a clip or demo file that was withheld. Only media with verified provenance is posted.`);
    for (const tell of TELLS) assert.ok(!content.includes(tell), tell);
    assertNothingLeaks(s);
  });
}

/** The same for text a screenshot or a clip carries beside its pixels: a PNG text chunk, a clip's metadata. */
const UNSAFE_MEDIA: [string, TaskFile[]][] = [
  ['a screenshot whose PNG text chunk holds a home path', screenshot('meta.png', withPngText(syntheticScreenshot('after', 320, 200), 'tEXt', 'Comment', `Captured in ${HOME}`))],
  ['a screenshot whose compressed PNG text chunk holds a home path', screenshot('meta.png', withPngText(syntheticScreenshot('after', 320, 200), 'zTXt', 'Comment', `Captured in ${HOME}`))],
  ['a clip whose metadata holds a configured secret', clip('meta.mp4', bytesOf(mp4(4000), `©cmt${HOOK}`))],
  ['a clip whose metadata holds a Bearer token as UTF-16', clip('meta.mp4', bytesOf(mp4(4000), utf16le(`Authorization: ${BEARER}`)))],
  ['a screenshot whose PNG text chunk holds a Slack webhook', screenshot('meta.png', withPngText(syntheticScreenshot('after', 320, 200), 'tEXt', 'Source', `https://hooks.slack.com/services/T0123ABCD/B0123ABCD/${'aBcDeFgHiJkLmNoPqRsTuVwX'}`))],
  ['a clip whose metadata holds a Telegram bot link as UTF-16', clip('meta.mp4', bytesOf(mp4(4000), utf16le(`https://api.telegram.org/bot123456789:${'AAHdqTcvCH1vGWJxfSeofSAs0K5PALDsaw'}/sendMessage`)))],
];
for (const [what, files] of UNSAFE_MEDIA) {
  test(`${what} is withheld, under a note that does not say why`, async (t) => {
    const s = await setup(t, { 'NM-3461': files });
    await started(s);
    const [message] = evidenceIn(s);
    assert.ok(message);
    assert.deepEqual(s.forum.calls.flatMap(c => c.uploads), []);
    const content = String(message.body.content);
    assert.equal(content, `**Run evidence**\n-# Withheld 1 file: 1 ${UNSAFE}. Only media with verified provenance is posted.`);
    for (const tell of TELLS) assert.ok(!content.includes(tell), tell);
    assertNothingLeaks(s);
  });
}

test('ordinary text in a demo and a screenshot passes the sealer as it is, and both are uploaded byte for byte', async (t) => {
  const html = htmlWith(String.raw`<p>Fish &amp; chips &nbsp;caf` + 'é \u{1F600}' + String.raw`</p><div style="width: 100%"><a href="https://example.com/docs/a%20b">Docs</a></div><script>const tag = "` + `${BS}u003cb${BS}u003e` + String.raw`"; const url = "https:\/\/example.com\/";</script>`);
  const film = mp4(5000, 3);
  const shot = withPngText(syntheticScreenshot('after', 320, 200), 'zTXt', 'Software', 'Chromium 131 headless');
  const s = await setup(t, { 'NM-3461': [...demo('plain-demo', html, film), ...screenshot('plain.png', shot)] });
  await started(s);
  const [message] = evidenceIn(s);
  assert.ok(message);
  assert.deepEqual(message.uploads.map(u => u.name), ['plain-demo.mp4', 'plain-demo.html', 'plain.png']);
  assert.deepEqual(message.uploads.map(u => u.bytes), [film, html, shot]);
  assert.doesNotMatch(String(message.body.content), /Withheld/);
});

test('a design demo with inline CSS and JavaScript, a PNG and a font as data URIs, is uploaded byte for byte with its clip', async (t) => {
  const html = designDemo(syntheticScreenshot('after', 64, 40));
  const film = mp4(5000, 4);
  const s = await setup(t, { 'NM-3461': demo('design-demo', html, film) });
  await started(s);
  const [message] = evidenceIn(s);
  assert.ok(message);
  assert.deepEqual(message.uploads.map(u => [u.name, u.bytes]), [['design-demo.mp4', film], ['design-demo.html', html]]);
  assert.doesNotMatch(String(message.body.content), /Withheld/);
});

test('an oversized verified clip is re-encoded to fit when that works here, and the post says so', async (t) => {
  const big = mp4(9 * MIB, 5);
  const small = mp4(64 * 1024, 6);
  const s = await setup(t, { 'NM-3461': clip('long-flow.mp4', big) }, { shrink: async () => small });
  await started(s);
  const [message] = evidenceIn(s);
  assert.ok(message);
  assert.deepEqual(s.shrinks, [8 * MIB], 'shrunk to the 8 MiB evidence limit');
  assert.deepEqual(message.uploads.map(u => [u.name, u.type, u.bytes.length]), [['long-flow.mp4', 'video/mp4', small.length]]);
  assert.match(String(message.body.content), /The clip was re-encoded from 9 MiB to fit Discord's 8 MiB upload limit\./);
});

/** A verified 9 MiB clip and a screenshot, through to the pull request event, with `shrink` as the re-encoder. */
async function oversized(t: TestContext, shrink: ClipShrinker | null) {
  const s = await setup(t, { 'NM-3461': [...clip('long-flow.mp4', mp4(9 * MIB, 5)), ...screenshot('state.png', syntheticScreenshot('after', 200, 120))] }, { shrink });
  await started(s);
  await s.poll([run({ pr: pr() })], T0 + 9_000);
  const [message] = evidenceIn(s);
  assert.ok(message);
  assert.deepEqual(message.uploads.map(u => u.name), ['state.png'], 'the screenshot still goes');
  assert.ok(s.forum.calls.every(c => c.uploads.every(u => u.bytes.length <= 8 * MIB)), 'nothing over the limit was sent');
  assert.match(String(message.body.content), /Skipped a 9 MiB clip: it is over Discord's 8 MiB upload limit and could not be re-encoded to fit\./);
  assert.ok(s.rows().every(r => r.status === 'sent'), JSON.stringify(s.rows()));
  assert.ok(s.forum.inPost().some(c => /Pull request ready/.test(String(c.body.content ?? ''))), 'the pull request reply went');
}

test('an oversized clip is skipped with a note when no re-encoder is here, and the run\'s card and reply still go', async (t) => {
  await oversized(t, null);
});

test('an oversized clip is skipped with a note when re-encoding cannot bring it under the limit', async (t) => {
  await oversized(t, async () => mp4(8 * MIB + 1));
});

test('a demo with more clips than one request holds keeps under Discord\'s request limit: its first clips go with it, the rest follow', async (t) => {
  const html = page('Many clips');
  const films = [1, 2, 3, 4].map(fill => mp4(7 * MIB, fill));
  const paired = { source: { kind: 'demo-file', demoFileName: 'many-demo.html', demoSha256: sha(html) } };
  const s = await setup(t, { 'NM-3461': [
    ...demo('many-demo', html, films[0]!),
    ...films.slice(1).flatMap((film, i) => clip(`many-demo-${i + 2}.mp4`, film, paired)),
  ] });
  await started(s);
  const messages = evidenceIn(s).concat(s.forum.inPost().filter(c => c.uploads.length > 0 && !/Run evidence/.test(String(c.body.content ?? ''))));
  assert.deepEqual(messages.map(m => m.uploads.map(u => u.name)), [
    ['many-demo.mp4', 'many-demo-2.mp4', 'many-demo-3.mp4', 'many-demo.html'],
    ['many-demo-4.mp4'],
  ]);
  for (const call of s.forum.calls) assert.ok(call.uploads.reduce((n, u) => n + u.bytes.length, 0) <= 25 * MIB - 256 * 1024, 'one request over the limit');
  assert.ok(s.forum.calls.every(c => c.uploads.length <= 10));
});

test('the same verified file is uploaded once per run: later polls and events post only what is new', async (t) => {
  const shot = syntheticScreenshot('after', 480, 300);
  const flow = mp4(6000);
  const s = await setup(t, { 'NM-3461': [...screenshot('first.png', shot), ...clip('first.mp4', flow), { name: 'stray.png', mime: 'image/png', data: syntheticScreenshot('before', 100, 60) }] });
  await started(s);
  assert.equal(evidenceIn(s).length, 1);
  assert.deepEqual(evidenceIn(s)[0]!.uploads.map(u => u.name), ['first.mp4', 'first.png']);
  assert.match(String(evidenceIn(s)[0]!.body.content), /Withheld 1 file: 1 has no provenance record/);
  const readsAfterFirst = s.tasks.reads.length;

  // The same answer again, and again: no event, so nothing is read or posted.
  await s.poll([run()], T0 + 6_000);
  await s.poll([run()], T0 + 7_000);
  assert.equal(evidenceIn(s).length, 1);

  // A later event looks again: the posted files are not downloaded again, and nothing is posted twice.
  await s.poll([run({ pr: pr() })], T0 + 9_000);
  assert.equal(evidenceIn(s).length, 1, 'nothing new, so no second evidence message');
  const reread = s.tasks.reads.slice(readsAfterFirst);
  for (const name of ['first.png', 'first.mp4']) assert.ok(!reread.includes(s.tasks.idOf('NM-3461', name)!), `${name} was downloaded again`);

  // A file added later goes on the next event, alone; the stray file is not noted again.
  s.tasks.add('NM-3461', screenshot('second.png', syntheticScreenshot('after', 500, 300)));
  await s.poll([run({ pr: pr('merged'), outcome: 'merged' })], T0 + 12_000);
  const [, second, ...more] = evidenceIn(s);
  assert.ok(second);
  assert.equal(more.length, 0);
  assert.deepEqual(second.uploads.map(u => u.name), ['second.png']);
  assert.doesNotMatch(String(second.body.content), /Withheld/);
  assert.equal(s.forum.calls.flatMap(c => c.uploads).filter(u => u.name === 'first.png').length, 1);
  assertNothingLeaks(s);
});

test('a file named with a secret or a token is uploaded under a fixed name, and the record\'s host path never leaves', async (t) => {
  const s = await setup(t, { 'NM-3461': [
    ...screenshot(`capture-${HOOK_TOKEN}.png`, syntheticScreenshot('after', 240, 160)),
    // Review read 2: a name the run's text rules would change goes under a fixed name too.
    ...screenshot(`${SHOPIFY_TOKEN}.png`, syntheticScreenshot('after', 250, 170)),
    ...screenshot('save-flow.png', syntheticScreenshot('after', 260, 180)),
  ] });
  await started(s);
  const [message] = evidenceIn(s);
  assert.ok(message);
  assert.deepEqual(message.uploads.map(u => u.name), ['screenshot.png', 'screenshot-2.png', 'save-flow.png']);
  for (const call of s.forum.calls) assert.ok(!call.raw.includes(SHOPIFY_TOKEN.slice(6)), 'the token reached Discord');
  assertNothingLeaks(s);
});

test('a screenshot that a verified visual-render attestation names is uploaded; a receipt with a broken digest vouches for nothing', async (t) => {
  const vouched = syntheticScreenshot('after', 260, 180);
  const forged = syntheticScreenshot('after', 270, 180);
  const s = await setup(t, {
    'NM-3461': [
      { name: 'render.png', mime: 'image/png', data: vouched },
      receiptFile(receipt([sha(vouched)])),
      { name: 'render-2.png', mime: 'image/png', data: forged },
      receiptFile(receipt([sha(forged)], r => { (r.requirements as Json).satisfied = ['visual-render', 'manual-preview']; }), 'other-receipt.json'),
    ],
  });
  await started(s);
  const [message] = evidenceIn(s);
  assert.ok(message);
  assert.deepEqual(message.uploads.map(u => u.name), ['render.png']);
  assert.deepEqual(message.uploads[0]!.bytes, vouched);
  assert.match((message.body.attachments as { description?: string }[])[0]!.description!, /^Screenshot checked by the visual-render attestation$/);
  assert.match(String(message.body.content), /visual-render attestation in the run's verification receipt/);
  assert.match(String(message.body.content), /Withheld 1 file: 1 has no provenance record/);
});

test('files attached before the run started belong to earlier work and are neither posted nor noted', async (t) => {
  const s = await setup(t, {
    'NM-3461': [
      ...screenshot('old.png', syntheticScreenshot('after', 220, 140)).map(f => ({ ...f, createdAt: new Date(T0).toISOString() })),
      { name: 'old-mockup.png', mime: 'image/png', data: syntheticScreenshot('before', 220, 140), createdAt: new Date(T0 - 60_000).toISOString() },
    ],
  });
  await started(s);
  assert.deepEqual(evidenceIn(s), []);
  assert.deepEqual(s.tasks.reads, [], 'nothing older than the run is downloaded');
});

test('with evidence off, which is the default, the feed reads no task and posts its cards and replies as before', async (t) => {
  const s = await setup(t, { 'NM-3461': screenshot('save-flow.png', syntheticScreenshot('after', 200, 120)) }, { on: false });
  await started(s);
  await s.poll([run({ pr: pr() })], T0 + 9_000);
  assert.deepEqual(s.tasks.lists, []);
  assert.deepEqual(s.tasks.reads, []);
  assert.deepEqual(evidenceIn(s), []);
  assert.deepEqual(s.forum.calls.flatMap(c => c.uploads), []);
  assert.deepEqual(s.rows().map(r => r.status), ['sent', 'sent', 'sent'], 'card, card edit, reply');
});

test('a task BB Tasks cannot read now is tried again on the next poll, without holding the card', async (t) => {
  const s = await setup(t, { 'NM-3461': screenshot('save-flow.png', syntheticScreenshot('after', 200, 120)) });
  const list = s.tasks.source.list;
  let down = true;
  s.tasks.source.list = async (key, sig) => { if (down) throw new Error('the tasks plugin is not answering'); return list(key, sig); };
  await started(s);
  assert.deepEqual(evidenceIn(s), []);
  assert.equal(s.rows()[0]!.status, 'sent', 'the card went');
  down = false;
  await s.poll([run()], T0 + 6_000);
  assert.deepEqual(evidenceIn(s).map(m => m.uploads.map(u => u.name)), [['save-flow.png']]);
});

test('the clip shrinker re-encodes a real clip under a limit with ffmpeg, or says it cannot', { skip: !FFMPEG && 'ffmpeg is not installed' }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'evidence-clip-'));
  try {
    const source = join(dir, 'source.mp4');
    // Noise at a high quality: large, like a busy screen recording.
    execFileSync(FFMPEG!, ['-hide_banner', '-loglevel', 'error', '-f', 'lavfi', '-i', 'nullsrc=s=960x540:r=15,geq=random(1)*255:128:128', '-t', '2', '-c:v', 'libx264', '-preset', 'ultrafast', '-crf', '4', '-pix_fmt', 'yuv420p', source]);
    const original = new Uint8Array(readFileSync(source));
    const limit = Math.floor(original.length / 4);
    const shrunk = await ffmpegShrinker()(original, limit, signal);
    assert.ok(shrunk, 'the clip was re-encoded');
    assert.ok(shrunk.length <= limit, `${shrunk.length} > ${limit}`);
    assert.equal(new TextDecoder().decode(shrunk.subarray(4, 8)), 'ftyp');
    // What ffmpeg writes beside the pictures is text the sealer leaves as it is, so a real clip is not withheld.
    for (const file of [original, shrunk]) assert.ok(passesSealer(file, 'video/mp4', sealer([], [HOOK_TOKEN])));
    assert.equal(await ffmpegShrinker()(original, 1000, signal), null, 'no clip fits in 1000 bytes');
    assert.equal(await ffmpegShrinker('/nonexistent/ffmpeg')(original, limit, signal), null, 'no ffmpeg, no clip');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('signed records from npi-manager\'s module are the ones the fakes attach', () => {
  // A guard on the fixtures themselves: a test of a withheld file must fail for the reason it names.
  const r = recordOf('screenshot', 'x.png', syntheticScreenshot('after', 10, 10));
  assert.deepEqual(sign(r), r);
});
