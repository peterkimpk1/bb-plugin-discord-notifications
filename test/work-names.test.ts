/**
 * Seat and work names (NM-3670 review reads 4 and 5). The registry reader is the one gate: it refuses
 * a seat or work name of `__proto__`, `constructor` or `prototype`, so none reaches the page, the RPC
 * or the ledger. Any other name, `toString` included, works end to end. Tables keyed by names stay
 * `Map`s or null-prototype objects: nothing reads an inherited value, and nothing is written onto
 * `Object.prototype`.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createFakePluginHost } from '@get-bb/plugin-sdk/testing';
import plugin from '../server.ts';
import { createLedger } from '../src/intake/ledger.ts';
import { own } from '../src/own.ts';
import { parseRegistry } from '../src/intake/registry.ts';
import { createJevClient, workCriteria } from '../src/intake/jev.ts';
import { proposeExamples, replay } from '../src/intake/learn.ts';
import { accuracyReport } from '../src/intake/report.ts';
import { PETER, registryPath } from './fakes/host.ts';
import { seal } from './fakes/seal.ts';

const NAMES = ['__proto__', 'constructor', 'toString'];
const fixture = () => readFileSync(registryPath, 'utf8');
const inherited = Object.getOwnPropertyNames(Object.prototype);
const clean = () => assert.deepEqual(Object.getOwnPropertyNames(Object.prototype), inherited, 'nothing was written onto Object.prototype');

const named = (name: string) => fixture().replaceAll('"light"', JSON.stringify(name)).replaceAll('"triage"', JSON.stringify(name));

test('the registry reader refuses a seat or work name every object already has, and says which', () => {
  for (const name of ['__proto__', 'constructor', 'prototype']) {
    const seat = JSON.parse(fixture().replaceAll('"light"', JSON.stringify(name)));
    assert.throws(() => parseRegistry(seat), new RegExp(`seat name ${name} is reserved`), `seat ${name}`);
    const work = JSON.parse(fixture().replaceAll('"triage"', JSON.stringify(name)));
    assert.throws(() => parseRegistry(work), new RegExp(`work name ${name} is reserved`), `work ${name}`);
  }
  assert.throws(() => parseRegistry({ ...JSON.parse(fixture()), seats: { light: { provider: 1 } } }), /expected shape: light/);
  assert.throws(() => parseRegistry({ ...JSON.parse(fixture()), seats: [] }), /expected shape: expected an object/);
});

test('a seat and work type named toString read, route and learn like any other, through learning.get', async () => {
  const reg = parseRegistry(JSON.parse(named('toString')));
  assert.equal(own(reg.seats, 'toString')!.model, 'claude-sonnet-5-5');
  assert.deepEqual(own(reg.work, 'toString'), ['toString']);

  const path = join(realpathSync(mkdtempSync(join(tmpdir(), 'discord-names-'))), 'registry.json');
  writeFileSync(path, named('toString'));
  const fake = createFakePluginHost({
    pluginId: 'discord-notifications', settings: { registryPath: path, ownerDiscordUserId: PETER },
    sdk: { projects: { list: async () => [{ id: 'proj_npi', name: 'npi-manager' }] } } as never,
  });
  await plugin(fake.bb);
  try {
    const ledger = createLedger(fake.bb.storage.database(), seal);
    const score = { total: 2, correct: 1, wrong: 1, asked: 0, byWork: { toString: { total: 1, correct: 1 }, ui: { total: 1, correct: 0 } } };
    const replay = { before: { discord: score, seed: score }, after: { discord: score, seed: score }, gate: 'seed-only' as const, reason: 'test' };
    ledger.addVersion({ kind: 'examples', status: 'proposed', summary: '+1 example for toString', content: { examples: { toString: [{ id: 'm1', text: 'sort the triage queue' }] }, rules: [] }, replay });
    const view = await fake.harness.behavior.callRpc('learning.get', null) as { versions: { summary: string; examples: { work: string }[]; replay: typeof replay | null }[] };
    const version = view.versions.find(v => v.summary === '+1 example for toString')!;
    assert.deepEqual(version.examples.map(e => e.work), ['toString']);
    assert.deepEqual(Object.keys(version.replay!.after.seed.byWork), ['toString', 'ui']);
    assert.deepEqual(own(version.replay!.after.seed.byWork, 'toString'), { total: 1, correct: 1 });
    const seats = await fake.harness.behavior.callRpc('overview', null) as { registry: { seats: { name: string }[]; work: { key: string }[] } };
    assert.ok(seats.registry.seats.some(s => s.name === 'toString'));
    assert.ok(seats.registry.work.some(w => w.key === 'toString'));
  } finally { await fake.harness.lifecycle.dispose(); }
});

test('Jev\'s work criteria and answers keep a work type with any name', async () => {
  const criteria = workCriteria(NAMES, { questionWork: '', work: {} }, JSON.parse('{"__proto__": ["a"], "constructor": ["b"], "toString": ["c"]}'));
  assert.deepEqual(Object.keys(criteria), NAMES);
  assert.deepEqual(NAMES.map(n => criteria[n]!.examples), [['a'], ['b'], ['c']]);
  const body = `{"model": "jev", "answers": {"work": {"type": "choice", "choice": "__proto__", "confidence": 0.9, "probabilities": {"__proto__": 0.9, "constructor": 0.1}}}}`;
  const fetch = (async () => new Response(body, { status: 200 })) as typeof globalThis.fetch;
  const answer = await createJevClient({ apiKey: 'k'.repeat(20), seal, fetch, retries: 0 }).ask(seal.data({ state: {}, questions: {} }) as never);
  assert.deepEqual(Object.entries(answer.work!.probabilities), [['__proto__', 0.9], ['constructor', 0.1]]);
});

test('learned examples, replay scores and the accuracy report keep a work type with any name and write nothing onto Object.prototype', async () => {
  const messages = NAMES.map((label, i) => ({ id: `m${i}`, labelSource: 'signal', predicted: 'ui', label, parsed: { text: `message ${i}` } }));
  const examples = proposeExamples(messages as never, { examples: {}, rules: [] })!;
  assert.deepEqual(Object.keys(examples), NAMES);
  assert.deepEqual(NAMES.map(n => examples[n]!.map(e => e.id)), [['m0'], ['m1'], ['m2']]);
  clean();

  const scored = await replay(messages.map(m => ({ ...m, source: 'seed' })) as never, { examples: {}, rules: [] }, async m => ({ work: m.label, p: 1 }), 0.5);
  assert.deepEqual(Object.entries(scored.seed.byWork), NAMES.map(n => [n, { total: 1, correct: 1 }]));
  clean();

  const rows = NAMES.map((label, i) => ({
    id: `seed:${i}`, source: 'seed', jev: null, outcome: JSON.stringify({ kind: 'route', work: label, seats: [] }), label_work: label, label_source: 'signal',
    ran_model: null, ran_effort: null, thread_id: null, title: null,
  }));
  const report = await accuracyReport({ all: () => rows } as never, parseRegistry(JSON.parse(fixture())), { threshold: 0.6, testSet: [] });
  assert.deepEqual(Object.keys(report.confusion), NAMES);
  assert.deepEqual(NAMES.map(n => report.confusion[n]![n]), [1, 1, 1]);
  clean();
});
