/**
 * Seats on Claude Code and Codex do exactly what main does (NM-3681): what a start sends BB, the dry
 * run's command, the sign-in words, and what the Seats page offers, sends and writes. Every
 * expectation here is main's behaviour, so the suite runs against main too:
 *
 *   sh scripts/parity.sh origin/main test/seats-provider-parity.test.ts
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createFakePluginHost } from '@get-bb/plugin-sdk/testing';
import { installDom, type FakeElement } from './fakes/dom.ts';
import { checkDispatch, parseRegistry, readRegistryFile, RegistryError } from '../src/intake/registry.ts';
import { spawnArgs } from '../src/intake/brief.ts';
import { catalogFrom, readToken, seatsView, writeSeats, type SeatChange } from '../src/intake/seats.ts';
import { loginProblem } from '../src/bot/logins.ts';
import { fakeCatalog, fakeProviders } from './fakes/models.ts';
import { hostSetup, registryPath, until, type Host } from './fakes/host.ts';

const document = installDom();
const { act, createElement, useState } = await import('react');
const { createRoot } = await import('react-dom/client');
const { ApiContext } = await import('../src/ui/api.ts');
const { SeatsPage } = await import('../src/ui/SeatsPage.tsx');
const { SEATS_START, effortOptions } = await import('../src/ui/seats.ts');

const setup = hostSetup(createFakePluginHost as never);
const fixtureText = () => readFileSync(registryPath, 'utf8');
const fixture = () => JSON.parse(fixtureText()) as Record<string, any>;
const registryAt = (registry: Record<string, any> | string) => {
  const path = join(realpathSync(mkdtempSync(join(tmpdir(), 'discord-parity-'))), 'registry.json');
  writeFileSync(path, typeof registry === 'string' ? registry : JSON.stringify(registry, null, 2));
  return path;
};

/** What main sends BB for one start, apart from the brief's words. */
const TITLES: Record<string, string> = { chore: 'Fix the dated marketing test', ui: 'Rebuild the orders table header' };
const sent = (o: { provider: string; model: string; effort: string; m: string; work: string; permissionMode: string }) => ({
  projectId: 'proj_npi',
  title: TITLES[o.work],
  environment: { type: 'host', hostId: 'host_peter', workspace: { type: 'managed-worktree', baseBranch: { kind: 'default' } } },
  providerId: o.provider, model: o.model, reasoningLevel: o.effort, serviceTier: 'default', permissionMode: o.permissionMode,
  executionInputSources: { providerId: 'explicit', model: 'explicit', reasoningLevel: 'explicit', serviceTier: 'explicit', permissionMode: 'explicit' },
  visibility: 'visible',
  pluginMetadata: { discordRequest: o.m, channel: 'factory' },
  // Added by the SDK's fake host for every plugin spawn.
  origin: 'plugin', originPluginId: 'discord-notifications',
});
type Spawn = { input: { type: string; text: string; mentions: unknown[] }[] } & Record<string, unknown>;
const withoutBrief = (s: Spawn) => {
  assert.equal(s.input.length, 1);
  assert.deepEqual([s.input[0]!.type, s.input[0]!.mentions], ['text', []]);
  const { input: _input, ...rest } = s;
  return rest;
};
async function startOne(t: Host, content: string) {
  const before = t.world.spawns.length;
  const m = t.send({ content });
  await until(() => t.repliesIn(m).length === 1);
  assert.equal(t.world.spawns.length, before + 1, t.repliesIn(m)[0]);
  return { m, spawn: withoutBrief(t.world.spawns.at(-1) as Spawn) };
}

for (const [label, edit] of [
  ['the test registry', (_r: Record<string, any>) => {}],
  ['Codex seats with no service tier and a Claude Code seat naming one', (r: Record<string, any>) => {
    delete r.seats['chores-reviews'].serviceTier;
    r.seats['ui-author'].serviceTier = 'fast';
  }],
  ['a Codex seat naming the fast tier', (r: Record<string, any>) => { r.seats['chores-reviews'].serviceTier = 'fast'; }],
] as const) {
  test(`a Claude Code start and a Codex start send BB what main sends, on ${label}`, async () => {
    const reg = fixture();
    edit(reg);
    const t = await setup({ discordStarts: true, registryPath: registryAt(reg), startsAtOnce: 5 }, { runsAtOnce: 5 }, { live: true });
    try {
      const codex = await startOne(t, 'Fix the dated marketing test #chore');
      assert.deepEqual(codex.spawn, sent({ provider: 'codex', model: 'gpt-6.2-sol', effort: 'high', m: codex.m, work: 'chore', permissionMode: 'auto' }));
      const claude = await startOne(t, 'Rebuild the orders table header #ui');
      assert.deepEqual(claude.spawn, sent({ provider: 'claude-code', model: 'claude-opus-5-5', effort: 'max', m: claude.m, work: 'ui', permissionMode: 'auto' }));
    } finally { await t.stop(); }
  });
}

test('the dry run\'s command names the standard tier for Claude Code and Codex seats, as main\'s does', () => {
  const options = { projectId: 'proj_npi', permissionMode: 'accept-edits', title: 't', machine: 'host_peter' };
  const tier = (seat: Parameters<typeof spawnArgs>[0]) => {
    const args = spawnArgs(seat, options);
    return args.slice(args.indexOf('--reasoning-level'), args.indexOf('--permission-mode'));
  };
  assert.deepEqual(tier({ seat: 'ui-author', provider: 'claude-code', model: 'claude-opus-5-5', effort: 'max', shape: 'one-thread' }), ['--reasoning-level', 'max', '--service-tier', 'default']);
  assert.deepEqual(tier({ seat: 'chores-reviews', provider: 'codex', model: 'gpt-6.2-sol', effort: 'high', serviceTier: 'default', shape: 'one-thread' }), ['--reasoning-level', 'high', '--service-tier', 'default']);
  assert.deepEqual(tier({ seat: 'chores-reviews', provider: 'codex', model: 'gpt-6.2-sol', effort: 'high', shape: 'one-thread' }), ['--reasoning-level', 'high', '--service-tier', 'default']);
});

test('a Claude Code or Codex sign-in problem is said in main\'s words', () => {
  const at = (provider: string) => ({ provider, seat: 'ui-author', work: 'ui' });
  const said = (provider: string, status: string | null) => loginProblem(status === null ? null : new Map([[provider, { status: status as 'ready' }]]), at(provider));
  assert.equal(said('claude-code', 'ready'), null);
  assert.equal(said('codex', 'ready'), null);
  assert.deepEqual(['unauthenticated', 'expired', 'not_installed', 'unsupported_version', 'unknown', null].map(s => said('claude-code', s)), [
    'this needs a Claude Code login on your BB machine: ui work runs on the ui-author seat, which uses Claude Code. Sign in there with `claude /login`.',
    'the Claude Code login on your BB machine has expired, and ui work runs on the ui-author seat, which uses Claude Code. Sign in there with `claude /login`.',
    'this needs Claude Code installed and signed in on your BB machine: ui work runs on the ui-author seat, which uses Claude Code.',
    'Claude Code on your BB machine is too old for BB to run, and ui work runs on the ui-author seat, which uses Claude Code. Update it there.',
    'BB cannot tell whether Claude Code is signed in on your BB machine, and ui work runs on the ui-author seat, which uses Claude Code. Sign in there with `claude /login`.',
    'BB could not say whether Claude Code is signed in on your BB machine, and ui work runs on the ui-author seat, which uses Claude Code.',
  ]);
  assert.equal(said('codex', 'expired'), 'the Codex login on your BB machine has expired, and ui work runs on the ui-author seat, which uses Codex. Sign in there with `codex login`.');
  assert.equal(loginProblem(new Map(), at('codex')), 'this needs a Codex login on your BB machine: ui work runs on the ui-author seat, which uses Codex. Sign in there with `codex login`.');
});

/** Mounts the Seats page on a registry file, as the server shows it; `saves` is every request the page sent. */
async function mount(path: string) {
  const catalog = await catalogFrom(fakeProviders().area);
  const read = () => seatsView(path, { ...readRegistryFile(path), real: path }, catalog);
  const saves: unknown[] = [];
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
  /** Each option a listbox offers: its label and its detail. */
  const options = async (label: string) => {
    await click(byLabel(label));
    const list = listOf(label);
    assert.ok(list, `${label} did not open`);
    const out = list.findAll(e => e.getAttribute('role') === 'option').map(o => o.findAll(s => s.localName === 'span').slice(1).map(s => s.textContent).join(' · '));
    await click(byLabel(label));
    assert.equal(listOf(label), undefined, `${label} closed`);
    return out;
  };
  const pick = async (label: string, option: string) => {
    await click(byLabel(label));
    const choice = listOf(label)!.findAll(e => e.getAttribute('role') === 'option').find(o => o.findAll(s => s.localName === 'span')[1]?.textContent === option);
    assert.ok(choice, `${label} has no option ${option}`);
    await click(choice);
  };
  return { saves, byLabel, click, options, pick, shown: (label: string) => byLabel(label).textContent, unmount: () => act(async () => root.unmount()) };
}

const MODELS = [
  'Opus 5.5 · claude-opus-5-5', 'Fable 5.2 · claude-fable-5-2', 'Sonnet 5.5 · claude-sonnet-5-5', 'Haiku 5.5 · claude-haiku-5-5',
  'GPT-6.2 Astra · gpt-6.2-astra', 'GPT-6.2 Sol · gpt-6.2-sol',
];
const EFFORTS: Record<string, string[]> = {
  'Opus 5.5': ['high', 'xhigh', 'max'], 'Fable 5.2': ['high', 'xhigh', 'max'], 'Sonnet 5.5': ['high', 'xhigh', 'max'], 'Haiku 5.5': ['high'],
  'GPT-6.2 Astra': ['high', 'xhigh'], 'GPT-6.2 Sol': ['high', 'xhigh'],
};

test('the Seats page offers Claude Code and Codex seats the models, efforts and pools main offers', async () => {
  const page = await mount(registryAt(fixture()));
  try {
    for (const [seat, provider, other] of [['ui-author', 'Claude Code', 'Codex'], ['hard-backend', 'Codex', 'Claude Code']] as const) {
      const models = await page.options(`${seat} model`);
      assert.deepEqual(models, MODELS.map(m => {
        const [name, id] = m.split(' · ');
        const theirs = (id!.startsWith('gpt-') ? 'Codex' : 'Claude Code') === provider;
        return theirs ? m : `${name} · ${id} · moves the seat to ${other}`;
      }), seat);
      for (const model of Object.keys(EFFORTS)) {
        await page.pick(`${seat} model`, model);
        assert.deepEqual(await page.options(`${seat} effort`), EFFORTS[model], `${seat} on ${model}`);
        const moved = (model.startsWith('GPT') ? 'Codex' : 'Claude Code') !== provider;
        if (moved) {
          assert.deepEqual(await page.options(`${seat} pool`), ['claude', 'codex'], `${seat} moving to ${model}: the registry's pools, and nothing else`);
          assert.equal(page.shown(`${seat} pool`), model.startsWith('GPT') ? 'codex' : 'claude', 'preset to the pool that provider\'s seats use');
        }
      }
      await page.click(page.byLabel(`Discard ${seat}`));
    }
  } finally { await page.unmount(); }
});

test('the Seats page offers a move to an unused Claude Code or Codex the registry\'s pools only, preset to none', async () => {
  const reg = fixture();
  for (const name of ['hard-backend', 'chores-reviews']) {
    Object.assign(reg.seats[name], { provider: 'claude-code', model: 'claude-sonnet-5-5', pool: 'claude' });
    delete reg.seats[name].serviceTier;
  }
  reg.pools = { claude: reg.pools.claude, openai: reg.pools.codex };
  const page = await mount(registryAt(reg));
  try {
    await page.pick('ui-author model', 'GPT-6.2 Sol');
    assert.equal(page.shown('ui-author pool'), 'Choose…');
    assert.deepEqual(await page.options('ui-author pool'), ['claude', 'openai']);
  } finally { await page.unmount(); }
});

test('a Claude Code or Codex seat\'s save sends and writes what main does', async () => {
  const path = registryAt(fixtureText());
  const page = await mount(path);
  const expected = fixture();
  try {
    await page.pick('hard-backend model', 'Fable 5.2');
    await page.pick('hard-backend effort', 'max');
    await page.click(page.byLabel('Save hard-backend'));
    await page.pick('light model', 'GPT-6.2 Astra');
    await page.pick('light effort', 'xhigh');
    await page.click(page.byLabel('Save light'));
    await page.pick('ui-author effort', 'high');
    await page.click(page.byLabel('Save ui-author'));
    assert.deepEqual(page.saves.map(s => (s as { changes: unknown }).changes), [
      [{ seat: 'hard-backend', provider: 'claude-code', model: 'claude-fable-5-2', effort: 'max', pool: 'claude' }],
      [{ seat: 'light', provider: 'codex', model: 'gpt-6.2-astra', effort: 'xhigh', pool: 'codex' }],
      [{ seat: 'ui-author', provider: 'claude-code', model: 'claude-opus-5-5', effort: 'high', pool: 'claude' }],
    ]);
    const { serviceTier: _gone, ...hard } = expected.seats['hard-backend'];
    expected.seats['hard-backend'] = { ...hard, provider: 'claude-code', model: 'claude-fable-5-2', effort: 'max', pool: 'claude' };
    expected.seats.light = { ...expected.seats.light, provider: 'codex', model: 'gpt-6.2-astra', effort: 'xhigh', pool: 'codex', serviceTier: 'default' };
    expected.seats['ui-author'] = { ...expected.seats['ui-author'], effort: 'high' };
    assert.equal(readFileSync(path, 'utf8'), `${JSON.stringify(expected, null, 2)}\n`, 'the file main writes, byte for byte');
  } finally { await page.unmount(); }
});

test('writing Claude Code and Codex seats refuses what main refuses, in main\'s words', async () => {
  const catalog = await catalogFrom(fakeProviders().area);
  const path = registryAt(fixtureText());
  const refused = (change: SeatChange) => {
    const r = writeSeats(path, { token: readToken(path), changes: [change] }, catalog);
    assert.equal(r.ok, false);
    return r.ok ? [] : r.problems;
  };
  const base = { seat: 'ui-author', provider: 'claude-code', model: 'claude-opus-5-5', pool: 'claude' };
  assert.deepEqual(refused({ ...base, effort: 'ultracode' }), ['ultracode is not an effort in the registry (low, medium, high, xhigh, max)']);
  assert.deepEqual(refused({ ...base, effort: 'medium' }), ['seat ui-author: effort medium is below its floor high']);
  assert.deepEqual(refused({ ...base, seat: 'hard-backend', provider: 'codex', model: 'gpt-6.2-astra', effort: 'max', pool: 'codex' }), ['gpt-6.2-astra does not take effort max']);
  assert.deepEqual(refused({ ...base, effort: 'high', pool: 'gemini' }), ['pool gemini is not in the registry (claude, codex)']);
  assert.deepEqual(refused({ ...base, provider: 'codex', model: 'gpt-6.2-sol', effort: 'high', pool: 'codex', seat: 'lead' }),
    ['Registry refused: seat lead: a Codex seat cannot run subagents']);
  assert.equal(readFileSync(path, 'utf8'), fixtureText(), 'nothing was written');
});

// Review read 1 of PR #18, finding 1: on Claude Code and Codex, an effort the registry does not order
// is refused wherever main refuses it, and taken only where main takes it.

test('the reader refuses an effort the registry does not order on a Claude Code or Codex seat, as main does', () => {
  const refused = (edit: (r: Record<string, any>) => void) => {
    const r = fixture();
    edit(r);
    try { parseRegistry(r); } catch (e) { assert.ok(e instanceof RegistryError); return e.message; }
    assert.fail('the registry was taken');
  };
  assert.match(refused(r => { r.seats['chores-reviews'].effort = 'ultra'; }), /seat chores-reviews: effort ultra is below high/);
  assert.match(refused(r => { r.seats['ui-author'].effort = 'none'; }), /seat ui-author: effort none is below high/);
  assert.match(refused(r => { r.seats.lead.subagents.effort = 'ultracode'; }), /seat lead: subagent effort ultracode is below high/);
  assert.match(refused(r => { r.effortByWork.chore = 'ultra'; }), /effortByWork chore: effort ultra is below high/);
  const reg = parseRegistry(fixture());
  assert.deepEqual(checkDispatch(reg, 'chores-reviews', 'chore', 'gpt-6.2-sol', 'ultra'), ['effort ultra is below high']);
  assert.deepEqual(checkDispatch(reg, 'ui-author', 'ui', 'claude-opus-5-5', 'ultracode'), ['effort ultracode is below high']);
});

test('a Codex model BB reports only an effort the registry does not order for is offered no effort, and its save is refused in main\'s words', async () => {
  const codex = fakeCatalog().codex as { model: string; supportedReasoningEfforts: unknown[] }[];
  const nano = { ...codex[0]!, id: 'gpt-6.2-nano', model: 'gpt-6.2-nano', displayName: 'GPT-6.2 Nano', supportedReasoningEfforts: [{ reasoningEffort: 'none', description: '' }] };
  const catalog = await catalogFrom(fakeProviders({ ...fakeCatalog(), codex: [...codex, nano] as never }).area);
  const path = registryAt(fixtureText());
  const view = seatsView(path, { ...readRegistryFile(path), real: path }, catalog);
  for (const name of ['hard-backend', 'ui-author']) assert.deepEqual(effortOptions(view, view.seats.find(s => s.name === name)!, 'codex', 'gpt-6.2-nano'), [], name);
  const r = writeSeats(path, { token: readToken(path), changes: [{ seat: 'hard-backend', provider: 'codex', model: 'gpt-6.2-nano', effort: 'none', pool: 'codex' }] }, catalog);
  assert.deepEqual(r.ok ? [] : r.problems, ['none is not an effort in the registry (low, medium, high, xhigh, max)']);
});

test('with no floor, a Codex seat on an effort the registry does not order starts nothing, as on main', async () => {
  const reg = fixture();
  delete reg.effortFloor;
  reg.seats['chores-reviews'].effort = 'ultra';
  const t = await setup({ discordStarts: true, registryPath: registryAt(reg) }, {}, { live: true });
  try {
    const m = t.send({ content: 'Fix the dated marketing test #chore' });
    await until(() => t.repliesIn(m).length === 1);
    assert.equal(t.world.spawns.length, 0);
    assert.match(t.repliesIn(m)[0]!, /^\*\*Not started\.\*\* Effort ultra is no longer in the registry\./);
  } finally { await t.stop(); }
});

test('a Claude Code or Codex start BB does not confirm is answered in main\'s words', async () => {
  for (const [content, seat] of [['Fix the dated marketing test #chore', 'chores-reviews'], ['Rebuild the orders table header #ui', 'ui-author']] as const) {
    const t = await setup({ discordStarts: true }, {}, { live: true });
    try {
      t.world.bb.spawn = 'error';
      const m = t.send({ content });
      await until(() => t.repliesIn(m).length === 1);
      assert.equal(t.world.spawns.length, 1, seat);
      assert.match(t.repliesIn(m)[0]!, /^\*\*Not confirmed\.\*\* BB did not confirm the start, and reading BB did not show its thread\. It may still have started on your machine `host_peter`\. It will not be started again\. It counts as a run going until BB shows its thread or you clear it; waiting does not free it\. Look in BB for the thread "(?:Fix the dated marketing test|Rebuild the orders table header)"\. If there is none, clear it with `bb discord-notifications clear-start \d+`\.$/, seat);
    } finally { await t.stop(); }
  }
});

test('a typed effort: on a Claude Code or Codex seat starts as main starts it', async () => {
  const t = await setup({ discordStarts: true, startsAtOnce: 5 }, { runsAtOnce: 5 }, { live: true });
  try {
    const codex = await startOne(t, 'Fix the dated marketing test effort:xhigh #chore');
    assert.deepEqual(codex.spawn, sent({ provider: 'codex', model: 'gpt-6.2-sol', effort: 'xhigh', m: codex.m, work: 'chore', permissionMode: 'auto' }));
    const claude = await startOne(t, 'Rebuild the orders table header effort:high #ui');
    assert.deepEqual(claude.spawn, sent({ provider: 'claude-code', model: 'claude-opus-5-5', effort: 'high', m: claude.m, work: 'ui', permissionMode: 'auto' }));
    const low = t.send({ content: 'Fix the dated marketing test effort:medium #chore' });
    await until(() => t.repliesIn(low).length === 1);
    assert.equal(t.world.spawns.length, 2);
    assert.match(t.repliesIn(low)[0]!, /^\*\*No route\.\*\*[^]*effort medium is below high/);
  } finally { await t.stop(); }
});
