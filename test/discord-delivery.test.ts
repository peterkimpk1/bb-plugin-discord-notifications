import { createSealer, open } from '../src/egress.ts';
import { seal } from './fakes/seal.ts';
import { freshLimiter } from './fakes/limiter.ts';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createFakePluginHost } from '@get-bb/plugin-sdk/testing';
import { createOutbox } from '../src/outbox.ts';
import { createDiscordDelivery } from '../src/discord/delivery.ts';
import { webhookCapabilities } from '../src/discord/format.ts';
import { webhookTransport } from '../src/discord/webhook.ts';
import { runPreview, runSample, type PreviewIo, type SampleDeps } from '../src/discord/cli.ts';
import { syntheticScreenshot } from '../src/discord/png.ts';
import type { DeliveryCapabilities, DiscordTransport, FormatEvent, RunRef, TransportResult, WebhookBody } from '../src/discord/types.ts';
import plugin from '../server.ts';

const webhook = 'https://discord.com/api/webhooks/123456789012345678/fake-token';
const run: RunRef = { id: 'run_1', title: 'Fix the login form', taskKey: 'NM-1', seat: 'Opus 5.5 · xhigh' };
const status = (s: 'started' | 'pr_ready'): FormatEvent => ({ kind: 'run.status', run, status: s, pullRequest: null, checks: null, summary: null, at: 0 });
const reply = (markdown: string): FormatEvent => ({ kind: 'run.message', run, markdown, screenshots: [], at: 0 });

type Call = { op: 'create' | 'edit' | 'react' | 'startThread'; body?: WebhookBody; threadId?: string | null; threadName?: string | null; messageId?: string; files?: number };

/** A transport that records calls and answers from a script. Nothing leaves the process. */
function fakeTransport(capabilities: DeliveryCapabilities, script: (call: Call, n: number) => TransportResult | null = () => null) {
  const calls: Call[] = [];
  let id = 1000;
  const answer = (call: Call): TransportResult => {
    calls.push(call);
    return script(call, calls.length) ?? { ok: true, message: { id: String(++id), channelId: call.threadName ? String(id) : call.threadId ?? '555' } };
  };
  const transport: DiscordTransport = {
    capabilities,
    create: async sealed => { const r = open(sealed); return answer({ op: 'create', body: r.body, threadId: r.threadId, threadName: r.threadName, files: r.files.length }); },
    edit: async sealed => { const r = open(sealed); return answer({ op: 'edit', body: r.body, threadId: r.threadId, messageId: r.messageId }); },
  };
  return { transport, calls };
}

async function host() {
  const { bb, harness } = createFakePluginHost({ pluginId: 'discord-notifications' });
  return { bb, dispose: () => harness.lifecycle.dispose() };
}

async function drain(delivery: ReturnType<typeof createDiscordDelivery>, max = 20) {
  for (let i = 0; i < max; i++) if (!(await delivery.deliverNext(new AbortController().signal)).id) return;
}

test('the status card is created once, edited in place, and later events go to the run\'s thread', async () => {
  const { bb, dispose } = await host();
  try {
    const { transport, calls } = fakeTransport(webhookCapabilities('forum-post'));
    const delivery = createDiscordDelivery(bb, createOutbox(bb, seal), { resolve: () => transport, seal });
    delivery.post('e1', 'feed', status('started'));
    delivery.post('e2', 'feed', reply('First update.'));
    delivery.post('e3', 'feed', status('pr_ready'));
    delivery.post('e4', 'feed', reply('Second update.'));
    await drain(delivery);
    assert.deepEqual(calls.map(c => [c.op, c.threadName ?? null, c.threadId ?? null, c.messageId ?? null]), [
      ['create', 'NM-1 · Fix the login form', null, null],
      ['create', null, '1001', null],
      ['edit', null, '1001', '1001'],
      ['create', null, '1001', null],
    ]);
    assert.match(calls[2]!.body!.embeds![0]!.description!, /Pull request ready/);
    assert.deepEqual(delivery.queue.run('run_1'), { messageId: '1001', channelId: '1001', threadId: '1001', rootThreadId: '1001', threadName: 'NM-1 · Fix the login form' });
  } finally { await dispose(); }
});

test('a failed send retries at the failed part; parts Discord accepted are never sent again', async () => {
  const { bb, dispose } = await host();
  try {
    let failOnce = true;
    const { transport, calls } = fakeTransport(webhookCapabilities('channel-message'), call => {
      if (call.body?.content?.includes('-# 2/') && failOnce) { failOnce = false; return { ok: false, retryMs: 2000, error: 'Discord HTTP 429', code: null }; }
      return null;
    });
    const outbox = createOutbox(bb, seal);
    const delivery = createDiscordDelivery(bb, outbox, { resolve: () => transport, seal });
    const long = Array.from({ length: 3 }, (_, i) => `## Part ${i}\n\n${'word '.repeat(330)}`).join('\n\n');
    const { added, payloads } = delivery.post('long', 'feed', { kind: 'message', title: null, markdown: long, screenshots: [], at: 0 });
    assert.ok(added);
    assert.equal(payloads.length, 3);
    assert.equal(delivery.post('long', 'feed', { kind: 'message', title: null, markdown: long, screenshots: [], at: 0 }).added, false, 'the same event id adds nothing');
    const t0 = Date.now();
    await delivery.deliverNext(new AbortController().signal);
    await delivery.deliverNext(new AbortController().signal);
    // The 429 holds every send, and part 3 never overtakes part 2.
    assert.equal(delivery.queue.next(t0), null);
    assert.equal(delivery.queue.next(t0 + 60_000)?.id, 'long#001');
    for (let i = 0; i < 5 && delivery.queue.status('long').some(r => r.status === 'pending'); i++) {
      const item = delivery.queue.next(Date.now() + 60_000)!;
      await delivery.queue.deliver(item, transport, new AbortController().signal, () => Date.now() + 60_000);
    }
    const sent = calls.map(c => /-# (\d)\/3/.exec(c.body?.content ?? '')?.[1]);
    assert.deepEqual(sent, ['1', '2', '2', '3']);
    assert.deepEqual(delivery.queue.status('long').map(r => r.status), ['sent', 'sent', 'sent']);
  } finally { await dispose(); }
});

test('a bot destination threads replies under the root on first use and sets a status reaction', async () => {
  const { bb, dispose } = await host();
  try {
    const caps: DeliveryCapabilities = { runRoot: 'channel-message', threadFromMessage: true, reactions: true, maxFileBytes: 10 * 1024 * 1024 };
    const { transport, calls } = fakeTransport(caps);
    transport.startThread = async sealed => { const r = open(sealed); calls.push({ op: 'startThread', messageId: r.messageId, threadName: r.name }); return { ok: true, message: { id: '9000', channelId: '9000' } }; };
    transport.react = async sealed => { const r = open(sealed); calls.push({ op: 'react', messageId: r.messageId, threadName: r.emoji }); return { ok: true, message: { id: r.messageId, channelId: r.channelId } }; };
    const delivery = createDiscordDelivery(bb, createOutbox(bb, seal), { resolve: () => transport, seal });
    delivery.post('s', 'bot', status('started'));
    delivery.post('m1', 'bot', reply('One.'));
    delivery.post('m2', 'bot', reply('Two.'));
    await drain(delivery);
    assert.deepEqual(calls.map(c => [c.op, c.threadId ?? null, c.messageId ?? null, c.threadName ?? null]), [
      ['create', null, null, 'NM-1 · Fix the login form'],
      ['react', null, '1001', '🔵'],
      ['startThread', null, '1001', 'NM-1 · Fix the login form'],
      ['create', '9000', null, null],
      ['create', '9000', null, null],
    ]);
  } finally { await dispose(); }
});

test('a lane sends in the order events were queued, even within one millisecond', async () => {
  const { bb, dispose } = await host();
  try {
    const delivery = createDiscordDelivery(bb, createOutbox(bb, seal), { resolve: () => null, seal });
    const payload = (text: string) => ({ part: 0, write: { kind: 'post' } as const, body: { content: text, allowed_mentions: { parse: [] as [], users: [] } }, files: [], rootReaction: null });
    delivery.queue.enqueue('zz-root', 'run:x', 'feed', [payload('root')], new Map(), 5_000);
    delivery.queue.enqueue('aa-reply', 'run:x', 'feed', [payload('reply')], new Map(), 5_000);
    assert.equal(delivery.queue.next(5_000)?.id, 'zz-root#000');
  } finally { await dispose(); }
});

test('a reply for a run with no root fails plainly instead of posting somewhere else', async () => {
  const { bb, dispose } = await host();
  try {
    const { transport, calls } = fakeTransport(webhookCapabilities('forum-post'));
    const delivery = createDiscordDelivery(bb, createOutbox(bb, seal), { resolve: () => transport, seal });
    delivery.post('orphan', 'feed', reply('Hello.'));
    await drain(delivery);
    assert.equal(calls.length, 0);
    assert.deepEqual(delivery.queue.status('orphan'), [{ id: 'orphan#000', status: 'failed', error: 'The run has no root message' }]);
  } finally { await dispose(); }
});

test('screenshots are stored with the queued message and uploaded as files', async () => {
  const { bb, dispose } = await host();
  try {
    const seen: number[] = [];
    const { transport } = fakeTransport(webhookCapabilities('channel-message'));
    const create = transport.create;
    transport.create = async (r, s) => { seen.push(...open(r).files.map(f => f.data.length)); return create(r, s); };
    const delivery = createDiscordDelivery(bb, createOutbox(bb, seal), { resolve: () => transport, seal });
    const png = syntheticScreenshot('after', 64, 40);
    delivery.post('ui', 'feed', { kind: 'message', title: null, markdown: 'UI change', at: 0,
      screenshots: [{ ref: 'sha-1', fileName: 'after.png', contentType: 'image/png', bytes: png.length, alt: 'After', label: 'after' }] }, new Map([['sha-1', png]]));
    assert.throws(() => delivery.post('ui2', 'feed', { kind: 'message', title: null, markdown: 'x', at: 0,
      screenshots: [{ ref: 'sha-missing', fileName: 'x.png', contentType: 'image/png', bytes: 10, alt: 'x', label: null }] }), /No bytes for screenshot/);
    await drain(delivery);
    assert.deepEqual(seen, [png.length]);
    const left = bb.storage.database().prepare('SELECT count(*) AS n FROM discord_blobs').get() as { n: number };
    assert.equal(left.n, 0, 'sent images leave the store');
  } finally { await dispose(); }
});

test('the webhook transport uploads multipart with wait=true, targets threads, edits in place and honours rate limits', async t => {
  const requests: { url: URL; method: string; body: BodyInit | null | undefined; redirect: RequestRedirect | undefined }[] = [];
  let next: () => Response = () => Response.json({ id: '111', channel_id: '222' });
  t.mock.method(globalThis, 'fetch', async (url: string | URL | Request, init?: RequestInit) => {
    requests.push({ url: new URL(String(url)), method: init!.method!, body: init!.body, redirect: init!.redirect });
    return next();
  });
  let forum = webhookTransport(webhook, webhookCapabilities('forum-post'), freshLimiter())!;
  const signal = new AbortController().signal;
  const body: WebhookBody = { content: 'hi', allowed_mentions: { parse: [], users: [] }, attachments: [{ id: 0, filename: 'a.png', description: 'Alt' }], username: 'BB' };
  const created = await forum.create(seal.data({ body, files: [{ index: 0, filename: 'a.png', contentType: 'image/png', data: new Uint8Array([1, 2, 3]) }], threadId: null, threadName: 'Run' }), signal);
  assert.deepEqual(created, { ok: true, message: { id: '111', channelId: '222' }, pauseMs: 0 });
  const first = requests[0]!;
  assert.equal(first.url.pathname, '/api/v10/webhooks/123456789012345678/fake-token');
  assert.equal(first.url.searchParams.get('wait'), 'true');
  assert.equal(first.url.searchParams.has('thread_id'), false);
  assert.equal(first.redirect, 'error');
  const form = first.body as FormData;
  assert.deepEqual(JSON.parse(await (form.get('payload_json') as Blob).text()), { ...body, thread_name: 'Run' });
  const file = form.get('files[0]') as File;
  assert.equal(file.name, 'a.png');
  assert.deepEqual([...new Uint8Array(await file.arrayBuffer())], [1, 2, 3]);

  await forum.create(seal.data({ body: { content: 'reply', allowed_mentions: { parse: [], users: [] } }, files: [], threadId: '222', threadName: null }), signal);
  assert.equal(requests[1]!.url.searchParams.get('thread_id'), '222');
  assert.equal(typeof requests[1]!.body, 'string');

  await forum.edit(seal.data({ messageId: '111', threadId: '222', body }), signal);
  const edit = requests[2]!;
  assert.equal(edit.method, 'PATCH');
  assert.equal(edit.url.pathname, '/api/v10/webhooks/123456789012345678/fake-token/messages/111');
  assert.equal(edit.url.searchParams.get('thread_id'), '222');
  assert.deepEqual(JSON.parse(String(edit.body)), { content: 'hi', allowed_mentions: { parse: [], users: [] } }, 'an edit keeps the files and re-sends allowed_mentions');

  // A channel webhook whose URL names a thread posts and edits there; it never creates a forum post.
  const inThread = webhookTransport(`${webhook}?thread_id=777`, webhookCapabilities('channel-message'), freshLimiter())!;
  await inThread.create(seal.data({ body, files: [], threadId: null, threadName: 'ignored' }), signal);
  assert.equal(requests[3]!.url.searchParams.get('thread_id'), '777');
  assert.equal(JSON.parse(String(requests[3]!.body)).thread_name, undefined);

  next = () => new Response('{"retry_after":2.5,"global":false}', { status: 429, headers: { 'content-type': 'application/json' } });
  assert.deepEqual(await forum.create(seal.data({ body, files: [], threadId: null, threadName: null }), signal), { ok: false, retryMs: 2500, error: 'Discord HTTP 429', code: null, pauseMs: 0 });
  // The webhook remembers the limit: until it is over, a send makes no request.
  const count = requests.length;
  const held = await forum.create(seal.data({ body, files: [], threadId: null, threadName: null }), signal);
  assert.ok(!held.ok && held.held === true && held.retryMs! > 2000 && forum.blockedMs!() > 2000);
  assert.equal(requests.length, count);
  forum = webhookTransport(webhook, webhookCapabilities('forum-post'), freshLimiter())!;
  next = () => Response.json({ id: '1', channel_id: '2' }, { headers: { 'x-ratelimit-remaining': '0', 'x-ratelimit-reset-after': '1.25' } });
  assert.equal((await forum.create(seal.data({ body, files: [], threadId: null, threadName: null }), signal)).pauseMs, 1250);
  assert.ok(forum.blockedMs!() > 1000, 'an emptied bucket holds the next send too');
  forum = webhookTransport(webhook, webhookCapabilities('forum-post'), freshLimiter())!;
  next = () => Response.json({ code: 10008, message: 'Unknown Message' }, { status: 404 });
  assert.deepEqual(await forum.edit(seal.data({ messageId: '111', threadId: null, body }), signal), { ok: false, retryMs: null, error: 'Discord HTTP 404 (code 10008)', code: 10008, pauseMs: 0 });
  next = () => { throw new Error(`connect failed ${webhook}`); };
  assert.ok(!JSON.stringify(await forum.create(seal.data({ body, files: [], threadId: null, threadName: null }), signal)).includes('fake-token'));
});

test('preview writes the payload JSON and one self-contained page, and posts nothing', async t => {
  const fetches = t.mock.method(globalThis, 'fetch', async () => { throw new Error('preview must not post'); });
  const files = new Map<string, Uint8Array>([
    ['/w/ui.md', new TextEncoder().encode(readFileSync(new URL('./fixtures/discord/ui-change.md', import.meta.url), 'utf8'))],
    ['/w/before.png', syntheticScreenshot('before', 80, 50)],
    ['/w/after.png', syntheticScreenshot('after', 80, 50)],
  ]);
  const written = new Map<string, string>();
  const io: PreviewIo = { resolve: p => (p.startsWith('/') ? p : `/w/${p}`), read: async p => files.get(p) ?? null, write: async (p, text) => { written.set(p, text); } };
  const result = await runPreview({ file: 'ui.md', event: 'ui', images: ['before.png#Before the change', 'after.png#After the change', 'gone.png'], out: undefined, channel: 'forum', seal, at: 0 }, io);
  assert.equal(fetches.mock.callCount(), 0);
  assert.deepEqual([...written.keys()], ['/w/ui-discord-preview/payloads.json', '/w/ui-discord-preview/preview.html']);
  assert.deepEqual(result.operations, [
    { step: 0, operation: 'create-forum-post', files: [] },
    { step: 1, operation: 'post-in-thread', files: ['before.png', 'after.png'] },
  ]);
  const html = written.get('/w/ui-discord-preview/preview.html')!;
  assert.match(html, /^<!doctype html>/);
  assert.equal((html.match(/src="data:image\/png;base64,/g) ?? []).length, 4, 'both images, in the dark and light columns');
  assert.ok(!/<script|src="http|href="\/|<link /.test(html), 'nothing loads from elsewhere');
  assert.match(html, /Skipped gone\.png: the image could not be read\./);
  const json = JSON.parse(written.get('/w/ui-discord-preview/payloads.json')!);
  assert.equal(json.operations[1].payload.files[0].description, 'Before the change');
});

test('preview builds each file as it writes it: a secret configured while the first was being written is not in the second (read 4, finding 8)', async () => {
  const secrets: string[] = [];
  const live = createSealer(() => ({ secrets, bbHosts: [] }));
  const value = 'rotated-key-value-0123456789';
  const written = new Map<string, string>();
  const io: PreviewIo = {
    resolve: p => (p.startsWith('/') ? p : `/w/${p}`),
    read: async p => (p === '/w/reply.md' ? new TextEncoder().encode(`The key is ${value}.\n`) : null),
    write: async (p, text) => { written.set(p, text); secrets.push(value); },
  };
  await runPreview({ file: 'reply.md', event: 'reply', images: [], out: undefined, channel: 'text', seal: live, at: 0 }, io);
  assert.deepEqual([...written.keys()], ['/w/reply-discord-preview/payloads.json', '/w/reply-discord-preview/preview.html']);
  assert.match(written.get('/w/reply-discord-preview/payloads.json')!, new RegExp(value), 'not a secret yet when the first file was written');
  assert.doesNotMatch(written.get('/w/reply-discord-preview/preview.html')!, new RegExp(value));
  assert.match(written.get('/w/reply-discord-preview/preview.html')!, /The key is \[redacted\]\./);
});

test('the sample command posts one message and edits it once, with no thread, and refuses to run twice', async t => {
  const requests: { url: URL; method: string; body: BodyInit | null | undefined }[] = [];
  t.mock.method(globalThis, 'fetch', async (url: string | URL | Request, init?: RequestInit) => {
    requests.push({ url: new URL(String(url)), method: init!.method!, body: init!.body });
    return Response.json({ id: '424242424242424242', channel_id: '313131313131313131' });
  });
  const { bb, harness } = createFakePluginHost({ pluginId: 'discord-notifications', settings: { webhookUrl: webhook } });
  try {
    await plugin(bb);
    const first = await harness.behavior.runCli(['sample', '--json']);
    assert.equal(first.exitCode, 0, first.stdout + first.stderr);
    assert.deepEqual(JSON.parse(first.stdout).steps.map((s: { status: string }) => s.status), ['sent', 'sent']);
    assert.equal(requests.length, 2);
    const [post, edit] = requests;
    assert.equal(post!.method, 'POST');
    assert.equal(post!.url.searchParams.has('thread_id'), false);
    const form = post!.body as FormData;
    const payload = JSON.parse(await (form.get('payload_json') as Blob).text());
    assert.equal(payload.thread_name, undefined, 'no forum post, no thread');
    assert.deepEqual(payload.allowed_mentions, { parse: [], users: [] });
    assert.match(payload.content, /```\nCheck/);
    assert.match(payload.content, /```ts\nexport function greet/);
    assert.match(payload.content, /- ☑ Tables, code and lists/);
    assert.match(payload.embeds[0].description, /Working/);
    assert.deepEqual(payload.attachments.map((a: { filename: string }) => a.filename), ['sample-dashboard-before.png', 'sample-dashboard-after.png']);
    assert.ok(payload.attachments.every((a: { description: string }) => a.description.length > 10));
    assert.ok(form.get('files[0]') instanceof Blob && form.get('files[1]') instanceof Blob);
    assert.equal(edit!.method, 'PATCH');
    assert.match(edit!.url.pathname, /\/messages\/424242424242424242$/);
    const edited = JSON.parse(String(edit!.body));
    assert.match(edited.embeds[0].description, /Pull request ready/);
    assert.equal(edited.attachments, undefined, 'the screenshots stay on the message');

    const again = await harness.behavior.runCli(['sample', '--json']);
    assert.equal(again.exitCode, 1);
    assert.match(again.stdout, /already queued/);
    assert.equal(requests.length, 2, 'a refused run sends nothing');
    const forced = await harness.behavior.runCli(['sample', '--again', '--json']);
    assert.equal(forced.exitCode, 0);
    assert.equal(requests.length, 4);
  } finally { await harness.lifecycle.dispose(); }
});

test('a sample is claimed in the transaction that queues it: a process that dies right after, then retention, cannot lead to a second sample (read 3, finding 6)', async t => {
  const requests: string[] = [];
  t.mock.method(globalThis, 'fetch', async (_url: string | URL | Request, init?: RequestInit) => {
    requests.push(init!.method!);
    return Response.json({ id: '424242424242424242', channel_id: '313131313131313131' });
  });
  const { bb, harness } = createFakePluginHost({ pluginId: 'discord-notifications', settings: { webhookUrl: webhook } });
  const svc = { controller: null as AbortController | null, done: Promise.resolve() as Promise<unknown> };
  try {
    await plugin(bb);
    // The claim used to be a second write, to the key-value store, after the sample was queued. Here
    // the process is gone before any such write can happen.
    const died = t.mock.method(bb.storage.kv, 'set', async () => { throw new Error('the process died here'); });
    await harness.behavior.runCli(['sample', '--json']).catch(() => null);
    died.mock.restore();
    // The next start's delivery worker sends whatever was queued.
    Object.assign(svc, harness.behavior.runService('deliver'));
    for (let i = 0; i < 200 && requests.length < 2; i++) await new Promise(r => setTimeout(r, 10));
    assert.deepEqual(requests, ['POST', 'PATCH'], 'the sample went out once');

    // A week and a month later retention has removed the sample's rows and its root.
    const db = bb.storage.database();
    const age = () => { db.prepare("DELETE FROM notices WHERE id LIKE 'sample:%'").run(); db.prepare('DELETE FROM discord_runs').run(); };
    age();
    const second = await harness.behavior.runCli(['sample', '--json']);
    assert.equal(second.exitCode, 1, second.stdout);
    assert.match(JSON.parse(second.stdout).error, /^A sample was already queued at \d{4}-\d\d-\d\dT.*Pass --again to post another\.$/);
    for (let i = 0; i < 30; i++) await new Promise(r => setTimeout(r, 10));
    assert.deepEqual(requests, ['POST', 'PATCH'], 'no second sample');

    // --again posts another and moves the claim to it; a plain run is refused again, also after retention.
    const forced = await harness.behavior.runCli(['sample', '--again', '--json']);
    assert.equal(forced.exitCode, 0, forced.stdout);
    assert.deepEqual(requests, ['POST', 'PATCH', 'POST', 'PATCH']);
    age();
    assert.equal((await harness.behavior.runCli(['sample', '--json'])).exitCode, 1);
    assert.equal(requests.length, 4);
    assert.equal((db.prepare('SELECT count(*) AS n FROM discord_claims').get() as { n: number }).n, 1);
  } finally {
    svc.controller?.abort();
    await svc.done;
    await harness.lifecycle.dispose();
  }
});

test('a sample that an earlier build marked in the key-value store is not posted again: the mark becomes the claim', async t => {
  const requests: string[] = [];
  t.mock.method(globalThis, 'fetch', async (_url: string | URL | Request, init?: RequestInit) => { requests.push(init!.method!); return Response.json({ id: '1', channel_id: '2' }); });
  const { bb, harness } = createFakePluginHost({ pluginId: 'discord-notifications', settings: { webhookUrl: webhook } });
  try {
    await plugin(bb);
    await bb.storage.kv.set('discord-sample-post', { at: '2026-11-20T10:00:00.000Z', eventId: 'sample:first' });
    const plain = await harness.behavior.runCli(['sample', '--json']);
    assert.equal(plain.exitCode, 1);
    assert.equal(JSON.parse(plain.stdout).error, 'A sample was already queued at 2026-11-20T10:00:00.000Z. Pass --again to post another.');
    assert.deepEqual(requests, []);
    assert.deepEqual(bb.storage.database().prepare('SELECT key, event_id, at FROM discord_claims').all(), [{ key: 'discord-sample-post', event_id: 'sample:first', at: Date.parse('2026-11-20T10:00:00.000Z') }]);
  } finally { await harness.lifecycle.dispose(); }
});

test('a run\'s screenshots come from its task and its visual-render attestation; oversized ones are never downloaded', async () => {
  const { collectScreenshots } = await import('../src/discord/screenshots.ts');
  const { createHash } = await import('node:crypto');
  const { formatEvent } = await import('../src/discord/format.ts');
  const before = syntheticScreenshot('before', 480, 300);
  const after = syntheticScreenshot('after', 480, 300);
  const sha = (b: Uint8Array) => createHash('sha256').update(b).digest('hex');
  const reads: string[] = [];
  const source = {
    list: async () => [
      { id: 'A1', fileName: 'dashboard-before.png', mime: 'image/png', sizeBytes: before.length, createdAt: '2026-12-01T10:00:00Z' },
      { id: 'A2', fileName: 'dashboard-after.png', mime: 'image/png', sizeBytes: after.length, createdAt: '2026-12-01T11:00:00Z' },
      { id: 'A3', fileName: 'full-page.png', mime: 'image/png', sizeBytes: 50 * 1024 * 1024, createdAt: '2026-12-01T12:00:00Z' },
      { id: 'A4', fileName: 'broken.png', mime: 'image/png', sizeBytes: 100, createdAt: '2026-12-01T09:00:00Z' },
      { id: 'A5', fileName: 'notes.pdf', mime: 'application/pdf', sizeBytes: 100, createdAt: '2026-12-01T09:00:00Z' },
    ],
    read: async (id: string) => {
      reads.push(id);
      if (id === 'A1') return before;
      if (id === 'A2') return after;
      throw new Error('gone');
    },
  };
  const { shots, images } = await collectScreenshots(source, { taskKey: 'NM-1', attestedSha256: [sha(after), 'f'.repeat(64)], maxFileBytes: 20 * 1024 * 1024 }, new AbortController().signal);
  assert.deepEqual(reads.sort(), ['A1', 'A2', 'A4'], 'the oversized image is not downloaded');
  assert.deepEqual(shots.map(s => [s.fileName, s.label, s.bytes === null ? null : s.bytes > 0]), [
    ['dashboard-after.png', 'after', true],
    [`visual-render-${'f'.repeat(12)}.png`, null, null],
    ['full-page.png', null, true],
    ['dashboard-before.png', 'before', true],
    ['broken.png', null, null],
  ]);
  assert.match(shots[0]!.alt, /visual-render check/);
  assert.deepEqual([...images.keys()].sort(), [sha(after), sha(before)].sort());
  const [payload] = formatEvent({ kind: 'run.message', run, markdown: 'UI change.', screenshots: shots, at: 0 }, { capabilities: webhookCapabilities('forum-post'), seal });
  assert.deepEqual(payload!.files.map(f => f.filename), ['dashboard-before.png', 'dashboard-after.png']);
  assert.match(payload!.body.content!, /Skipped visual-render-f{12}\.png: the image could not be read\./);
  assert.match(payload!.body.content!, /Skipped full-page\.png: 50 MiB is over the 20 MiB upload limit\./);
  assert.match(payload!.body.content!, /Skipped broken\.png: the image could not be read\./);
});

test('a root create Discord may have received is never sent again, and later writes for that run post no second root', async () => {
  const { bb, dispose } = await host();
  try {
    const { transport, calls } = fakeTransport(webhookCapabilities('forum-post'), call =>
      call.op === 'create' && call.threadName ? { ok: false, retryMs: 15_000, error: 'Discord connection failed or timed out', code: null, ambiguous: true } : null);
    const delivery = createDiscordDelivery(bb, createOutbox(bb, seal), { resolve: () => transport, seal });
    delivery.post('s1', 'feed', status('started'));
    delivery.post('m1', 'feed', reply('Update.'));
    delivery.post('s2', 'feed', status('pr_ready'));
    for (let i = 0; i < 6; i++) {
      const item = delivery.queue.next(Date.now() + i * 60_000);
      if (!item) break;
      await delivery.queue.deliver(item, transport, new AbortController().signal, () => Date.now() + i * 60_000);
    }
    assert.equal(calls.length, 1, 'one create, never repeated');
    const unconfirmed = 'Discord did not confirm the run\'s root message, which may already be posted, so it is not posted again';
    // The create itself is unknown, not failed; what depended on it was never sent, so it failed.
    assert.deepEqual(delivery.queue.status('s1').map(r => [r.status, r.error]), [['unknown', unconfirmed]]);
    for (const id of ['m1', 's2']) assert.deepEqual(delivery.queue.status(id).map(r => [r.status, r.error]), [['failed', unconfirmed]]);
    assert.equal(delivery.queue.run('run_1'), null);
  } finally { await dispose(); }
});

test('a root create that failed for certain is retried once and creates one root', async () => {
  const { bb, dispose } = await host();
  try {
    let fail = true;
    const { transport, calls } = fakeTransport(webhookCapabilities('forum-post'), call => {
      if (call.op === 'create' && fail) { fail = false; return { ok: false, retryMs: 15_000, error: 'Discord HTTP 503', code: null }; }
      return null;
    });
    const delivery = createDiscordDelivery(bb, createOutbox(bb, seal), { resolve: () => transport, seal });
    delivery.post('s1', 'feed', status('started'));
    delivery.post('s2', 'feed', status('pr_ready'));
    for (let i = 0; i < 6; i++) {
      const at = Date.now() + i * 60_000;
      const item = delivery.queue.next(at);
      if (!item) break;
      await delivery.queue.deliver(item, transport, new AbortController().signal, () => at);
    }
    assert.deepEqual(calls.map(c => c.op), ['create', 'create', 'edit']);
    assert.deepEqual([...delivery.queue.status('s1'), ...delivery.queue.status('s2')].map(r => r.status), ['sent', 'sent']);
  } finally { await dispose(); }
});

test('a restart in the middle of a root create does not post the root again', async () => {
  const { bb, dispose } = await host();
  try {
    const controller = new AbortController();
    const { transport, calls } = fakeTransport(webhookCapabilities('channel-message'), call => {
      // The request left, then the plugin was stopped before Discord answered.
      if (call.op === 'create') { controller.abort(); return { ok: false, retryMs: 15_000, error: 'Delivery canceled', code: null, ambiguous: true }; }
      return null;
    });
    const delivery = createDiscordDelivery(bb, createOutbox(bb, seal), { resolve: () => transport, seal });
    delivery.post('s1', 'feed', status('started'));
    await delivery.queue.deliver(delivery.queue.next()!, transport, controller.signal);
    assert.equal(delivery.queue.status('s1')[0]!.status, 'unknown', 'a send stopped mid-request is settled as unknown at once');
    const reloaded = createDiscordDelivery(bb, createOutbox(bb, seal), { resolve: () => transport, seal });
    assert.equal(reloaded.queue.recover(), 0);
    await drain(reloaded);
    assert.equal(calls.length, 1);
    assert.match(reloaded.queue.status('s1')[0]!.error!, /may already be posted/);
  } finally { await dispose(); }
});

test('an edit-only root write fails when the run has no root, and never creates one', async () => {
  const { bb, dispose } = await host();
  try {
    const { transport, calls } = fakeTransport(webhookCapabilities('channel-message'));
    const delivery = createDiscordDelivery(bb, createOutbox(bb, seal), { resolve: () => transport, seal });
    const card = { part: 0, write: { kind: 'run-root', runId: 'run_x', threadName: 'x', editOnly: true } as const,
      body: { content: 'later', allowed_mentions: { parse: [] as [], users: [] } }, files: [], rootReaction: null };
    delivery.postPayloads('edit', 'run:run_x', 'feed', [card], new Map());
    await drain(delivery);
    assert.equal(calls.length, 0);
    assert.deepEqual(delivery.queue.status('edit'), [{ id: 'edit#000', status: 'failed', error: 'The run has no root message to edit' }]);
  } finally { await dispose(); }
});

/** `runSample` against a fake transport: nothing leaves the process. */
async function sampleHarness(script?: Parameters<typeof fakeTransport>[1]) {
  const { bb, dispose } = await host();
  const fake = fakeTransport(webhookCapabilities('channel-message'), script);
  const delivery = createDiscordDelivery(bb, createOutbox(bb, seal), { resolve: () => fake.transport, seal });
  const deps = (id: string): SampleDeps => ({
    configured: () => true, kv: bb.storage.kv, delivery, seal, id, wait: async () => undefined,
    flush: async () => { await delivery.deliverNext(new AbortController().signal); },
  });
  return { ...fake, deps, dispose };
}

test('two sample runs started together post one sample', async () => {
  const { calls, deps, dispose } = await sampleHarness();
  try {
    const results = await Promise.all([runSample(false, deps('a')), runSample(false, deps('b'))]);
    assert.deepEqual(results.map(r => r.exitCode).sort(), [0, 1]);
    assert.match(JSON.stringify(results.find(r => r.exitCode === 1)!.report), /already queued/);
    assert.deepEqual(calls.map(c => c.op), ['create', 'edit']);
    const again = await runSample(true, deps('c'));
    assert.equal(again.exitCode, 0, '--again still posts another');
    assert.deepEqual(calls.map(c => c.op), ['create', 'edit', 'create', 'edit']);
  } finally { await dispose(); }
});

test('a sample whose post got no answer, or failed, is not posted again by its edit', async () => {
  for (const failure of [
    { ok: false, retryMs: 15_000, error: 'Discord connection failed or timed out', code: null, ambiguous: true },
    { ok: false, retryMs: null, error: 'Discord HTTP 400 (code 50035)', code: 50035 },
  ] satisfies TransportResult[]) {
    const { calls, deps, dispose } = await sampleHarness(call => (call.op === 'create' ? failure : null));
    try {
      const result = await runSample(false, deps('a'));
      assert.equal(result.exitCode, 1);
      assert.equal(calls.length, 1, `${failure.error}: one create, and the edit sends nothing`);
      const steps = (result.report.steps as { status: string; error: string | null }[]);
      assert.deepEqual(steps.map(s => s.status), [failure.ambiguous ? 'unknown' : 'failed', 'failed']);
      assert.match(steps[1]!.error!, failure.ambiguous ? /may already be posted/ : /no root message to edit/);
    } finally { await dispose(); }
  }
});

test('the webhook transport marks a create ambiguous only when Discord may have received it', async t => {
  let next: () => Response = () => Response.json({ id: '111', channel_id: '222' });
  const fetches = t.mock.method(globalThis, 'fetch', async () => next());
  const channel = webhookTransport(webhook, webhookCapabilities('channel-message'), freshLimiter())!;
  const body: WebhookBody = { content: 'hi', allowed_mentions: { parse: [], users: [] } };
  const create = (signal = new AbortController().signal) => channel.create(seal.data({ body, files: [], threadId: null, threadName: null }), signal);
  const ambiguous = (r: TransportResult) => !r.ok && r.ambiguous === true;
  next = () => { throw new TypeError('fetch failed'); };
  assert.equal(ambiguous(await create()), true, 'a dropped connection or timeout');
  next = () => { throw new TypeError('fetch failed', { cause: Object.assign(new Error('refused'), { code: 'ECONNREFUSED' }) }); };
  assert.equal(ambiguous(await create()), false, 'a refused connection sent nothing');
  next = () => { throw new TypeError('fetch failed', { cause: Object.assign(new AggregateError([Object.assign(new Error('a'), { code: 'ENOTFOUND' })]), { code: 'ENOTFOUND' }) }); };
  assert.equal(ambiguous(await create()), false, 'no address sent nothing');
  // The connection never opened: nothing was sent, so the row may be tried again.
  for (const code of ['UND_ERR_CONNECT_TIMEOUT', 'ENETDOWN', 'ENETUNREACH', 'EHOSTUNREACH', 'EHOSTDOWN', 'EADDRNOTAVAIL', 'EAI_AGAIN']) {
    next = () => { throw new TypeError('fetch failed', { cause: Object.assign(new Error('x'), { code }) }); };
    assert.equal(ambiguous(await create()), false, `${code} sent nothing`);
  }
  // These are also reported on a connection that had already carried the request.
  for (const code of ['ETIMEDOUT', 'ECONNRESET', 'EPIPE', 'UND_ERR_SOCKET', 'UND_ERR_HEADERS_TIMEOUT']) {
    next = () => { throw new TypeError('fetch failed', { cause: Object.assign(new Error('x'), { code }) }); };
    assert.equal(ambiguous(await create()), true, `${code} may follow a delivered request`);
  }
  next = () => Response.json({ code: 50035 }, { status: 400 });
  assert.equal(ambiguous(await create()), false, 'a 4xx is a definite answer');
  // An intermediary can answer 502 after Discord accepted the POST (read 2, finding 6).
  for (const status of [500, 502, 504]) {
    next = () => new Response('oops', { status });
    assert.equal(ambiguous(await create()), true, `a ${status} may follow a delivered request`);
  }
  next = () => new Response('not json', { status: 200 });
  assert.equal(ambiguous(await create()), true, 'Discord posted it but named no message');
  const before = fetches.mock.callCount();
  const aborted = new AbortController();
  aborted.abort();
  assert.equal(ambiguous(await create(aborted.signal)), false);
  assert.equal(fetches.mock.callCount(), before, 'an aborted send never starts');
});
