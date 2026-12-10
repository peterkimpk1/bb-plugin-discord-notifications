/**
 * The Seats page itself, mounted in a DOM (NM-3670). Review read 7 settled the editing model: one
 * seat is edited at a time, the tab is read-only while a save is in flight, a committed save ends the
 * draft and the tab reads the file again, and a view of another file discards the draft and says so.
 * Also: a pool the person picked stays until the provider changes, Save waits for a draft valid in
 * full on a model BB lists now, a draft outlives an error view, and any seat name works. Saves go
 * through the same write and view the server uses; the Intake page tests run the whole plugin on a
 * fake BB host.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createFakePluginHost } from '@get-bb/plugin-sdk/testing';
import { installDom, type FakeElement } from './fakes/dom.ts';
import { loadRegistry, readRegistryFile } from '../src/intake/registry.ts';
import { catalogFrom, seatsView, writeSeats, type SeatChange } from '../src/intake/seats.ts';
import type { SeatsView } from '../src/rpc.ts';
import { fakeCatalog, fakeProviders, type FakeEntry } from './fakes/models.ts';
import { PETER, registryPath } from './fakes/host.ts';

const document = installDom();
const { act, createElement, useState } = await import('react');
const { createRoot } = await import('react-dom/client');
const { ApiContext } = await import('../src/ui/api.ts');
const { SeatsPage } = await import('../src/ui/SeatsPage.tsx');
const { IntakePage } = await import('../src/ui/IntakePage.tsx');
const { SEATS_START } = await import('../src/ui/seats.ts');
const { default: plugin } = await import('../server.ts');

const registryAt = (registry: Record<string, any>) => {
  const path = join(realpathSync(mkdtempSync(join(tmpdir(), 'discord-seats-page-'))), 'registry.json');
  writeFileSync(path, JSON.stringify(registry, null, 2));
  return path;
};

/** Finds, reads and drives the controls under one container, by their accessible labels. */
function controls(container: FakeElement) {
  const all = (label: string) => container.findAll(e => e.getAttribute('aria-label') === label);
  const byLabel = (label: string) => {
    const [el] = all(label);
    assert.ok(el, `no control labelled ${label}`);
    return el;
  };
  const button = (text: string) => {
    const el = container.findAll(e => e.localName === 'button' && e.textContent.trim() === text)[0];
    assert.ok(el, `no button ${text}`);
    return el;
  };
  const click = (el: FakeElement) => act(async () => el.click());
  const shown = (label: string) => byLabel(label).textContent;
  const pick = async (label: string, option: string) => {
    await click(byLabel(label));
    const list = container.findAll(e => e.getAttribute('role') === 'listbox' && e.getAttribute('aria-label') === label)[0];
    assert.ok(list, `${label} did not open`);
    const choice = list.findAll(e => e.getAttribute('role') === 'option').find(o => o.findAll(s => s.localName === 'span')[1]?.textContent === option);
    assert.ok(choice, `${label} has no option ${option}`);
    await click(choice);
  };
  const save = (seat: string) => byLabel(`Save ${seat}`);
  const text = () => container.textContent;
  /** Lets pending answers land until the page shows what the test waits for. */
  const settle = async (done: () => boolean, ms = 5000) => {
    for (const end = Date.now() + ms; !done();) {
      assert.ok(Date.now() < end, `the page did not settle: ${text().slice(0, 400)}`);
      await act(async () => { await new Promise(r => setTimeout(r, 10)); });
    }
  };
  return { all, byLabel, button, click, shown, pick, save, text, settle };
}

/** Mounts the Seats page on a registry copy. `saves` is every change list the page sent. */
async function mount(registry: Record<string, any>) {
  const first = registryAt(registry);
  let path = first;
  let catalog = await catalogFrom(fakeProviders().area);
  const read = () => seatsView(path, { ...readRegistryFile(path), real: path }, catalog);
  const saves: SeatChange[][] = [];
  const api = {
    call: async (method: string, input: { token: SeatsView['token']; changes: SeatChange[] }) => {
      assert.equal(method, 'seats.save');
      saves.push(input.changes);
      const r = writeSeats(path, { token: input.token!, changes: input.changes }, catalog);
      return r.ok ? { ok: true, token: r.token, view: read(), refreshProblem: null } : { ok: false, stale: r.stale, problems: r.problems };
    },
  };
  const container = document.body.appendChild(document.createElement('div'));
  const root = createRoot(container as never);
  let view = read();
  // The page's state is kept by its owner, as the Intake page does; after a save it reads the file again.
  function Owner() {
    const state = useState(SEATS_START);
    return createElement(SeatsPage, { view, state, onSaved: () => { view = read(); render(); }, onReload: async () => { view = read(); render(); } } as never);
  }
  const render = () => root.render(createElement(ApiContext.Provider, { value: api as never }, createElement(Owner)));
  await act(async () => render());
  return {
    path: first, saves, ...controls(container), unmount: () => act(async () => root.unmount()),
    /** The registry setting now names another file: saves and reads go there. */
    usePath: (next: string) => { path = next; },
    /** The tab reads the registry and BB's models again. */
    refresh: () => act(async () => { view = read(); render(); }),
    /** BB lists these models from now on. */
    useCatalog: async (entries: Record<string, FakeEntry>) => { catalog = await catalogFrom(fakeProviders(entries).area); },
  };
}
const fixture = () => JSON.parse(readFileSync(registryPath, 'utf8')) as Record<string, any>;

test('one seat at a time: an unfinished move holds the other seats until it is discarded, and a save sends only its seat', async () => {
  // No seat uses Codex, so a move to it has no pool until one is picked.
  const reg = fixture();
  for (const name of ['hard-backend', 'chores-reviews']) {
    Object.assign(reg.seats[name], { provider: 'claude-code', model: 'claude-sonnet-5-5', pool: 'claude' });
    delete reg.seats[name].serviceTier;
  }
  const page = await mount(reg);
  const locked = (label: string) => page.byLabel(label).hasAttribute('disabled');
  try {
    await page.pick('ui-author model', 'GPT-6.2 Sol');
    assert.equal(page.shown('ui-author pool'), 'Choose…');
    assert.equal(page.save('ui-author').hasAttribute('disabled'), true, 'an unfinished move cannot be saved');
    assert.equal(locked('light effort'), true, 'another seat cannot start an edit');
    assert.equal(locked('light model'), true);
    assert.match(page.text(), /Save or discard ui-author first/);

    await page.click(page.byLabel('Discard ui-author'));
    assert.equal(page.shown('ui-author model'), 'Opus 5.5');
    await page.pick('light effort', 'xhigh');
    await page.click(page.save('light'));
    assert.deepEqual(page.saves, [[{ seat: 'light', provider: 'claude-code', model: 'claude-sonnet-5-5', effort: 'xhigh', pool: 'claude' }]]);
    assert.equal(loadRegistry(page.path).seats.light!.effort, 'xhigh');
    assert.equal(page.save('light').hasAttribute('disabled'), true, 'the draft ended with the save');

    await page.pick('ui-author model', 'GPT-6.2 Sol');
    await page.pick('ui-author pool', 'codex');
    await page.click(page.save('ui-author'));
    assert.deepEqual(page.saves.at(-1), [{ seat: 'ui-author', provider: 'codex', model: 'gpt-6.2-sol', effort: 'xhigh', pool: 'codex' }]);
    assert.deepEqual([loadRegistry(page.path).seats['ui-author']!.provider, loadRegistry(page.path).seats['ui-author']!.pool], ['codex', 'codex']);
  } finally { await page.unmount(); }
});

test('a pool the person picked stays through model changes on the same provider, and resets only when the provider changes', async () => {
  const page = await mount(fixture());
  try {
    await page.pick('light model', 'GPT-6.2 Sol');
    await page.pick('light pool', 'claude');
    await page.pick('light model', 'Opus 5.5');
    await page.pick('light model', 'GPT-6.2 Astra');
    assert.equal(page.shown('light pool'), 'codex', 'a provider change sets the preset again');
    await page.click(page.byLabel('Discard light'));

    await page.pick('ui-author model', 'GPT-6.2 Sol');
    assert.equal(page.shown('ui-author pool'), 'codex', 'preset to the pool Codex seats use');
    await page.pick('ui-author pool', 'claude');
    await page.pick('ui-author model', 'GPT-6.2 Astra');
    assert.equal(page.shown('ui-author pool'), 'claude', 'another Codex model keeps the picked pool');

    await page.click(page.save('ui-author'));
    assert.deepEqual(page.saves, [[{ seat: 'ui-author', provider: 'codex', model: 'gpt-6.2-astra', effort: 'xhigh', pool: 'claude' }]]);
    assert.equal(loadRegistry(page.path).seats['ui-author']!.pool, 'claude');
  } finally { await page.unmount(); }
});

test('Save waits for a draft valid in full: with no effort the model takes at or above the floor, the row says so and Save stays off', async () => {
  const reg = fixture();
  reg.effortFloorByWork = { ui: 'xhigh' };
  const page = await mount(reg);
  try {
    await page.pick('ui-author model', 'Haiku 5.5');
    assert.match(page.text(), /This model takes no effort at or above the floor/);
    assert.equal(page.save('ui-author').hasAttribute('disabled'), true, 'no effort qualifies');
    await page.click(page.save('ui-author'));
    assert.deepEqual(page.saves, []);
    await page.pick('ui-author model', 'Fable 5.2');
    assert.equal(page.shown('ui-author effort'), 'xhigh', 'the lowest effort the floor allows');
    assert.equal(page.save('ui-author').hasAttribute('disabled'), false);
  } finally { await page.unmount(); }
});

test('a draft lives only on the file it was started on: a reload onto a changed file discards it and names the seat', async () => {
  const page = await mount(fixture());
  try {
    await page.pick('hard-backend effort', 'xhigh');
    // Only a field the page does not edit changes, on the seat being edited.
    const changed = JSON.parse(readFileSync(page.path, 'utf8'));
    changed.seats['hard-backend'].serviceTier = 'fast';
    writeFileSync(page.path, JSON.stringify(changed, null, 2));

    await page.click(page.save('hard-backend'));
    assert.match(page.text(), /changed since/);
    await page.click(page.button('Reload the registry'));
    assert.equal(page.shown('hard-backend effort'), 'high', 'the file as it is now');
    assert.equal(page.save('hard-backend').hasAttribute('disabled'), true);
    assert.match(page.text(), /hard-backend.*discarded/);
    assert.equal(loadRegistry(page.path).seats['hard-backend']!.serviceTier, 'fast', 'the other edit to the file stands');
  } finally { await page.unmount(); }
});

test('a draft never moves to another file: after the registry path changes, a reload discards it', async () => {
  const page = await mount(fixture());
  try {
    await page.pick('light effort', 'xhigh');
    // The setting now names a file with the same seats and different work.
    const other = fixture();
    other.work.triage = ['lead'];
    page.usePath(registryAt(other));

    await page.click(page.save('light'));
    assert.match(page.text(), /changed since/);
    await page.click(page.button('Reload the registry'));
    assert.equal(page.shown('light effort'), 'high');
    assert.equal(page.save('light').hasAttribute('disabled'), true);
    assert.match(page.text(), /light.*discarded/);
    assert.equal(page.saves.length, 1, 'the refused save only');
  } finally { await page.unmount(); }
});

test('Save needs a model BB lists now: a draft on a model BB stopped listing stays, with Save off', async () => {
  const page = await mount(fixture());
  try {
    await page.pick('ui-author model', 'Fable 5.2');
    const catalog = fakeCatalog();
    catalog['claude-code'] = (catalog['claude-code'] as { model: string }[]).filter(m => m.model !== 'claude-fable-5-2') as never;
    await page.useCatalog(catalog);
    await page.refresh();
    assert.equal(page.shown('ui-author model'), 'claude-fable-5-2', 'the same file, so the draft stays');
    assert.equal(page.save('ui-author').hasAttribute('disabled'), true, 'BB does not list Fable now');
    assert.match(page.text(), /BB does not list this model now/);
    await page.click(page.save('ui-author'));
    assert.deepEqual(page.saves, []);
  } finally { await page.unmount(); }
});

/** The whole Intake page on a fake BB host. `hold` delays a seat save before or after the server writes. */
async function intake(path: string) {
  const providers = fakeProviders();
  const fake = createFakePluginHost({
    pluginId: 'discord-notifications',
    settings: { registryPath: path, ownerDiscordUserId: PETER },
    sdk: { projects: { list: async () => [{ id: 'proj_npi', name: 'npi-manager' }] }, providers: providers.area } as never,
  });
  await plugin(fake.bb);
  const held = { before: null as Promise<void> | null, after: null as Promise<void> | null };
  const api = {
    call: async (method: string, input: unknown) => {
      if (method === 'seats.save' && held.before) await held.before;
      const answer = await fake.harness.behavior.callRpc(method, input ?? null);
      if (method === 'seats.save' && held.after) await held.after;
      return answer;
    },
  };
  const hold = (when: 'before' | 'after') => {
    let release!: () => void;
    held[when] = new Promise<void>(r => { release = r; });
    return () => { held[when] = null; release(); };
  };
  const container = document.body.appendChild(document.createElement('div'));
  const root = createRoot(container as never);
  const page = controls(container);
  function Panel() {
    const [subPath, navigate] = useState('seats');
    return createElement(IntakePage, { subPath, navigate });
  }
  const tab = (name: string) => container.findAll(e => e.getAttribute('role') === 'tab' && e.textContent.startsWith(name))[0]!;
  await act(async () => root.render(createElement(ApiContext.Provider, { value: api as never }, createElement(Panel))));
  await page.settle(() => page.all('ui-author effort').length > 0);
  return {
    ...page, hold, providers, tab,
    useFile: (next: string) => act(async () => { await fake.harness.behavior.setSettings({ registryPath: next }); }),
    /** Leaves the Seats tab for People and opens it again, which reads the seats again. */
    reopen: async () => { await page.click(tab('People')); await page.click(tab('Seats')); await page.settle(() => page.all('light effort').length > 0); },
    disabled: (label: string) => page.byLabel(label).hasAttribute('disabled'),
    close: async () => { await act(async () => root.unmount()); await fake.harness.lifecycle.dispose(); },
  };
}

test('one draft at a time: a second seat cannot start an edit, and a save held before its write leaves nothing behind across a tab switch', async () => {
  const path = registryAt(fixture());
  const page = await intake(path);
  try {
    await page.pick('ui-author effort', 'high');
    assert.equal(page.disabled('light effort'), true, 'another seat cannot start an edit');
    assert.match(page.text(), /Save or discard ui-author first/);

    const release = page.hold('before');
    await page.click(page.save('ui-author'));
    await page.reopen();
    assert.equal(page.disabled('light effort'), true, 'the tab is read-only while the save is in flight');
    assert.equal(page.disabled('ui-author effort'), true);
    assert.match(page.text(), /Saving ui-author/);

    release();
    await page.settle(() => !/Saving/.test(page.text()) && page.shown('ui-author effort') === 'high');
    assert.equal(loadRegistry(path).seats['ui-author']!.effort, 'high');
    assert.equal(page.save('ui-author').hasAttribute('disabled'), true, 'the draft ended with the save');
    assert.equal(page.disabled('light effort'), false, 'any seat can be edited again');
    assert.doesNotMatch(page.text(), /discarded/);
  } finally { await page.close(); }
});

test('no draft crosses files: an edit cannot start on another file while a save is answered, and a draft meeting another file is discarded with a message', async () => {
  const a = registryAt(fixture());
  const other = fixture();
  other.seats.light.model = 'claude-fable-5-2';
  const b = registryAt(other);
  const page = await intake(a);
  try {
    await page.pick('ui-author effort', 'high');
    const release = page.hold('after');
    await page.click(page.save('ui-author'));
    await page.settle(() => loadRegistry(a).seats['ui-author']!.effort === 'high');
    await page.useFile(b);
    await page.reopen();
    assert.equal(page.shown('light model'), 'Fable 5.2', 'the other file');
    assert.equal(page.disabled('light effort'), true, 'no edit starts while the save is answered');
    await page.useFile(a);
    release();
    await page.settle(() => !/Saving/.test(page.text()));
    await page.reopen();
    assert.equal(page.shown('light model'), 'Sonnet 5.5');

    // A draft started on one file meets the other: it is discarded, and the tab says so.
    await page.pick('light effort', 'xhigh');
    await page.useFile(b);
    await page.reopen();
    assert.equal(page.shown('light effort'), 'high', 'file b as it is');
    assert.equal(page.save('light').hasAttribute('disabled'), true);
    assert.match(page.text(), /light.*discarded/);
    assert.equal(loadRegistry(a).seats.light!.model, 'claude-sonnet-5-5');
    assert.deepEqual([loadRegistry(b).seats.light!.model, loadRegistry(b).seats.light!.effort], ['claude-fable-5-2', 'high']);
  } finally { await page.close(); }
});

test('a draft outlives an error view: a failed load of the same file keeps it, and it saves after Try again', async () => {
  const path = registryAt(fixture());
  const page = await intake(path);
  try {
    await page.pick('light effort', 'xhigh');
    const from = page.providers.listCalls;
    page.providers.beforeList = n => { if (n === from + 1) throw new Error('BB did not answer'); };
    await page.click(page.tab('People'));
    await page.click(page.tab('Seats'));
    await page.settle(() => /Could not load the seats/.test(page.text()));

    await page.click(page.button('Try again'));
    await page.settle(() => page.all('light effort').length > 0);
    assert.equal(page.shown('light effort'), 'xhigh', 'the same file, so the draft is still there');
    assert.doesNotMatch(page.text(), /discarded/);
    await page.click(page.save('light'));
    await page.settle(() => loadRegistry(path).seats.light!.effort === 'xhigh');
  } finally { await page.close(); }
});

test('a save whose reply is held after its write: the reopened tab is read-only on the written file, and the reply ends the draft', async () => {
  const path = registryAt(fixture());
  const page = await intake(path);
  try {
    await page.pick('ui-author effort', 'high');
    const release = page.hold('after');
    await page.click(page.save('ui-author'));
    await page.settle(() => loadRegistry(path).seats['ui-author']!.effort === 'high');
    await page.reopen();
    assert.equal(page.shown('ui-author effort'), 'high');
    assert.equal(page.disabled('light effort'), true, 'read-only while the save is in flight');
    assert.doesNotMatch(page.text(), /discarded/);

    release();
    await page.settle(() => !/Saving/.test(page.text()) && page.all('light effort').length > 0);
    assert.doesNotMatch(page.text(), /discarded/);
    assert.equal(page.save('ui-author').hasAttribute('disabled'), true, 'the draft ended with the save');
    await page.pick('light effort', 'xhigh');
    await page.click(page.save('light'));
    await page.settle(() => loadRegistry(path).seats.light!.effort === 'xhigh');
    assert.equal(loadRegistry(path).seats['ui-author']!.effort, 'high');
  } finally { await page.close(); }
});

test('a seat named toString shows, saves, and reads back like any other', async () => {
  const name = 'toString';
  const page = await mount(JSON.parse(readFileSync(registryPath, 'utf8').replaceAll('"light"', JSON.stringify(name))));
  try {
    assert.equal(page.shown(`${name} model`), 'Sonnet 5.5');
    await page.pick(`${name} effort`, 'xhigh');
    await page.click(page.save(name));
    assert.deepEqual(page.saves, [[{ seat: name, provider: 'claude-code', model: 'claude-sonnet-5-5', effort: 'xhigh', pool: 'claude' }]]);
    assert.equal(loadRegistry(page.path).seats[name]!.effort, 'xhigh');
    assert.equal(page.shown(`${name} effort`), 'xhigh');
    assert.equal(page.save(name).hasAttribute('disabled'), true);
  } finally { await page.unmount(); }
});

test('each seat shows its fallback list, which takes any model BB lists on any provider it has on, Codex included, and can be added to, reordered and removed before one Save (FV-42)', async () => {
  const four = JSON.parse(readFileSync(new URL('./fixtures/registry-four.json', import.meta.url), 'utf8')) as Record<string, any>;
  const page = await mount(four);
  try {
    // Lead's Fable fallback is shown with its subagents.
    assert.equal(page.shown('lead fallback 1 model'), 'Fable 5.2');
    assert.match(page.text(), /Fallback 1: subagents claude-opus-5-5 · high/);
    await page.click(page.byLabel('Add a fallback to general'));
    await page.pick('general fallback 1 model', 'GPT-6.2 Sol');
    await page.pick('general fallback 1 effort', 'medium');
    await page.click(page.byLabel('Add a fallback to general'));
    await page.pick('general fallback 2 model', 'Sonnet 5.5');
    await page.pick('general fallback 2 effort', 'low');
    await page.click(page.byLabel('Move general fallback 2 up'));
    assert.equal(page.shown('general fallback 1 model'), 'Sonnet 5.5');
    await page.click(page.byLabel('Add a fallback to general'));
    await page.click(page.byLabel('Remove general fallback 3'));
    await page.click(page.save('general'));
    assert.deepEqual(page.saves.at(-1), [{
      seat: 'general', provider: 'claude-code', model: 'claude-opus-5-5', effort: 'high', pool: 'claude',
      fallbacks: [{ provider: 'claude-code', model: 'claude-sonnet-5-5', effort: 'low' }, { provider: 'codex', model: 'gpt-6.2-sol', effort: 'medium' }],
    }]);
    assert.deepEqual(loadRegistry(page.path).seats.general!.fallbacks, [{ provider: 'claude-code', model: 'claude-sonnet-5-5', effort: 'low' }, { provider: 'codex', model: 'gpt-6.2-sol', effort: 'medium' }]);
    // A Neon seat BB does not list here can still change its fallbacks, and keeps its own model.
    await page.click(page.byLabel('Remove hard-backend fallback 1'));
    await page.click(page.save('hard-backend'));
    const hard = loadRegistry(page.path).seats['hard-backend']!;
    assert.deepEqual([hard.provider, hard.model, hard.fallbacks], ['acp-antigravity', 'gemini-4-neon-high', undefined]);
  } finally { await page.unmount(); }
});
