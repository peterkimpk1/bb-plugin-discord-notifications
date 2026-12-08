/**
 * Switching each seat's model and effort from the plugin (NM-3670, FV-31). Peter picks a model from
 * what BB says the provider accepts and an effort at or above the registry's floor. Saving rewrites
 * the routing file atomically with a backup, re-reads it with the starts path's reader, and refuses
 * when the file changed since it was read. The next start uses the new seat; a started run keeps its model.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { createFakePluginHost } from '@get-bb/plugin-sdk/testing';
import { loadRegistry, parseRegistry } from '../src/intake/registry.ts';
import { allowedEfforts } from '../src/intake/seat-rules.ts';
import { applySeatChanges, catalogFrom, registryHash, seatFloor, writeSeats, type Catalog } from '../src/intake/seats.ts';
import type { SeatsView } from '../src/rpc.ts';
import plugin from '../server.ts';
import { effortOptions, fitEffort, modelOptions, providerOf, seatChanges } from '../src/ui/seats.ts';
import { fakeCatalog, fakeProviders } from './fakes/models.ts';
import { hostSetup, PETER, registryPath, until } from './fakes/host.ts';

const ORDER = ['low', 'medium', 'high', 'xhigh', 'max'];
const fixture = () => JSON.parse(readFileSync(registryPath, 'utf8')) as Record<string, any>;
const registryCopy = () => {
  const path = join(realpathSync(mkdtempSync(join(tmpdir(), 'discord-seats-'))), 'registry.json');
  writeFileSync(path, readFileSync(registryPath, 'utf8'));
  return path;
};
const catalog = async (): Promise<Catalog> => catalogFrom(fakeProviders().area, ['claude-code', 'codex']);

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

test('a change picks only a model BB lists for a registry provider and an effort the floor and the model allow', async () => {
  const cat = await catalog();
  const raw = fixture();
  const refused = (changes: { seat: string; model: string; effort: string }[]) => {
    const r = applySeatChanges(raw, changes, cat);
    assert.equal(r.ok, false, JSON.stringify(changes));
    return r.ok ? [] : r.problems;
  };
  assert.match(refused([{ seat: 'ui-author', model: 'opus', effort: 'high' }]).join(), /opus is not a model BB lists/);
  assert.match(refused([{ seat: 'ui-author', model: 'claude-opus-5-5', effort: 'medium' }]).join(), /medium is below .*high/);
  assert.match(refused([{ seat: 'hard-backend', model: 'gpt-6.2-astra', effort: 'max' }]).join(), /gpt-6\.2-astra does not take effort max/);
  assert.match(refused([{ seat: 'ui-author', model: 'claude-opus-5-5', effort: 'ultracode' }]).join(), /ultracode is not an effort in the registry/);
  assert.match(refused([{ seat: 'nobody', model: 'claude-opus-5-5', effort: 'high' }]).join(), /seat nobody is not in the registry/);
  assert.match(refused([{ seat: 'lead', model: 'gpt-6.2-sol', effort: 'high' }]).join(), /Codex seat cannot run subagents/,
    'the starts path reader refuses what the change would make');
  assert.equal(JSON.stringify(raw), JSON.stringify(fixture()), 'a refused change touches nothing');

  const ok = applySeatChanges(raw, [{ seat: 'ui-author', model: 'claude-opus-5-5', effort: 'high' }], cat);
  assert.ok(ok.ok);
  assert.deepEqual(ok.raw.seats['ui-author'], { ...raw.seats['ui-author'], effort: 'high' });
  assert.equal(ok.raw.source, raw.source, 'keys the reader does not know are kept');
  assert.deepEqual(ok.raw.escalation, raw.escalation);
});

test('a model from another provider moves the seat to that provider, its pool and its service tier', async () => {
  const cat = await catalog();
  const toCodex = applySeatChanges(fixture(), [{ seat: 'ui-author', model: 'gpt-6.2-astra', effort: 'xhigh' }], cat);
  assert.ok(toCodex.ok);
  const s = toCodex.raw.seats['ui-author'];
  assert.deepEqual({ provider: s.provider, model: s.model, effort: s.effort, pool: s.pool, serviceTier: s.serviceTier },
    { provider: 'codex', model: 'gpt-6.2-astra', effort: 'xhigh', pool: 'codex', serviceTier: 'default' });
  assert.equal(s.coverWhenPoolLow, 'hard-backend');

  const toClaude = applySeatChanges(fixture(), [{ seat: 'hard-backend', model: 'claude-fable-5-2', effort: 'max' }], cat);
  assert.ok(toClaude.ok);
  const h = toClaude.raw.seats['hard-backend'];
  assert.deepEqual({ provider: h.provider, pool: h.pool }, { provider: 'claude-code', pool: 'claude' });
  assert.ok(!('serviceTier' in h), 'Claude Code seats carry no service tier');
});

test('a provider BB cannot list offers none of its models, but its seats can still change effort', async () => {
  const cat = await catalogFrom(fakeProviders({ ...fakeCatalog(), codex: new Error('codex is not answering') }).area, ['claude-code', 'codex']);
  assert.ok('error' in cat.codex!);
  const moved = applySeatChanges(fixture(), [{ seat: 'ui-author', model: 'gpt-6.2-sol', effort: 'high' }], cat);
  assert.equal(moved.ok, false);
  const effortOnly = applySeatChanges(fixture(), [{ seat: 'chores-reviews', model: 'gpt-6.2-sol', effort: 'xhigh' }], cat);
  assert.ok(effortOnly.ok, effortOnly.ok ? '' : effortOnly.problems.join());
  assert.equal(effortOnly.raw.seats['chores-reviews'].effort, 'xhigh');
});

test('saving rewrites the file through a rename, keeps a backup, and the starts path reader reads it', async () => {
  const path = registryCopy();
  const before = readFileSync(path, 'utf8');
  const r = writeSeats(path, { hash: registryHash(before), changes: [{ seat: 'ui-author', model: 'claude-fable-5-2', effort: 'xhigh' }] }, await catalog(), new Date('2026-12-07T10:11:12.345Z'));
  assert.ok(r.ok, r.ok ? '' : r.problems.join());
  const after = readFileSync(path, 'utf8');
  assert.equal(r.hash, registryHash(after));
  const reg = loadRegistry(path);
  assert.deepEqual([reg.seats['ui-author']!.model, reg.seats['ui-author']!.effort], ['claude-fable-5-2', 'xhigh']);
  assert.equal(readFileSync(r.backup, 'utf8'), before, 'the backup holds the file as it was');
  assert.equal(dirname(r.backup), dirname(path));
  assert.match(r.backup, /registry\.json\.bak-20261207T101112345Z$/);
  assert.deepEqual(readdirSync(dirname(path)).sort(), ['registry.json', 'registry.json.bak-20261207T101112345Z'], 'no temporary file is left');
});

test('a save over a file changed since it was read is refused, and nothing is written', async () => {
  const path = registryCopy();
  const read = readFileSync(path, 'utf8');
  const edited = fixture();
  edited.seats.light.effort = 'xhigh';
  writeFileSync(path, JSON.stringify(edited, null, 2));
  const now = readFileSync(path, 'utf8');
  const r = writeSeats(path, { hash: registryHash(read), changes: [{ seat: 'ui-author', model: 'claude-opus-5-5', effort: 'high' }] }, await catalog());
  assert.equal(r.ok, false);
  assert.ok(!r.ok && r.stale);
  assert.match(!r.ok ? r.problems.join() : '', /changed since/);
  assert.equal(readFileSync(path, 'utf8'), now);
  assert.deepEqual(readdirSync(dirname(path)), ['registry.json']);

  const invalid = writeSeats(path, { hash: registryHash(now), changes: [{ seat: 'ui-author', model: 'claude-opus-5-5', effort: 'low' }] }, await catalog());
  assert.ok(!invalid.ok && !invalid.stale);
  assert.equal(readFileSync(path, 'utf8'), now, 'a refused change writes nothing');
  assert.deepEqual(readdirSync(dirname(path)), ['registry.json']);
});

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

test('the Seats view lists each seat, the work types using it, and the models BB reports per provider', async () => {
  const path = registryCopy();
  const { harness, rpc, providers } = await host(path);
  try {
    const v = await rpc<SeatsView>('seats.get');
    assert.equal(v.ok, true);
    assert.equal(v.hash, registryHash(readFileSync(path, 'utf8')));
    assert.equal(v.effortFloor, 'high');
    const ui = v.seats.find(s => s.name === 'ui-author')!;
    assert.deepEqual({ ...ui }, { name: 'ui-author', provider: 'claude-code', model: 'claude-opus-5-5', effort: 'max', pool: 'claude', serviceTier: null, subagents: null, floor: 'high', work: ['ui', 'ui-small', 'ui-revamp-pair'] });
    assert.deepEqual(v.seats.find(s => s.name === 'lead')!.subagents, { model: 'claude-opus-5-5', effort: 'high' });
    assert.deepEqual(v.providers.map(p => [p.id, p.pool, p.error, p.models.map(m => m.model)]), [
      ['claude-code', 'claude', null, ['claude-opus-5-5', 'claude-fable-5-2', 'claude-sonnet-5-5', 'claude-haiku-5-5']],
      ['codex', 'codex', null, ['gpt-6.2-astra', 'gpt-6.2-sol']],
    ]);
    assert.deepEqual(v.providers[0]!.models[0], { model: 'claude-opus-5-5', label: 'Opus 5.5', efforts: ['low', 'medium', 'high', 'xhigh', 'ultracode', 'max'] });
    assert.deepEqual(providers.reads.sort(), ['claude-code', 'codex'], 'models are asked of BB for each provider the registry names');
  } finally { await harness.lifecycle.dispose(); }
});

test('saving from the page writes the file and answers with the new view; a stale page is refused', async () => {
  const path = registryCopy();
  const { harness, rpc } = await host(path);
  try {
    const v = await rpc<SeatsView>('seats.get');
    const saved = await rpc<{ ok: true; view: SeatsView }>('seats.save', { hash: v.hash, changes: [{ seat: 'ui-author', model: 'claude-opus-5-5', effort: 'high' }] });
    assert.equal(saved.ok, true, JSON.stringify(saved));
    assert.equal(saved.view.seats.find(s => s.name === 'ui-author')!.effort, 'high');
    assert.equal(saved.view.hash, registryHash(readFileSync(path, 'utf8')));
    assert.equal(loadRegistry(path).seats['ui-author']!.effort, 'high');
    assert.equal(readdirSync(dirname(path)).filter(f => f.includes('.bak-')).length, 1);

    const again = await rpc<{ ok: false; problems: string[]; stale: boolean }>('seats.save', { hash: v.hash, changes: [{ seat: 'light', model: 'claude-sonnet-5-5', effort: 'xhigh' }] });
    assert.deepEqual([again.ok, again.stale], [false, true], 'the page read the file before the last save');
    assert.equal(loadRegistry(path).seats.light!.effort, 'high');

    const free = await rpc<{ ok: false; problems: string[] }>('seats.save', { hash: saved.view.hash, changes: [{ seat: 'light', model: 'claude-sonnet-9', effort: 'high' }] });
    assert.equal(free.ok, false);
    assert.match(free.problems.join(), /claude-sonnet-9 is not a model BB lists/);
  } finally { await harness.lifecycle.dispose(); }
});

test('with no readable registry the Seats view says why and a save writes nothing', async () => {
  const { harness, rpc } = await host('/nonexistent/registry.json');
  try {
    const v = await rpc<SeatsView>('seats.get');
    assert.equal(v.ok, false);
    assert.match(v.error ?? '', /Cannot read the registry/);
    const r = await rpc<{ ok: boolean }>('seats.save', { hash: 'x', changes: [{ seat: 'ui-author', model: 'claude-opus-5-5', effort: 'high' }] });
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
    const saved = await t.rpc<{ ok: boolean; problems?: string[] }>('seats.save', { hash: v.hash, changes: [{ seat: 'ui-author', model: 'claude-fable-5-2', effort: 'high' }] });
    assert.equal(saved.ok, true, saved.problems?.join());

    const second = await startUi('Polish the dashboard footer #ui');
    assert.deepEqual([second.model, second.reasoningLevel], ['claude-fable-5-2', 'high']);
    const rows = t.rows<{ model: string; effort: string }>('SELECT model, effort FROM bot_starts ORDER BY sent_at');
    assert.deepEqual(rows.map(r => [r.model, r.effort]), [['claude-opus-5-5', 'max'], ['claude-fable-5-2', 'high']], 'the first run keeps the model it started with');
  } finally { await t.stop(); }
});

test('the page offers each seat the models BB lists by provider and the efforts its floor and model allow', async () => {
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

    assert.deepEqual(seatChanges(v, { 'ui-author': { model: 'claude-opus-5-5', effort: 'high' }, light: { model: 'claude-sonnet-5-5', effort: 'high' } }),
      [{ seat: 'ui-author', model: 'claude-opus-5-5', effort: 'high' }], 'an unchanged seat is not sent');
  } finally { await harness.lifecycle.dispose(); }
});
