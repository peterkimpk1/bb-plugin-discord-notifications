/**
 * The team feed (FV-4, NM-3433): one forum post per Factory run in a team channel, for five events
 * only: started, needs a decision, pull request ready, merged and failed. It is one way (a forum
 * webhook, no bot), off by default, and posts no BB link and no mention.
 *
 * Factory and Discord are fakes: Factory's `runs_list` answer is built here in its contract's shape,
 * and every Discord request goes to a fake `fetch`. Nothing reaches Discord or BB.
 */
import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { createFakePluginHost } from '@get-bb/plugin-sdk/testing';
import plugin from '../server.ts';
import { openDatabase } from '../src/db.ts';
import { createOutbox } from '../src/outbox.ts';
import { createDiscordDelivery } from '../src/discord/delivery.ts';
import { createLimiter } from '../src/discord/limiter.ts';
import { webhookId } from '../src/discord/webhook.ts';
import { feedStatus, readRuns, type FeedStatus } from '../src/team-feed/engine.ts';
import { createTeamFeed, teamFeedTarget } from '../src/team-feed/store.ts';
import { sealer } from './fakes/seal.ts';

const HOOK_ID = '223456789012345678';
const HOOK_TOKEN = 'team-feed-hook-token-0123456789abcdef';
const HOOK = `https://discord.com/api/webhooks/${HOOK_ID}/${HOOK_TOKEN}`;
/** The webhook that replaces it: a new webhook has a new id. */
const HOOK_B_ID = '323456789012345678';
const HOOK_B_TOKEN = 'team-feed-new-hook-token-0123456789ab';
const HOOK_B = `https://discord.com/api/webhooks/${HOOK_B_ID}/${HOOK_B_TOKEN}`;
const NOTIFY = 'https://discord.com/api/webhooks/123456789012345678/notify-token-0123456789';
const APP = 'https://peter.getbb.app';
const PR_URL = 'https://github.com/peterkimpk1/bb-plugin-discord-notifications/pull/41';
const T0 = 1_800_000_000_000;
const NO_MENTIONS = { parse: [], users: [] };

type Json = Record<string, unknown>;

/** One run in the shape of Factory's `RunSummary` (bb-plugin-factory `src/contract.ts`). */
function run(over: Json = {}): Json {
  return {
    rootId: 'thr_a1', title: 'Build the team feed', taskKey: 'NM-3433', projectId: 'proj_npi', projectName: 'npi-manager', hostLabel: 'mini',
    startedAt: T0 + 1_000, lastActiveAt: T0 + 2_000, lastEventAt: T0 + 2_000, starter: { kind: 'you', label: 'Peter' },
    status: 'running', statusReason: 'Now in Build', since: null, failedAt: null, endedAt: null, threadCount: 1, stage: 'build',
    pr: null, workItems: null, partOf: null, outcome: null, reviewRounds: 0,
    seats: [{ model: 'claude-opus-5-5', reasoning: 'xhigh', agents: 1 }], branch: 'feat/NM-3433-team-feed', requestedBy: null,
    ...over,
  };
}
function pr(over: Json = {}): Json {
  return { number: 41, url: PR_URL, title: 'Post run events to a team feed', state: 'open', inMergeQueue: false, updatedAt: null,
    checks: { state: 'passing', total: 3, passed: 3, failed: 0, pending: 0 }, ...over };
}
function decision(runRootId: string | null, key = 'NM-9001'): Json {
  return { key, title: 'Pick a direction', labels: ['decision'], dueDate: null, createdAt: T0, runRootId };
}
/**
 * Factory's `runs_list` answer. `unavailable` names the sources Factory could not read on its last
 * pass; `indexedAt` is null until its first pass finished.
 */
function factory(runs: Json[], decisions: Json[] = [], now = T0 + 10_000, sources: { unavailable?: string[]; indexedAt?: number | null } = {}): Json {
  return {
    now, runs, sources: { indexedAt: sources.indexedAt === undefined ? now : sources.indexedAt, threads: runs.length, pendingThreads: 0, unavailable: sources.unavailable ?? [] },
    checkIns: { decisions, inProgress: [], statusMoves: [], gatesKnown: false, gatesCheckedAt: null },
  };
}

interface Call { method: string; path: string; threadId: string | null; body: Json; hook: string; status: number }

/**
 * A forum channel's webhooks as Discord answers them: a new forum post's thread shares its starter
 * message's id, and a webhook edits only its own messages (Unknown Message, code 10008, otherwise).
 * `posts()` counts the forum posts Discord made or may have made.
 */
function fakeForum() {
  const calls: Call[] = [];
  const script: (() => Response)[] = [];
  const owner = new Map<string, string>();
  let next = 900_000_000_000_000_000n;
  const fetch = async (url: string | URL | Request, init?: RequestInit) => {
    const u = new URL(String(url));
    const body = (typeof init?.body === 'string' ? JSON.parse(init.body) : {}) as Json;
    const hook = /\/webhooks\/(\d+)\//.exec(u.pathname)?.[1] ?? '';
    const call: Call = { method: init?.method ?? 'GET', path: u.pathname.replace('/api/v10', ''), threadId: u.searchParams.get('thread_id'), body, hook, status: 200 };
    calls.push(call);
    const scripted = script.shift();
    const answer = (r: Response) => { call.status = r.status; return r; };
    if (scripted) {
      try { return answer(scripted()); }
      catch (error) {
        // No DNS answer: the request never reached Discord. Any other throw may have.
        if ((error as { cause?: { code?: string } }).cause?.code === 'ENOTFOUND') call.status = 0;
        throw error;
      }
    }
    if (init?.method === 'PATCH') {
      const id = /messages\/(\d+)/.exec(u.pathname)![1]!;
      if (owner.get(id) !== hook) return answer(Response.json({ code: 10008, message: 'Unknown Message' }, { status: 404 }));
      return answer(Response.json({ id, channel_id: u.searchParams.get('thread_id') ?? '1' }));
    }
    const id = String(++next);
    owner.set(id, hook);
    return answer(Response.json({ id, channel_id: body.thread_name ? id : u.searchParams.get('thread_id') ?? '1' }));
  };
  const posts = () => calls.filter(c => c.method === 'POST' && typeof c.body.thread_name === 'string' && c.status === 200);
  return { calls, script, fetch, posts };
}

/**
 * The feed on the plugin's real database and outbox, with the forum webhook as its destination,
 * resolved as the plugin resolves it (`teamFeedTarget`). `use` swaps the webhook, `off` turns the feed off.
 */
async function setup(t: TestContext, options: { secrets?: string[]; bbHosts?: string[] } = {}) {
  const { bb, harness } = createFakePluginHost({ pluginId: 'discord-notifications' });
  const db = openDatabase(bb);
  const seal = sealer(options.bbHosts ?? [], options.secrets ?? []);
  const outbox = createOutbox(bb, seal);
  const forum = fakeForum();
  t.mock.method(globalThis, 'fetch', forum.fetch);
  const limiter = createLimiter(db);
  const current = { enabled: true, url: HOOK as string | undefined };
  const delivery = createDiscordDelivery(bb, outbox, { seal, resolve: name => teamFeedTarget(name, current, limiter) });
  const signal = new AbortController().signal;
  const drain = async () => {
    for (let i = 0; i < 100; i++) if ((await delivery.deliverNext(signal)).id === null) return;
    throw new Error('the queue did not drain');
  };
  const rows = () => db.prepare("SELECT id, status, error, notice FROM notices WHERE lane LIKE 'run:team-feed:%' ORDER BY rowid").all() as { id: string; status: string; error: string | null; notice: string }[];
  const fresh = () => createTeamFeed({ db, seal, delivery, webhookId: () => (current.url ? webhookId(current.url) : null) });
  return {
    bb, db, feed: fresh(), fresh, delivery, forum, drain, rows, current,
    use(url: string) { current.url = url; },
    dispose: () => harness.lifecycle.dispose(),
  };
}

const label = (call: Call) => String((call.body.embeds as { description: string }[] | undefined)?.[0]?.description ?? '');

test('Factory runs map to the five team feed events and to nothing else', () => {
  const none = new Set<string>();
  const cases: [string, Json, FeedStatus | null, Set<string>?][] = [
    ['a running run has started', run(), 'started'],
    ['a blocked run is still in flight', run({ status: 'blocked' }), 'started'],
    ['a run waiting on a question needs a decision', run({ status: 'waiting' }), 'needs_input'],
    ['an open decision task that names the run', run(), 'needs_input', new Set(['thr_a1'])],
    ['an open pull request while agents work', run({ pr: pr() }), 'pr_ready'],
    ['an open pull request after the agents went idle', run({ status: 'complete', outcome: 'ended', pr: pr() }), 'pr_ready'],
    ['a draft pull request is not ready', run({ pr: pr({ state: 'draft' }) }), 'started'],
    ['a draft pull request left idle is nothing', run({ status: 'complete', outcome: 'ended', pr: pr({ state: 'draft' }) }), null],
    ['merged by outcome', run({ status: 'complete', outcome: 'merged', pr: pr({ state: 'merged' }) }), 'merged'],
    ['merged by its pull request', run({ status: 'running', pr: pr({ state: 'merged' }) }), 'merged'],
    ['failed by status', run({ status: 'failed', outcome: 'failed' }), 'failed'],
    ['failed by outcome', run({ status: 'complete', outcome: 'failed' }), 'failed'],
    ['ended without a pull request is nothing', run({ status: 'complete', outcome: 'ended' }), null],
    ['closed without merging is nothing', run({ status: 'complete', outcome: 'closed', pr: pr({ state: 'closed' }) }), null],
    ['abandoned is nothing', run({ status: 'complete', outcome: 'abandoned', pr: pr() }), null],
    ['failing checks on an open pull request are still pull request ready', run({ pr: pr({ checks: { state: 'failing', total: 3, passed: 1, failed: 2, pending: 0 } }) }), 'pr_ready'],
  ];
  for (const [name, raw, expected, waiting] of cases) {
    const read = readRuns(factory([raw]));
    assert.equal(read.runs.length, 1, name);
    assert.equal(feedStatus(read.runs[0]!, waiting ?? none), expected, name);
  }
  // Decisions come from Factory's check-ins: the ones that name a run.
  const read = readRuns(factory([run()], [decision('thr_a1'), decision(null), decision('thr_other')]));
  assert.deepEqual([...read.waiting].sort(), ['thr_a1', 'thr_other']);
  assert.equal(feedStatus(read.runs[0]!, read.waiting), 'needs_input');
});

test('a Factory answer it does not fully know is read run by run; a standing coordinator is not a run for the feed', () => {
  const read = readRuns({
    now: T0, runs: [run({ rootId: 'thr_ok' }), { rootId: 'thr_bad', title: 7 }, null, run({ rootId: 'thr_coord', workItems: 12 }), run({ rootId: 'thr_item', partOf: { rootId: 'thr_coord', title: 'Merge queue' } })],
  });
  assert.deepEqual(read.runs.map(r => r.rootId), ['thr_ok', 'thr_item']);
  assert.equal(read.waiting.size, 0, 'no check-ins is no decisions');
  assert.equal(read.now, T0);
  assert.deepEqual(readRuns(null).runs, []);
  assert.deepEqual(readRuns({ runs: 'nope' }).runs, []);
});

test('each of the five events reaches the run\'s one forum post: the first creates it, the rest edit its card and reply in it', async t => {
  const f = await setup(t);
  try {
    assert.equal(f.feed.observe(factory([], [], T0), T0).queued, 0, 'the cold start sees no run');
    const steps: [Json, string][] = [
      [run(), 'Started'],
      [run({ status: 'waiting', statusReason: 'A question in Build the team feed' }), 'Needs input'],
      [run({ pr: pr() }), 'Pull request ready'],
      [run({ status: 'complete', outcome: 'merged', pr: pr({ state: 'merged' }) }), 'Merged'],
    ];
    for (const [i, [raw]] of steps.entries()) assert.ok(f.feed.observe(factory([raw]), T0 + 20_000 + i).queued > 0);
    // A second run fails: its own forum post.
    assert.ok(f.feed.observe(factory([run({ status: 'complete', outcome: 'merged', pr: pr({ state: 'merged' }) }), run({ rootId: 'thr_b2', title: 'Try a risky change', taskKey: 'NM-3434', startedAt: T0 + 30_000, status: 'failed', outcome: 'failed' })]), T0 + 40_000).queued > 0);
    await f.drain();
    assert.ok(f.rows().every(r => r.status === 'sent'), JSON.stringify(f.rows().map(r => [r.id, r.status, r.error])));

    const posts = f.forum.posts();
    assert.equal(posts.length, 2, 'one forum post per run');
    assert.deepEqual(posts.map(p => p.body.thread_name), ['NM-3433 · Build the team feed', 'NM-3434 · Try a risky change']);
    assert.match(label(posts[0]!), /Started/);
    assert.match(label(posts[1]!), /Failed/);
    // A forum post's starter message shares its id with the post's thread.
    const root = f.db.prepare("SELECT message_id, thread_id FROM discord_runs WHERE run_id=?").get(`team-feed:${HOOK_ID}:thr_a1`) as { message_id: string; thread_id: string };
    assert.equal(root.thread_id, root.message_id);
    // The card is edited in place, inside the post's thread; each later event also replies there once.
    const edits = f.forum.calls.filter(c => c.method === 'PATCH');
    assert.deepEqual(edits.map(e => label(e).split('\n')[0]), ['🟡 **Needs input**', '🟢 **Pull request ready**', '🟣 **Merged**']);
    assert.ok(edits.every(e => e.threadId === root.thread_id && e.path.endsWith(`/messages/${root.message_id}`)), 'edits name the post and its thread');
    const replies = f.forum.calls.filter(c => c.method === 'POST' && c.body.thread_name === undefined);
    assert.equal(replies.length, 3);
    assert.ok(replies.every(r => r.threadId === root.thread_id), 'replies go in the same post');
    assert.match(String(replies[0]!.body.content), /decision/i);
    assert.match(String(replies[1]!.body.content), /Pull request ready/);
    assert.ok(String(replies[1]!.body.content).includes(PR_URL), 'the reply links the pull request on GitHub');
    assert.match(String(replies[2]!.body.content), /merged/i);
    // The pull request card carries the GitHub link and its checks.
    const ready = edits[1]!.body.embeds as { fields: { name: string; value: string }[] }[];
    assert.ok(ready[0]!.fields.some(fl => fl.name === 'Pull request' && fl.value.includes(PR_URL)));
    assert.ok(ready[0]!.fields.some(fl => fl.name === 'Checks' && /3 passed/.test(fl.value)));
    for (const c of f.forum.calls) assert.deepEqual(c.body.allowed_mentions, NO_MENTIONS);
  } finally { await f.dispose(); }
});

test('a create Discord refused outright lets the run\'s next event create its one forum post (review read 1, P1-2)', async t => {
  const f = await setup(t);
  try {
    f.feed.observe(factory([], [], T0), T0);
    f.feed.observe(factory([run()]), T0 + 20_000);
    // Discord refuses the forum post outright: nothing was posted, and the queue keeps no claim.
    f.forum.script.push(() => Response.json({ code: 40005, message: 'Request entity too large' }, { status: 400 }));
    await f.drain();
    assert.deepEqual(f.rows().map(r => r.status), ['failed']);
    f.feed.observe(factory([run({ pr: pr() })]), T0 + 30_000);
    await f.drain();
    f.feed.observe(factory([run({ status: 'complete', outcome: 'merged', pr: pr({ state: 'merged' }) })]), T0 + 40_000);
    await f.drain();
    assert.equal(f.forum.posts().length, 1, 'the run has one forum post');
    assert.match(label(f.forum.posts()[0]!), /Pull request ready/, 'the next event made it');
    const edits = f.forum.calls.filter(c => c.method === 'PATCH');
    assert.deepEqual(edits.map(e => label(e).split('\n')[0]), ['🟣 **Merged**']);
    const replies = f.forum.calls.filter(c => c.method === 'POST' && c.body.thread_name === undefined);
    assert.equal(replies.length, 1, 'the post that is created is not also replied to; the merge is');
    assert.deepEqual(f.rows().map(r => r.status), ['failed', 'sent', 'sent', 'sent']);
  } finally { await f.dispose(); }
});

test('an event queued behind a create Discord then refuses makes the post; behind an unknown create it never does (review read 1, P1-2)', async t => {
  const f = await setup(t);
  try {
    f.feed.observe(factory([], [], T0), T0);
    const two = [run(), run({ rootId: 'thr_b2', startedAt: T0 + 2_000, title: 'Second run', taskKey: 'NM-3434' })];
    f.feed.observe(factory(two), T0 + 20_000);
    // Both runs move on before either create is sent: their next cards wait behind the creates.
    f.feed.observe(factory(two.map(r => ({ ...r, pr: pr({ url: `${PR_URL}${String(r.rootId).slice(-1)}` }) }))), T0 + 21_000);
    // The first run's create is refused outright; the second's outcome is unknown.
    f.forum.script.push(() => Response.json({ code: 40005, message: 'Request entity too large' }, { status: 400 }));
    f.forum.script.push(() => { throw new Error('socket hang up'); });
    await f.drain();
    const a = f.forum.calls.filter(c => c.method === 'POST' && c.body.thread_name === 'NM-3433 · Build the team feed');
    assert.equal(a.length, 2, 'the refused create, then the card queued behind it');
    assert.equal(a[1]!.status, 200);
    assert.match(label(a[1]!), /Pull request ready/);
    const b = f.forum.calls.filter(c => c.method === 'POST' && c.body.thread_name === 'NM-3434 · Second run');
    assert.equal(b.length, 1, 'a post Discord may already show is not made again');
    assert.equal(f.forum.posts().length, 2, 'one post per run');
  } finally { await f.dispose(); }
});

test('a run from before the baseline is not announced when its pull request or decision drops out unlisted and comes back (review read 1, P1-1)', async t => {
  const f = await setup(t);
  try {
    const ready = run({ startedAt: T0 - 5_000, pr: pr() });
    const asking = run({ rootId: 'thr_b2', startedAt: T0 - 5_000, status: 'waiting', statusReason: 'Decision NM-9001: Pick a direction' });
    f.feed.observe(factory([ready, asking], [decision('thr_b2')], T0), T0);
    // Pull requests and Tasks stop: Factory empties what they told it and lists neither.
    f.feed.observe(factory([run({ startedAt: T0 - 5_000 }), run({ rootId: 'thr_b2', startedAt: T0 - 5_000 })]), T0 + 20_000);
    assert.equal(f.feed.observe(factory([ready, asking], [decision('thr_b2')], T0 + 30_000), T0 + 30_000).queued, 0);
    assert.equal(f.rows().length, 0);
    // A change is still posted: the merge creates the run's post.
    f.feed.observe(factory([run({ startedAt: T0 - 5_000, status: 'complete', outcome: 'merged', pr: pr({ state: 'merged' }) }), asking], [decision('thr_b2')], T0 + 40_000), T0 + 40_000);
    await f.drain();
    assert.equal(f.forum.posts().length, 1);
    assert.match(label(f.forum.posts()[0]!), /Merged/);
  } finally { await f.dispose(); }
});

test('a create that never left (no DNS for all five tries) lets the next event create the post (review read 1, P1-2)', async t => {
  const f = await setup(t);
  try {
    f.feed.observe(factory([], [], T0), T0);
    f.feed.observe(factory([run()]), T0 + 20_000);
    const dns = () => { throw Object.assign(new TypeError('fetch failed'), { cause: { code: 'ENOTFOUND' } }); };
    for (let i = 0; i < 5; i++) {
      f.forum.script.push(dns);
      await f.drain();
      // The retry is due now rather than in fifteen seconds.
      f.db.prepare("UPDATE notices SET next_at=0 WHERE status='pending'").run();
    }
    assert.deepEqual(f.rows().map(r => r.status), ['failed']);
    assert.equal(f.forum.calls.length, 5);
    f.feed.observe(factory([run({ status: 'waiting' })]), T0 + 30_000);
    await f.drain();
    assert.equal(f.forum.posts().length, 1);
    assert.match(label(f.forum.posts()[0]!), /Needs input/);
    assert.equal(f.rows().at(-1)!.status, 'sent');
  } finally { await f.dispose(); }
});

test('a create refused because the feed was off is made by the run\'s next event once the feed is back on (review read 1, P1-2)', async t => {
  const f = await setup(t);
  try {
    f.feed.observe(factory([], [], T0), T0);
    f.feed.observe(factory([run()]), T0 + 20_000);
    f.current.enabled = false;
    f.feed.disarm();
    await f.drain();
    assert.deepEqual(f.rows().map(r => r.status), ['failed']);
    assert.equal(f.forum.calls.length, 0, 'nothing was sent while it was off');
    f.current.enabled = true;
    assert.equal(f.feed.observe(factory([run()], [], T0 + 30_000), T0 + 30_000).queued, 0, 'back on: a new baseline');
    assert.ok(f.feed.observe(factory([run({ pr: pr() })], [], T0 + 40_000), T0 + 40_000).queued > 0);
    await f.drain();
    assert.equal(f.forum.posts().length, 1, 'the run\'s next event creates its post');
    assert.match(label(f.forum.posts()[0]!), /Pull request ready/);
  } finally { await f.dispose(); }
});

test('a Tasks outage holds a decision card: no edit back to started, and no second "Needs a decision" when Tasks is back (review read 1, P1-1)', async t => {
  const f = await setup(t);
  try {
    f.feed.observe(factory([], [], T0), T0);
    f.feed.observe(factory([run()]), T0 + 20_000);
    const asking = run({ status: 'waiting', statusReason: 'Decision NM-9001: Pick a direction' });
    assert.ok(f.feed.observe(factory([asking], [decision('thr_a1')]), T0 + 21_000).queued > 0);
    // Tasks does not answer: Factory drops its decisions, and the run no longer reads as waiting.
    const down = f.feed.observe(factory([run()], [], T0 + 22_000, { unavailable: ['Tasks'] }), T0 + 22_000);
    assert.deepEqual([down.queued, down.unavailable], [0, ['Tasks']]);
    assert.equal(f.feed.observe(factory([run({ status: 'complete', outcome: 'ended' })], [], T0 + 23_000, { unavailable: ['Tasks'] }), T0 + 23_000).queued, 0);
    assert.equal(f.feed.observe(factory([asking], [decision('thr_a1')], T0 + 24_000), T0 + 24_000).queued, 0, 'Tasks is back: nothing changed');
    await f.drain();
    assert.deepEqual(f.forum.calls.map(c => c.method), ['POST', 'PATCH', 'POST']);
    assert.match(String(f.forum.calls[2]!.body.content), /decision/i);
  } finally { await f.dispose(); }
});

test('a Pull requests outage holds a ready or merged card; a failure meanwhile is still posted (review read 1, P1-1)', async t => {
  const f = await setup(t);
  try {
    f.feed.observe(factory([], [], T0), T0);
    f.feed.observe(factory([run({ pr: pr() }), run({ rootId: 'thr_b2', startedAt: T0 + 2_000, status: 'complete', outcome: 'merged', pr: pr({ number: 42, url: `${PR_URL.slice(0, -2)}42`, state: 'merged' }) })]), T0 + 20_000);
    await f.drain();
    const before = f.forum.calls.length;
    const outage = { unavailable: ['Pull requests'] };
    // Without its pull request, the ready run reads as in progress, and the merged one as ended.
    assert.equal(f.feed.observe(factory([run(), run({ rootId: 'thr_b2', startedAt: T0 + 2_000, status: 'complete', outcome: 'ended' })], [], T0 + 21_000, outage), T0 + 21_000).queued, 0);
    assert.equal(f.feed.observe(factory([run({ pr: pr() }), run({ rootId: 'thr_b2', startedAt: T0 + 2_000, status: 'complete', outcome: 'merged', pr: pr({ number: 42, url: `${PR_URL.slice(0, -2)}42`, state: 'merged' }) })], [], T0 + 22_000), T0 + 22_000).queued, 0, 'back: nothing changed');
    await f.drain();
    assert.equal(f.forum.calls.length, before, 'no card moved back and nothing was announced again');
    // A failure does not depend on the pull request: it is posted during the outage.
    assert.ok(f.feed.observe(factory([run({ status: 'failed', outcome: 'failed' })], [], T0 + 23_000, outage), T0 + 23_000).queued > 0);
    await f.drain();
    assert.match(label(f.forum.calls.filter(c => c.method === 'PATCH').at(-1)!), /Failed/);
  } finally { await f.dispose(); }
});

test('a Trail outage holds a run waiting on a Trail gate, and posts no second "Needs a decision" (review read 1, P1-1)', async t => {
  const f = await setup(t);
  try {
    f.feed.observe(factory([], [], T0), T0);
    f.feed.observe(factory([run()]), T0 + 20_000);
    const gated = run({ status: 'waiting', statusReason: 'Trail gate: approve the plan' });
    f.feed.observe(factory([gated]), T0 + 21_000);
    assert.equal(f.feed.observe(factory([run()], [], T0 + 22_000, { unavailable: ['Trail'] }), T0 + 22_000).queued, 0);
    assert.equal(f.feed.observe(factory([gated], [], T0 + 23_000), T0 + 23_000).queued, 0);
    await f.drain();
    assert.deepEqual(f.forum.calls.map(c => c.method), ['POST', 'PATCH', 'POST']);
  } finally { await f.dispose(); }
});

/** The replies posted in run posts: each is one announcement. */
const repliesOf = (f: { forum: { calls: Call[] } }) => f.forum.calls.filter(c => c.method === 'POST' && c.body.thread_name === undefined).map(c => String(c.body.content));
/** The run waiting on you, with Factory's reason for it (bb-plugin-factory `src/view.ts`, `waitOnYou`). */
const waitingOn = (statusReason: string, over: Json = {}) => run({ status: 'waiting', statusReason, ...over });

for (const gate of ['Trail gate: approve the plan', 'A Trail gate in Build the team feed']) {
  test(`a Trail gate ("${gate.split(':')[0]}") seen again after Trail stopped, unlisted, and restarted is not announced twice (review read 2, P1-1)`, async t => {
    const f = await setup(t);
    try {
      f.feed.observe(factory([], [], T0), T0);
      f.feed.observe(factory([run()]), T0 + 20_000);
      f.feed.observe(factory([waitingOn(gate)]), T0 + 21_000);
      // Trail stops: Factory empties its facts and does not list it, so the run reads as working.
      f.feed.observe(factory([run()], [], T0 + 22_000, { unavailable: [] }), T0 + 22_000);
      f.feed.observe(factory([waitingOn(gate)], [], T0 + 23_000), T0 + 23_000);
      // And once more.
      f.feed.observe(factory([run()], [], T0 + 24_000), T0 + 24_000);
      f.feed.observe(factory([waitingOn(gate)], [], T0 + 25_000), T0 + 25_000);
      await f.drain();
      assert.deepEqual(repliesOf(f), ['Needs a decision.'], 'one announcement for the one gate');
      assert.equal(f.forum.posts().length, 1);
      // The gate's words are Factory's, not the feed's: they are never stored.
      const stored = JSON.stringify(f.db.prepare('SELECT * FROM team_feed_runs').all());
      assert.ok(!stored.includes('approve the plan') && !stored.includes('Trail gate'), stored);
    } finally { await f.dispose(); }
  });
}

test('a new Trail gate, a new decision and every question are still announced after a gate that is known (review read 2, P1-1)', async t => {
  const f = await setup(t);
  try {
    f.feed.observe(factory([], [], T0), T0);
    f.feed.observe(factory([run()]), T0 + 20_000);
    const steps: Json[][] = [
      [waitingOn('Trail gate: approve the plan')], [run()],
      [waitingOn('Trail gate: approve the plan')], [run()],
      [waitingOn('Trail gate: approve the release')], [run()],
      [waitingOn('Decision NM-9002: Pick a name')], [run()],
      [waitingOn('A question in Build the team feed')], [run()],
      [waitingOn('A question in Build the team feed')], [run()],
    ];
    steps.forEach((runs, i) => {
      const decisions = String(runs[0]!.statusReason ?? '').startsWith('Decision') ? [decision('thr_a1', 'NM-9002')] : [];
      f.feed.observe(factory(runs, decisions, T0 + 21_000 + i), T0 + 21_000 + i);
    });
    await f.drain();
    // The plan gate once, the release gate, the decision, and each of the two questions.
    assert.equal(repliesOf(f).length, 5, repliesOf(f).join(' | '));
  } finally { await f.dispose(); }
});

test('a question is announced even while the run\'s open decision is known (review read 2, P1-1)', async t => {
  const f = await setup(t);
  try {
    f.feed.observe(factory([], [], T0), T0);
    f.feed.observe(factory([run()]), T0 + 20_000);
    const open = [decision('thr_a1')];
    f.feed.observe(factory([waitingOn('Decision NM-9001: Pick a direction')], open, T0 + 21_000), T0 + 21_000);
    // Tasks stops (unlisted): the decision drops out and the run reads as working.
    f.feed.observe(factory([run()], [], T0 + 22_000), T0 + 22_000);
    // Tasks is back with the same decision, and a question came: Factory gives the question first.
    f.feed.observe(factory([waitingOn('A question in Build the team feed')], open, T0 + 23_000), T0 + 23_000);
    await f.drain();
    assert.equal(repliesOf(f).length, 2, 'the decision, then the question');
  } finally { await f.dispose(); }
});

test('a gate the card already showed as waiting, behind an announced question, is not announced after Trail restarts (review read 2, P1-1)', async t => {
  const f = await setup(t);
  try {
    f.feed.observe(factory([], [], T0), T0);
    f.feed.observe(factory([run()]), T0 + 20_000);
    // A question is announced; once answered, the run still waits, on a gate.
    f.feed.observe(factory([waitingOn('A question in Build the team feed')]), T0 + 21_000);
    f.feed.observe(factory([waitingOn('Trail gate: approve the plan')]), T0 + 22_000);
    // Trail stops (unlisted) and restarts.
    f.feed.observe(factory([run()]), T0 + 23_000);
    f.feed.observe(factory([waitingOn('Trail gate: approve the plan')]), T0 + 24_000);
    await f.drain();
    assert.equal(repliesOf(f).length, 1, 'the question only');
  } finally { await f.dispose(); }
});

test('a run from before the baseline waiting on a Trail gate gets no post when Trail stops, unlisted, and restarts (review read 2, P1-1)', async t => {
  const f = await setup(t);
  try {
    const gated = waitingOn('Trail gate: approve the plan', { startedAt: T0 - 5_000 });
    f.feed.observe(factory([gated], [], T0), T0);
    f.feed.observe(factory([run({ startedAt: T0 - 5_000 })]), T0 + 20_000);
    assert.equal(f.feed.observe(factory([gated], [], T0 + 30_000), T0 + 30_000).queued, 0);
    // A new gate is a change, and makes the run's post.
    f.feed.observe(factory([run({ startedAt: T0 - 5_000 })]), T0 + 40_000);
    assert.ok(f.feed.observe(factory([waitingOn('Trail gate: approve the release', { startedAt: T0 - 5_000 })], [], T0 + 50_000), T0 + 50_000).queued > 0);
    await f.drain();
    assert.equal(f.forum.posts().length, 1);
  } finally { await f.dispose(); }
});

test('a merge seen again after Pull requests stopped, unlisted, and restarted is not announced twice; a later pull request\'s merge is (review read 2, P1-1)', async t => {
  const f = await setup(t);
  try {
    f.feed.observe(factory([], [], T0), T0);
    const pr42 = { number: 42, url: `${PR_URL.slice(0, -2)}42` };
    const steps: Json[] = [
      run(), run({ pr: pr() }),
      // Merged, with an agent still at work, so Factory reads the run as running.
      run({ pr: pr({ state: 'merged' }) }),
      // Pull requests stops: Factory empties its pull requests and does not list it.
      run(), run({ pr: pr({ state: 'merged' }) }), run(), run({ pr: pr({ state: 'merged' }) }),
      // A follow-up pull request on the same run is ready, then merged.
      run({ pr: pr(pr42) }), run({ pr: pr({ ...pr42, state: 'merged' }) }),
    ];
    steps.forEach((r, i) => f.feed.observe(factory([r], [], T0 + 20_000 + i), T0 + 20_000 + i));
    await f.drain();
    assert.deepEqual(repliesOf(f).map(text => text.replace(/\(.*\)/, '')), ['Pull request ready: [#41]', 'Merged: [#41]', 'Pull request ready: [#42]', 'Merged: [#42]']);
    assert.equal(f.forum.posts().length, 1);
  } finally { await f.dispose(); }
});

test('a run merged before the baseline gets no post when Pull requests stops, unlisted, and restarts (review read 2, P1-1)', async t => {
  const f = await setup(t);
  try {
    const merged = run({ startedAt: T0 - 5_000, status: 'complete', outcome: 'merged', pr: pr({ state: 'merged' }) });
    f.feed.observe(factory([merged], [], T0), T0);
    // Without its pull request, Factory reads the finished run as ended.
    f.feed.observe(factory([run({ startedAt: T0 - 5_000, status: 'complete', outcome: 'ended' })]), T0 + 20_000);
    assert.equal(f.feed.observe(factory([merged], [], T0 + 30_000), T0 + 30_000).queued, 0);
    assert.equal(f.rows().length, 0);
  } finally { await f.dispose(); }
});

test('a decision that drops out while Tasks is stopped, unlisted, and comes back is not announced twice; a new decision is (review read 1, P1-1)', async t => {
  const f = await setup(t);
  try {
    f.feed.observe(factory([], [], T0), T0);
    f.feed.observe(factory([run()]), T0 + 20_000);
    const asking = (key: string) => factory([run({ status: 'waiting', statusReason: `Decision ${key}: Pick a direction` })], [decision('thr_a1', key)], T0 + 30_000);
    f.feed.observe(asking('NM-9001'), T0 + 21_000);
    // A stopped companion is not listed as unavailable by Factory: its decisions simply vanish.
    f.feed.observe(factory([run()], [], T0 + 22_000), T0 + 22_000);
    f.feed.observe(asking('NM-9001'), T0 + 23_000);
    f.feed.observe(factory([run()], [], T0 + 24_000), T0 + 24_000);
    f.feed.observe(asking('NM-9002'), T0 + 25_000);
    await f.drain();
    const replies = f.forum.calls.filter(c => c.method === 'POST' && c.body.thread_name === undefined);
    assert.equal(replies.length, 2, 'NM-9001 once, NM-9002 once');
  } finally { await f.dispose(); }
});

test('an answer from Factory before its first index finished changes nothing and takes no baseline (review read 1, P1-1)', async t => {
  const f = await setup(t);
  try {
    const loading = f.feed.observe(factory([run({ status: 'running' })], [], T0, { indexedAt: null }), T0);
    assert.equal(loading.ok, false);
    assert.deepEqual(f.feed.status(), { baselined: false, trackedRuns: 0, posts: 0, deliveries: [] });
    f.feed.observe(factory([run({ status: 'waiting' })], [decision('thr_a1')], T0), T0);
    assert.equal(f.feed.status().baselined, true);
    assert.equal(f.rows().length, 0);
  } finally { await f.dispose(); }
});

test('a replaced webhook gives each active run one new post under it; old posts are left alone and finished runs are not posted again (review read 1, P1-3)', async t => {
  const f = await setup(t);
  try {
    f.feed.observe(factory([], [], T0), T0);
    const merged = run({ rootId: 'thr_b2', startedAt: T0 + 2_000, status: 'complete', outcome: 'merged', pr: pr({ state: 'merged' }) });
    f.feed.observe(factory([run(), merged]), T0 + 20_000);
    await f.drain();
    assert.equal(f.forum.posts().length, 2);
    // An event queued for the old webhook is still waiting when the webhook is replaced.
    f.feed.observe(factory([run({ status: 'waiting' }), merged]), T0 + 21_000);
    f.use(HOOK_B);
    await f.drain();
    assert.ok(f.forum.calls.every(c => c.hook === HOOK_ID), 'what was queued for the old webhook is not sent through the new one');
    assert.ok(f.rows().slice(-2).every(r => r.status === 'failed' && /webhook/i.test(r.error ?? '')));
    // The active run's next event creates its post under the new webhook; the merged run gets none.
    assert.ok(f.feed.observe(factory([run({ pr: pr() }), merged]), T0 + 22_000).queued > 0);
    await f.drain();
    f.feed.observe(factory([run({ status: 'complete', outcome: 'merged', pr: pr({ state: 'merged' }) }), merged]), T0 + 23_000);
    await f.drain();
    const viaB = f.forum.calls.filter(c => c.hook === HOOK_B_ID);
    assert.deepEqual(viaB.map(c => c.method), ['POST', 'PATCH', 'POST']);
    assert.equal(viaB[0]!.body.thread_name, 'NM-3433 · Build the team feed');
    assert.match(label(viaB[0]!), /Pull request ready/);
    assert.ok(f.forum.calls.every(c => c.status === 200), 'no edit of another webhook\'s message');
    const runs = (f.db.prepare("SELECT run_id FROM discord_runs WHERE run_id LIKE 'team-feed:%' ORDER BY run_id").all() as { run_id: string }[]).map(r => r.run_id);
    assert.deepEqual(runs, [`team-feed:${HOOK_ID}:thr_a1`, `team-feed:${HOOK_ID}:thr_b2`, `team-feed:${HOOK_B_ID}:thr_a1`]);
    for (const c of f.forum.calls) assert.ok(!JSON.stringify(c.body).includes(HOOK_B_TOKEN));
  } finally { await f.dispose(); }
});

test('a run whose forum post Discord may already show is never posted again', async t => {
  const f = await setup(t);
  try {
    f.feed.observe(factory([], [], T0), T0);
    f.feed.observe(factory([run()]), T0 + 20_000);
    f.forum.script.push(() => { throw new Error('socket hang up'); });
    await f.drain();
    f.feed.observe(factory([run({ status: 'waiting' })]), T0 + 30_000);
    await f.drain();
    assert.equal(f.forum.posts().length, 1);
    assert.equal(f.forum.calls.length, 1);
    assert.deepEqual(f.rows().map(r => r.status), ['unknown', 'failed', 'failed']);
  } finally { await f.dispose(); }
});

test('nothing but the five events is posted: work, stage changes, draft pull requests, endings without a merge and failing checks stay quiet', async t => {
  const f = await setup(t);
  try {
    f.feed.observe(factory([], [], T0), T0);
    f.feed.observe(factory([run()]), T0 + 20_000);
    const before = f.rows().length;
    const quiet = [
      run({ stage: 'review', statusReason: 'Now in Review', reviewRounds: 1 }),
      run({ pr: pr({ state: 'draft' }) }),
      run({ status: 'blocked', statusReason: 'Blocked: waiting on a fixture' }),
      run({ status: 'complete', outcome: 'ended' }),
      run({ status: 'complete', outcome: 'closed', pr: pr({ state: 'closed' }) }),
      run({ status: 'complete', outcome: 'abandoned', pr: pr() }),
      run({ lastEventAt: T0 + 99_000, threadCount: 4 }),
    ];
    for (const [i, raw] of quiet.entries()) assert.equal(f.feed.observe(factory([raw]), T0 + 30_000 + i).queued, 0, JSON.stringify(raw));
    assert.equal(f.rows().length, before);
    // An open pull request whose checks turn red is still the same pull request ready: nothing more.
    assert.ok(f.feed.observe(factory([run({ pr: pr() })]), T0 + 40_000).queued > 0);
    const ready = f.rows().length;
    assert.equal(f.feed.observe(factory([run({ pr: pr({ checks: { state: 'failing', total: 3, passed: 1, failed: 2, pending: 0 } }) })]), T0 + 41_000).queued, 0);
    assert.equal(f.rows().length, ready);
  } finally { await f.dispose(); }
});

test('the first poll after the feed comes on posts nothing for runs that already exist; a run started after it is posted', async t => {
  const f = await setup(t);
  try {
    const existing = [
      run({ rootId: 'thr_e1', status: 'running' }),
      run({ rootId: 'thr_e2', status: 'waiting' }),
      run({ rootId: 'thr_e3', pr: pr() }),
      run({ rootId: 'thr_e4', status: 'complete', outcome: 'merged', pr: pr({ state: 'merged' }) }),
      run({ rootId: 'thr_e5', status: 'failed', outcome: 'failed' }),
    ];
    assert.equal(f.feed.observe(factory(existing, [decision('thr_e1')], T0 + 10_000), T0 + 10_000).queued, 0);
    assert.equal(f.rows().length, 0, 'enabling the feed does not flood the channel');
    assert.deepEqual(f.feed.status(), { baselined: true, trackedRuns: 5, posts: 0, deliveries: [] });
    // A run Factory had not listed yet but that started before the feed came on is old: no post.
    assert.equal(f.feed.observe(factory([...existing, run({ rootId: 'thr_late', startedAt: T0 + 5_000 })], [], T0 + 20_000), T0 + 20_000).queued, 0);
    // A run started after it is new.
    assert.ok(f.feed.observe(factory([...existing, run({ rootId: 'thr_new', startedAt: T0 + 15_000 })], [], T0 + 30_000), T0 + 30_000).queued > 0);
    await f.drain();
    assert.equal(f.forum.posts().length, 1);
    assert.match(label(f.forum.posts()[0]!), /Started/);
    // An existing run's next transition is posted: its first event creates its post.
    f.feed.observe(factory([...existing.slice(0, 2), run({ rootId: 'thr_e3', status: 'complete', outcome: 'merged', pr: pr({ state: 'merged' }) })], [], T0 + 40_000), T0 + 40_000);
    await f.drain();
    assert.equal(f.forum.posts().length, 2);
    assert.match(label(f.forum.posts()[1]!), /Merged/);
  } finally { await f.dispose(); }
});

test('repeated polls and a restart queue each event once', async t => {
  const f = await setup(t);
  try {
    f.feed.observe(factory([], [], T0), T0);
    const answer = factory([run({ pr: pr() }), run({ rootId: 'thr_b2', startedAt: T0 + 2_000, status: 'waiting' })]);
    const first = f.feed.observe(answer, T0 + 20_000).queued;
    assert.ok(first > 0);
    const count = f.rows().length;
    for (let i = 0; i < 3; i++) assert.equal(f.feed.observe(answer, T0 + 21_000 + i).queued, 0);
    // The plugin loads again on the same database: what it already queued is not queued again.
    const again = f.fresh();
    assert.equal(again.observe(answer, T0 + 30_000).queued, 0);
    assert.equal(f.rows().length, count);
    await f.drain();
    assert.equal(again.observe(answer, T0 + 31_000).queued, 0);
    assert.equal(f.forum.posts().length, 2);
    // The next transition after the restart is queued once.
    const merged = factory([run({ status: 'complete', outcome: 'merged', pr: pr({ state: 'merged' }) }), run({ rootId: 'thr_b2', startedAt: T0 + 2_000, status: 'waiting' })]);
    assert.ok(again.observe(merged, T0 + 40_000).queued > 0);
    assert.equal(again.observe(merged, T0 + 41_000).queued, 0);
    assert.equal(f.fresh().observe(merged, T0 + 42_000).queued, 0);
    await f.drain();
    assert.equal(f.forum.posts().length, 2);
    assert.equal(f.forum.calls.filter(c => c.method === 'PATCH').length, 1);
  } finally { await f.dispose(); }
});

test('a decision answered sends the card back to started without a reply; a second decision is posted again', async t => {
  const f = await setup(t);
  try {
    f.feed.observe(factory([], [], T0), T0);
    f.feed.observe(factory([run()]), T0 + 20_000);
    f.feed.observe(factory([run({ status: 'waiting' })]), T0 + 21_000);
    f.feed.observe(factory([run()]), T0 + 22_000);
    f.feed.observe(factory([run()], [decision('thr_a1')]), T0 + 23_000);
    await f.drain();
    const edits = f.forum.calls.filter(c => c.method === 'PATCH').map(e => label(e).split('\n')[0]);
    assert.deepEqual(edits, ['🟡 **Needs input**', '🔵 **Started**', '🟡 **Needs input**']);
    const replies = f.forum.calls.filter(c => c.method === 'POST' && c.body.thread_name === undefined);
    assert.equal(replies.length, 2, 'one reply per decision, none for going back to work');
  } finally { await f.dispose(); }
});

test('team feed runs are keyed apart from every other destination\'s runs', async t => {
  const f = await setup(t);
  try {
    // Another destination already holds a run root under the bare thread id.
    f.db.prepare(`INSERT INTO discord_runs(run_id,message_id,channel_id,thread_id,root_thread_id,thread_name,created_at,updated_at)
      VALUES('thr_a1','111','222',NULL,NULL,'other',?,?)`).run(Date.now(), Date.now());
    f.feed.observe(factory([], [], T0), T0);
    f.feed.observe(factory([run()]), T0 + 20_000);
    await f.drain();
    assert.equal(f.forum.posts().length, 1, 'the team feed made its own post');
    const runs = f.db.prepare('SELECT run_id, message_id FROM discord_runs ORDER BY run_id').all() as { run_id: string; message_id: string }[];
    assert.deepEqual(runs.map(r => r.run_id), [`team-feed:${HOOK_ID}:thr_a1`, 'thr_a1']);
    assert.equal(runs[1]!.message_id, '111', 'the other destination\'s run is untouched');
    assert.ok(f.rows().every(r => r.id.startsWith('team-feed:')));
  } finally { await f.dispose(); }
});

test('no BB link, no thread id and no mention reaches the team feed; secrets are sealed', async t => {
  const f = await setup(t, { bbHosts: ['peter.getbb.app'], secrets: [HOOK, HOOK_TOKEN] });
  try {
    f.feed.observe(factory([], [], T0), T0);
    const title = `Fix ${APP}/projects/proj_npi/threads/thr_a1 for @everyone and <@123456789012345678> ${HOOK_TOKEN}`;
    f.feed.observe(factory([run({ title })]), T0 + 20_000);
    f.feed.observe(factory([run({ title, status: 'waiting', statusReason: `A question at ${APP}/threads/thr_a1` })]), T0 + 21_000);
    f.feed.observe(factory([run({ title, pr: pr() })]), T0 + 22_000);
    f.feed.observe(factory([run({ title, status: 'failed', outcome: 'failed', statusReason: `Error: ${HOOK}` })]), T0 + 23_000);
    // What is stored is sealed too.
    for (const r of f.rows()) {
      assert.ok(!r.notice.includes(HOOK_TOKEN) && !r.notice.includes('getbb.app'), r.notice);
    }
    await f.drain();
    assert.ok(f.forum.calls.length >= 5);
    for (const c of f.forum.calls) {
      const sent = JSON.stringify(c.body);
      assert.ok(!sent.includes('getbb.app'), sent);
      assert.ok(!sent.includes('/threads/'), sent);
      assert.ok(!sent.includes('thr_'), sent);
      assert.ok(!sent.includes(HOOK_TOKEN), sent);
      assert.ok(!sent.includes('@everyone') && !/<@\d/.test(sent), sent);
      assert.deepEqual(c.body.allowed_mentions, NO_MENTIONS);
    }
  } finally { await f.dispose(); }
});

/** The plugin itself on a fake host, with Factory's `runs_list` answered by `answer`. */
async function load(t: TestContext, settings: Record<string, string | number | boolean>) {
  const factoryCalls: { pluginId: string; method: string; input: unknown }[] = [];
  let answer: () => unknown = () => factory([]);
  const { bb, harness } = createFakePluginHost({
    pluginId: 'discord-notifications', settings: { appUrl: APP, ...settings },
    sdk: { plugins: { callRpc: async ({ pluginId, method, input, outputSchema }: { pluginId: string; method: string; input: unknown; outputSchema?: { parse(v: unknown): unknown } }) => {
      factoryCalls.push({ pluginId, method, input });
      if (pluginId !== 'factory-views') throw new Error(`no plugin ${pluginId}`);
      const out = answer();
      return outputSchema ? outputSchema.parse(out) : out;
    } } } as never,
  });
  const forum = fakeForum();
  t.mock.method(globalThis, 'fetch', forum.fetch);
  const logs: string[] = [];
  for (const level of ['debug', 'info', 'warn', 'error'] as const) {
    const write = bb.log[level].bind(bb.log);
    bb.log[level] = ((message: string, ...rest: unknown[]) => { logs.push(String(message)); return write(message, ...rest as []); }) as typeof bb.log[typeof level];
  }
  await plugin(bb);
  const status = async () => JSON.parse((await harness.behavior.runCli(['status', '--json'])).stdout) as { teamFeed: Json };
  /** Runs the feed's service until it has polled `n` more times, or was given a fair chance to. */
  const poll = async (expectFactory = true) => {
    const before = factoryCalls.length;
    const svc = harness.behavior.runService('team-feed');
    const deadline = performance.now() + 2_000;
    while (performance.now() < deadline) {
      const s = (await status()).teamFeed;
      if (expectFactory ? factoryCalls.length > before && s.lastPoll !== null : performance.now() > deadline - 1_700) break;
      await new Promise(r => setTimeout(r, 10));
    }
    // One more turn of the event loop lets a poll that answered finish its write.
    await new Promise(r => setTimeout(r, 20));
    svc.controller.abort();
    await svc.done;
  };
  const deliver = async (until: () => boolean) => {
    const svc = harness.behavior.runService('deliver');
    const deadline = performance.now() + 3_000;
    while (!until() && performance.now() < deadline) await new Promise(r => setTimeout(r, 10));
    svc.controller.abort();
    await svc.done;
  };
  return {
    bb, harness, forum, logs, factoryCalls, status, poll, deliver,
    set answer(next: () => unknown) { answer = next; },
    rows: () => bb.storage.database().prepare("SELECT id, status FROM notices WHERE lane LIKE 'run:team-feed:%' ORDER BY rowid").all() as { id: string; status: string }[],
    dispose: () => harness.lifecycle.dispose(),
  };
}

test('the team feed is off by default: with its webhook set it still reads nothing and posts nothing', async t => {
  const p = await load(t, { webhookUrl: NOTIFY, teamFeedWebhookUrl: HOOK });
  try {
    p.answer = () => factory([run()]);
    await p.poll(false);
    assert.equal(p.factoryCalls.length, 0, 'Factory is never asked');
    assert.equal(p.rows().length, 0);
    const s = (await p.status()).teamFeed;
    assert.equal(s.enabled, false);
    assert.equal(s.configured, true);
    assert.equal(s.baselined, false);
  } finally { await p.dispose(); }
});

test('with the feed on and no webhook, or an invalid one, nothing is read or posted', async t => {
  const p = await load(t, { teamFeedEnabled: true });
  try {
    p.answer = () => factory([run()]);
    await p.poll(false);
    assert.equal(p.factoryCalls.length, 0);
    const s = (await p.status()).teamFeed;
    assert.deepEqual([s.enabled, s.configured], [true, false]);
    await assert.rejects(p.harness.behavior.setSettings({ teamFeedWebhookUrl: 'https://example.com/api/webhooks/1/abc' }), 'an invalid webhook is refused');
    assert.equal(p.rows().length, 0);
  } finally { await p.dispose(); }
});

test('the feed reads Factory\'s runs_list and posts through the forum webhook; Factory missing or failing is a quiet no-op', async t => {
  const p = await load(t, { teamFeedEnabled: true, teamFeedWebhookUrl: HOOK });
  try {
    p.answer = () => { throw new Error('plugin factory-views is not running'); };
    await p.poll();
    let s = (await p.status()).teamFeed;
    assert.equal(s.baselined, false);
    assert.equal((s.lastPoll as Json).ok, false);
    assert.equal(p.rows().length, 0);
    // A malformed answer is a failed read too, never a crash.
    p.answer = () => ({ nope: true });
    await p.poll();
    assert.equal(((await p.status()).teamFeed.lastPoll as Json).ok, false);
    // Factory is still building its first index: its answer is not used, not even as the baseline.
    p.answer = () => factory([run({ rootId: 'thr_old', startedAt: T0 })], [], Date.now(), { indexedAt: null });
    await p.poll();
    s = (await p.status()).teamFeed;
    assert.deepEqual([s.baselined, (s.lastPoll as Json).ok], [false, false]);
    assert.match(String((s.lastPoll as Json).error), /index/);
    // Factory answers: the first answer is the baseline, posted nowhere. The sources that decide
    // events and that Factory could not read are named.
    p.answer = () => factory([run({ rootId: 'thr_old', startedAt: T0 })], [], Date.now(), { unavailable: ['Tasks', 'Bots (desks)'] });
    await p.poll();
    s = (await p.status()).teamFeed;
    assert.deepEqual([s.baselined, s.trackedRuns, (s.lastPoll as Json).ok], [true, 1, true]);
    assert.deepEqual((s.lastPoll as Json).unavailable, ['Tasks']);
    assert.deepEqual(p.factoryCalls.at(-1), { pluginId: 'factory-views', method: 'runs_list', input: null });
    // A run started after the baseline is posted to the team forum through the delivery service.
    p.answer = () => factory([run({ rootId: 'thr_old', startedAt: T0 }), run({ rootId: 'thr_new', startedAt: Date.now() + 1_000 })], [], Date.now() + 2_000);
    await p.poll();
    await p.deliver(() => p.rows().length > 0 && p.rows().every(r => r.status === 'sent'));
    assert.deepEqual(p.rows().map(r => r.status), ['sent']);
    assert.equal(p.forum.posts().length, 1);
    assert.ok(p.forum.calls.every(c => c.path.startsWith('/webhooks/223456789012345678/')), 'only the team feed webhook is used');
    s = (await p.status()).teamFeed;
    assert.deepEqual([s.trackedRuns, s.posts], [2, 1]);
    assert.deepEqual(s.deliveries, [{ status: 'sent', count: 1 }]);
    // The same status over RPC.
    const rpc = await p.harness.behavior.callRpc('teamFeed.status', null) as Json;
    assert.deepEqual([rpc.enabled, rpc.configured, rpc.trackedRuns, rpc.posts], [true, true, 2, 1]);
  } finally { await p.dispose(); }
});

test('turning the feed off fails what it had queued and baselines again when it comes back on', async t => {
  const p = await load(t, { teamFeedEnabled: true, teamFeedWebhookUrl: HOOK });
  try {
    p.answer = () => factory([], [], Date.now());
    await p.poll();
    const start = Date.now();
    p.answer = () => factory([run({ startedAt: start + 1_000 })], [], start + 2_000);
    await p.poll();
    assert.equal(p.rows().length, 1);
    await p.harness.behavior.setSettings({ teamFeedEnabled: false });
    // While off, nothing it queued goes out and Factory is not read.
    await p.deliver(() => p.rows().every(r => r.status !== 'pending'));
    assert.deepEqual(p.rows().map(r => r.status), ['failed']);
    assert.equal(p.forum.calls.length, 0);
    const calls = p.factoryCalls.length;
    await p.poll(false);
    assert.equal(p.factoryCalls.length, calls);
    assert.equal((await p.status()).teamFeed.baselined, false);
    // Back on: what changed while it was off is a baseline, not a flood.
    await p.harness.behavior.setSettings({ teamFeedEnabled: true });
    p.answer = () => factory([run({ startedAt: start + 1_000, status: 'complete', outcome: 'merged', pr: pr({ state: 'merged' }) }), run({ rootId: 'thr_while_off', startedAt: start + 3_000 })], [], Date.now() + 5_000);
    await p.poll();
    assert.equal((await p.status()).teamFeed.baselined, true);
    assert.equal(p.rows().length, 1, 'nothing new was queued');
  } finally { await p.dispose(); }
});

test('the team feed webhook is a sealed secret: never in a payload, the status, the RPC or a log', async t => {
  const p = await load(t, { teamFeedEnabled: true, teamFeedWebhookUrl: HOOK });
  try {
    p.answer = () => factory([], [], Date.now());
    await p.poll();
    const start = Date.now();
    p.answer = () => factory([run({ title: `Leaks ${HOOK} and ${HOOK_TOKEN}`, startedAt: start + 1_000 })], [], start + 2_000);
    await p.poll();
    await p.deliver(() => p.forum.calls.length > 0);
    assert.equal(p.forum.posts().length, 1);
    for (const c of p.forum.calls) assert.ok(!JSON.stringify(c.body).includes(HOOK_TOKEN));
    const stored = p.bb.storage.database().prepare('SELECT notice FROM notices').all() as { notice: string }[];
    for (const r of stored) assert.ok(!r.notice.includes(HOOK_TOKEN));
    const cli = (await p.harness.behavior.runCli(['status', '--json'])).stdout;
    assert.ok(!cli.includes(HOOK_TOKEN) && !cli.includes('223456789012345678'), cli);
    const rpc = JSON.stringify(await p.harness.behavior.callRpc('teamFeed.status', null));
    assert.ok(!rpc.includes(HOOK_TOKEN), rpc);
    for (const line of p.logs) assert.ok(!line.includes(HOOK_TOKEN), line);
    // A queued row holds the destination's name, never its URL.
    const lanes = p.bb.storage.database().prepare("SELECT notice FROM notices WHERE lane LIKE 'run:team-feed:%'").all() as { notice: string }[];
    assert.ok(lanes.every(r => JSON.parse(r.notice).destination === `team-feed:${HOOK_ID}`), 'the destination names the webhook by its id alone');
  } finally { await p.dispose(); }
});

test('a webhook replaced while the feed was off gets each active run\'s post on its next event (review read 1, P1-3)', async t => {
  const f = await setup(t);
  try {
    f.feed.observe(factory([], [], T0), T0);
    f.feed.observe(factory([run()]), T0 + 20_000);
    await f.drain();
    f.feed.observe(factory([run({ status: 'waiting' })]), T0 + 21_000);
    await f.drain();
    // Off, the webhook cleared and a new one set, then on again: a new baseline.
    f.current.enabled = false;
    f.feed.disarm();
    f.use(HOOK_B);
    f.current.enabled = true;
    assert.equal(f.feed.observe(factory([run({ status: 'waiting' })], [], T0 + 30_000), T0 + 30_000).queued, 0);
    assert.ok(f.feed.observe(factory([run({ pr: pr() })], [], T0 + 31_000), T0 + 31_000).queued > 0);
    await f.drain();
    const viaB = f.forum.calls.filter(c => c.hook === HOOK_B_ID);
    assert.deepEqual(viaB.map(c => [c.method, typeof c.body.thread_name]), [['POST', 'string']]);
    assert.ok(f.forum.calls.every(c => c.status === 200));
    assert.equal(f.feed.status().posts, 1, 'posts counts the current webhook\'s');
  } finally { await f.dispose(); }
});

test('the plugin follows a replaced team feed webhook: its runs\' next events post through the new one only (review read 1, P1-3)', async t => {
  const p = await load(t, { teamFeedEnabled: true, teamFeedWebhookUrl: HOOK });
  try {
    p.answer = () => factory([], [], Date.now());
    await p.poll();
    const start = Date.now();
    p.answer = () => factory([run({ startedAt: start + 1_000 })], [], start + 2_000);
    await p.poll();
    await p.deliver(() => p.forum.posts().length === 1);
    await p.harness.behavior.setSettings({ teamFeedWebhookUrl: HOOK_B });
    p.answer = () => factory([run({ startedAt: start + 1_000, pr: pr() })], [], start + 3_000);
    await p.poll();
    await p.deliver(() => p.forum.posts().length === 2);
    const posts = p.forum.posts();
    assert.deepEqual(posts.map(c => c.hook), [HOOK_ID, HOOK_B_ID]);
    assert.match(label(posts[1]!), /Pull request ready/);
    assert.ok(p.forum.calls.every(c => c.status === 200));
    const cli = (await p.harness.behavior.runCli(['status', '--json'])).stdout;
    assert.ok(!cli.includes(HOOK_B_TOKEN) && !cli.includes(HOOK_B_ID), cli);
    for (const line of p.logs) assert.ok(!line.includes(HOOK_B_TOKEN), line);
  } finally { await p.dispose(); }
});
