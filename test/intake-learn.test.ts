import { open } from '../src/egress.ts';
import { seal, sealer } from './fakes/seal.ts';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import Database from 'better-sqlite3';
import { migrateLocal } from '../src/db.ts';
import { classify, createPredictor, historyChannel, type IntakeContext } from '../src/intake/classify.ts';
import { BASE_CRITERIA, cacheKey, createJevClient, JEV_URL, JevError, type JevAnswers, type JevClient } from '../src/intake/jev.ts';
import { isHeldOut, learn, proposeRules, type Predictor } from '../src/intake/learn.ts';
import { createIntake } from '../src/intake/service.ts';
import { createFakePluginHost } from '@get-bb/plugin-sdk/testing';
import { createLedger, type Learned, type Ledger } from '../src/intake/ledger.ts';
import { parseMessage } from '../src/intake/parse.ts';
import { parseRegistry } from '../src/intake/registry.ts';
import { matchRule } from '../src/intake/route.ts';

const REG = parseRegistry(JSON.parse(readFileSync(new URL('./fixtures/registry.json', import.meta.url), 'utf8')));
const WORK = Object.keys(REG.work);

function fresh(): Ledger {
  const db = new Database(':memory:');
  migrateLocal(db);
  return createLedger(db, seal);
}

function answers(work: string, p = 0.9): JevAnswers {
  const rest = WORK.filter(w => w !== work);
  const probabilities = Object.fromEntries([[work, p], ...rest.map(w => [w, (1 - p) / rest.length])]);
  return {
    model: 'jev-1.14.0', inputTokens: 50, needsDecision: 0.05, production: 0.01,
    work: { type: 'choice', choice: work, confidence: p, probabilities },
    intent: { type: 'choice', choice: 'request', confidence: 0.95, probabilities: { request: 0.95, question: 0.03, chatter: 0.02 } },
  };
}

/** A recorded classifier: answers by the first word it recognises, like a fixture replay. */
function scripted(byWord: Record<string, string>): JevClient {
  return {
    async ask(input) {
      const text = open(input).state.message.toLowerCase();
      const hit = Object.entries(byWord).find(([w]) => text.includes(w));
      return { ...answers(hit?.[1] ?? 'chore', hit ? 0.9 : 0.4), cached: false };
    },
  };
}

function context(ledger: Ledger, jev: JevClient | null): IntakeContext {
  return { registry: REG, criteria: BASE_CRITERIA, ledger, jev, threshold: 0.7, projects: [{ id: 'proj_history', name: 'history' }], owner: null, personOf: () => null, seal };
}

async function record(ledger: Ledger, jev: JevClient, id: string, text: string, source: 'discord' | 'seed' = 'discord') {
  await classify(context(ledger, jev), { text, channel: historyChannel(REG), author: null, source, id, record: true });
}

/** Predict the way routing does: a rule first, otherwise the recorded classifier. */
function predictor(jev: JevClient): Predictor {
  return async (m, learned: Learned) => {
    const rule = matchRule(learned.rules, m.parsed.text);
    if (rule) return { work: rule.work, p: rule.precision };
    const a = await jev.ask(seal.data({ state: { message: m.parsed.text, channel: { name: 'x', area: '' }, keyword_hints: [] }, questions: {} }));
    return { work: a.work!.choice, p: a.work!.confidence };
  };
}

test('replay: a learning change that lowers accuracy on recorded messages is rejected and never applied', async () => {
  const ledger = fresh();
  const jev = scripted({ metrc: 'complex-backend', 'label proof': 'ui', rename: 'chore' });
  // Three corrections say "proof" means review. The phrase looks consistent among the corrections ...
  for (const [i, text] of ['Proof the release notes', 'Proof PR #10 before ready', 'Proof the copy in PR #11'].entries()) {
    await record(ledger, jev, `c${i}`, text);
    ledger.signal(`c${i}`, { kind: 'override', fromWork: 'chore', toWork: 'review' });
  }
  // ... but Jev already gets these recorded messages right, and they also contain "proof".
  for (const [i, text] of ['Rebuild the label proof page', 'Label proof needs a new layout', 'Restyle the label proof tab'].entries()) {
    await record(ledger, jev, `u${i}`, text);
    ledger.setLabel(`u${i}`, 'ui', 'hand');
  }
  const rules = proposeRules(ledger.labelled(), { examples: {}, rules: [] }, { minSupport: 3, minConsistency: 0.9, minPrecision: 0.4, maxNewRules: 5, examplesPerWork: 6 });
  assert.ok(rules.some(r => r.phrase === 'proof' && r.work === 'review'), 'the harmful rule is proposed');

  // Force the harmful rule through the proposal step to prove the replay is what stops it.
  const before = ledger.activeVersion();
  const runs = await learnWith(ledger, predictor(jev), rules);
  const ruleRun = runs.find(r => r.kind === 'rules')!;
  assert.equal(ruleRun.version.status, 'rejected');
  assert.ok(ruleRun.version.replay!.after.discord.correct < ruleRun.version.replay!.before.discord.correct);
  assert.equal(ledger.activeVersion().id, before.id, 'the active version did not change');
});

async function learnWith(ledger: Ledger, predict: Predictor, forced: { phrase: string; work: string; support: number; precision: number }[]) {
  const { judge, replay } = await import('../src/intake/learn.ts');
  const base = ledger.activeVersion();
  const messages = ledger.labelled();
  const candidate = { ...base.content, rules: forced };
  const b = await replay(messages, base.content, predict, 0.7);
  const a = await replay(messages, candidate, predict, 0.7);
  const { status, replay: r } = judge(b, a, { mode: 'apply', minDiscord: 3 });
  return [{ kind: 'rules' as const, version: ledger.addVersion({ kind: 'rules', status, summary: 'forced', content: candidate, replay: r }) }];
}

test('consistent corrections become a rule; it is proposed, not applied, until enough Discord messages exist', async () => {
  const ledger = fresh();
  const jev = scripted({ sync: 'chore' });
  for (const [i, text] of ['METRC package sync drops tags', 'Fix the METRC push for transfers', 'METRC manifests miss a lot id', 'Retry METRC sync on 429'].entries()) {
    await record(ledger, jev, `m${i}`, text);
    ledger.signal(`m${i}`, { kind: 'reroute', fromWork: 'chore', toWork: 'complex-backend' });
  }
  await record(ledger, jev, 'other', 'Rename the vendor column');
  ledger.setLabel('other', 'chore', 'hand');

  // m3 and `other` are held out: the rule comes from m0 to m2 and is scored on the two it never saw.
  const proposed = await learn(ledger, predictor(jev), { threshold: 0.7, gate: { mode: 'apply', minDiscord: 100 }, holdOut: id => id === 'm3' || id === 'other' });
  const rules = proposed.find(r => r.kind === 'rules')!.version;
  assert.equal(rules.status, 'proposed');
  assert.equal(rules.replay!.gate, 'seed-only');
  assert.equal(rules.replay!.heldOut, true);
  assert.equal(rules.replay!.after.discord.total, 2);
  assert.deepEqual(rules.content.rules.map(r => r.support), [3]);
  assert.deepEqual(rules.content.rules.map(r => [r.phrase, r.work]), [['metrc', 'complex-backend']]);
  assert.equal(ledger.activeVersion().id, 0);

  // The owner applies it by hand; then reverts; the revert is itself a version that can be undone.
  assert.equal(ledger.apply(rules.id).status, 'active');
  const revert = ledger.revertTo(0);
  assert.equal(revert.kind, 'revert');
  assert.deepEqual(ledger.activeVersion().content.rules, []);
  assert.deepEqual(ledger.revertTo(rules.id).content.rules.map(r => r.phrase), ['metrc']);
  assert.throws(() => ledger.revertTo(revert.id + 1), /is active/);
});

test('with enough labelled Discord messages, apply mode applies a change that is no worse; propose mode never does', async () => {
  for (const mode of ['apply', 'propose'] as const) {
    const ledger = fresh();
    const jev = scripted({});
    for (const [i, text] of ['METRC package sync drops tags', 'Fix the METRC push', 'METRC manifests miss a lot id', 'METRC lot ids drift'].entries()) {
      await record(ledger, jev, `m${i}`, text);
      ledger.signal(`m${i}`, { kind: 'override', toWork: 'complex-backend' });
    }
    // The gate counts every labelled Discord message (4); the score is on the held-out one.
    const runs = await learn(ledger, predictor(jev), { threshold: 0.7, gate: { mode, minDiscord: 3 }, holdOut: id => id === 'm3' });
    const rules = runs.find(r => r.kind === 'rules')!.version;
    assert.equal(rules.replay!.gate, 'discord');
    assert.equal(rules.status, mode === 'apply' ? 'active' : 'proposed');
  }
});

test('learning never moves seats: escalations are recorded but are not work-type labels', async () => {
  const ledger = fresh();
  const jev = scripted({});
  await record(ledger, jev, 'e1', 'Fix the flaky orders test');
  ledger.setLabel('e1', 'chore', 'hand');
  ledger.signal('e1', { kind: 'escalation', fromSeat: 'chores-reviews', toSeat: 'hard-backend', note: 'third P1 round' });
  assert.equal(ledger.labelled()[0]!.label, 'chore');
  assert.equal(ledger.signals()[0]!.to_work, null);
  // A seat-only override is not a label either; a work override is.
  ledger.signal('e1', { kind: 'override', toSeat: 'hard-backend' });
  assert.equal(ledger.labelled()[0]!.label, 'chore');
  ledger.signal('e1', { kind: 'override', toWork: 'complex-backend' });
  assert.equal(ledger.labelled()[0]!.label, 'complex-backend');
  // Learned content holds work types and phrases only; it has no field for a seat, model or effort.
  const off = await learn(ledger, predictor(jev), { threshold: 0.7, gate: { mode: 'off', minDiscord: 0 } });
  assert.deepEqual(off, []);
});

test('corrected messages Jev got wrong become examples sent to Jev, graded only on held-out messages', async () => {
  const ledger = fresh();
  const seen: object[] = [];
  const jev: JevClient = { async ask(input) { seen.push(open(input).questions); return { ...answers('chore'), cached: false }; } };
  await record(ledger, jev, 'x1', 'Make the receiving cards save on their own');
  ledger.signal('x1', { kind: 'choice', fromWork: 'chore', toWork: 'ui' });
  await record(ledger, jev, 'x2', 'Repair the date test');
  ledger.setLabel('x2', 'chore', 'hand');
  const runs = await learn(ledger, async (m, learned) => {
    const a = await jev.ask(seal.data({ state: { message: m.parsed.text, channel: { name: '', area: '' }, keyword_hints: [] }, questions: learned.examples }));
    return { work: a.work!.choice, p: a.work!.confidence };
  }, { threshold: 0.7, gate: { mode: 'propose', minDiscord: 100 }, holdOut: id => id === 'x2' });
  const ex = runs.find(r => r.kind === 'examples')!.version;
  assert.deepEqual(ex.content.examples.ui?.map(e => e.id), ['x1']);
  assert.equal(ex.replay!.after.discord.total, 1, 'x1 is held out of its own grading');

  // Once applied, the example reaches Jev in the work criteria.
  ledger.apply(ex.id);
  await record(ledger, jev, 'x3', 'Another message');
  const last = seen.at(-1) as { work: { criteria: Record<string, { examples: string[] }> } };
  assert.ok(last.work.criteria.ui!.examples.includes('Make the receiving cards save on their own'));
});

test('the Jev client sends typed questions, caches answers, maps errors without leaking the key, and retries overload', async t => {
  const calls: { url: string; body: { model: string; questions: Record<string, { type: string }> }; auth: string }[] = [];
  let status = 529;
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    calls.push({ url, body: JSON.parse(String(init.body)), auth: new Headers(init.headers).get('authorization')! });
    if (status !== 200) { const s = status; status = 200; return new Response('{}', { status: s, headers: { 'retry-after': '0' } }); }
    return Response.json({ model: 'jev-1.14.0', answers: {
      work: { type: 'choice', choice: 'ui', confidence: 0.8, probabilities: { ui: 0.8, chore: 0.2 } },
      intent: { type: 'choice', choice: 'request', confidence: 0.9, probabilities: { request: 0.9, question: 0.05, chatter: 0.05 } },
      needs_decision: { type: 'noul', noul: 0.2 }, production: { type: 'noul', noul: 0.01 },
    }, usage: { input_tokens: 321, output_tokens: 0 } });
  });
  const ledger = fresh();
  const client = createJevClient({ apiKey: 'sk-secret-test', seal, cache: ledger.cache(), retries: 2 });
  const state = { message: 'x', channel: { name: 'a', area: '' }, keyword_hints: [] };
  const first = await client.ask(seal.data({ state, questions: { q: 1 } }));
  assert.equal(calls.length, 2, 'one retry after 529');
  assert.equal(calls[1]!.url, JEV_URL);
  assert.equal(calls[1]!.body.model, 'jev-1.14.0');
  assert.equal(calls[1]!.auth, 'Bearer sk-secret-test');
  assert.deepEqual([first.work!.choice, first.needsDecision, first.production, first.inputTokens, first.cached], ['ui', 0.2, 0.01, 321, false]);
  assert.equal((await client.ask(seal.data({ state, questions: { q: 1 } }))).cached, true);
  assert.equal(calls.length, 2);
  assert.ok(ledger.cache().get(cacheKey('jev-1.14.0', state, { q: 1 })));

  for (const [code, kind] of [[401, 'rejected'], [402, 'no-credits'], [400, 'too-long']] as const) {
    status = code;
    const err = await client.ask(seal.data({ state: { ...state, message: String(code) }, questions: {} })).catch(e => e as JevError);
    assert.ok(err instanceof JevError && err.code === kind, String(code));
    assert.ok(!String(err.message).includes('sk-secret'));
  }
  t.mock.method(globalThis, 'fetch', async () => { throw new Error('connect failed https://api.typesafe.ai?key=sk-secret-test'); });
  const down = await createJevClient({ apiKey: 'sk-secret-test', seal, retries: 0 }).ask(seal.data({ state, questions: {} })).then(() => null, e => e as JevError);
  assert.ok(down instanceof JevError);
  assert.equal(down.code, 'unavailable');
  assert.ok(!down.message.includes('sk-secret'));
  await assert.rejects(createJevClient({ apiKey: ' ', seal }).ask(seal.data({ state, questions: {} })), /Set the TypeSafe API key/);
});

test('a Jev outage still records the message and refuses instead of guessing', async () => {
  const ledger = fresh();
  const down: JevClient = { async ask() { throw new JevError('Jev did not answer', 'unavailable'); } };
  const result = await classify(context(ledger, down), { text: 'Some request', channel: historyChannel(REG), author: null, source: 'discord', id: 'd1', record: true });
  assert.equal(result.outcome.kind, 'refused');
  assert.equal(result.jevError, 'Jev did not answer');
  assert.equal(ledger.get('d1')!.outcomeValue.kind, 'refused');
  assert.equal(parseMessage('x', { workKeys: WORK, keywords: [] }).text, 'x');
});

test('a pasted credential is scrubbed before Jev, the ledger, the parse and the brief see the request', async () => {
  const ledger = fresh();
  const hook = 'https://discord.com/api/webhooks/123456789012345678/abcdefghijklmnopqrstuvwxyz0123456789';
  const typesafe = 'ts_live_0123456789abcdefABCDEF';
  const seen: string[] = [];
  const jev: JevClient = { async ask(input) { seen.push(JSON.stringify(open(input))); return { ...answers('chore'), cached: false }; } };
  const ctx = { ...context(ledger, jev), seal: sealer([], [hook, 'abcdefghijklmnopqrstuvwxyz0123456789', typesafe]) };
  const text = `Fix the cron that posts to ${hook} with key ${typesafe} and token ghp_${'a'.repeat(36)}; token alone: abcdefghijklmnopqrstuvwxyz0123456789`;
  const c = await classify(ctx, { text, channel: historyChannel(REG), author: null, source: 'discord', id: 'discord:1', record: true });
  const stored = JSON.stringify({ row: ledger.get('discord:1'), parsed: c.parsed, plans: c.plans, jev: seen });
  for (const secret of [hook, 'abcdefghijklmnopqrstuvwxyz0123456789', typesafe, `ghp_${'a'.repeat(36)}`]) assert.ok(!stored.includes(secret), `${secret.slice(0, 12)}… was stored or sent`);
  assert.match(ledger.get('discord:1')!.text, /Fix the cron that posts to \[redacted\]/);
});

test('a learning pass stops when its signal does, before asking Jev again', async () => {
  const ledger = fresh();
  let asked = 0;
  const jev: JevClient = { async ask() { asked += 1; return { ...answers('chore'), cached: false }; } };
  const stop = new AbortController();
  stop.abort();
  const predict = createPredictor(context(ledger, jev), () => historyChannel(REG), stop.signal);
  await assert.rejects(predict({ parsed: parseMessage('fix it', { workKeys: WORK, keywords: [] }), channel: 'history' } as never, { rules: [], examples: [] } as never));
  assert.equal(asked, 0);
});

test('a rule is scored only on held-out messages: with none, it is rejected, never graded on its own corrections', async () => {
  const ledger = fresh();
  const jev = scripted({});
  for (const [i, text] of ['Shipping banner is too loud', 'Make the banner quieter', 'Banner overlaps the header'].entries()) {
    await record(ledger, jev, `b${i}`, text);
    ledger.signal(`b${i}`, { kind: 'override', toWork: 'ui-small' });
  }
  const none = await learn(ledger, predictor(jev), { threshold: 0.7, gate: { mode: 'apply', minDiscord: 1 }, holdOut: () => false });
  const unscored = none.find(r => r.kind === 'rules')!.version;
  assert.equal(unscored.status, 'rejected', 'its own three corrections would have scored it 3 of 3');
  assert.match(unscored.replay!.reason, /no held-out labelled message/);

  // A held-out message with the phrase is the only fair test of the rule.
  await record(ledger, jev, 'b3', 'The banner flickers on load');
  ledger.signal('b3', { kind: 'override', toWork: 'ui-small' });
  const fair = await learn(ledger, predictor(jev), { threshold: 0.7, gate: { mode: 'propose', minDiscord: 100 }, holdOut: id => id === 'b3' });
  const rule = fair.find(r => r.kind === 'rules')!.version;
  assert.equal(rule.replay!.after.discord.total, 1);
  assert.equal(rule.replay!.after.discord.correct, 1);
  assert.equal(rule.replay!.before.discord.correct, 0);
});

test('one labelled message in four is held out, by a stable hash of its id', () => {
  const ids = Array.from({ length: 800 }, (_, i) => `discord:${100000000000000000n + BigInt(i)}`);
  const held = ids.filter(isHeldOut);
  assert.ok(held.length > 150 && held.length < 250, `${held.length} of 800`);
  assert.deepEqual(ids.filter(isHeldOut), held, 'the same ids every time');
});

test('only the owner\'s corrections teach: another person\'s is recorded and counted as a signal, never as a label', async () => {
  const ledger = fresh();
  const jev = scripted({});
  await record(ledger, jev, 'o1', 'Tidy the receiving copy');
  ledger.signal('o1', { kind: 'override', toWork: 'ui-small', by: '222222222222222222' });
  assert.deepEqual(ledger.labelled('111111111111111111'), []);
  assert.equal(ledger.counts('111111111111111111').labelled, 0);
  assert.equal(ledger.counts('111111111111111111').signals, 1);
  ledger.signal('o1', { kind: 'override', toWork: 'chore', by: '111111111111111111' });
  assert.deepEqual(ledger.labelled('111111111111111111').map(m => m.label), ['chore']);
  // A correction made in BB has no Discord author: only the owner uses BB, so it teaches.
  await record(ledger, jev, 'o2', 'Rename the vendor column');
  ledger.signal('o2', { kind: 'override', toWork: 'chore' });
  assert.equal(ledger.labelled('111111111111111111').length, 2);
});

test('the labelling queue lists unlabelled Discord requests; agreeing labels one, a different work type corrects it', async () => {
  const OWNER = '111111111111111111';
  const { bb, harness } = createFakePluginHost({ pluginId: 'discord-notifications', sdk: { projects: { list: async () => [{ id: 'proj_npi', name: 'npi-manager' }] } } as never });
  try {
    const intake = createIntake(bb, {
      current: () => ({
        webhookUrl: undefined, typesafeApiKey: undefined, channelWebhooks: undefined, routeThreshold: 0.7, learningMode: 'propose', learningMinDiscord: 100,
        registryPath: new URL('./fixtures/registry.json', import.meta.url).pathname, ownerDiscordUserId: OWNER,
      }),
      set: async () => undefined,
    }, seal);
    const jev = scripted({ banner: 'ui-small', column: 'chore' });
    const ctx = context(intake.ledger, jev);
    const add = (id: string, text: string, createdAt: number, source: 'discord' | 'seed' = 'discord') =>
      classify(ctx, { text, channel: { ...historyChannel(REG), perUserDailyCap: 5, channelDailyCap: 10 }, author: null, source, id, record: true, createdAt });
    await add('discord:1', 'Make the shipping banner quieter', 1000);
    await add('discord:2', 'Rename the vendor column', 2000);
    await add('discord:3', 'Rename it #chore', 3000);
    await add('seed:1', 'Rename the vendor column', 4000, 'seed');
    const view = intake.learningView();
    assert.deepEqual(view.queue.items.map(i => [i.id, i.pick]), [['discord:2', 'chore'], ['discord:1', 'ui-small']], 'Discord only, no explicit #work, newest first');
    assert.equal(view.queue.total, 2);
    assert.ok(view.works.includes('ui-small'));

    assert.deepEqual(intake.labelMessage('discord:2', 'chore'), { ok: true, problems: [] });
    assert.deepEqual(intake.labelMessage('discord:1', 'complex-backend'), { ok: true, problems: [] });
    const after = intake.learningView();
    assert.equal(after.queue.total, 0);
    assert.equal(after.counts.discordLabelled, 2);
    assert.deepEqual(after.signals.map(s => [s.kind, s.fromWork, s.toWork, s.byOwner, s.teaches]), [['override', 'ui-small', 'complex-backend', true, true]], 'agreeing adds a label, not a correction');
    assert.match(intake.labelMessage('discord:2', 'chore').problems.join(), /already labelled/);
    assert.match(intake.labelMessage('discord:9', 'nope').problems.join(), /not a work type/);
  } finally { await harness.lifecycle.dispose(); }
});
