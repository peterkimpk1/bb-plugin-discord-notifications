/**
 * FV-42 (NM-3756, Peter 2026-12-10): four broad work types, a general seat, per-seat fallbacks, and
 * every effort BB lists when the registry sets no floor. The live registry of today keeps main's
 * behaviour; the four-bucket registry the lead swaps in after the rollout gets the new rules.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { blankChannel, type Channel } from '../src/intake/channels.ts';
import { BASE_CRITERIA, buildQuestions, buildState, criteriaHints, type JevAnswers } from '../src/intake/jev.ts';
import { foldAnswer, BUCKETS, bucketOf } from '../src/intake/buckets.ts';
import { pickRun, LAST_RESORT_PROVIDERS } from '../src/intake/fallback.ts';
import type { LoginStatus } from '../src/bot/logins.ts';
import { parseMessage } from '../src/intake/parse.ts';
import type { Person } from '../src/intake/people.ts';
import { checkDispatch, parseRegistry, RegistryError, type Registry } from '../src/intake/registry.ts';
import { route, type RouteInput } from '../src/intake/route.ts';
import { allowedEfforts } from '../src/intake/seat-rules.ts';
import { applySeatChanges, catalogFrom, type Catalog } from '../src/intake/seats.ts';
import { antigravityInfo, antigravityModels, ANTIGRAVITY, fakeCatalog, fakeInfos, fakeProviders, NEON, withAntigravity } from './fakes/models.ts';

const read = (name: string) => JSON.parse(readFileSync(new URL(`./fixtures/${name}`, import.meta.url), 'utf8')) as Record<string, any>;
const FOUR_RAW = read('registry-four.json');
const LIVE_RAW = read('registry-live-20261210.json');
const OLD_RAW = read('registry.json');
const FOUR = parseRegistry(FOUR_RAW);
const LIVE = parseRegistry(LIVE_RAW);
const OLD = parseRegistry(OLD_RAW);
const HAND = read('../../routing/hand-labels.json') as { labels: Record<string, string>; buckets: Record<string, string> };
const PETER = '111111111111111111';
const CLAUDE_EFFORTS = ['low', 'medium', 'high', 'xhigh', 'ultracode', 'max'];

const channelFor = (reg: Registry): Channel => ({
  ...blankChannel('factory', 'factory'), area: 'Factory views', projectId: 'proj_npi', allowedUserIds: [PETER],
  ceiling: { seats: Object.keys(reg.seats), permissionMode: 'accept-edits', pullRequest: 'draft' }, isDefault: false, updatedAt: 1,
});
const personFor = (reg: Registry): Person => ({
  discordUserId: PETER, name: 'Peter', hostId: 'host_peter', projectIds: ['proj_npi'], githubLogin: null, updatedAt: 1,
  ceiling: { seats: Object.keys(reg.seats), permissionMode: 'full', pullRequest: 'ready' },
});
function jev(work: Record<string, number>, intent: Record<string, number> = { request: 0.95, question: 0.03, chatter: 0.02 }, extra: Partial<JevAnswers> = {}): JevAnswers {
  const top = (p: Record<string, number>) => Object.entries(p).sort((a, b) => b[1] - a[1])[0]!;
  return {
    model: 'jev-1.14.0', inputTokens: 100, needsDecision: 0.1, production: 0.02,
    work: { type: 'choice', choice: top(work)[0], confidence: top(work)[1], probabilities: work },
    intent: { type: 'choice', choice: top(intent)[0], confidence: top(intent)[1], probabilities: intent },
    ...extra,
  };
}
function input(reg: Registry, text: string, overrides: Partial<RouteInput> = {}): RouteInput {
  const channel = overrides.channel ?? channelFor(reg);
  return {
    registry: reg, channel, parsed: parseMessage(text, { workKeys: Object.keys(reg.work), keywords: channel.keywords }), author: PETER, owner: PETER, person: personFor(reg),
    usage: { userToday: 0, channelToday: 0 }, jev: null, rules: [], threshold: 0.7, questionWork: BASE_CRITERIA.questionWork,
    projects: [{ id: 'proj_npi', name: 'npi-manager' }], ...overrides,
  };
}
const refusalOf = (raw: Record<string, any>) => { try { parseRegistry(raw); return null; } catch (e) { assert.ok(e instanceof RegistryError); return e.message; } };
const clone = <T>(v: T): T => structuredClone(v);

test('the four-bucket registry reads with its fallbacks, its question work and no effort floor; today\'s live registry and main\'s fixture still read', () => {
  assert.deepEqual(Object.keys(FOUR.work), ['ui', 'complex-backend', 'long-horizon', 'general']);
  assert.equal(FOUR.effortFloor, undefined);
  assert.equal(FOUR.questionWork, 'general');
  assert.deepEqual(FOUR.seats['hard-backend']!.fallbacks, [{ provider: 'claude-code', model: 'claude-opus-5-5', effort: 'high' }]);
  assert.deepEqual(FOUR.seats.lead!.fallbacks, [{ provider: 'claude-code', model: 'claude-fable-5-2', effort: 'high', subagents: { model: 'claude-opus-5-5', effort: 'high' } }]);
  assert.equal(FOUR.seats['hard-backend']!.effort, null, 'Neon runs at its model default');
  assert.equal(FOUR.seats['ui-author']!.fallbacks, undefined);
  assert.equal(LIVE.effortFloor, 'high');
  assert.equal(LIVE.questionWork, undefined);
  assert.equal(OLD.seats['ui-author']!.fallbacks, undefined);
});

test('a fallback is validated as a seat is: its effort or model default, the floor only when the registry sets one, no Codex subagents, and question work names a work type', () => {
  const withFallback = (base: Record<string, any>, fallback: Record<string, unknown>) => {
    const raw = clone(base);
    raw.seats['ui-author'].fallbacks = [fallback];
    return raw;
  };
  assert.match(refusalOf(withFallback(FOUR_RAW, { provider: 'claude-code', model: 'claude-opus-5-5', effortMode: 'model-default' }))!, /seat ui-author: fallback 1: effortMode model-default is only for a provider other than Claude Code and Codex/);
  assert.match(refusalOf(withFallback(FOUR_RAW, { provider: 'codex', model: 'gpt-6.2-sol', effort: 'high', subagents: { model: 'gpt-6.2-sol', effort: 'high' } }))!, /seat ui-author: fallback 1: a Codex fallback cannot run subagents/);
  assert.match(refusalOf(withFallback(FOUR_RAW, { provider: 'codex', model: 'gpt-6.2-sol', effort: 'high', effortMode: 'model-default' }))!, /seat ui-author: fallback 1: effortMode model-default is only for a provider other than Claude Code and Codex/);
  assert.match(refusalOf(withFallback(FOUR_RAW, { provider: 'codex', model: 'gpt-6.2-sol' }))!, /expected shape/, 'one of them');
  // No floor in the registry: any effort stands. A floor in the registry applies to fallbacks too.
  assert.equal(refusalOf(withFallback(FOUR_RAW, { provider: 'codex', model: 'gpt-6.2-sol', effort: 'low' })), null);
  assert.match(refusalOf(withFallback(LIVE_RAW, { provider: 'codex', model: 'gpt-6.2-sol', effort: 'low' }))!, /seat ui-author: fallback 1: effort low is below high/);
  const q = clone(FOUR_RAW);
  q.questionWork = 'triage';
  assert.match(refusalOf(q)!, /questionWork triage: work does not exist/);
});

test('below the threshold a request routes to general when the registry has it; today\'s registry still asks, as on main', () => {
  const unsure = jev({ ui: 0.3, 'complex-backend': 0.25, 'long-horizon': 0.1, general: 0.35 });
  const o = route(input(FOUR, 'Look at the thing from yesterday', { jev: unsure }));
  assert.equal(o.kind, 'route');
  if (o.kind !== 'route') return;
  assert.equal(o.work, 'general');
  assert.deepEqual(o.seats.map(s => [s.seat, s.provider, s.model, s.effort]), [['general', 'claude-code', 'claude-opus-5-5', 'high']]);
  assert.match(o.why[0]!, /Jev's best reading, general, is 35%, below 70%; unsure requests go to general/);
  // Not sure it is a request at all: still general, not a question to Peter.
  const maybe = route(input(FOUR, 'Look at the thing from yesterday', { jev: jev({ ui: 0.9, general: 0.1 }, { request: 0.5, question: 0.3, chatter: 0.2 }) }));
  assert.equal(maybe.kind === 'route' && maybe.work, 'general');

  const old = route(input(OLD, 'Look at the thing from yesterday', { jev: jev({ ui: 0.3, chore: 0.35, review: 0.2, planning: 0.15 }) }));
  assert.equal(old.kind, 'choose', 'no general work type: main asks the person to pick');
  const live = route(input(LIVE, 'Look at the thing from yesterday', { jev: jev({ ui: 0.3, chore: 0.35, review: 0.2, planning: 0.15 }) }));
  assert.equal(live.kind, 'choose');

  // The general seat outside the channel's ceiling: main's choice among what the ceiling allows.
  const narrow = { ...channelFor(FOUR), ceiling: { seats: ['ui-author', 'hard-backend'], permissionMode: 'accept-edits' as const, pullRequest: 'draft' as const } };
  assert.equal(route(input(FOUR, 'Look at the thing from yesterday', { jev: unsure, channel: narrow })).kind, 'choose');
});

test('the refusals, the chatter rule, an explicit tag and a question behave as on main under the four buckets', () => {
  const prod = route(input(FOUR, 'Deploy it to production', { jev: jev({ general: 0.4, ui: 0.3 }, undefined, { production: 0.9 }) }));
  assert.equal(prod.kind, 'refused');
  assert.match(prod.kind === 'refused' ? prod.why.join(' ') : '', /cannot merge, deploy or change production/);
  const merge = route(input(FOUR, 'merge PR #12 now', { jev: jev({ general: 0.4 }) }));
  assert.equal(merge.kind, 'refused');
  const chatter = route(input(FOUR, 'thanks all', { jev: jev({ general: 0.5 }, { request: 0.05, question: 0.05, chatter: 0.9 }) }));
  assert.equal(chatter.kind, 'ignore');
  const tagged = route(input(FOUR, 'Rework the receiving form #ui', { jev: jev({ general: 0.4 }) }));
  assert.equal(tagged.kind === 'route' && `${tagged.source} ${tagged.work}`, 'specifier ui');
  const question = route(input(FOUR, 'What is the status of NM-3163?', { jev: jev({ general: 0.6 }, { request: 0.05, question: 0.9, chatter: 0.05 }) }));
  assert.equal(question.kind === 'route' && question.work, 'general', 'the registry names general as question work');
  const oldQuestion = route(input(OLD, 'What is the status of NM-3163?', { jev: jev({ triage: 0.6 }, { request: 0.05, question: 0.9, chatter: 0.05 }) }));
  assert.equal(oldQuestion.kind === 'route' && oldQuestion.work, 'triage', 'without one, the criteria\'s triage as on main');
});

test('performance is complex-backend: the criteria say so, and its words reach Jev as hints for the registry\'s work types only', () => {
  assert.deepEqual(Object.keys(BASE_CRITERIA.work), ['ui', 'complex-backend', 'long-horizon', 'general']);
  assert.match(BASE_CRITERIA.work['complex-backend']!.what, /performance/i);
  assert.ok(BASE_CRITERIA.work['complex-backend']!.examples.some(e => /faster|slow|p95/i.test(e)));
  for (const word of ['bug', 'chore', 'test', 'review', 'plan', 'doc', 'question']) assert.match(BASE_CRITERIA.work.general!.what, new RegExp(word, 'i'), word);
  const text = 'Make this runway page performance faster';
  const hints = criteriaHints(BASE_CRITERIA, Object.keys(FOUR.work), text);
  assert.ok(hints.some(h => h.work === 'complex-backend' && h.word === 'performance'));
  assert.ok(hints.some(h => h.work === 'complex-backend' && h.word === 'faster'));
  assert.deepEqual(criteriaHints(BASE_CRITERIA, ['ui', 'general'], text), [], 'no hint for a work type the registry lacks');
  assert.deepEqual(criteriaHints(BASE_CRITERIA, Object.keys(FOUR.work), 'Rename the vendor column'), []);
  assert.ok(buildState(text, { name: 'factory', area: '' }, hints).keyword_hints.includes('"performance" usually means complex-backend'));

  // With the routed Jev reading, the request routes to complex-backend's Neon seat.
  const o = route(input(FOUR, text, { jev: jev({ 'complex-backend': 0.82, ui: 0.1, general: 0.08 }) }));
  assert.equal(o.kind === 'route' && `${o.work} ${o.seats[0]!.seat} ${o.seats[0]!.provider}`, `complex-backend hard-backend ${ANTIGRAVITY}`);

  // Today's registry still gets a description for each of its nine work types, from the retired table.
  const nine = buildQuestions(Object.keys(OLD.work), BASE_CRITERIA).work.criteria;
  for (const key of Object.keys(OLD.work)) assert.ok(nine[key], key);
  assert.deepEqual(Object.keys(buildQuestions(Object.keys(FOUR.work), BASE_CRITERIA).work.criteria), ['ui', 'complex-backend', 'long-horizon', 'general']);
});

test('the hand labels map to the four buckets through one explicit table, and a recorded answer folds by summing its options', () => {
  assert.deepEqual(BUCKETS, HAND.buckets);
  assert.deepEqual(HAND.buckets, {
    ui: 'ui', 'ui-small': 'ui', 'ui-revamp-pair': 'ui', 'complex-backend': 'complex-backend', 'long-horizon': 'long-horizon',
    review: 'general', chore: 'general', planning: 'general', triage: 'general',
  });
  for (const [thread, label] of Object.entries(HAND.labels)) assert.ok(bucketOf(label), `${thread}: ${label}`);
  const answer = read('ae1-jev.json').rows[0].jev.work;
  const folded = foldAnswer(answer);
  assert.deepEqual(Object.keys(folded.probabilities).sort(), ['complex-backend', 'general', 'long-horizon', 'ui']);
  assert.equal(folded.choice, 'general');
  assert.ok(Math.abs(folded.probabilities.general! - 0.58) < 1e-9);
});

test('with no effort floor, every effort BB lists for a model can be saved and passes the dispatch check; a registry floor keeps main\'s rule', async () => {
  assert.deepEqual(allowedEfforts('claude-code', FOUR.effortOrder, null, CLAUDE_EFFORTS), CLAUDE_EFFORTS);
  assert.deepEqual(allowedEfforts('claude-code', LIVE.effortOrder, 'high', CLAUDE_EFFORTS), ['high', 'xhigh', 'max']);
  const catalog = await catalogFrom(fakeProviders().area);
  const at = (raw: Record<string, any>, effort: string) => applySeatChanges(raw, [{ seat: 'ui-author', provider: 'claude-code', model: 'claude-opus-5-5', effort, pool: 'claude' }], catalog);
  for (const effort of CLAUDE_EFFORTS) {
    const saved = at(FOUR_RAW, effort);
    assert.equal(saved.ok, true, `${effort}: ${saved.ok ? '' : saved.problems.join('; ')}`);
    if (saved.ok) assert.deepEqual(checkDispatch(saved.registry, 'ui-author', 'ui', 'claude-opus-5-5', effort), [], effort);
  }
  assert.equal(at(FOUR_RAW, 'ultra').ok, false, 'an effort BB does not list for the model is still refused');
  assert.equal(at(LIVE_RAW, 'low').ok, false, 'today\'s registry keeps its floor');
  assert.equal(at(LIVE_RAW, 'ultracode').ok, false, 'and main\'s ordered efforts on Claude Code');
});

const neonCatalog = async (): Promise<Catalog> => { const a = withAntigravity(); return catalogFrom(fakeProviders(a.catalog, [], a.infos).area); };
const keep = (raw: Record<string, any>, seat: string) => {
  const s = raw.seats[seat];
  return { seat, provider: s.provider, model: s.model, ...(s.effortMode ? { effortMode: s.effortMode } : { effort: s.effort }), pool: s.pool };
};

test('a seat\'s fallback list is saved from the catalog: any provider BB has on, Codex included, each checked against its model; reordered and removed by sending the list', async () => {
  const catalog = await neonCatalog();
  const save = (fallbacks: Record<string, unknown>[], seat = 'general', raw = FOUR_RAW, c = catalog) => applySeatChanges(raw, [{ ...keep(raw, seat), fallbacks } as never], c);
  const codex = { provider: 'codex', model: 'gpt-6.2-sol', effort: 'medium' };
  const neon = { provider: ANTIGRAVITY, model: NEON, effortMode: 'model-default' };
  const added = save([codex, neon]);
  assert.equal(added.ok, true, added.ok ? '' : added.problems.join('; '));
  if (added.ok) {
    assert.deepEqual(added.raw.seats.general.fallbacks, [codex, { provider: ANTIGRAVITY, model: NEON, effort: 'medium', effortMode: 'model-default' }]);
    assert.deepEqual(added.registry.seats.general!.fallbacks, [codex, { provider: ANTIGRAVITY, model: NEON, effort: null }]);
    const reordered = save([neon, codex], 'general', added.raw);
    assert.equal(reordered.ok && reordered.raw.seats.general.fallbacks[0].provider, ANTIGRAVITY);
    const removed = save([], 'general', added.raw);
    assert.equal(removed.ok && 'fallbacks' in removed.raw.seats.general, false, 'an empty list leaves no key');
  }
  // Lead's Fable fallback keeps its subagents through a save that sends them back.
  const lead = save([{ provider: 'claude-code', model: 'claude-fable-5-2', effort: 'high', subagents: { model: 'claude-opus-5-5', effort: 'high' } }], 'lead');
  assert.equal(lead.ok, true, lead.ok ? '' : lead.problems.join('; '));
  // Each entry is checked against BB's list as a seat is.
  assert.match((save([{ provider: 'codex', model: 'gpt-9', effort: 'high' }]) as { problems: string[] }).problems.join(), /seat general: fallback 1: gpt-9 is not a model BB lists for codex/);
  assert.match((save([{ provider: 'codex', model: 'gpt-6.2-sol', effort: 'max' }]) as { problems: string[] }).problems.join(), /seat general: fallback 1: gpt-6\.2-sol does not take effort max/);
  assert.match((save([{ provider: 'claude-code', model: 'claude-opus-5-5', effortMode: 'model-default' }]) as { problems: string[] }).problems.join(), /seat general: fallback 1: BB lists effort settings for claude-opus-5-5; pick one of them/);
  assert.match((save([{ provider: 'nope', model: 'x', effort: 'high' }]) as { problems: string[] }).problems.join(), /seat general: fallback 1: nope is unavailable/);
  // A seat whose own provider is off in BB can still change its fallbacks, as long as its own model stays.
  const noNeon = await catalogFrom(fakeProviders().area);
  const offline = save([{ provider: 'codex', model: 'gpt-6.2-sol', effort: 'high' }], 'hard-backend', FOUR_RAW, noNeon);
  assert.equal(offline.ok, true, offline.ok ? '' : offline.problems.join('; '));
});

const ready = (...providers: string[]): Map<string, { status: LoginStatus }> => new Map(providers.map(p => [p, { status: 'ready' }]));
const fullCatalog = async () => {
  const a = withAntigravity();
  return catalogFrom(fakeProviders(a.catalog, [], a.infos).area);
};

test('a start tries the seat, then each fallback, then the first model BB lists in a fixed provider order; available means on, listed, signed in and not at a usage limit', async () => {
  const all = await fullCatalog();
  const seat = FOUR.seats['hard-backend']!;
  const rules = { order: FOUR.effortOrder, floor: null };
  const everyone = { catalog: all, logins: ready('claude-code', 'codex', ANTIGRAVITY), overLimit: new Set<string>() };
  assert.deepEqual(LAST_RESORT_PROVIDERS, ['claude-code', 'codex', ANTIGRAVITY]);

  const onSeat = pickRun(seat, null, everyone, rules);
  assert.equal(onSeat.ok && `${onSeat.via} ${onSeat.run.provider} ${onSeat.run.model} ${onSeat.run.effort}`, `seat ${ANTIGRAVITY} ${NEON} null`);

  const noNeon = await catalogFrom(fakeProviders(fakeCatalog(), [], fakeInfos()).area);
  const off = pickRun(seat, null, { ...everyone, catalog: noNeon }, rules);
  assert.ok(off.ok);
  assert.deepEqual([off.via, off.index, off.run.provider, off.run.model, off.run.effort], ['fallback', 1, 'claude-code', 'claude-opus-5-5', 'high']);
  assert.match(off.skipped[0]!.why, /acp-antigravity is not on in BB/);

  const unlisted = { ...withAntigravity() };
  unlisted.catalog[ANTIGRAVITY] = [{ ...antigravityModels()[0]!, id: 'gemini-3', model: 'gemini-3' }];
  const notListed = pickRun(seat, null, { ...everyone, catalog: await catalogFrom(fakeProviders(unlisted.catalog, [], { ...fakeInfos(), [ANTIGRAVITY]: antigravityInfo() }).area) }, rules);
  assert.ok(notListed.ok && notListed.via === 'fallback');
  assert.match(notListed.skipped[0]!.why, /BB does not list gemini-4-neon-high for acp-antigravity/);

  const signedOut = pickRun(seat, null, { ...everyone, logins: new Map([...ready('claude-code', 'codex'), [ANTIGRAVITY, { status: 'unauthenticated' as const }]]) }, rules);
  assert.ok(signedOut.ok && signedOut.via === 'fallback');
  assert.match(signedOut.skipped[0]!.why, /acp-antigravity is not signed in on your machine/);

  const limited = pickRun(seat, null, { ...everyone, overLimit: new Set([ANTIGRAVITY]) }, rules);
  assert.ok(limited.ok && limited.via === 'fallback');
  assert.match(limited.skipped[0]!.why, /acp-antigravity is at its usage limit/);

  // Only Codex signed in: the seat and its fallback are skipped, and the last resort is Codex's first model.
  const codexOnly = pickRun(seat, null, { ...everyone, logins: ready('codex') }, rules);
  assert.ok(codexOnly.ok);
  assert.deepEqual([codexOnly.via, codexOnly.run.provider, codexOnly.run.model, codexOnly.run.effort], ['last-resort', 'codex', 'gpt-6.2-astra', 'high']);
  // The route's own effort when the model takes it.
  const low = pickRun(FOUR.seats.general!, 'low', { ...everyone, logins: ready('codex') }, rules);
  assert.equal(low.ok && low.run.effort, 'low');

  const none = pickRun(seat, null, { ...everyone, logins: new Map() }, rules);
  assert.equal(none.ok, false);
  assert.ok(none.skipped.length >= 3);
});
