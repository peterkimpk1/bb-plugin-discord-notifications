/**
 * Tables keyed by a seat or work name from the registry or Jev (NM-3670 review read 4): a name that
 * is also something every object inherits, `__proto__`, `constructor` or `toString`, is only ever
 * its own entry. Nothing is dropped, nothing reads an inherited value, and nothing is written onto
 * `Object.prototype`.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { parseRegistry } from '../src/intake/registry.ts';
import { createJevClient, workCriteria } from '../src/intake/jev.ts';
import { proposeExamples, replay } from '../src/intake/learn.ts';
import { accuracyReport } from '../src/intake/report.ts';
import { registryPath } from './fakes/host.ts';
import { seal } from './fakes/seal.ts';

const NAMES = ['__proto__', 'constructor', 'toString'];
const fixture = () => readFileSync(registryPath, 'utf8');
const inherited = Object.getOwnPropertyNames(Object.prototype);
const clean = () => assert.deepEqual(Object.getOwnPropertyNames(Object.prototype), inherited, 'nothing was written onto Object.prototype');

test('the registry reader keeps seats, work types and pools with any name', () => {
  for (const name of NAMES) {
    const text = fixture().replaceAll('"light"', JSON.stringify(name)).replaceAll('"triage"', JSON.stringify(name)).replaceAll('"claude"', JSON.stringify(name));
    const reg = parseRegistry(JSON.parse(text));
    assert.ok(Object.hasOwn(reg.seats, name), `seat ${name}`);
    assert.deepEqual(reg.work[name], [name], `work ${name}`);
    assert.ok(Object.hasOwn(reg.pools, name), `pool ${name}`);
  }
  assert.throws(() => parseRegistry({ ...JSON.parse(fixture()), seats: { light: { provider: 1 } } }), /expected shape: light/);
  assert.throws(() => parseRegistry({ ...JSON.parse(fixture()), seats: [] }), /expected shape: expected an object/);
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
