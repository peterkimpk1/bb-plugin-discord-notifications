/**
 * Switching each seat's model and effort from the plugin (NM-3670, FV-31). Peter picks a model from
 * what BB says an installed provider accepts and an effort at or above the registry's floor. Saving
 * rewrites the routing file atomically with a backup, re-reads it with the starts path's reader, and
 * refuses when the file, or the file the path names, changed since it was read. The next start uses
 * the new seat; a started run keeps its model.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, statSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { createFakePluginHost } from '@get-bb/plugin-sdk/testing';
import { loadRegistry, parseRegistry } from '../src/intake/registry.ts';
import { allowedEfforts } from '../src/intake/seat-rules.ts';
import { applySeatChanges, catalogFrom, readToken, registryHash, seatFloor, unsafeNumbers, writeSeats, type Catalog, type SeatChange } from '../src/intake/seats.ts';
import type { SeatsView } from '../src/rpc.ts';
import plugin from '../server.ts';
import { effortOptions, fitEffort, modelOptions, providerOf, retarget, seatChanges, tierOptions } from '../src/ui/seats.ts';
import { fakeCatalog, fakeProviders } from './fakes/models.ts';
import { hostSetup, PETER, registryPath, until } from './fakes/host.ts';

const ORDER = ['low', 'medium', 'high', 'xhigh', 'max'];
const fixture = () => JSON.parse(readFileSync(registryPath, 'utf8')) as Record<string, any>;
const tempDir = () => realpathSync(mkdtempSync(join(tmpdir(), 'discord-seats-')));
const registryCopy = (text = readFileSync(registryPath, 'utf8')) => {
  const path = join(tempDir(), 'registry.json');
  writeFileSync(path, text);
  return path;
};
const catalog = async (providers = fakeProviders()): Promise<Catalog> => catalogFrom(providers.area);
/** A change as the page sends it: Claude Code reports no service tiers, Codex does. */
const change = (seat: string, model: string, effort: string, serviceTier: string | null = model.startsWith('gpt-') ? 'default' : null): SeatChange =>
  ({ seat, model, effort, serviceTier });
const problemsOf = (r: { ok: boolean; problems?: string[] }) => (r.ok ? '' : (r.problems ?? []).join('; '));

test('efforts offered never go below the floor and only name efforts the model takes', () => {
  assert.deepEqual(allowedEfforts(ORDER, 'high', ['low', 'medium', 'high', 'xhigh', 'ultracode', 'max']), ['high', 'xhigh', 'max'],
    'BB efforts outside the registry order are not offered');
  assert.deepEqual(allowedEfforts(ORDER, 'high', ['low', 'medium', 'high']), ['high']);
  assert.deepEqual(allowedEfforts(ORDER, 'high', ['low', 'medium']), []);
  assert.deepEqual(allowedEfforts(ORDER, 'high', null), ['high', 'xhigh', 'max'], 'with no word from BB, the registry order above the floor');
  assert.deepEqual(allowedEfforts(ORDER, null, ['medium', 'high']), ['medium', 'high']);

  const reg = parseRegistry(fixture());
  assert.equal(seatFloor(reg, 'ui-author'), 'high');
  const perWork = parseRegistry({ ...fixture(), effortFloorByWork: { 'ui-small': 'xhigh' }, effortByWork: { 'ui-small': 'xhigh' } });
  assert.equal(seatFloor(perWork, 'ui-author'), 'xhigh', 'a seat takes the highest floor among the work types it serves');
  assert.equal(seatFloor(perWork, 'light'), 'high');
});

test('a change picks only a model BB lists for an installed provider, an effort the floor and the model allow, and a tier the provider reports', async () => {
  const cat = await catalog();
  const raw = fixture();
  const refused = (changes: SeatChange[]) => {
    const r = applySeatChanges(raw, changes, cat);
    assert.equal(r.ok, false, JSON.stringify(changes));
    return problemsOf(r);
  };
  assert.match(refused([change('ui-author', 'opus', 'high')]), /opus is not a model BB lists/);
  assert.match(refused([change('ui-author', 'claude-opus-5-5', 'medium')]), /medium is below .*high/);
  assert.match(refused([change('hard-backend', 'gpt-6.2-astra', 'max')]), /gpt-6\.2-astra does not take effort max/);
  assert.match(refused([change('ui-author', 'claude-opus-5-5', 'ultracode')]), /ultracode is not an effort in the registry/);
  assert.match(refused([change('nobody', 'claude-opus-5-5', 'high')]), /seat nobody is not in the registry/);
  assert.match(refused([change('lead', 'gpt-6.2-sol', 'high')]), /Codex seat cannot run subagents/, 'the starts path reader refuses what the change would make');
  assert.match(refused([change('hard-backend', 'gpt-6.2-astra', 'high', 'turbo')]), /turbo is not a service tier BB reports for codex/);
  assert.match(refused([change('hard-backend', 'gpt-6.2-astra', 'high', null)]), /codex needs a service tier/);
  assert.match(refused([change('ui-author', 'claude-opus-5-5', 'high', 'default')]), /claude-code reports no service tiers/);
  assert.equal(JSON.stringify(raw), JSON.stringify(fixture()), 'a refused change touches nothing');

  const ok = applySeatChanges(raw, [change('ui-author', 'claude-opus-5-5', 'high')], cat);
  assert.ok(ok.ok, problemsOf(ok));
  assert.deepEqual(ok.raw.seats['ui-author'], { ...raw.seats['ui-author'], effort: 'high' });
  assert.equal(ok.raw.source, raw.source, 'keys the reader does not know are kept');
  assert.deepEqual(ok.raw.escalation, raw.escalation);
});

test('a model from another provider moves the seat to that provider and its pool, with the tier the change names', async () => {
  const cat = await catalog();
  const toCodex = applySeatChanges(fixture(), [change('ui-author', 'gpt-6.2-astra', 'xhigh', 'fast')], cat);
  assert.ok(toCodex.ok, problemsOf(toCodex));
  const s = toCodex.raw.seats['ui-author'];
  assert.deepEqual({ provider: s.provider, model: s.model, effort: s.effort, pool: s.pool, serviceTier: s.serviceTier },
    { provider: 'codex', model: 'gpt-6.2-astra', effort: 'xhigh', pool: 'codex', serviceTier: 'fast' });
  assert.equal(s.coverWhenPoolLow, 'hard-backend');

  const toClaude = applySeatChanges(fixture(), [change('hard-backend', 'claude-fable-5-2', 'max')], cat);
  assert.ok(toClaude.ok, problemsOf(toClaude));
  const h = toClaude.raw.seats['hard-backend'];
  assert.deepEqual({ provider: h.provider, pool: h.pool }, { provider: 'claude-code', pool: 'claude' });
  assert.ok(!('serviceTier' in h), 'a provider with no tiers leaves no tier field');
});

test('a service tier is never inherited: a model switch takes the tier the change names, whatever other seats use', async () => {
  const cat = await catalog();
  const reg = fixture();
  reg.seats['hard-backend'].serviceTier = 'fast';
  // Astra at fast to Sol: the page presets default on a model change.
  const astraToSol = applySeatChanges(reg, [change('hard-backend', 'gpt-6.2-sol', 'high', 'default')], cat);
  assert.ok(astraToSol.ok, problemsOf(astraToSol));
  assert.equal(astraToSol.raw.seats['hard-backend'].serviceTier, 'default');
  // Codex seats disagree (fast and default): a Claude seat moving to Sol still gets an explicit tier.
  const claudeToSol = applySeatChanges(reg, [change('light', 'gpt-6.2-sol', 'high', 'default')], cat);
  assert.ok(claudeToSol.ok, problemsOf(claudeToSol));
  assert.deepEqual([claudeToSol.raw.seats.light.provider, claudeToSol.raw.seats.light.pool, claudeToSol.raw.seats.light.serviceTier], ['codex', 'codex', 'default']);
});

test('providers come from BB, not the registry rows: moving the last seats off Codex still lets them move back', async () => {
  const path = registryCopy();
  const cat = await catalog();
  const first = writeSeats(path, { token: readToken(path), changes: [change('hard-backend', 'claude-fable-5-2', 'high'), change('chores-reviews', 'claude-sonnet-5-5', 'high')] }, cat);
  assert.ok(first.ok, problemsOf(first));
  assert.ok(!Object.values(loadRegistry(path).seats).some(s => s.provider === 'codex'), 'no seat uses Codex now');
  const back = writeSeats(path, { token: readToken(path), changes: [change('hard-backend', 'gpt-6.2-astra', 'high')] }, cat);
  assert.ok(back.ok, problemsOf(back));
  assert.deepEqual([loadRegistry(path).seats['hard-backend']!.provider, loadRegistry(path).seats['hard-backend']!.pool], ['codex', 'codex']);
});

test('a provider BB answers for with another provider\'s models is unavailable: no models offered and no seat saved to it', async () => {
  const fallback = await catalog(fakeProviders({ ...fakeCatalog(), codex: { fallbackTo: 'claude-code' } }));
  assert.match((fallback.codex as { error: string }).error, /codex is unavailable/);
  const routed = await catalog(fakeProviders({ ...fakeCatalog(), codex: (fakeCatalog().codex as object[]).map(m => ({ ...m, routeProviderId: 'claude-code' })) as never }));
  assert.match((routed.codex as { error: string }).error, /codex is unavailable/);
  const down = await catalog(fakeProviders({ ...fakeCatalog(), codex: new Error('codex is not answering') }));
  assert.match((down.codex as { error: string }).error, /codex is unavailable/);

  for (const cat of [fallback, routed, down]) {
    assert.match(problemsOf(applySeatChanges(fixture(), [change('ui-author', 'gpt-6.2-sol', 'high')], cat)), /gpt-6\.2-sol is not a model BB lists/);
    assert.match(problemsOf(applySeatChanges(fixture(), [change('chores-reviews', 'gpt-6.2-sol', 'xhigh')], cat)), /codex is unavailable/,
      'a seat on an unavailable provider cannot be saved, even for effort');
    assert.match(problemsOf(applySeatChanges(fixture(), [change('chores-reviews', 'claude-sonnet-5-5', 'high')], cat)), /^$/, 'it can still move to an available one');
  }

  // A registry provider BB does not have at all: its seat can move off it, never stay on it.
  const custom = fixture();
  Object.assign(custom.seats.light, { provider: 'custom-acp', model: 'custom-model' });
  assert.match(problemsOf(applySeatChanges(custom, [change('light', 'custom-model', 'xhigh')], await catalog())), /custom-acp is unavailable/);
  assert.match(problemsOf(applySeatChanges(custom, [change('light', 'claude-sonnet-5-5', 'xhigh')], await catalog())), /^$/);
});

test('formatting may change but values may not: a number that would not survive the round trip refuses the save', async () => {
  assert.deepEqual(unsafeNumbers('{"a": 9007199254740993, "b": [1, 2.5, -3e2], "c": "9007199254740993", "d": 1.0}'), ['9007199254740993', '-3e2', '1.0']);
  assert.deepEqual(unsafeNumbers(readFileSync(registryPath, 'utf8')), []);

  const big = fixture();
  big.seats['hard-backend'].budget = 1;
  const text = JSON.stringify(big, null, 2).replace('"budget": 1', '"budget": 9007199254740993');
  const path = registryCopy(text);
  const r = writeSeats(path, { token: readToken(path), changes: [change('ui-author', 'claude-opus-5-5', 'high')] }, await catalog());
  assert.ok(!r.ok);
  assert.match(problemsOf(r), /numbers a save would change \(9007199254740993\)/);
  assert.equal(readFileSync(path, 'utf8'), text, 'nothing is written');
  assert.deepEqual(readdirSync(dirname(path)), ['registry.json']);

  // A compact file: formatting is normalised, every untouched value stays equal.
  const compact = registryCopy();
  const before = JSON.parse(readFileSync(compact, 'utf8'));
  const ok = writeSeats(compact, { token: readToken(compact), changes: [change('ui-author', 'claude-opus-5-5', 'high')] }, await catalog());
  assert.ok(ok.ok, problemsOf(ok));
  const after = JSON.parse(readFileSync(compact, 'utf8'));
  assert.deepEqual({ ...after, seats: { ...after.seats, 'ui-author': undefined } }, { ...before, seats: { ...before.seats, 'ui-author': undefined } });
  assert.deepEqual(after.work, before.work);
});

test('saving rewrites the file through a rename, keeps a hard-linked backup, and the starts path reader reads it', async () => {
  const path = registryCopy();
  const before = readFileSync(path, 'utf8');
  const inode = statSync(path).ino;
  const r = writeSeats(path, { token: readToken(path), changes: [change('ui-author', 'claude-fable-5-2', 'xhigh')] }, await catalog(), new Date('2026-12-07T10:11:12.345Z'));
  assert.ok(r.ok, problemsOf(r));
  const after = readFileSync(path, 'utf8');
  assert.equal(r.token.hash, registryHash(after));
  const reg = loadRegistry(path);
  assert.deepEqual([reg.seats['ui-author']!.model, reg.seats['ui-author']!.effort], ['claude-fable-5-2', 'xhigh']);
  assert.equal(readFileSync(r.backup, 'utf8'), before, 'the backup holds the file as it was');
  assert.equal(statSync(r.backup).ino, inode, 'the backup is the old file itself, linked');
  assert.match(r.backup, /registry\.json\.bak-20261207T101112345Z$/);
  assert.deepEqual(readdirSync(dirname(path)).sort(), ['registry.json', 'registry.json.bak-20261207T101112345Z'], 'no temporary file is left');
});

test('a save over a file changed since it was read is refused, and nothing is written', async () => {
  const path = registryCopy();
  const token = readToken(path);
  const edited = fixture();
  edited.seats.light.effort = 'xhigh';
  writeFileSync(path, JSON.stringify(edited, null, 2));
  const now = readFileSync(path, 'utf8');
  const r = writeSeats(path, { token, changes: [change('ui-author', 'claude-opus-5-5', 'high')] }, await catalog());
  assert.ok(!r.ok && r.stale);
  assert.match(problemsOf(r), /changed since/);
  assert.equal(readFileSync(path, 'utf8'), now);
  assert.deepEqual(readdirSync(dirname(path)), ['registry.json']);

  const invalid = writeSeats(path, { token: readToken(path), changes: [change('ui-author', 'claude-opus-5-5', 'low')] }, await catalog());
  assert.ok(!invalid.ok && !invalid.stale);
  assert.equal(readFileSync(path, 'utf8'), now, 'a refused change writes nothing');
  assert.deepEqual(readdirSync(dirname(path)), ['registry.json']);
});

test('a path retargeted to another file, even a byte-identical one, is refused and neither file changes', async () => {
  const dir = tempDir();
  const text = readFileSync(registryPath, 'utf8');
  writeFileSync(join(dir, 'a.json'), text);
  writeFileSync(join(dir, 'b.json'), text);
  const link = join(dir, 'registry.json');
  symlinkSync(join(dir, 'a.json'), link);
  const token = readToken(link);
  assert.equal(token.path, join(dir, 'a.json'), 'the token names the real file');
  unlinkSync(link);
  symlinkSync(join(dir, 'b.json'), link);
  const r = writeSeats(link, { token, changes: [change('ui-author', 'claude-opus-5-5', 'high')] }, await catalog());
  assert.ok(!r.ok && r.stale);
  assert.match(problemsOf(r), /now names another file/);
  assert.equal(readFileSync(join(dir, 'a.json'), 'utf8'), text);
  assert.equal(readFileSync(join(dir, 'b.json'), 'utf8'), text);
  assert.deepEqual(readdirSync(dir).sort(), ['a.json', 'b.json', 'registry.json']);
});

for (const [how, edit] of [
  ['in place', (path: string, text: string) => writeFileSync(path, text)],
  ['by a rename over it', (path: string, text: string) => { writeFileSync(`${path}.other`, text); renameSync(`${path}.other`, path); }],
] as const) {
  test(`an edit landing ${how} while the backup is made is kept, and the save is refused`, async () => {
    const path = registryCopy();
    const token = readToken(path);
    const edited = fixture();
    edited.seats.light.effort = 'max';
    const theirs = JSON.stringify(edited, null, 2);
    const r = writeSeats(path, { token, changes: [change('ui-author', 'claude-opus-5-5', 'high')] }, await catalog(), new Date(), () => edit(path, theirs));
    assert.ok(!r.ok && r.stale, problemsOf(r));
    assert.equal(readFileSync(path, 'utf8'), theirs, 'their edit is the file');
    assert.deepEqual(readdirSync(dirname(path)), ['registry.json'], 'no backup or temporary file is left');
  });
}

async function host(path: string, providers = fakeProviders()) {
  const fake = createFakePluginHost({
    pluginId: 'discord-notifications',
    settings: { registryPath: path, ownerDiscordUserId: PETER },
    sdk: { projects: { list: async () => [{ id: 'proj_npi', name: 'npi-manager' }] }, providers: providers.area } as never,
  });
  await plugin(fake.bb);
  const rpc = <T>(method: string, input: unknown = null) => fake.harness.behavior.callRpc(method, input) as Promise<T>;
  return { ...fake, rpc, providers };
}

test('the Seats view lists each seat, the work types using it, and the models BB reports per installed provider', async () => {
  const path = registryCopy();
  const custom = fixture();
  custom.seats.light.provider = 'custom-acp';
  writeFileSync(path, JSON.stringify(custom, null, 2));
  const { harness, rpc, providers } = await host(path);
  try {
    const v = await rpc<SeatsView>('seats.get');
    assert.equal(v.ok, true);
    assert.deepEqual(v.token, { path, hash: registryHash(readFileSync(path, 'utf8')) });
    assert.equal(v.effortFloor, 'high');
    const ui = v.seats.find(s => s.name === 'ui-author')!;
    assert.deepEqual({ ...ui }, { name: 'ui-author', provider: 'claude-code', model: 'claude-opus-5-5', effort: 'max', pool: 'claude', serviceTier: null, subagents: null, floor: 'high', work: ['ui', 'ui-small', 'ui-revamp-pair'] });
    assert.deepEqual(v.seats.find(s => s.name === 'lead')!.subagents, { model: 'claude-opus-5-5', effort: 'high' });
    assert.deepEqual(v.providers.map(p => [p.id, p.label, p.pool, p.error, p.models.map(m => m.model), p.tiers]), [
      ['claude-code', 'Claude Code', 'claude', null, ['claude-opus-5-5', 'claude-fable-5-2', 'claude-sonnet-5-5', 'claude-haiku-5-5'], []],
      ['codex', 'Codex', 'codex', null, ['gpt-6.2-astra', 'gpt-6.2-sol'], ['default', 'fast']],
      ['custom-acp', 'custom-acp', null, 'BB does not have provider custom-acp; the seat keeps it until you move it', [], []],
    ]);
    assert.deepEqual(v.providers[0]!.models[0], { model: 'claude-opus-5-5', label: 'Opus 5.5', efforts: ['low', 'medium', 'high', 'xhigh', 'ultracode', 'max'] });
    assert.deepEqual(providers.reads.sort(), ['claude-code', 'codex'], 'models are asked of BB for each provider BB has');
  } finally { await harness.lifecycle.dispose(); }
});

test('saving from the page writes the file and answers with the new view; a stale page or a changed path is refused', async () => {
  const path = registryCopy();
  const { harness, rpc } = await host(path);
  try {
    const v = await rpc<SeatsView>('seats.get');
    const saved = await rpc<{ ok: true; view: SeatsView }>('seats.save', { token: v.token, changes: [change('ui-author', 'claude-opus-5-5', 'high')] });
    assert.equal(saved.ok, true, JSON.stringify(saved));
    assert.equal(saved.view.seats.find(s => s.name === 'ui-author')!.effort, 'high');
    assert.equal(saved.view.token!.hash, registryHash(readFileSync(path, 'utf8')));
    assert.equal(loadRegistry(path).seats['ui-author']!.effort, 'high');
    assert.equal(readdirSync(dirname(path)).filter(f => f.includes('.bak-')).length, 1);

    const again = await rpc<{ ok: false; problems: string[]; stale: boolean }>('seats.save', { token: v.token, changes: [change('light', 'claude-sonnet-5-5', 'xhigh')] });
    assert.deepEqual([again.ok, again.stale], [false, true], 'the page read the file before the last save');
    assert.equal(loadRegistry(path).seats.light!.effort, 'high');

    const free = await rpc<{ ok: false; problems: string[] }>('seats.save', { token: saved.view.token, changes: [change('light', 'claude-sonnet-9', 'high')] });
    assert.equal(free.ok, false);
    assert.match(free.problems.join(), /claude-sonnet-9 is not a model BB lists/);

    // The setting now names a byte-identical copy: the page's token is for the other file.
    const copy = registryCopy(readFileSync(path, 'utf8'));
    await harness.behavior.setSettings({ registryPath: copy });
    const moved = await rpc<{ ok: false; stale: boolean; problems: string[] }>('seats.save', { token: saved.view.token, changes: [change('light', 'claude-sonnet-5-5', 'xhigh')] });
    assert.deepEqual([moved.ok, moved.stale], [false, true]);
    assert.equal(loadRegistry(copy).seats.light!.effort, 'high');
    assert.equal(loadRegistry(path).seats.light!.effort, 'high');
  } finally { await harness.lifecycle.dispose(); }
});

test('with no readable registry the Seats view says why and a save writes nothing', async () => {
  const { harness, rpc } = await host('/nonexistent/registry.json');
  try {
    const v = await rpc<SeatsView>('seats.get');
    assert.equal(v.ok, false);
    assert.match(v.error ?? '', /Cannot read the registry/);
    const r = await rpc<{ ok: boolean }>('seats.save', { token: { path: '/nonexistent/registry.json', hash: 'x' }, changes: [change('ui-author', 'claude-opus-5-5', 'high')] });
    assert.equal(r.ok, false);
  } finally { await harness.lifecycle.dispose(); }
});

const setup = hostSetup(createFakePluginHost as never);
test('the next start from Discord uses the switched seat, and a run already started keeps its model', async () => {
  const path = registryCopy();
  const t = await setup({ discordStarts: true, startsAtOnce: 5, startsPerDay: 20, registryPath: path }, { runsAtOnce: 5 }, { live: true });
  try {
    const startUi = async (text: string) => {
      const before = t.world.spawns.length;
      const id = t.send({ content: text });
      await until(() => t.repliesIn(id).length >= 1, 8000);
      assert.equal(t.world.spawns.length, before + 1, t.repliesIn(id)[0]);
      return t.world.spawns.at(-1) as { model: string; reasoningLevel: string };
    };
    const first = await startUi('Polish the dashboard header #ui');
    assert.deepEqual([first.model, first.reasoningLevel], ['claude-opus-5-5', 'max']);

    const v = await t.rpc<SeatsView>('seats.get');
    const saved = await t.rpc<{ ok: boolean; problems?: string[] }>('seats.save', { token: v.token, changes: [change('ui-author', 'claude-fable-5-2', 'high')] });
    assert.equal(saved.ok, true, saved.problems?.join());

    const second = await startUi('Polish the dashboard footer #ui');
    assert.deepEqual([second.model, second.reasoningLevel], ['claude-fable-5-2', 'high']);
    const rows = t.rows<{ model: string; effort: string }>('SELECT model, effort FROM bot_starts ORDER BY sent_at');
    assert.deepEqual(rows.map(r => [r.model, r.effort]), [['claude-opus-5-5', 'max'], ['claude-fable-5-2', 'high']], 'the first run keeps the model it started with');
  } finally { await t.stop(); }
});

test('the page offers each seat the models BB lists by provider, the efforts its floor and model allow, and the provider\'s tiers', async () => {
  const path = registryCopy();
  const { harness, rpc } = await host(path, fakeProviders({ ...fakeCatalog(), 'claude-code': (fakeCatalog()['claude-code'] as { model: string }[]).filter(m => m.model !== 'claude-fable-5-2') as never }));
  try {
    const v = await rpc<SeatsView>('seats.get');
    const seat = (name: string) => v.seats.find(s => s.name === name)!;
    const ui = modelOptions(v, seat('ui-author'));
    assert.deepEqual(ui.map(o => [o.group, o.value]), [
      ['Claude Code', 'claude-opus-5-5'], ['Claude Code', 'claude-sonnet-5-5'], ['Claude Code', 'claude-haiku-5-5'],
      ['Codex', 'gpt-6.2-astra'], ['Codex', 'gpt-6.2-sol'],
    ]);
    assert.match(ui.find(o => o.value === 'gpt-6.2-sol')!.detail, /moves the seat to Codex, pool codex/);
    const lead = modelOptions(v, seat('lead'));
    assert.deepEqual(lead[0], { value: 'claude-fable-5-2', label: 'claude-fable-5-2', group: 'Claude Code', detail: 'Current model. BB does not list it now' },
      'a current model BB no longer lists stays, marked');

    assert.deepEqual(effortOptions(v, seat('ui-author'), 'claude-opus-5-5'), ['high', 'xhigh', 'max']);
    assert.deepEqual(effortOptions(v, seat('ui-author'), 'gpt-6.2-astra'), ['high', 'xhigh']);
    assert.deepEqual(effortOptions(v, seat('ui-author'), 'claude-haiku-5-5'), ['high']);
    assert.deepEqual(effortOptions(v, seat('lead'), 'claude-fable-5-2'), ['high', 'xhigh', 'max'], 'an unlisted model is limited by the registry alone');
    assert.equal(fitEffort(v, seat('ui-author'), 'gpt-6.2-astra', 'max'), 'xhigh');
    assert.equal(fitEffort(v, seat('ui-author'), 'claude-opus-5-5', 'xhigh'), 'xhigh');
    assert.equal(providerOf(v, seat('ui-author'), 'gpt-6.2-sol'), 'codex');

    assert.deepEqual(tierOptions(v, seat('ui-author'), 'gpt-6.2-sol'), ['default', 'fast']);
    assert.deepEqual(tierOptions(v, seat('hard-backend'), 'claude-opus-5-5'), []);
    assert.deepEqual(retarget(v, seat('ui-author'), { model: 'claude-opus-5-5', effort: 'max', serviceTier: null }, 'gpt-6.2-sol'),
      { model: 'gpt-6.2-sol', effort: 'xhigh', serviceTier: 'default' }, 'a model change presets the tier to default');
    assert.deepEqual(retarget(v, seat('hard-backend'), { model: 'gpt-6.2-astra', effort: 'high', serviceTier: 'fast' }, 'gpt-6.2-sol'),
      { model: 'gpt-6.2-sol', effort: 'high', serviceTier: 'default' }, 'even within one provider');
    assert.deepEqual(retarget(v, seat('hard-backend'), { model: 'gpt-6.2-astra', effort: 'high', serviceTier: 'default' }, 'claude-opus-5-5'),
      { model: 'claude-opus-5-5', effort: 'high', serviceTier: null }, 'a provider without tiers has none');

    assert.deepEqual(seatChanges(v, {
      'ui-author': { model: 'claude-opus-5-5', effort: 'high', serviceTier: null },
      light: { model: 'claude-sonnet-5-5', effort: 'high', serviceTier: null },
      'hard-backend': { model: 'gpt-6.2-astra', effort: 'high', serviceTier: 'fast' },
    }), [change('ui-author', 'claude-opus-5-5', 'high'), change('hard-backend', 'gpt-6.2-astra', 'high', 'fast')], 'an unchanged seat is not sent; a tier change is a change');
  } finally { await harness.lifecycle.dispose(); }
});
