/**
 * The one way out (`src/egress.ts`): every exit takes only what the sealer made, and the sealer
 * removes configured secrets, credential shapes and links that only BB or this machine can open.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';
import { createFakePluginHost, makeThreadResponse } from '@get-bb/plugin-sdk/testing';
import { migrateLocal } from '../src/db.ts';
import { formatEvent, webhookCapabilities } from '../src/discord/format.ts';
import { sendWebhook, webhookTransport } from '../src/discord/webhook.ts';
import { createSealer, isSealed, open } from '../src/egress.ts';
import { BASE_CRITERIA, buildQuestions, createJevClient } from '../src/intake/jev.ts';
import { createLedger } from '../src/intake/ledger.ts';
import { configuredSecrets } from '../src/intake/secrets.ts';
import { indexThreads, seedRows } from '../src/intake/seed.ts';
import plugin from '../server.ts';
import { seal, sealer } from './fakes/seal.ts';
import { freshLimiter } from './fakes/limiter.ts';

const webhook = 'https://discord.com/api/webhooks/123456789012345678/fake-token-for-tests';
/** A configured key in no known credential shape: only the configured value identifies it. */
const KEY = 'qzvkplainclassifierkey';

test('a long fence with a file: URL keeps no local URL in the message or in reply.md', () => {
  const log = Array.from({ length: 400 }, (_, i) => `step ${i}: wrote file:///tmp/example/diagnostic.txt and FILE:/var/log/app.log`).join('\n');
  const payloads = formatEvent({ kind: 'message', title: null, markdown: '```\n' + log + '\n```', screenshots: [], at: 0 },
    { capabilities: webhookCapabilities('channel-message'), seal });
  const file = payloads.flatMap(p => p.files).find(f => f.filename === 'reply.md');
  assert.ok(file && file.source.kind === 'text', 'the long fence falls back to reply.md');
  const everything = JSON.stringify(payloads);
  assert.doesNotMatch(everything, /file:\/|\/tmp\/example|\/var\/log/i);
  assert.match(file.source.kind === 'text' ? file.source.text : '', /step 0: wrote \[local file\] and \[local file\]/);
});

test('the link rule covers every scheme whose host is private, and leaves the web alone', () => {
  const s = sealer(['bb.example.dev']);
  assert.equal(s.text('see ws://localhost:3000/x, postgres://db.internal:5432/app and vscode://file/tmp/x'), 'see [local link], [local link] and [local link]');
  assert.equal(s.text('ssh://bb.example.dev/repo and https://sub.getbb.app/t/1 and bb.example.dev/p'), '[BB link] and [BB link] and [BB link]');
  assert.equal(s.text('https://github.com/o/r/pull/4 and s3://bucket.example.com/key'), 'https://github.com/o/r/pull/4 and s3://bucket.example.com/key');
  assert.equal(s.text('profile: x, file: notes, the file:line pair'), 'profile: x, file: notes, the file:line pair', 'prose that only mentions a file is left alone');
});

test('a signed Discord attachment link loses its signed query wherever it would leave, and keeps its path', () => {
  const hm = '0f1e2d3c4b5a69788796a5b4c3d2e1f00f1e2d3c4b5a69788796a5b4c3d2e1f0';
  const link = `https://cdn.discordapp.com/attachments/123/456/shot.png?ex=6750a1b2&is=674f5032&hm=${hm}&`;
  const cases: [string, string][] = [
    [`see ${link} now`, 'see https://cdn.discordapp.com/attachments/123/456/shot.png?[redacted] now'],
    [`[shot](${link})`, '[shot](https://cdn.discordapp.com/attachments/123/456/shot.png?[redacted])'],
    [`${link.replace('cdn.discordapp.com', 'media.discordapp.net')}width=100`, 'https://media.discordapp.net/attachments/123/456/shot.png?[redacted]'],
    [encodeURIComponent(link), 'https://cdn.discordapp.com/attachments/123/456/shot.png?[redacted]'],
  ];
  for (const [text, sealed] of cases) {
    assert.equal(seal.text(text), sealed);
    assert.equal(seal.text(sealed), sealed, 'sealing it again changes nothing');
  }
  assert.equal(seal.text('https://cdn.discordapp.com/embed/avatars/0.png'), 'https://cdn.discordapp.com/embed/avatars/0.png', 'a link with no query is left alone');
});

test('a Discord secret link is sealed in every spelling a URL parser accepts, and a bare signature is sealed alone', () => {
  // Read 1, finding 1: matching a secret link by one literal spelling lets an equal URL past.
  const hm = '0f1e2d3c4b5a69788796a5b4c3d2e1f00f1e2d3c4b5a69788796a5b4c3d2e1f0';
  const query = `?ex=6750a1b2&is=674f5032&hm=${hm}&`;
  for (const origin of ['https://cdn.discordapp.com:443', 'https://cdn.discordapp.com:', 'https://someone@cdn.discordapp.com', 'https://a:b@media.discordapp.net',
    'https://cdn.discordapp.com.', 'HTTPS://CDN.DISCORDAPP.COM.:443', 'http://media.discordapp.net']) {
    const sealed = seal.text(`see ${origin}/attachments/1/2/x.png${query} now`);
    assert.ok(!sealed.includes(hm) && !sealed.includes('ex=6750a1b2'), `${origin}: ${sealed}`);
    assert.ok(sealed.endsWith('/attachments/1/2/x.png?[redacted] now'), `${origin}: the path stays: ${sealed}`);
    assert.equal(seal.text(sealed), sealed);
  }
  // The signature is a secret however the link around it was cut or rewritten.
  for (const text of [`hm=${hm}`, `https://cdn.discordapp.com%3A443/attachments/1/2/x.png${query}`, `https://images-ext-1.discordapp.net/external/q/https/cdn.discordapp.com/a.png${query}`]) {
    assert.ok(!seal.text(text).includes(hm), text);
  }
  assert.equal(seal.text('hm=no, hmm=12'), 'hm=no, hmm=12', 'words that only look like it stay');
  // The webhook rule is the same class: its URL is the credential.
  for (const hook of ['https://discord.com:443/api/webhooks/1/tok', 'https://x@discord.com/api/webhooks/1/tok', 'https://discord.com./api/v10/webhooks/1/tok', 'HTTPS://PTB.DISCORD.COM/api/webhooks/1/tok', 'http://discordapp.com/api/webhooks/1/tok']) {
    assert.ok(!seal.text(`hook ${hook} end`).includes('tok'), hook);
  }
});

test('a configured secret is removed in literal and escaped text, and sealing sealed text changes nothing', () => {
  const s = sealer(['peter.getbb.app'], [KEY]);
  const hostile = [
    `key ${KEY} here`, `x=${encodeURIComponent(KEY).replace(/q/, '%71')}`, `&#113;${KEY.slice(1)}`,
    'Authorization: Bearer%20abcdefghijklmnop1234567890', 'curl -H "Authorization: Bearer abcdefghijklmnop1234567890"',
    'https%3A%2F%2Fpeter.getbb.app%2Ft%2Fthr_1', 'file%3A%2F%2F%2Ftmp%2Fa.txt', '/Users/someone/project', 'token=abc123secret',
    'https://user:hunter2pass@db.example.com/app', `ghp_${'a'.repeat(36)}`, 'plain words stay as they are: 100% & more',
  ];
  for (const text of hostile) {
    const once = s.text(text);
    assert.equal(s.text(once), once, `sealing is stable for ${text.slice(0, 20)}`);
    assert.doesNotMatch(once, new RegExp(`${KEY}|abcdefghijklmnop1234567890|getbb|/tmp/a|someone|abc123secret|hunter2pass|ghp_a`), text.slice(0, 30));
  }
  assert.equal(s.text('plain words stay as they are: 100% & more'), 'plain words stay as they are: 100% & more');
});

test('a kept string is kept only whole, and never when it holds a secret', () => {
  const s = sealer(['peter.getbb.app'], [KEY]);
  const link = 'https://peter.getbb.app/threads/thr_1';
  const sealed = open(s.data({ url: link, text: `go to ${link}/../../admin`, same: link, nested: [{ deep: `${link}?k=1` }] }, [link]));
  assert.deepEqual(sealed, { url: link, text: 'go to [BB link]', same: link, nested: [{ deep: '[BB link]' }] });
  const leaky = `https://peter.getbb.app/threads/${KEY}`;
  assert.doesNotMatch(open(s.data({ url: leaky }, [leaky])).url, new RegExp(`${KEY}|getbb`), 'a kept link holding a secret is cleaned like any other text');
  assert.throws(() => s.data({ when: new Date() }), /Only plain data/);
});

test('every network exit refuses anything the sealer did not make', async t => {
  const fetches = t.mock.method(globalThis, 'fetch', async () => Response.json({ id: '1', channel_id: '2' }));
  const signal = new AbortController().signal;
  const body = { content: 'hi', allowed_mentions: { parse: [] as [], users: [] } };
  const forged = { value: { body, files: [], threadId: null, threadName: null }, keep: [] };
  const transport = webhookTransport(webhook, webhookCapabilities('channel-message'), freshLimiter())!;
  await assert.rejects(transport.create(forged as never, signal), /Unsealed text reached an exit/);
  await assert.rejects(transport.edit({ value: { messageId: '1', threadId: null, body }, keep: [] } as never, signal), /Unsealed/);
  await assert.rejects(sendWebhook(webhook, { value: body, keep: [] } as never, signal, freshLimiter()), /Unsealed/);
  await assert.rejects(createJevClient({ apiKey: 'k'.repeat(20), seal }).ask({ value: { state: {}, questions: {} }, keep: [] } as never), /Unsealed/);
  assert.equal(fetches.mock.callCount(), 0, 'nothing was sent');
  assert.equal(isSealed(forged), false);
  assert.equal(isSealed(seal.data(body)), true);
  assert.deepEqual((await transport.create(seal.data({ body, files: [], threadId: null, threadName: null }), signal)).ok, true);
});

test('sealing the classifier\'s own questions changes nothing, so a cached answer still matches', () => {
  const questions = buildQuestions(['chore', 'ui-small', 'hard-backend'], BASE_CRITERIA, { chore: ['Fix the dated marketing test'] });
  assert.deepEqual(open(seal.data(questions)), JSON.parse(JSON.stringify(questions)));
});

test('the ledger and the seed index store only sealed text', async () => {
  const db = new Database(':memory:');
  migrateLocal(db);
  const s = sealer(['peter.getbb.app'], [KEY]);
  const ledger = createLedger(db, s);
  ledger.record({
    id: 'discord:1', source: 'discord', channel: 'factory', author: 'u1', text: `Use ${KEY} at https://peter.getbb.app/t/1`, createdAt: 1,
    parsed: { text: `Use ${KEY}`, spec: {}, keywordHits: [], problems: [] } as never, jev: null,
    outcome: { kind: 'refused', why: [`mentions ${KEY} and file:///tmp/x`] } as never, version: 0, title: `About ${KEY}`,
  });
  ledger.signal('discord:1', { kind: 'reroute', toWork: 'chore', note: `because ${KEY}` });
  ledger.addVersion({ kind: 'examples', status: 'proposed', summary: `from ${KEY}`, content: { rules: [], examples: { chore: [{ id: 'discord:1', text: `Use ${KEY}` }] } }, replay: null });
  await indexThreads(db, {
    threads: async () => [{ id: 'thr_1', title: `Title ${KEY}`, visibility: 'visible', createdAt: 1, updatedAt: 2, providerId: 'codex', parentThreadId: null }] as never,
    first: async () => ({ seq: 1, text: `First ${KEY} https://peter.getbb.app/t/2`, execution: null }) as never,
    latest: async () => ({ request: { seq: 2, text: '', execution: { model: 'gpt-6.2-sol', reasoningLevel: 'high' } } as never, lastSeq: 2 }),
  }, s, {});
  // Jev's cached answers are a store like any other.
  ledger.cache().set('k1', { model: `jev ${KEY}`, inputTokens: null });
  assert.equal(ledger.cache().get('k1')!.model, 'jev [redacted]');
  assert.doesNotMatch(JSON.stringify(db.prepare('SELECT * FROM jev_cache').all()), new RegExp(KEY));
  assert.equal(seedRows(db)[0]!.text, 'First [redacted] [BB link]');
  const dump = JSON.stringify(['intake_messages', 'intake_signals', 'intake_versions', 'seed_cursor'].map(table => db.prepare(`SELECT * FROM ${table}`).all()));
  assert.doesNotMatch(dump, new RegExp(`${KEY}|getbb|/tmp/x`));
});

test('a BB question holding a bare configured classifier key is stored and sent without it', async t => {
  const { bb, harness } = createFakePluginHost({
    pluginId: 'discord-notifications', settings: { webhookUrl: webhook, appUrl: 'https://peter.getbb.app', typesafeApiKey: KEY },
    sdk: { threads: { interactions: { list: async () => [] }, events: { list: async () => [] } } },
  });
  const delivered: string[] = [];
  t.mock.method(globalThis, 'fetch', async (_url: string | URL | Request, init?: RequestInit) => { delivered.push(String(init?.body)); return Response.json({ id: '1', channel_id: '2' }); });
  try {
    await plugin(bb);
    const thread = makeThreadResponse({ id: 'thr_test', projectId: 'proj_test', visibility: 'visible', title: `Set up ${KEY}` });
    await harness.behavior.emitThreadEvent('interaction.pending', { thread, interaction: {
      id: 'q1', threadId: 'thr_test', turnId: 't', createdAt: 1, status: 'pending', statusReason: null, resolvedAt: null, resolution: null,
      origin: { kind: 'provider' }, payload: { kind: 'user_question', questions: [{ id: 'a', prompt: `Is ${KEY} the right key? See file:///tmp/k.txt and fake-token-for-tests`, options: [] }] },
    } as never });
    const stored = JSON.stringify(bb.storage.database().prepare('SELECT notice FROM notices').all());
    assert.doesNotMatch(stored, new RegExp(`${KEY}|file:|fake-token`), 'not stored');
    const svc = harness.behavior.runService('deliver');
    const deadline = Date.now() + 3000;
    while (delivered.length < 1 && Date.now() < deadline) await new Promise(r => setTimeout(r, 10));
    svc.controller.abort(); await svc.done;
    assert.equal(delivered.length, 1);
    assert.doesNotMatch(delivered[0]!, new RegExp(`${KEY}|file:|fake-token`), 'not sent');
    assert.match(delivered[0]!, /Is \[redacted\] the right key\? See \[local file\] and \[redacted\]/);
    assert.match(delivered[0]!, /peter\.getbb\.app\/projects\/proj_test\/threads\/thr_test/, 'the alert keeps its own BB link');
  } finally { await harness.lifecycle.dispose(); }
});

test('the classifier client seals each attempt as it is sent: a secret configured while it waited to retry is not in the retry (read 4, finding 8)', async () => {
  const secrets: string[] = [];
  const live = sealer([], secrets);
  const value = 'rotated-key-value-0123456789';
  const bodies: string[] = [];
  const fetch = (async (_url: string | URL, init?: RequestInit) => {
    bodies.push(String(init?.body));
    if (bodies.length === 1) {
      // The first attempt is answered "try again shortly", and the value becomes a secret meanwhile.
      secrets.push(value);
      return new Response('{}', { status: 503, headers: { 'retry-after': '0.01' } });
    }
    return new Response('{}', { status: 404 });
  }) as typeof globalThis.fetch;
  const client = createJevClient({ apiKey: 'k'.repeat(20), seal: live, fetch, retries: 1 });
  await assert.rejects(client.ask(live.data({ state: { message: `The key is ${value}.`, channel: { name: 'factory', area: 'Factory' }, keyword_hints: [] }, questions: {} })), /HTTP 404/);
  assert.equal(bodies.length, 2);
  assert.match(bodies[0]!, new RegExp(value), 'not a secret yet when the first attempt left');
  assert.doesNotMatch(bodies[1]!, new RegExp(value));
  assert.match(bodies[1]!, /The key is \[redacted\]\./);
});

test('a configured secret has one form: what the plugin sends as the key is what its sealer removes (read 4, finding 13)', async () => {
  // As the plugin builds them: the sealer from `configuredSecrets`, the client from the same setting.
  for (const setting of [`${KEY} `, ` ${KEY}`, `${KEY}\r\n`]) {
    const s = createSealer(() => ({ secrets: configuredSecrets([setting]), bbHosts: [] }));
    assert.equal(s.text(`The key is ${KEY}.`), 'The key is [redacted].');
    const sent: { auth: string; body: string }[] = [];
    const fetch = (async (_url: string | URL, init?: RequestInit) => {
      sent.push({ auth: (init!.headers as Record<string, string>).Authorization!, body: String(init!.body) });
      return new Response('{}', { status: 404 });
    }) as typeof globalThis.fetch;
    const client = createJevClient({ apiKey: setting, seal: s, fetch, retries: 0 });
    await assert.rejects(client.ask(s.data({ state: { message: `The key is ${KEY}.`, channel: { name: 'factory', area: 'Factory' }, keyword_hints: [] }, questions: {} })));
    assert.deepEqual(sent, [{ auth: `Bearer ${KEY}`, body: sent[0]!.body }]);
    assert.doesNotMatch(sent[0]!.body, new RegExp(KEY));
  }
  // The other secrets are redacted in that same form, and a webhook's token alone in any form of its URL.
  const hook = 'https://discord.com/api/webhooks/123456789012345678/fake-token-for-tests';
  assert.deepEqual(configuredSecrets([` ${hook}\n`, undefined, '  ', 'short ']), [hook, 'fake-token-for-tests']);
  const s = createSealer(() => ({ secrets: configuredSecrets([`${hook} `]), bbHosts: [] }));
  for (const form of [hook, `${hook}/`, hook.replace('/api/', '/api/v10/'), `${hook}?wait=true&thread_id=5`, hook.replace('discord.com', 'discordapp.com'), 'fake%2Dtoken%2Dfor%2Dtests']) {
    assert.doesNotMatch(s.text(`Posted to ${form} today`), /fake-token-for-tests|fake%2Dtoken/, form);
  }
});
