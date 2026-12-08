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
import { checkDispatch, loadRegistry, parseRegistry, readRegistryFile } from '../src/intake/registry.ts';
import { allowedEfforts } from '../src/intake/seat-rules.ts';
import { spawnArgs } from '../src/intake/brief.ts';
import { applySeatChanges, catalogFrom, readToken, seatsView, writeSeats, type SeatChange } from '../src/intake/seats.ts';
import { loginProblem, providerLoginSource } from '../src/bot/logins.ts';
import { fakeProviders, GOOGLE, googleInfo, googleModels, withGoogle } from './fakes/models.ts';
import { hostSetup, registryPath, until, type Host } from './fakes/host.ts';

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

const TIERS = [{ id: 'default', label: 'Default' }, { id: 'fast', label: 'Fast' }];
/** Each case: the tier the seat names, the tiers BB reports for Google Neon now, and the tier a start sends. */
const TIER_CASES = [
  [undefined, ['default', 'fast'], undefined],
  ['default', ['default', 'fast'], 'default'],
  ['fast', ['default', 'fast'], 'default'],
  ['default', [], undefined],
  ['fast', ['default'], undefined],
] as const;

test('a start on a provider BB added sends a tier only while BB reports tiers for it and the seat\'s tier is one of them (read 1, finding 4)', async () => {
  for (const [stored, reported, sent] of TIER_CASES) {
    const t = await setup({ discordStarts: true, registryPath: registryAt(onGoogle(stored ? { serviceTier: stored } : {})) }, {}, { live: true });
    try {
      installGoogle(t);
      t.world.bb.providers.infos[GOOGLE] = { ...googleInfo(), serviceTiers: TIERS.filter(x => (reported as readonly string[]).includes(x.id)) };
      const s = await startOne(t, 'Fix the dated marketing test #chore');
      const label = `${stored ?? 'no tier'} with BB reporting [${reported.join(', ')}]`;
      assert.deepEqual([s.providerId, s.model, s.reasoningLevel], [GOOGLE, 'gemini-neon-2', 'ultra'], 'an effort the registry does not order starts as the seat names it');
      assert.equal(s.serviceTier, sent, label);
      assert.equal('serviceTier' in s, sent !== undefined, `${label}: no tier field at all without one`);
      assert.equal(s.executionInputSources.serviceTier, sent && 'explicit', label);
      assert.equal('serviceTier' in s.executionInputSources, sent !== undefined, label);

      const [command] = (await t.rpc<{ commands: string[] }>('channels.try', { id: 'factory', text: 'Fix the dated marketing test #chore', user: '' })).commands;
      assert.ok(command, label);
      assert.equal(command.includes('--service-tier default'), sent !== undefined, `the dry command, ${label}: ${command}`);
      assert.ok(!command.includes('--service-tier fast'), label);
    } finally { await t.stop(); }
  }
});

test('the dry run\'s command for a seat on a provider BB added names a tier only from BB\'s tiers for it (read 1, finding 4)', () => {
  const options = { projectId: 'proj_npi', permissionMode: 'accept-edits', title: 't', machine: null };
  const seat = { seat: 'chores-reviews', provider: GOOGLE, model: 'gemini-neon-2', effort: 'ultra', shape: 'one-thread' as const };
  const tier = (s: Parameters<typeof spawnArgs>[0], tiers: readonly string[] | null) => {
    const args = spawnArgs(s, { ...options, tiers });
    return args.includes('--service-tier') ? args[args.indexOf('--service-tier') + 1] : null;
  };
  for (const [stored, reported, sent] of TIER_CASES) assert.equal(tier({ ...seat, ...(stored ? { serviceTier: stored } : {}) }, reported), sent ?? null, `${stored} [${reported.join(', ')}]`);
  assert.equal(tier({ ...seat, serviceTier: 'default' }, null), null, 'BB could not say: no tier');
  assert.equal(tier({ ...seat, provider: 'claude-code' }, null), 'default', 'Claude Code as on main');
  assert.equal(tier({ ...seat, provider: 'codex' }, []), 'default', 'Codex as on main');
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
  assert.deepEqual(checkDispatch(reg, 'chores-reviews', 'chore', 'gemini-neon-2', 'medium'), ['effort medium is below high'], 'an ordered name still meets the floor');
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
  assert.ok(seatChange(view, light, { provider: GOOGLE, model: 'gemini-neon-2-mix', effort: 'ultra', pool: 'claude' }), 'the page sends it');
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
async function mount(path: string) {
  const catalog = await googleCatalog();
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
  return { saves, view: () => view, byLabel, click, options, pick, shown: (label: string) => byLabel(label).textContent, text: () => container.textContent, unmount: () => act(async () => root.unmount()) };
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
    assert.equal(seatChange(page.view(), seat, { provider: GOOGLE, model: 'gemini-neon-2-lite', effort: 'high', pool: 'neon-2' }), null, 'a name the page did not offer is no change');
  } finally { await page.unmount(); }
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
    const m = t.send({ content: 'Fix the dated marketing test #chore' });
    await until(() => t.repliesIn(m).length === 1);
    assert.equal(t.world.spawns.length, 0);
    assert.match(t.repliesIn(m)[0]!, /^\*\*Not started\.\*\* This needs a Google Neon login on your BB machine: chore work runs on the chores-reviews seat, which uses Google Neon\. Your machine is `host_peter`\./);
  } finally { await t.stop(); }
});
