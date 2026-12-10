/**
 * Seats work with any provider BB adds (NM-3681, FV-32), shown with a Google Neon provider the fakes
 * install only here. Such a provider has no service tiers and its own effort names. A start sends a
 * tier only when the seat has one. A new pool is made only when the owner picks it on the Seats
 * page. Efforts are the ones BB reports for the model, and the floor applies only to names the
 * registry orders. A sign-in problem names the provider as BB does. Claude Code and Codex seats stay
 * exactly as on main: `seats-provider-parity.test.ts`.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createFakePluginHost } from '@get-bb/plugin-sdk/testing';
import { installDom, type FakeElement } from './fakes/dom.ts';
import Database from 'better-sqlite3';
import { migrateLocal } from '../src/db.ts';
import { classify, historyChannel, type IntakeContext } from '../src/intake/classify.ts';
import { BASE_CRITERIA } from '../src/intake/jev.ts';
import { createLedger } from '../src/intake/ledger.ts';
import { checkDispatch, loadRegistry, parseRegistry, readRegistryFile } from '../src/intake/registry.ts';
import { allowedEfforts } from '../src/intake/seat-rules.ts';
import { spawnArgs } from '../src/intake/brief.ts';
import { applySeatChanges, catalogFrom, readToken, seatsView, writeSeats, type SeatChange } from '../src/intake/seats.ts';
import { loginProblem, providerLoginSource } from '../src/bot/logins.ts';
import { fakeProviders, GOOGLE, googleInfo, googleModels, withGoogle } from './fakes/models.ts';
import { hostSetup, registryPath, until, type Host } from './fakes/host.ts';
import { seal } from './fakes/seal.ts';


const document = installDom();
const { act, createElement, useState } = await import('react');
const { createRoot } = await import('react-dom/client');
const { ApiContext } = await import('../src/ui/api.ts');
const { SeatsPage } = await import('../src/ui/SeatsPage.tsx');
const { SEATS_START, effortOptions, seatChange } = await import('../src/ui/seats.ts');

const setup = hostSetup(createFakePluginHost as never);
const ORDER = ['low', 'medium', 'high', 'xhigh', 'max'];
const fixture = () => JSON.parse(readFileSync(registryPath, 'utf8')) as Record<string, any>;
const registryAt = (registry: Record<string, any>) => {
  const path = join(realpathSync(mkdtempSync(join(tmpdir(), 'discord-any-provider-'))), 'registry.json');
  writeFileSync(path, JSON.stringify(registry, null, 2));
  return path;
};
const googleCatalog = () => { const g = withGoogle(); return catalogFrom(fakeProviders(g.catalog, [], g.infos).area); };
/** The test registry with chores-reviews on Google Neon, in a pool of its own. */
const onGoogle = (seat: Record<string, unknown> = {}) => {
  const r = fixture();
  r.pools['google-neon'] = 'Google Neon usage';
  r.seats['chores-reviews'] = { provider: GOOGLE, model: 'gemini-neon-2', effort: 'ultra', pool: 'google-neon', subagents: false, ...seat };
  return r;
};
const problemsOf = (r: { ok: boolean; problems?: string[] }) => (r.ok ? '' : (r.problems ?? []).join('; '));

/** Starts one run and gives what BB was sent. */
async function startOne(t: Host, content: string) {
  const before = t.world.spawns.length;
  const m = t.send({ content });
  await until(() => t.repliesIn(m).length === 1);
  assert.equal(t.world.spawns.length, before + 1, t.repliesIn(m)[0]);
  return t.world.spawns.at(-1) as Record<string, any>;
}
const installGoogle = (t: Host, status = 'ready') => {
  t.world.bb.providers.catalog[GOOGLE] = googleModels();
  t.world.bb.providers.infos[GOOGLE] = googleInfo();
  t.world.bb.providerStates.push([GOOGLE, 'Google Neon', 'neon auth login']);
  t.world.bb.logins.host_peter = { [GOOGLE]: status };
};

const TIERS = [{ id: 'default', label: 'Default' }, { id: 'priority', label: 'Priority' }];
/** Google Neon reporting service tiers `default` and `priority`; `fast` is one it does not report. */
const tieredCatalog = () => {
  const g = withGoogle();
  g.infos[GOOGLE] = { ...googleInfo(), serviceTiers: TIERS };
  return catalogFrom(fakeProviders(g.catalog, [], g.infos).area);
};
/** The tiers a seat on Google Neon may have stored: none, and three names, `fast` and `priority` among them. */
const STORED_TIERS = [undefined, 'default', 'fast', 'priority'] as const;

test('a start on a provider BB added sends the seat\'s stored tier exactly as stored, or none; the dry run never asks BB for its providers, and the start asks only whether the provider is on and lists the model (read 2, findings 2 and 3; FV-42)', async () => {
  for (const stored of STORED_TIERS) {
    const t = await setup({ discordStarts: true, registryPath: registryAt(onGoogle(stored ? { serviceTier: stored } : {})) }, {}, { live: true });
    try {
      installGoogle(t);
      const label = stored ?? 'no tier';
      const s = await startOne(t, 'Fix the dated marketing test #chore');
      // From here BB's provider list never answers: a dry run that waited on it would never finish.
      t.world.bb.providers.beforeList = () => new Promise<void>(() => {});
      const calls = t.world.bb.providers.listCalls;
      assert.deepEqual([s.providerId, s.model, s.reasoningLevel], [GOOGLE, 'gemini-neon-2', 'ultra'], 'an effort the registry does not order starts as the seat names it');
      assert.equal(s.serviceTier, stored, label);
      assert.equal('serviceTier' in s, stored !== undefined, `${label}: no tier field at all without one`);
      assert.equal(s.executionInputSources.serviceTier, stored && 'explicit', label);
      assert.equal('serviceTier' in s.executionInputSources, stored !== undefined, label);

      const [command] = (await t.rpc<{ commands: string[] }>('channels.try', { id: 'factory', text: 'Fix the dated marketing test #chore', user: '' })).commands;
      assert.ok(command, label);
      assert.equal(/--service-tier (\S+)/.exec(command)?.[1], stored, `the dry command, ${label}: ${command}`);
      assert.equal(t.world.bb.providers.listCalls, calls, `${label}: the dry run reads no provider list`);
    } finally { await t.stop(); }
  }
});

test('the dry run\'s command names a seat\'s stored tier as stored on a provider BB added, and the standard one on Claude Code and Codex as on main (read 2, finding 2)', () => {
  const options = { projectId: 'proj_npi', permissionMode: 'accept-edits', title: 't', machine: null };
  const seat = { seat: 'chores-reviews', provider: GOOGLE, model: 'gemini-neon-2', effort: 'ultra', shape: 'one-thread' as const };
  const tier = (s: Parameters<typeof spawnArgs>[0]) => {
    const args = spawnArgs(s, options);
    return args.includes('--service-tier') ? args[args.indexOf('--service-tier') + 1] : null;
  };
  for (const stored of STORED_TIERS) assert.equal(tier({ ...seat, ...(stored ? { serviceTier: stored } : {}) }), stored ?? null, String(stored));
  assert.equal(tier({ ...seat, provider: 'claude-code' }), 'default', 'Claude Code as on main');
  assert.equal(tier({ ...seat, provider: 'codex', serviceTier: 'fast' }), 'default', 'Codex as on main');
});

test('history import and classification ask BB for nothing about providers: a seat\'s stored tier is read from the registry (read 2, finding 4)', async () => {
  const registry = parseRegistry(onGoogle({ serviceTier: 'fast' }));
  const db = new Database(':memory:');
  migrateLocal(db);
  let asked = 0;
  const ctx = {
    registry, criteria: BASE_CRITERIA, ledger: createLedger(db, seal), jev: null, threshold: 0.7, projects: [{ id: 'proj_history', name: 'history' }],
    owner: null, personOf: () => null, seal, images: () => [],
    // What read 1 asked BB on this path; nothing may call it now.
    tiers: async () => { asked++; return ['default', 'fast']; },
  } as IntakeContext;
  // History import classifies through here; the dry run's command is shown asking BB nothing above.
  const c = await classify(ctx, { text: 'Fix the dated marketing test #chore', channel: historyChannel(registry), author: null, source: 'seed', id: 'seed:1', record: true });
  assert.equal(c.plans.length, 1);
  assert.match(c.plans[0]!.command.join(' '), /--service-tier fast/);
  assert.equal(asked, 0);
});

test('an effort BB reports for a model on a provider BB added, once the Seats save takes it, is one its start sends: one rule for both (read 2, finding 1)', async () => {
  const g = withGoogle();
  const acp = { ...googleModels()[0]!, id: 'neon-acp', model: 'neon-acp', displayName: 'Neon ACP', supportedReasoningEfforts: [{ reasoningEffort: 'deep', description: 'deep effort' }] };
  (g.catalog[GOOGLE] as unknown[]).push(acp);
  const catalog = await catalogFrom(fakeProviders(g.catalog, [], g.infos).area);
  const path = registryAt(fixture());
  const saved = writeSeats(path, { token: readToken(path), changes: [{ seat: 'chores-reviews', provider: GOOGLE, model: 'neon-acp', effort: 'deep', pool: 'google-neon', newPool: true }] }, catalog);
  assert.ok(saved.ok, problemsOf(saved as never));
  const t = await setup({ discordStarts: true, registryPath: path }, {}, { live: true });
  try {
    installGoogle(t);
    // BB lists the model the seat was saved on, as it did for the save: a start checks it is still listed (FV-42).
    (t.world.bb.providers.catalog[GOOGLE] as unknown[]).push(acp);
    const s = await startOne(t, 'Fix the dated marketing test #chore');
    assert.deepEqual([s.providerId, s.model, s.reasoningLevel], [GOOGLE, 'neon-acp', 'deep']);
  } finally { await t.stop(); }
});

test('the Seats save takes a service tier for a provider BB added only when BB reports it for that provider, and writes exactly the one picked (read 2, finding 2)', async () => {
  const catalog = await tieredCatalog();
  const move = (over: Partial<SeatChange> = {}): SeatChange => ({ seat: 'light', provider: GOOGLE, model: 'gemini-neon-2', effort: 'ultra', pool: 'claude', ...over });
  for (const tier of ['default', 'priority']) {
    const r = applySeatChanges(fixture(), [move({ serviceTier: tier })], catalog);
    assert.ok(r.ok, problemsOf(r));
    assert.equal(r.raw.seats.light.serviceTier, tier);
  }
  const none = applySeatChanges(fixture(), [move()], catalog);
  assert.ok(none.ok, problemsOf(none));
  assert.equal('serviceTier' in none.raw.seats.light, false, 'no tier picked: none stored');
  assert.equal(problemsOf(applySeatChanges(fixture(), [move({ serviceTier: 'fast' })], catalog)), 'seat light: BB reports no service tier fast for google-neon (it reports default, priority)');
  assert.equal(problemsOf(applySeatChanges(fixture(), [move({ serviceTier: 'default' })], await googleCatalog())), 'seat light: BB reports no service tier default for google-neon (it reports none)');
  // A seat whose stored tier BB stopped reporting is fixed on the page: keeping it is refused, picking one BB reports saves.
  const stale = onGoogle({ serviceTier: 'fast' });
  const keep = { seat: 'chores-reviews', provider: GOOGLE, model: 'gemini-neon-2', effort: 'none', pool: 'google-neon' };
  assert.match(problemsOf(applySeatChanges(stale, [{ ...keep, serviceTier: 'fast' }], catalog)), /seat chores-reviews: BB reports no service tier fast for google-neon/);
  const fixed = applySeatChanges(stale, [{ ...keep, serviceTier: 'priority' }], catalog);
  assert.ok(fixed.ok, problemsOf(fixed));
  assert.equal(fixed.registry.seats['chores-reviews']!.serviceTier, 'priority');
  // Claude Code and Codex keep main's tier: the save names none for them.
  for (const provider of ['claude-code', 'codex']) {
    const model = provider === 'codex' ? 'gpt-6.2-sol' : 'claude-sonnet-5-5';
    assert.equal(problemsOf(applySeatChanges(fixture(), [{ seat: 'light', provider, model, effort: 'high', pool: provider === 'codex' ? 'codex' : 'claude', serviceTier: 'default' }], catalog)),
      `seat light: ${provider} runs on its standard tier; a save names no tier for it`);
  }
});

test('a start that BB does not confirm on a provider BB added names the seat, so the owner can check it on the Seats page (read 2, scope cut)', async () => {
  const t = await setup({ discordStarts: true, registryPath: registryAt(onGoogle({ serviceTier: 'fast' })) }, {}, { live: true });
  try {
    installGoogle(t);
    t.world.bb.spawn = 'error';
    const m = t.send({ content: 'Fix the dated marketing test #chore' });
    await until(() => t.repliesIn(m).length === 1);
    const reply = t.repliesIn(m)[0]!;
    assert.match(reply, /^\*\*Not confirmed\.\*\* /);
    assert.match(reply, /If BB refused it, the chores-reviews seat may name a service tier or effort BB no longer takes for `google-neon`: change the seat on the Seats page\./);
  } finally { await t.stop(); }
});

test('one effort rule for a provider BB added: the names BB reports, the floor ranking only names the registry orders (read 1, finding 2)', () => {
  assert.deepEqual(allowedEfforts(GOOGLE, ORDER, 'high', ['none', 'ultra']), ['none', 'ultra']);
  assert.deepEqual(allowedEfforts(GOOGLE, ORDER, 'high', ['medium', 'ultra']), ['ultra'], 'a ranked name below the floor never drops an unranked one');
  assert.deepEqual(allowedEfforts(GOOGLE, ORDER, 'high', ['low', 'none', 'high', 'max', 'ultra']), ['none', 'high', 'max', 'ultra'], 'in BB\'s order');
  assert.deepEqual(allowedEfforts(GOOGLE, ORDER, null, ['low', 'ultra']), ['low', 'ultra']);
  assert.deepEqual(allowedEfforts(GOOGLE, ORDER, 'high', ['low', 'medium']), []);
  // Claude Code and Codex keep main's rule: only names the registry orders.
  assert.deepEqual(allowedEfforts('codex', ORDER, 'high', ['none', 'ultra']), []);
  assert.deepEqual(allowedEfforts('claude-code', ORDER, 'high', ['low', 'medium', 'high', 'xhigh', 'ultracode', 'max']), ['high', 'xhigh', 'max']);
  assert.deepEqual(allowedEfforts('codex', ORDER, 'high', ['medium', 'ultra', 'xhigh']), ['xhigh']);

  const reg = parseRegistry(onGoogle());
  assert.equal(reg.seats['chores-reviews']!.effort, 'ultra', 'the reader takes an effort the registry does not order on a provider BB added');
  assert.deepEqual(checkDispatch(reg, 'chores-reviews', 'chore', 'gemini-neon-2', 'ultra'), [], 'and the floor does not refuse it');
  assert.deepEqual(checkDispatch(reg, 'chores-reviews', 'chore', 'gemini-neon-2', 'medium'), ['seat chores-reviews runs at effort ultra for chore work; effort medium is not one the Seats page saved for gemini-neon-2'],
    'any other effort is refused, ranked or not, naming the effort the seat runs at (read 3, finding 1)');
  assert.throws(() => parseRegistry(onGoogle({ effort: 'medium' })), /seat chores-reviews: effort medium is below high/);
  const byWork = onGoogle();
  byWork.effortByWork = { ...byWork.effortByWork, chore: 'none' };
  assert.equal(parseRegistry(byWork).effortByWork!.chore, 'none', 'a per-work effort for a work only a provider BB added serves follows the same rule');
});

test('a model reporting a ranked name below the floor and an unranked one is offered and saved with the unranked one (read 1, finding 2)', async () => {
  const catalog = await googleCatalog();
  const path = registryAt(fixture());
  const view = seatsView(path, { ...readRegistryFile(path), real: path }, catalog);
  const light = view.seats.find(s => s.name === 'light')!;
  assert.deepEqual(effortOptions(view, light, GOOGLE, 'gemini-neon-2-mix'), ['ultra']);
  const change = { seat: 'light', provider: GOOGLE, model: 'gemini-neon-2-mix', effort: 'ultra', pool: 'claude' };
  assert.ok(seatChange(view, light, { provider: GOOGLE, model: 'gemini-neon-2-mix', effort: 'ultra', pool: 'claude', serviceTier: null }), 'the page sends it');
  const saved = writeSeats(path, { token: readToken(path), changes: [change] }, catalog);
  assert.ok(saved.ok, problemsOf(saved as never));
  assert.equal(loadRegistry(path).seats.light!.effort, 'ultra');
  assert.match(problemsOf(applySeatChanges(fixture(), [{ ...change, effort: 'medium' }], catalog)), /seat light: effort medium is below its floor high/);
});

test('a seat save keeps every route to the seat valid: a per-work effort or subagent its new model cannot take refuses it, naming them (read 1, finding 3)', async () => {
  const catalog = await googleCatalog();
  const move = (seat: string, model: string, effort: string): SeatChange => ({ seat, provider: GOOGLE, model, effort, pool: 'claude' });
  // The fixture routes ui-small to ui-author at effort high.
  const one = applySeatChanges(fixture(), [move('ui-author', 'gemini-neon-2', 'ultra')], catalog);
  assert.equal(problemsOf(one), 'seat ui-author: gemini-neon-2 does not take effort high, which effortByWork sets for ui-small. Change effortByWork in the registry first; the page never rewrites it');
  const two = fixture();
  two.effortByWork.ui = 'max';
  assert.match(problemsOf(applySeatChanges(two, [move('ui-author', 'gemini-neon-2-mix', 'ultra')], catalog)), /does not take effort max, which effortByWork sets for ui; .* does not take effort high, which effortByWork sets for ui-small/);
  assert.ok(applySeatChanges(fixture(), [move('ui-author', 'gemini-neon-2-lite', 'high')], catalog).ok, 'a model that takes the per-work effort saves');
  const unset = fixture();
  delete unset.effortByWork;
  assert.ok(applySeatChanges(unset, [move('ui-author', 'gemini-neon-2', 'ultra')], catalog).ok);
  // A seat that runs subagents keeps them only on a provider whose models BB lists for them.
  assert.equal(problemsOf(applySeatChanges(fixture(), [move('lead', 'gemini-neon-2', 'ultra')], catalog)),
    'seat lead: it runs subagents on claude-opus-5-5 at effort high, which BB does not list for google-neon. Change its subagents in the registry first; the page never rewrites them');
  // Nothing is written when refused.
  const path = registryAt(fixture());
  const before = readFileSync(path, 'utf8');
  assert.equal(writeSeats(path, { token: readToken(path), changes: [move('ui-author', 'gemini-neon-2', 'ultra')] }, catalog).ok, false);
  assert.equal(readFileSync(path, 'utf8'), before);
});

test('the Seats page and its save take the efforts BB reports for a new provider\'s model', async () => {
  const catalog = await googleCatalog();
  const path = registryAt(fixture());
  const view = seatsView(path, { ...readRegistryFile(path), real: path }, catalog);
  const light = view.seats.find(s => s.name === 'light')!;
  assert.deepEqual(effortOptions(view, light, GOOGLE, 'gemini-neon-2'), ['none', 'ultra']);
  assert.deepEqual(effortOptions(view, light, GOOGLE, 'gemini-neon-2-lite'), ['high']);
  assert.deepEqual(view.providers.find(p => p.id === GOOGLE)?.label, 'Google Neon', 'the provider is named as BB names it');

  const move = (over: Partial<SeatChange>): SeatChange => ({ seat: 'light', provider: GOOGLE, model: 'gemini-neon-2', effort: 'none', pool: 'claude', ...over });
  const none = applySeatChanges(fixture(), [move({})], catalog);
  assert.ok(none.ok, problemsOf(none));
  assert.deepEqual(none.raw.seats.light, { provider: GOOGLE, model: 'gemini-neon-2', effort: 'none', pool: 'claude', subagents: false }, 'no tier for a provider without tiers');
  assert.match(problemsOf(applySeatChanges(fixture(), [move({ effort: 'max' })], catalog)), /gemini-neon-2 does not take effort max/);
  assert.match(problemsOf(applySeatChanges(fixture(), [move({ effort: 'ultracode' })], catalog)), /gemini-neon-2 does not take effort ultracode/);
  assert.match(problemsOf(applySeatChanges(fixture(), [move({ model: 'gemini-neon-2-lite', effort: 'medium' })], catalog)), /effort medium is below its floor high/);
});

test('a new pool is made only when the owner asks for it, for a provider no seat uses yet, under a name no table refuses', async () => {
  const catalog = await googleCatalog();
  const move = (over: Partial<SeatChange> & Record<string, unknown> = {}): SeatChange => ({ seat: 'light', provider: GOOGLE, model: 'gemini-neon-2', effort: 'ultra', pool: 'google-neon', ...over });
  assert.match(problemsOf(applySeatChanges(fixture(), [move()], catalog)), /pool google-neon is not in the registry/, 'never made without the owner asking');

  const made = applySeatChanges(fixture(), [move({ newPool: true })], catalog);
  assert.ok(made.ok, problemsOf(made));
  assert.deepEqual(Object.keys(made.raw.pools), ['claude', 'codex', 'google-neon']);
  assert.equal(made.raw.seats.light.pool, 'google-neon');
  assert.equal(made.registry.seats.light!.pool, 'google-neon', 'the starts path reader takes it');

  for (const name of ['__proto__', 'constructor', 'prototype']) {
    const r = applySeatChanges(fixture(), [move({ pool: name, newPool: true })], catalog);
    assert.match(problemsOf(r), new RegExp(`pool name ${name} is reserved`), name);
  }
  assert.match(problemsOf(applySeatChanges(fixture(), [move({ pool: 'Google Neon!', newPool: true })], catalog)), /pool name .* lower-case letters, digits and dashes/);
  assert.match(problemsOf(applySeatChanges(fixture(), [move({ pool: 'codex', newPool: true })], catalog)), /pool codex is already in the registry/);
  const used = onGoogle();
  assert.match(problemsOf(applySeatChanges(used, [move({ pool: 'neon-2', newPool: true })], catalog)), /google-neon already has a seat in pool google-neon; pick a registry pool/);
  assert.match(problemsOf(applySeatChanges(used, [{ seat: 'chores-reviews', provider: GOOGLE, model: 'gemini-neon-2', effort: 'none', pool: 'neon-2', newPool: true } as SeatChange], catalog)),
    /a new pool is only for a seat moving to another provider/);
  assert.match(problemsOf(applySeatChanges(fixture(), [move({ newPool: true }), move({ seat: 'ui-author', newPool: true })], catalog)), /pool google-neon is already in the registry/,
    'one batch cannot make a pool twice');
  const noCodex = fixture();
  for (const name of ['hard-backend', 'chores-reviews']) Object.assign(noCodex.seats[name], { provider: 'claude-code', model: 'claude-sonnet-5-5', pool: 'claude' });
  assert.match(problemsOf(applySeatChanges(noCodex, [{ seat: 'light', provider: 'codex', model: 'gpt-6.2-sol', effort: 'high', pool: 'openai', newPool: true }], catalog)),
    /codex takes one of the registry's pools, never a new one/, 'Claude Code and Codex keep main\'s pools, even with no seat on them');
});

test('a save with a new pool writes through the same checked write: a hard-linked backup, and refused on a changed file', async () => {
  const catalog = await googleCatalog();
  const path = registryAt(fixture());
  const token = readToken(path);
  const change = { seat: 'light', provider: GOOGLE, model: 'gemini-neon-2', effort: 'ultra', pool: 'google-neon', newPool: true } as SeatChange;
  const raced = writeSeats(path, { token, changes: [change] }, catalog, new Date(), () => writeFileSync(path, JSON.stringify(fixture())));
  assert.equal(raced.ok, false, 'an edit landing before the last check refuses the save');
  assert.equal(raced.ok ? null : raced.stale, true);
  const fresh = registryAt(fixture());
  const saved = writeSeats(fresh, { token: readToken(fresh), changes: [change] }, catalog);
  assert.ok(saved.ok, problemsOf(saved as never));
  assert.equal(loadRegistry(fresh).pools['google-neon'], 'google-neon usage, added on the Seats page');
  assert.deepEqual(JSON.parse(readFileSync(saved.ok ? saved.backup : '', 'utf8')), fixture(), 'the old file is kept beside it');
});

test('the Seats RPC takes a new pool only as the owner\'s explicit choice', async () => {
  const path = registryAt(fixture());
  const t = await setup({ registryPath: path });
  try {
    installGoogle(t);
    type View = { token: { path: string; hash: string }; providers: { id: string; label: string }[] };
    const view = await t.rpc<View>('seats.get');
    assert.equal(view.providers.find(p => p.id === GOOGLE)?.label, 'Google Neon');
    const change = { seat: 'light', provider: GOOGLE, model: 'gemini-neon-2', effort: 'none', pool: 'google-neon' };
    const implicit = await t.rpc<{ ok: boolean; problems: string[] }>('seats.save', { token: view.token, changes: [change] });
    assert.equal(implicit.ok, false);
    await assert.rejects(t.rpc('seats.save', { token: view.token, changes: [{ ...change, newPool: false }] }), 'only true asks for a pool');
    const saved = await t.rpc<{ ok: boolean; problems?: string[] }>('seats.save', { token: view.token, changes: [{ ...change, newPool: true }] });
    assert.ok(saved.ok, saved.problems?.join('; '));
    assert.deepEqual([loadRegistry(path).seats.light!.pool, Object.keys(loadRegistry(path).pools)], ['google-neon', ['claude', 'codex', 'google-neon']]);
  } finally { await t.stop(); }
});

/** Mounts the Seats page on a registry file with Google Neon installed; `saves` is every request it sent. */
async function mount(path: string, catalog?: Awaited<ReturnType<typeof googleCatalog>>) {
  catalog ??= await googleCatalog();
  const read = () => seatsView(path, { ...readRegistryFile(path), real: path }, catalog);
  const saves: { changes: SeatChange[] }[] = [];
  const api = {
    call: async (method: string, input: { token: { path: string; hash: string }; changes: SeatChange[] }) => {
      assert.equal(method, 'seats.save');
      saves.push(input);
      const r = writeSeats(path, input, catalog);
      return r.ok ? { ok: true, token: r.token, view: read(), refreshProblem: null } : { ok: false, stale: r.stale, problems: r.problems };
    },
  };
  const container = document.body.appendChild(document.createElement('div'));
  const root = createRoot(container as never);
  let view = read();
  function Owner() {
    const state = useState(SEATS_START);
    return createElement(SeatsPage, { view, state, onSaved: () => { view = read(); render(); }, onReload: async () => { view = read(); render(); } } as never);
  }
  const render = () => root.render(createElement(ApiContext.Provider, { value: api as never }, createElement(Owner)));
  await act(async () => render());
  const byLabel = (label: string) => {
    const el = container.findAll(e => e.getAttribute('aria-label') === label)[0];
    assert.ok(el, `no control labelled ${label}`);
    return el;
  };
  const click = (el: FakeElement) => act(async () => el.click());
  const listOf = (label: string) => container.findAll(e => e.getAttribute('role') === 'listbox' && e.getAttribute('aria-label') === label)[0];
  const options = async (label: string) => {
    await click(byLabel(label));
    const out = listOf(label)!.findAll(e => e.getAttribute('role') === 'option').map(o => o.findAll(s => s.localName === 'span')[1]!.textContent);
    await click(byLabel(label));
    return out;
  };
  const pick = async (label: string, option: string) => {
    await click(byLabel(label));
    const choice = listOf(label)!.findAll(e => e.getAttribute('role') === 'option').find(o => o.findAll(s => s.localName === 'span')[1]?.textContent === option);
    assert.ok(choice, `${label} has no option ${option}`);
    await click(choice);
  };
  const has = (label: string) => container.findAll(e => e.getAttribute('aria-label') === label).length > 0;
  /** Types into a text box as React sees it: its change handler with the new value. */
  const type = (label: string, value: string) => act(async () => {
    const el = byLabel(label) as unknown as Record<string, unknown>;
    const props = Object.entries(el).find(([k]) => k.startsWith('__reactProps'))?.[1] as { onChange(e: unknown): void } | undefined;
    assert.ok(props, `${label} is no text box`);
    el.value = value;
    props.onChange({ target: el, currentTarget: el });
  });
  return { saves, view: () => view, byLabel, has, type, click, options, pick, shown: (label: string) => byLabel(label).textContent, text: () => container.textContent, unmount: () => act(async () => root.unmount()) };
}

test('on the Seats page, moving a seat to a provider no seat uses offers a new pool named for it, and Save writes it', async () => {
  const path = registryAt(fixture());
  const page = await mount(path);
  try {
    await page.pick('light model', 'Gemini Neon 2');
    assert.deepEqual(await page.options('light effort'), ['none', 'ultra']);
    assert.match(page.text(), /BB's names for this model; ranked ones not below high/, 'no floor is claimed for names the registry does not order');
    assert.equal(page.shown('light pool'), 'Choose…', 'no pool is preset, and none made, without the owner');
    assert.equal(page.byLabel('Save light').hasAttribute('disabled'), true);
    assert.deepEqual(await page.options('light pool'), ['claude', 'codex', 'New pool: google-neon']);
    await page.pick('light pool', 'New pool: google-neon');
    await page.pick('light effort', 'none');
    assert.equal(page.byLabel('Save light').hasAttribute('disabled'), false);
    await page.click(page.byLabel('Save light'));
    assert.deepEqual(page.saves.map(s => s.changes), [[{ seat: 'light', provider: GOOGLE, model: 'gemini-neon-2', effort: 'none', pool: 'google-neon', newPool: true }]]);
    const reg = loadRegistry(path);
    assert.deepEqual([reg.seats.light!.provider, reg.seats.light!.effort, reg.seats.light!.pool, reg.seats.light!.serviceTier], [GOOGLE, 'none', 'google-neon', undefined]);

    // Google Neon now has a seat: a second seat moving there is preset to its pool, and offered no new one.
    await page.pick('ui-author model', 'Gemini Neon 2 Lite');
    assert.equal(page.shown('ui-author pool'), 'google-neon');
    assert.deepEqual(await page.options('ui-author pool'), ['claude', 'codex', 'google-neon']);
    const seat = page.view().seats.find(s => s.name === 'ui-author')!;
    assert.equal(seatChange(page.view(), seat, { provider: GOOGLE, model: 'gemini-neon-2-lite', effort: 'high', pool: 'neon-2', serviceTier: null }), null, 'a name the page did not offer is no change');
  } finally { await page.unmount(); }
});

test('on the Seats page, a seat on a provider BB added picks its tier from the ones BB reports, and one whose stored tier BB stopped reporting is picked again (read 2, finding 2)', async () => {
  const path = registryAt(onGoogle({ serviceTier: 'fast' }));
  const page = await mount(path, await tieredCatalog());
  try {
    assert.equal(page.has('light tier'), false, 'Claude Code and Codex seats show no tier, as on main');
    assert.equal(page.has('hard-backend tier'), false);
    assert.deepEqual(await page.options('chores-reviews tier'), ['No tier', 'default', 'priority']);
    assert.equal(page.shown('chores-reviews tier'), 'Choose…', 'a stored tier BB does not report is not shown as picked');
    assert.match(page.text(), /BB no longer reports service tier fast for Google Neon\. Pick one it reports/);
    await page.pick('chores-reviews effort', 'none');
    assert.equal(page.byLabel('Save chores-reviews').hasAttribute('disabled'), true, 'not saved with a tier BB does not report');
    await page.pick('chores-reviews tier', 'priority');
    assert.equal(page.byLabel('Save chores-reviews').hasAttribute('disabled'), false);
    await page.click(page.byLabel('Save chores-reviews'));
    assert.deepEqual(page.saves.map(s => s.changes), [[{ seat: 'chores-reviews', provider: GOOGLE, model: 'gemini-neon-2', effort: 'none', pool: 'google-neon', serviceTier: 'priority' }]]);
    assert.equal(loadRegistry(path).seats['chores-reviews']!.serviceTier, 'priority');
    assert.equal(page.shown('chores-reviews tier'), 'priority');

    // Moving another seat to it starts with no tier until the owner picks one.
    await page.pick('light model', 'Gemini Neon 2');
    assert.equal(page.shown('light tier'), 'No tier');
    await page.pick('light effort', 'ultra');
    await page.pick('light tier', 'No tier');
    await page.click(page.byLabel('Save light'));
    assert.deepEqual(page.saves.at(-1)!.changes, [{ seat: 'light', provider: GOOGLE, model: 'gemini-neon-2', effort: 'ultra', pool: 'google-neon' }]);
    assert.equal(loadRegistry(path).seats.light!.serviceTier, undefined);
  } finally { await page.unmount(); }
});

test('the Seats RPC takes a tier for a provider BB added and refuses one BB does not report', async () => {
  const t = await setup({ registryPath: registryAt(onGoogle()) });
  try {
    installGoogle(t);
    t.world.bb.providers.infos[GOOGLE] = { ...googleInfo(), serviceTiers: TIERS };
    const view = await t.rpc<{ token: { path: string; hash: string }; providers: { id: string; tiers: string[] }[]; seats: { name: string; serviceTier: string | null }[] }>('seats.get');
    assert.deepEqual(view.providers.find(p => p.id === GOOGLE)?.tiers, ['default', 'priority']);
    assert.equal(view.seats.find(s => s.name === 'chores-reviews')?.serviceTier, null);
    const change = { seat: 'chores-reviews', provider: GOOGLE, model: 'gemini-neon-2', effort: 'ultra', pool: 'google-neon' };
    const refused = await t.rpc<{ ok: boolean; problems: string[] }>('seats.save', { token: view.token, changes: [{ ...change, serviceTier: 'fast' }] });
    assert.deepEqual([refused.ok, refused.problems], [false, ['seat chores-reviews: BB reports no service tier fast for google-neon (it reports default, priority)']]);
    const saved = await t.rpc<{ ok: boolean; problems?: string[] }>('seats.save', { token: view.token, changes: [{ ...change, serviceTier: 'priority' }] });
    assert.ok(saved.ok, saved.problems?.join('; '));
  } finally { await t.stop(); }
});

/** A model BB lists with no effort control: an empty effort list and only a default (the ACP bridge's shape). */
const flatModel = () => ({ ...googleModels()[0]!, id: 'neon-flat', model: 'neon-flat', displayName: 'Neon Flat', supportedReasoningEfforts: [], defaultReasoningEffort: 'medium' });
/** A model whose real effort settings include names a marker could have used: `model-default` and `null`. */
const namedModel = () => ({ ...googleModels()[0]!, id: 'neon-named', model: 'neon-named', displayName: 'Neon Named',
  supportedReasoningEfforts: ['model-default', 'high', 'null'].map(reasoningEffort => ({ reasoningEffort, description: reasoningEffort })) });
const flatCatalog = () => {
  const g = withGoogle();
  (g.catalog[GOOGLE] as unknown[]).push(flatModel(), namedModel());
  return { g, catalog: catalogFrom(fakeProviders(g.catalog, [], g.infos).area) };
};

test('a start on a provider BB added sends only the effort its seat was saved with: a typed effort: is refused, naming the seat and its effort (read 3, finding 1)', async () => {
  const t = await setup({ discordStarts: true, registryPath: registryAt(onGoogle()) }, {}, { live: true });
  try {
    installGoogle(t);
    for (const typed of ['high', 'max', 'low']) {
      const m = t.send({ content: `Fix the dated marketing test effort:${typed} #chore` });
      await until(() => t.repliesIn(m).length === 1);
      assert.equal(t.world.spawns.length, 0, typed);
      assert.match(t.repliesIn(m)[0]!, new RegExp(`^\\*\\*No route\\.\\*\\*[^]*seat chores-reviews runs at effort ultra for chore work; effort ${typed} is not one the Seats page saved for gemini-neon-2`), typed);
    }
    const dry = await t.rpc<{ kind: string; commands: string[]; why: string[] }>('channels.try', { id: 'factory', text: 'Fix the dated marketing test effort:high #chore', user: '' });
    assert.deepEqual([dry.kind, dry.commands], ['refused', []]);
    assert.match(dry.why.join('; '), /seat chores-reviews runs at effort ultra for chore work/);
    // Untyped, it starts at the effort it was saved with.
    const s = await startOne(t, 'Fix the dated marketing test #chore');
    assert.deepEqual([s.model, s.reasoningLevel], ['gemini-neon-2', 'ultra']);
  } finally { await t.stop(); }
});

test('a model BB lists with no effort control is offered at the model default, saved as effortMode beside BB\'s default name, and started with no effort (read 3 finding 2, read 4 finding 1)', async () => {
  const { g, catalog: pending } = flatCatalog();
  const catalog = await pending;
  const path = registryAt(fixture());
  const view = seatsView(path, { ...readRegistryFile(path), real: path }, catalog);
  const chores = view.seats.find(s => s.name === 'chores-reviews')!;
  assert.deepEqual(effortOptions(view, chores, GOOGLE, 'neon-flat'), [null], 'offered, at the floor high: a model without effort control is not refused by the floor');
  assert.deepEqual(effortOptions(view, chores, 'codex', 'gpt-6.2-sol'), ['high', 'xhigh'], 'Codex as on main');
  const change: SeatChange = { seat: 'chores-reviews', provider: GOOGLE, model: 'neon-flat', effortMode: 'model-default', pool: 'google-neon', newPool: true };
  assert.deepEqual(seatChange(view, chores, { provider: GOOGLE, model: 'neon-flat', effort: null, pool: 'google-neon', serviceTier: null, newPool: true }), change, 'the page sends it');
  assert.match(problemsOf(applySeatChanges(fixture(), [{ ...change, model: 'gemini-neon-2' }], catalog)), /seat chores-reviews: BB lists effort settings for gemini-neon-2; pick one of them/, 'only for a model BB gives no efforts');
  const { effortMode: _, ...named } = change;
  assert.match(problemsOf(applySeatChanges(fixture(), [{ ...named, effort: 'high' }], catalog)), /neon-flat does not take effort high/);
  assert.match(problemsOf(applySeatChanges(fixture(), [{ seat: 'light', provider: 'codex', model: 'gpt-6.2-sol', effortMode: 'model-default', pool: 'codex' }], catalog)),
    /seat light: codex runs at an effort the registry orders; it has no model default/, 'never on Claude Code or Codex');
  const saved = writeSeats(path, { token: readToken(path), changes: [change] }, catalog);
  assert.ok(saved.ok, problemsOf(saved as never));
  const raw = JSON.parse(readFileSync(path, 'utf8')).seats['chores-reviews'];
  assert.deepEqual([raw.effortMode, raw.effort], ['model-default', 'medium'], 'a mode of its own, with BB\'s default name kept in effort for tools that read it');
  assert.equal(loadRegistry(path).seats['chores-reviews']!.effort, null, 'never an effort string to this plugin');
  const onCodex = fixture();
  onCodex.seats['hard-backend'].effortMode = 'model-default';
  assert.throws(() => parseRegistry(onCodex), /seat hard-backend: effortMode model-default is only for a provider other than Claude Code and Codex/);

  const t = await setup({ discordStarts: true, registryPath: path }, {}, { live: true });
  try {
    installGoogle(t);
    t.world.bb.providers.catalog[GOOGLE] = g.catalog[GOOGLE]!;
    const s = await startOne(t, 'Fix the dated marketing test #chore');
    assert.deepEqual([s.providerId, s.model], [GOOGLE, 'neon-flat']);
    assert.equal('reasoningLevel' in s, false, 'BB uses the model\'s default');
    assert.equal('reasoningLevel' in s.executionInputSources, false);
    const [command] = (await t.rpc<{ commands: string[] }>('channels.try', { id: 'factory', text: 'Fix the dated marketing test #chore', user: '' })).commands;
    assert.ok(command && !command.includes('--reasoning-level'), command);
    const m = t.send({ content: 'Fix the dated marketing test effort:medium #chore' });
    await until(() => t.repliesIn(m).length === 1);
    assert.match(t.repliesIn(m)[0]!, /seat chores-reviews runs at the model default for chore work; effort medium is not one the Seats page saved for neon-flat/);
  } finally { await t.stop(); }
});

test('a real effort named model-default, or null, is an effort like any other: saved, sent and offered as BB names it (read 4, finding 1)', async () => {
  const { g, catalog: pending } = flatCatalog();
  const catalog = await pending;
  const path = registryAt(fixture());
  const view = seatsView(path, { ...readRegistryFile(path), real: path }, catalog);
  const chores = view.seats.find(s => s.name === 'chores-reviews')!;
  assert.deepEqual(effortOptions(view, chores, GOOGLE, 'neon-named'), ['model-default', 'high', 'null']);
  for (const effort of ['model-default', 'null']) {
    const r = applySeatChanges(fixture(), [{ seat: 'chores-reviews', provider: GOOGLE, model: 'neon-named', effort, pool: 'google-neon', newPool: true }], catalog);
    assert.ok(r.ok, problemsOf(r));
    assert.deepEqual([r.raw.seats['chores-reviews'].effort, 'effortMode' in r.raw.seats['chores-reviews']], [effort, false]);
  }
  const saved = writeSeats(path, { token: readToken(path), changes: [{ seat: 'chores-reviews', provider: GOOGLE, model: 'neon-named', effort: 'model-default', pool: 'google-neon', newPool: true }] }, catalog);
  assert.ok(saved.ok, problemsOf(saved as never));
  const t = await setup({ discordStarts: true, registryPath: path }, {}, { live: true });
  try {
    installGoogle(t);
    t.world.bb.providers.catalog[GOOGLE] = g.catalog[GOOGLE]!;
    const s = await startOne(t, 'Fix the dated marketing test #chore');
    assert.deepEqual([s.model, s.reasoningLevel, s.executionInputSources.reasoningLevel], ['neon-named', 'model-default', 'explicit']);
    const [command] = (await t.rpc<{ commands: string[] }>('channels.try', { id: 'factory', text: 'Fix the dated marketing test #chore', user: '' })).commands;
    assert.match(command!, /--reasoning-level model-default/);
  } finally { await t.stop(); }
});

test('on the Seats page, a model with no effort control shows "model default" and saves its mode; a real effort named model-default saves as that effort (read 3 finding 2, read 4 finding 1)', async () => {
  const path = registryAt(onGoogle());
  const page = await mount(path, await flatCatalog().catalog);
  try {
    await page.pick('chores-reviews model', 'Neon Flat');
    assert.deepEqual(await page.options('chores-reviews effort'), ['model default']);
    assert.equal(page.shown('chores-reviews effort'), 'model default');
    await page.click(page.byLabel('Save chores-reviews'));
    assert.deepEqual(page.saves.map(s => s.changes), [[{ seat: 'chores-reviews', provider: GOOGLE, model: 'neon-flat', effortMode: 'model-default', pool: 'google-neon' }]]);

    await page.pick('chores-reviews model', 'Neon Named');
    assert.deepEqual(await page.options('chores-reviews effort'), ['model-default', 'high', 'null']);
    await page.pick('chores-reviews effort', 'null');
    await page.pick('chores-reviews effort', 'model-default');
    await page.click(page.byLabel('Save chores-reviews'));
    assert.deepEqual(page.saves.at(-1)!.changes, [{ seat: 'chores-reviews', provider: GOOGLE, model: 'neon-named', effort: 'model-default', pool: 'google-neon' }]);
    assert.equal(loadRegistry(path).seats['chores-reviews']!.effort, 'model-default');
  } finally { await page.unmount(); }
});

test('a refusal for a seat on a provider BB added names the seat in every reply style, as main does (read 4, finding 2)', async () => {
  for (const [live, level] of [[true, 'summary'], [true, 'full'], [false, 'summary'], [false, 'full']] as const) {
    const t = await setup({ discordStarts: live, registryPath: registryAt(onGoogle()) }, { level }, { live: true });
    try {
      installGoogle(t);
      const m = t.send({ content: 'Fix the dated marketing test effort:xhigh #chore' });
      await until(() => t.repliesIn(m).length === 1);
      const reply = t.repliesIn(m)[0]!;
      assert.equal(t.world.spawns.length, 0);
      assert.match(reply, /^\*\*No route\.\*\*/, `${level}, live ${live}`);
      assert.match(reply, /chores-reviews/, `${level}, live ${live}: ${reply}`);
      if (level === 'summary') assert.match(reply, /^Route: chore → chores-reviews$/m, reply);
    } finally { await t.stop(); }
  }
});

test('on the Seats page, a seat moving to a provider no pool serves can name its new pool, checked as the writer checks it (read 3, finding 3)', async () => {
  // A Claude Code seat already uses a pool named google-neon; no seat uses the Google Neon provider.
  const reg = fixture();
  reg.pools['google-neon'] = 'Claude overflow';
  reg.seats.light.pool = 'google-neon';
  const path = registryAt(reg);
  const page = await mount(path);
  try {
    await page.pick('chores-reviews model', 'Gemini Neon 2');
    await page.pick('chores-reviews effort', 'ultra');
    assert.deepEqual(await page.options('chores-reviews pool'), ['claude', 'codex', 'google-neon', 'New pool…']);
    assert.equal(page.has('chores-reviews new pool'), false);
    await page.pick('chores-reviews pool', 'New pool…');
    assert.equal(page.has('chores-reviews new pool'), true);
    const save = () => page.byLabel('Save chores-reviews').hasAttribute('disabled');
    assert.equal(save(), true, 'no name yet');
    for (const [name, why] of [
      ['google-neon', 'pool google-neon is already in the registry; pick it instead of a new one'],
      ['__proto__', 'pool name __proto__ is reserved; __proto__, constructor, prototype cannot name a pool'],
      ['Neon Pool', 'pool name "Neon Pool" must be 1 to 40 lower-case letters, digits and dashes'],
    ] as const) {
      await page.type('chores-reviews new pool', name);
      assert.ok(page.text().includes(why), `${name}: ${page.text()}`);
      assert.equal(save(), true, name);
    }
    await page.type('chores-reviews new pool', 'google-neon-new');
    assert.equal(save(), false);
    assert.equal(page.shown('chores-reviews pool'), 'New pool: google-neon-new');
    await page.click(page.byLabel('Save chores-reviews'));
    assert.deepEqual(page.saves.map(s => s.changes), [[{ seat: 'chores-reviews', provider: GOOGLE, model: 'gemini-neon-2', effort: 'ultra', pool: 'google-neon-new', newPool: true }]]);
    assert.deepEqual([loadRegistry(path).seats['chores-reviews']!.pool, Object.keys(loadRegistry(path).pools)], ['google-neon-new', ['claude', 'codex', 'google-neon', 'google-neon-new']]);
  } finally { await page.unmount(); }
});

test('on the Seats page, a pool named like any page action is only that pool, and New pool shows only where a seat can get one (read 4, finding 3)', async () => {
  const odd = ['["new pool"]', 'null', '["pool","claude"]'];
  for (const name of odd) {
    const reg = fixture();
    reg.pools[name] = 'a pool whose name looks like a page value';
    const path = registryAt(reg);
    const page = await mount(path);
    try {
      // A move to Codex: the registry's pools only, as on main.
      await page.pick('light model', 'GPT-6.2 Sol');
      assert.deepEqual(await page.options('light pool'), ['claude', 'codex', name], name);
      await page.pick('light pool', name);
      assert.equal(page.has('light new pool'), false, name);
      assert.equal(page.shown('light pool'), name);
      await page.click(page.byLabel('Save light'));
      assert.deepEqual(page.saves.at(-1)!.changes, [{ seat: 'light', provider: 'codex', model: 'gpt-6.2-sol', effort: 'high', pool: name }], name);
      assert.equal(loadRegistry(path).seats.light!.pool, name);

      // A move to a provider no seat uses: the same pool is still only that pool, beside New pool.
      await page.pick('ui-author model', 'Gemini Neon 2 Lite');
      assert.deepEqual(await page.options('ui-author pool'), ['claude', 'codex', name, 'New pool: google-neon'], name);
      await page.pick('ui-author pool', name);
      assert.equal(page.has('ui-author new pool'), false, name);
      assert.equal(page.shown('ui-author pool'), name);
    } finally { await page.unmount(); }
  }
});

test('a sign-in problem names a provider the plugin does not know as BB names it, and by its id when BB\'s name is not plain', async () => {
  const at = { provider: GOOGLE, seat: 'chores-reviews', work: 'chore' };
  const named = new Map([[GOOGLE, { status: 'unauthenticated' as const, name: 'Google Neon' }]]);
  assert.equal(loginProblem(named, at), 'this needs a Google Neon login on your BB machine: chore work runs on the chores-reviews seat, which uses Google Neon.');
  for (const name of ['Neon https://example.test/x?sig=0f1e2d', '<@111111111111111111>', 'Neon **now**', 'x'.repeat(60), '']) {
    const odd = new Map([[GOOGLE, { status: 'expired' as const, name }]]);
    assert.equal(loginProblem(odd, at), 'the `google-neon` login on your BB machine has expired, and chore work runs on the chores-reviews seat, which uses `google-neon`.', name);
  }
  assert.equal(loginProblem(null, at), 'BB could not say whether `google-neon` is signed in on your BB machine, and chore work runs on the chores-reviews seat, which uses `google-neon`.');

  const source = providerLoginSource({ sdk: { system: { providerStates: async () => ({ providers: [
    { providerId: GOOGLE, displayName: 'Google Neon', status: 'ready', loginCommand: 'neon auth login' },
    { providerId: 'codex', displayName: 'Codex', status: 'expired', loginCommand: 'codex login' },
  ] }) } } } as never);
  const logins = await source('host_peter', new AbortController().signal);
  assert.deepEqual(logins && [...logins], [[GOOGLE, { status: 'ready', name: 'Google Neon' }], ['codex', { status: 'expired', name: 'Codex' }]]);
});

test('a start refused for a new provider\'s login says BB\'s name for it in Discord', async () => {
  const t = await setup({ discordStarts: true, registryPath: registryAt(onGoogle()) }, {}, { live: true });
  try {
    installGoogle(t, 'unauthenticated');
    // Every other provider signed out too: with one signed in, the last resort would start it there (FV-42).
    Object.assign(t.world.bb.logins.host_peter!, { codex: 'unauthenticated', 'claude-code': 'unauthenticated' });
    const m = t.send({ content: 'Fix the dated marketing test #chore' });
    await until(() => t.repliesIn(m).length === 1);
    assert.equal(t.world.spawns.length, 0);
    assert.match(t.repliesIn(m)[0]!, /^\*\*Not started\.\*\* This needs a Google Neon login on your BB machine: chore work runs on the chores-reviews seat, which uses Google Neon\. No fallback and no other provider BB lists could run it\. Your machine is `host_peter`\./);
  } finally { await t.stop(); }
});
