import { open } from '../src/egress.ts';
import { seal } from './fakes/seal.ts';
import { freshLimiter } from './fakes/limiter.ts';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createFakePluginHost, makeThreadResponse, experimental_scanPublicSdkOnly } from '@get-bb/plugin-sdk/testing';
import { approvalDetail, makePayload as sealedPayload, questionDetail, sendWebhook, validateWebhook, type Interaction, type Notice } from '../src/notification.ts';
import { createOutbox, outcomeOf } from '../src/outbox.ts';
import { MIGRATIONS } from '../src/db.ts';
import plugin from '../server.ts';

const webhook = 'https://discord.com/api/webhooks/123456789012345678/fake-token';
/** The alert body as Discord receives it: `makePayload` returns it sealed, and the webhook opens it. */
const makePayload = (n: Notice, o: { mentionUserId: string; appUrl: string }) => open(sealedPayload(n, { ...o, seal }));
const notice: Notice = { kind: 'question', threadId: 'thr_test', projectId: 'proj_test',
  title: 'Question', detail: 'Choose a destination', occurredAt: 1000 };

function question(origin: 'provider' | 'plugin', id = 'q1'): Interaction {
  const base = { id, threadId: 'thr_test', turnId: 'turn_test', createdAt: 1000,
    status: 'pending' as const, statusReason: null, resolvedAt: null, resolution: null };
  const questions = [{ id: 'destination', prompt: 'Which destination?', shortLabel: 'Destination', multiSelect: false, allowFreeText: true, required: true }];
  return origin === 'provider' ? { ...base,
    providerId: 'claude-code', providerRequestId: id, providerThreadId: 'session_test',
    payload: { kind: 'user_question', questions } } : { ...base,
    origin: { kind: 'plugin', pluginId: 'ask-user-question', rendererId: 'ask-user-question' },
    payload: { kind: 'plugin', title: 'Destination', data: { questions } } };
}

test('native and plugin AskUserQuestion prompts are recognized; unrelated interactions are ignored', () => {
  assert.equal(questionDetail(question('provider')), 'Which destination?');
  assert.equal(questionDetail(question('plugin')), 'Which destination?');
  const other = question('plugin');
  if (other.origin?.kind === 'plugin') other.origin.pluginId = 'secrets';
  assert.equal(questionDetail(other), null);
  assert.equal(questionDetail({ ...question('provider'), status: 'resolved' }), null);
});

test('webhook destination validation rejects redirects, credential URLs, and arbitrary hosts', () => {
  assert.equal(validateWebhook(webhook), true);
  for (const url of ['http://discord.com/api/webhooks/1/a', 'https://discord.com.evil.test/api/webhooks/1/a',
    'https://user@discord.com/api/webhooks/1/a', 'https://discord.com/api/webhooks/1/a/../delete', `${webhook}?redirect=evil`]) {
    assert.equal(validateWebhook(url), false, url);
  }
});

test('payload keeps question content bounded, only permits the configured mention, and links the exact thread', () => {
  const payload = makePayload({ ...notice, kind: 'approval', detail: '@everyone ' + webhook + ' x'.repeat(2000) },
    { mentionUserId: '123456789012345678', appUrl: 'https://peter.getbb.app' });
  assert.deepEqual(payload.allowed_mentions, { parse: [], users: ['123456789012345678'] });
  assert.match(payload.content, /^<@123456789012345678> Approval needed$/);
  // Only an approval decision mentions the user (Peter, 2026-12-14): a question, a failure and an ended thread do not.
  for (const kind of ['question', 'failed', 'completed', 'stopped'] as const) {
    const quiet = makePayload({ ...notice, kind, detail: '<@123456789012345678> finished' },
      { mentionUserId: '123456789012345678', appUrl: 'https://peter.getbb.app' });
    assert.ok(!quiet.content.includes('<@'));
    assert.deepEqual(quiet.allowed_mentions, { parse: [], users: [] });
  }
  // A question about merging, deploying or production is a decision Discord never takes: it mentions too.
  const deploy = makePayload({ ...notice, detail: 'Deploy it to production now?' }, { mentionUserId: '123456789012345678', appUrl: '' });
  assert.equal(deploy.content, '<@123456789012345678> Question needs your answer');
  const pendingApproval = { ...question('provider'), payload: { kind: 'approval', availableDecisions: ['allow_once', 'deny'], reason: 'Run the script', subject: { kind: 'command', command: 'npm run secret-thing' } } } as never;
  assert.equal(approvalDetail(pendingApproval), 'Run the script');
  assert.equal(approvalDetail({ ...(pendingApproval as object), payload: { kind: 'approval', reason: null } } as never), 'This thread waits on your approval. Open it in BB to decide.');
  assert.equal(approvalDetail(question('provider')), null);
  assert.equal(approvalDetail({ ...(pendingApproval as object), status: 'resolved' } as never), null);
  assert.equal(payload.embeds[0]!.url, 'https://peter.getbb.app/projects/proj_test/threads/thr_test');
  assert.equal(makePayload({ ...notice, projectId: 'proj_personal' }, { mentionUserId: '', appUrl: 'https://peter.getbb.app' }).embeds[0]!.url,
    'https://peter.getbb.app/threads/thr_test');
  assert.match(payload.embeds[0]!.fields[0]!.value, /Open in BB web/);
  assert.ok(payload.embeds[0]!.description.length <= 1800);
  assert.ok(!JSON.stringify(payload).includes('fake-token'));
});

test('Discord confirms delivery; a rate limit holds the next send; errors never expose the webhook token', async t => {
  const payload = sealedPayload(notice, { mentionUserId: '', appUrl: '', seal });
  const signal = new AbortController().signal;
  const fetches = t.mock.method(globalThis, 'fetch', async (url: string | URL | Request, init?: RequestInit) => {
    assert.equal(new URL(String(url)).searchParams.get('wait'), 'true');
    assert.equal(init?.redirect, 'error');
    return new Response('{}', { status: 200 });
  });
  assert.deepEqual(await sendWebhook(webhook, payload, signal, freshLimiter()), { ok: true });
  const limiter = freshLimiter();
  t.mock.method(globalThis, 'fetch', async () => new Response('{"retry_after":2.5}', { status: 429 }));
  assert.deepEqual(await sendWebhook(webhook, payload, signal, limiter), { ok: false, retryMs: 2500, error: 'Discord HTTP 429' });
  // The limit is remembered: the next send to this webhook makes no request at all until it is over.
  const before = fetches.mock.callCount();
  const held = await sendWebhook(webhook, payload, signal, limiter);
  assert.ok(!held.ok && held.held === true && held.retryMs! > 2000 && held.retryMs! <= 2500);
  assert.ok(!(await sendWebhook('https://discord.com/api/webhooks/999999999999999999/other-token', payload, signal, limiter)).ok, 'another webhook is not held by this one');
  t.mock.method(globalThis, 'fetch', async () => { throw new Error(`failed ${webhook}`); });
  const result = await sendWebhook(webhook, payload, signal, freshLimiter());
  assert.ok(!JSON.stringify(result).includes('fake-token'));
  assert.ok(!result.ok && result.ambiguous === true, 'a connection that dropped may have delivered');
  assert.ok(before >= 1);
});

test('the outbox takes a row before it is sent, backs off, caps retries, and never resends an unknown outcome', async () => {
  const { bb, harness } = createFakePluginHost({ pluginId: 'discord-notifications' });
  try {
    const outbox = createOutbox(bb, seal);
    assert.equal(outbox.enqueue('q1', notice, 1000), true);
    assert.equal(outbox.enqueue('q1', notice, 1000), false);
    outbox.enqueue('q2', notice, 1001);
    outbox.enqueue('q3', notice, 1002);
    outbox.enqueue('q4', notice, 1003);
    // Taken once: a second sender finds nothing to take, and the row is not offered while it is out.
    assert.equal(outbox.claim('q1'), true);
    assert.equal(outbox.claim('q1'), false);
    assert.equal(outbox.status('q1').status, 'sending');
    assert.equal(outbox.next(1001)?.id, 'q2');
    // A 429 is a definite "not delivered": it goes back, due when Discord said.
    outbox.record('q1', { kind: 'not-sent', retryMs: 2500, error: 'Discord HTTP 429' }, 1000);
    assert.equal(outbox.next(3499)?.id, 'q2');
    assert.equal(outbox.claim('q2'), true);
    // A lost answer, a 5xx or a stop mid-request is unknown: never sent again, never counted as failed.
    outbox.record('q2', outcomeOf({ ok: false, retryMs: 15_000, error: 'Discord HTTP 502', ambiguous: true }), 1000);
    assert.deepEqual(outbox.status('q2'), { status: 'unknown', error: 'Discord HTTP 502' });
    assert.equal(outbox.claim('q2'), false);
    assert.equal(outbox.next(3500)?.id, 'q1');
    assert.equal(outbox.claim('q1'), true);
    outbox.record('q1', { kind: 'sent' }, 3500);
    assert.equal(outbox.status('q1').status, 'sent');
    // A hold makes no request and uses up no attempt.
    for (let i = 0; i < 8; i++) {
      assert.equal(outbox.claim('q3'), true);
      outbox.record('q3', outcomeOf({ ok: false, retryMs: 10, error: 'Waiting', held: true }), 5000);
    }
    assert.equal(outbox.status('q3').status, 'pending');
    // Five real attempts that were each definitely not delivered, then it fails.
    for (let i = 0; i < 5; i++) {
      assert.equal(outbox.status('q4').status, 'pending', `attempt ${i + 1}`);
      assert.equal(outbox.claim('q4'), true);
      outbox.record('q4', { kind: 'not-sent', retryMs: 1, error: 'Discord HTTP 429' }, 9000);
    }
    assert.equal(outbox.status('q4').status, 'failed');
    // A crash or reload with a request out: the row is unknown afterwards. A late confirmation settles it.
    assert.equal(outbox.claim('q3'), true);
    const reloaded = createOutbox(bb, seal);
    assert.equal(reloaded.recover(), 1);
    assert.equal(reloaded.status('q3').status, 'unknown');
    assert.equal(reloaded.next(100_000), null, 'nothing unknown, sent or failed is ever offered again');
    outbox.record('q3', { kind: 'sent' }, 9000);
    assert.equal(reloaded.status('q3').status, 'sent');
    assert.equal(reloaded.enqueue('q1', notice, 4000), false);
  } finally { await harness.lifecycle.dispose(); }
});

test('harness events dedupe questions, suppress hidden workers and idle awaiting an answer, then notify a manual stop', async t => {
  const pending = [question('plugin')];
  const { bb, harness } = createFakePluginHost({ pluginId: 'discord-notifications',
    settings: { webhookUrl: webhook, appUrl: 'https://peter.getbb.app' }, sdk: { threads: {
      interactions: { list: async () => pending },
      events: { list: async () => [{ seq: 10, type: 'system/thread/interrupted', data: { reason: 'manual-stop' } }] },
    } } });
  const delivered: string[] = [];
  t.mock.method(globalThis, 'fetch', async (_url: string | URL | Request, init?: RequestInit) => {
    delivered.push(String(init?.body)); return new Response('{}', { status: 200 });
  });
  try {
    await plugin(bb);
    const thread = makeThreadResponse({ id: 'thr_test', projectId: 'proj_test', visibility: 'visible' });
    await harness.behavior.emitThreadEvent('interaction.pending', { thread, interaction: question('plugin') });
    await harness.behavior.emitThreadEvent('interaction.pending', { thread, interaction: question('plugin') });
    await harness.behavior.emitThreadEvent('interaction.pending', { thread: { ...thread, visibility: 'hidden' }, interaction: question('plugin', 'hidden') });
    await harness.behavior.emitThreadEvent('thread.idle', { thread, lastAssistantText: null });
    assert.match((await harness.behavior.runCli(['status'])).stdout, /"count": 1/);
    pending.length = 0;
    await harness.behavior.emitThreadEvent('thread.idle', { thread, lastAssistantText: null });
    await harness.behavior.emitThreadEvent('thread.idle', { thread, lastAssistantText: null });
    const svc = harness.behavior.runService('deliver');
    t.after(() => svc.controller.abort());
    const deadline = Date.now() + 3500;
    while (delivered.length < 2 && Date.now() < deadline) await new Promise(r => setTimeout(r, 20));
    svc.controller.abort(); await svc.done;
    assert.equal(delivered.length, 2);
    assert.match(delivered[0]!, /Question needs your answer/);
    assert.match(delivered[1]!, /Thread stopped/);
    assert.ok(delivered.every(d => !d.includes('<@')), 'neither mentions anyone');
    assert.ok(delivered.every(d => d.includes('peter.getbb.app/projects/proj_test/threads/thr_test')));
  } finally { await harness.lifecycle.dispose(); }
});

test('the plugin loads on the database the installed build created: its three statements are kept character for character', async () => {
  // Verbatim from the installed build (da9239f, src/outbox.ts), indentation included. The host stores a
  // hash of each statement it applied and refuses a plugin whose statement at that index differs.
  const installed = [
    `CREATE TABLE notices (id TEXT PRIMARY KEY, notice TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'pending',
      attempts INTEGER NOT NULL DEFAULT 0, next_at INTEGER NOT NULL, created_at INTEGER NOT NULL, error TEXT)`,
    `CREATE INDEX notices_due ON notices(status, next_at)`,
    `CREATE TABLE delivery_state (id INTEGER PRIMARY KEY CHECK(id=1), blocked_until INTEGER NOT NULL);
     INSERT INTO delivery_state VALUES(1,0)`,
  ];
  const { bb, harness } = createFakePluginHost({ pluginId: 'discord-notifications', settings: { webhookUrl: webhook } });
  try {
    const db = bb.storage.database();
    bb.storage.migrate(db, installed);
    // The hashes the installed plugin's database holds, read from it on 2026-12-02.
    const hashes = () => (db.prepare('SELECT substr(statement_hash, 1, 16) AS h FROM _bb_migrations ORDER BY id LIMIT 3').all() as { h: string }[]).map(r => r.h);
    assert.deepEqual(hashes(), ['f35fc41d29d52786', 'b0b735285f1d2b7e', '8dd5c5a31095fb5d']);
    db.prepare("INSERT INTO notices(id,notice,status,next_at,created_at) VALUES('terminal:thr_1:1','{}','sent',0,?)").run(Date.now());

    await plugin(bb);
    assert.deepEqual(MIGRATIONS.slice(0, 3), installed);
    assert.deepEqual(hashes(), ['f35fc41d29d52786', 'b0b735285f1d2b7e', '8dd5c5a31095fb5d']);
    assert.equal((db.prepare('SELECT count(*) AS n FROM _bb_migrations').get() as { n: number }).n, MIGRATIONS.length, 'the later statements were applied on top');
    const status = JSON.parse((await harness.behavior.runCli(['status', '--json'])).stdout);
    assert.deepEqual([status.configured, status.deliveries, status.intake.bot.state], [true, [{ status: 'sent', count: 1 }], 'off']);
  } finally { await harness.lifecycle.dispose(); }
});

test('plugin uses only public SDK and package-local imports', async () => {
  const result = await experimental_scanPublicSdkOnly(new URL('..', import.meta.url).pathname);
  // The Phase A script and the tests open a local SQLite file; plugin code only uses bb.storage.
  const local = (v: { file: string; specifier: string }) => /^(scripts|test)\//.test(v.file) && v.specifier === 'better-sqlite3';
  // React is the host's shimmed copy, and only the frontend pages import it.
  const host = (v: { file: string; specifier: string }) => /^(app\.tsx|src\/ui\/|demo\/)/.test(v.file) && /^react(\/jsx-runtime)?$/.test(v.specifier);
  // The standalone demo mounts the pages itself, with the react-dom that @get-bb/plugin-sdk brings in.
  const demo = (v: { file: string; specifier: string }) => v.file.startsWith('demo/') && v.specifier === 'react-dom/client';
  // The DOM tests mount the pages with React and compile them with the TypeScript the repo checks types with.
  const dom = (v: { file: string; specifier: string }) => v.file.startsWith('test/') && ['react', 'react-dom/client', 'typescript'].includes(v.specifier);
  assert.deepEqual(result.violations.filter(v => !local(v) && !host(v) && !demo(v) && !dom(v)), []);
  assert.deepEqual(result.privateDependencies, []);
});

test('completion and failure each notify on new runs; diagnostic failures do not lose the failure alert', async () => {
  let runSeq = 20;
  let diagnosticsFail = false;
  const { bb, harness } = createFakePluginHost({ pluginId: 'discord-notifications', settings: { webhookUrl: webhook }, sdk: { threads: {
    interactions: { list: async () => [] },
    events: { list: async () => {
      if (diagnosticsFail) throw new Error('temporary event read failure');
      return [{ seq: runSeq, type: 'turn/started', data: {} }];
    } },
  } } });
  try {
    await plugin(bb);
    const thread = makeThreadResponse({ id: 'thr_test' });
    const outbox = createOutbox(bb, seal);
    await harness.behavior.emitThreadEvent('thread.idle', { thread, lastAssistantText: 'done' });
    assert.equal(outbox.next()?.notice.kind, 'completed');
    outbox.claim(`terminal:thr_test:${runSeq}`); outbox.record(`terminal:thr_test:${runSeq}`, { kind: 'sent' });
    runSeq++;
    await harness.behavior.emitThreadEvent('thread.failed', { thread, error: 'private error details' });
    assert.equal(outbox.next()?.notice.kind, 'failed');
    assert.ok(!outbox.next()?.notice.detail.includes('private error details'));
    outbox.claim(`terminal:thr_test:${runSeq}`); outbox.record(`terminal:thr_test:${runSeq}`, { kind: 'sent' });
    diagnosticsFail = true;
    await harness.behavior.emitThreadEvent('thread.failed', { thread: { ...thread, updatedAt: thread.updatedAt + 1000 }, error: null });
    assert.equal(outbox.next()?.notice.kind, 'failed');
  } finally { await harness.lifecycle.dispose(); }
});

test('a question that is one long fenced diagnostic, clipped at 1800 characters, still shows its text', () => {
  const log = Array.from({ length: 80 }, (_, i) => `Error: step ${i} failed in build_cache`).join('\n');
  for (const question of ['```\n' + log, 'Which fix should I apply?\n\n```text\n' + log + '\n```', '~~~\n' + log]) {
    // The server clips the detail before queueing, which can cut the fence off.
    const payload = makePayload({ ...notice, detail: question.slice(0, 1800) }, { mentionUserId: '123456789012345678', appUrl: 'https://peter.getbb.app' });
    const [embed] = payload.embeds;
    assert.match(embed!.description, /Error: step 0 failed in build_cache\nError: step 1 failed/);
    if (question.startsWith('Which')) assert.match(embed!.description, /^Which fix should I apply\?/);
    assert.ok(embed!.description.length <= 1800 && !embed!.description.includes('```'));
    assert.equal(payload.content, 'Question needs your answer');
    assert.deepEqual(payload.allowed_mentions, { parse: [], users: [] });
    assert.deepEqual(embed!.fields[0], { name: 'Open thread', value: '[Open in BB web](https://peter.getbb.app/projects/proj_test/threads/thr_test)', inline: false });
  }
  // A detail that fits keeps its formatting.
  assert.equal(makePayload({ ...notice, detail: 'Pick one:\n\n```\na\nb\n```' }, { mentionUserId: '', appUrl: '' }).embeds[0]!.description, 'Pick one:\n\n```\na\nb\n```');
});

test('queued alerts are stored with credentials and home paths redacted', async () => {
  const { bb, harness } = createFakePluginHost({ pluginId: 'discord-notifications' });
  try {
    const outbox = createOutbox(bb, seal);
    outbox.enqueue('q1', { ...notice, title: 'Key ghp_0123456789abcdefghijklmnopqrstuvwxyzAB', detail: 'Read /Users/someone/.env, token=abc123secret' }, 1000);
    const stored = outbox.next(1000)!.notice;
    assert.equal(stored.title, 'Key [redacted]');
    assert.equal(stored.detail, 'Read ~/.env, token=[redacted]');
  } finally { await harness.lifecycle.dispose(); }
});

test('an approval request raises one alert that mentions the user and links the thread, and says nothing of the command', async t => {
  const { bb, harness } = createFakePluginHost({ pluginId: 'discord-notifications',
    settings: { webhookUrl: webhook, appUrl: 'https://peter.getbb.app', mentionUserId: '123456789012345678' }, sdk: { threads: {
      interactions: { list: async () => [] }, events: { list: async () => [] },
    } } });
  const delivered: string[] = [];
  t.mock.method(globalThis, 'fetch', async (_url: string | URL | Request, init?: RequestInit) => {
    delivered.push(String(init?.body)); return new Response('{}', { status: 200 });
  });
  try {
    await plugin(bb);
    const thread = makeThreadResponse({ id: 'thr_test', projectId: 'proj_test', visibility: 'visible' });
    const approval = { ...question('provider', 'a1'), payload: { kind: 'approval', availableDecisions: ['allow_once', 'deny'], reason: 'Push the branch', subject: { kind: 'command', command: 'git push origin hidden-branch-name' } } } as never;
    await harness.behavior.emitThreadEvent('interaction.pending', { thread, interaction: approval });
    await harness.behavior.emitThreadEvent('interaction.pending', { thread, interaction: approval });
    const svc = harness.behavior.runService('deliver');
    t.after(() => svc.controller.abort());
    const deadline = Date.now() + 3500;
    while (delivered.length < 1 && Date.now() < deadline) await new Promise(r => setTimeout(r, 20));
    await new Promise(r => setTimeout(r, 150));
    svc.controller.abort(); await svc.done;
    assert.equal(delivered.length, 1, 'once for one request');
    const body = JSON.parse(delivered[0]!) as { content: string; allowed_mentions: unknown; embeds: { description: string; url: string }[] };
    assert.equal(body.content, '<@123456789012345678> Approval needed');
    assert.deepEqual(body.allowed_mentions, { parse: [], users: ['123456789012345678'] });
    assert.equal(body.embeds[0]!.description, 'Push the branch');
    assert.equal(body.embeds[0]!.url, 'https://peter.getbb.app/projects/proj_test/threads/thr_test');
    assert.ok(!delivered[0]!.includes('hidden-branch-name'));
  } finally { await harness.lifecycle.dispose(); }
});
