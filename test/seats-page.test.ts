/**
 * The Seats page itself, mounted in a DOM (NM-3670 review reads 3 and 4): each seat saves on its own,
 * a pool the person picked stays until the provider changes, Save waits for a draft that is valid in
 * full, an edit never lands on a newer file, edits outlive an error view, and any seat name works.
 * Saves go through the same write and view the server uses, against a copy of the registry; the
 * Intake page test runs the whole plugin on a fake BB host. Review read 5: an edit lives only on the
 * file it was made on, and Save needs a model BB lists now.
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
const seatsUi = await import('../src/ui/seats.ts');
const { NO_EDITS } = seatsUi;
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
  // The page's edits are kept by its owner, as the Intake page does.
  function Owner() {
    const edits = useState(NO_EDITS);
    return createElement(SeatsPage, { view, edits, onSaved: (v: SeatsView) => { view = v; render(); }, onReload: async () => { view = read(); render(); } } as never);
  }
  const render = () => root.render(createElement(ApiContext.Provider, { value: api as never }, createElement(Owner)));
  await act(async () => render());
  return {
    path: first, saves, ...controls(container), unmount: () => act(async () => root.unmount()),
    /** The registry setting now names another file: saves and reads go there. */
    usePath: (next: string) => { path = next; },
    /** BB lists these models from now on. */
    useCatalog: async (entries: Record<string, FakeEntry>) => { catalog = await catalogFrom(fakeProviders(entries).area); },
  };
}
const fixture = () => JSON.parse(readFileSync(registryPath, 'utf8')) as Record<string, any>;

test('each seat saves on its own: saving one seat sends only it and leaves another seat\'s unfinished move as it was', async () => {
  // No seat uses Codex, so a move to it has no pool until one is picked.
  const reg = fixture();
  for (const name of ['hard-backend', 'chores-reviews']) {
    Object.assign(reg.seats[name], { provider: 'claude-code', model: 'claude-sonnet-5-5', pool: 'claude' });
    delete reg.seats[name].serviceTier;
  }
  const page = await mount(reg);
  try {
    await page.pick('ui-author model', 'GPT-6.2 Sol');
    assert.equal(page.shown('ui-author pool'), 'Choose…');
    assert.equal(page.save('ui-author').hasAttribute('disabled'), true, 'an unfinished move cannot be saved');
    await page.pick('light effort', 'xhigh');
    assert.equal(page.save('light').hasAttribute('disabled'), false);

    await page.click(page.save('light'));
    assert.deepEqual(page.saves, [[{ seat: 'light', provider: 'claude-code', model: 'claude-sonnet-5-5', effort: 'xhigh', pool: 'claude' }]]);
    assert.equal(loadRegistry(page.path).seats.light!.effort, 'xhigh');
    assert.equal(loadRegistry(page.path).seats['ui-author']!.model, 'claude-opus-5-5');
    assert.equal(page.shown('ui-author model'), 'GPT-6.2 Sol', 'the other seat\'s draft is kept');
    assert.equal(page.save('ui-author').hasAttribute('disabled'), true);
    assert.equal(page.save('light').hasAttribute('disabled'), true, 'a saved seat has nothing left to save');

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

test('an edit lives only on the file it was made on: a reload onto a changed file drops every edit and names the seats', async () => {
  const page = await mount(fixture());
  try {
    await page.pick('hard-backend effort', 'xhigh');
    await page.pick('light effort', 'xhigh');
    // Only a field the page does not edit changes, on the seat being edited.
    const changed = JSON.parse(readFileSync(page.path, 'utf8'));
    changed.seats['hard-backend'].serviceTier = 'fast';
    writeFileSync(page.path, JSON.stringify(changed, null, 2));

    await page.click(page.save('hard-backend'));
    assert.match(page.text(), /changed since/);
    await page.click(page.button('Reload the registry'));
    assert.equal(page.shown('hard-backend effort'), 'high', 'the file as it is now');
    assert.equal(page.shown('light effort'), 'high', 'every edit is dropped, not only the changed seat\'s');
    assert.equal(page.save('hard-backend').hasAttribute('disabled'), true);
    assert.equal(page.save('light').hasAttribute('disabled'), true);
    assert.match(page.text(), /hard-backend, light.*discarded/);
    assert.equal(loadRegistry(page.path).seats['hard-backend']!.serviceTier, 'fast', 'the other edit to the file stands');
  } finally { await page.unmount(); }
});

test('an edit never moves to another file: after the registry path changes, a reload drops every edit', async () => {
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

test('Save needs a model BB lists now: an edit kept across one seat\'s save cannot save a model BB stopped listing', async () => {
  const page = await mount(fixture());
  try {
    await page.pick('ui-author model', 'Fable 5.2');
    await page.pick('light effort', 'xhigh');
    const catalog = fakeCatalog();
    catalog['claude-code'] = (catalog['claude-code'] as { model: string }[]).filter(m => m.model !== 'claude-fable-5-2') as never;
    await page.useCatalog(catalog);

    await page.click(page.save('light'));
    assert.equal(loadRegistry(page.path).seats.light!.effort, 'xhigh');
    assert.equal(page.shown('ui-author model'), 'claude-fable-5-2', 'the edit is kept: only this page\'s save changed the file');
    assert.equal(page.save('ui-author').hasAttribute('disabled'), true, 'BB does not list Fable now');
    assert.match(page.text(), /BB does not list this model now/);
    await page.click(page.save('ui-author'));
    assert.equal(page.saves.length, 1);
  } finally { await page.unmount(); }
});

test('edits outlive an error view: a failed refresh after one seat\'s save keeps the other seat\'s edit', async () => {
  const path = registryAt(fixture());
  const providers = fakeProviders();
  const fake = createFakePluginHost({
    pluginId: 'discord-notifications',
    settings: { registryPath: path, ownerDiscordUserId: PETER },
    sdk: { projects: { list: async () => [{ id: 'proj_npi', name: 'npi-manager' }] }, providers: providers.area } as never,
  });
  await plugin(fake.bb);
  const api = { call: (method: string, input: unknown) => fake.harness.behavior.callRpc(method, input ?? null) };
  const container = document.body.appendChild(document.createElement('div'));
  const root = createRoot(container as never);
  const page = controls(container);
  try {
    await act(async () => root.render(createElement(ApiContext.Provider, { value: api as never }, createElement(IntakePage, { subPath: 'seats', navigate: () => {} }))));
    await page.settle(() => page.all('ui-author effort').length > 0);
    await page.pick('ui-author effort', 'high');
    await page.pick('light effort', 'xhigh');

    // The save reads BB's providers once to check; the refresh after it and the reload after that both fail.
    const from = providers.listCalls;
    providers.beforeList = n => { if (n === from + 2 || n === from + 3) throw new Error('BB did not answer'); };
    await page.click(page.save('ui-author'));
    await page.settle(() => /Could not load the seats/.test(page.text()));
    assert.equal(loadRegistry(path).seats['ui-author']!.effort, 'high', 'the save committed');

    await page.click(page.button('Try again'));
    await page.settle(() => page.all('light effort').length > 0);
    assert.equal(page.shown('ui-author effort'), 'high');
    assert.equal(page.save('ui-author').hasAttribute('disabled'), true, 'saved');
    assert.equal(page.shown('light effort'), 'xhigh', 'the other seat\'s edit is still there');
    assert.equal(page.save('light').hasAttribute('disabled'), false);
  } finally { await act(async () => root.unmount()); await fake.harness.lifecycle.dispose(); }
});

test('leaving Seats and coming back while a save awaits its reply keeps the other seat\'s draft', async () => {
  const path = registryAt(fixture());
  const fake = createFakePluginHost({
    pluginId: 'discord-notifications',
    settings: { registryPath: path, ownerDiscordUserId: PETER },
    sdk: { projects: { list: async () => [{ id: 'proj_npi', name: 'npi-manager' }] }, providers: fakeProviders().area } as never,
  });
  await plugin(fake.bb);
  // The server commits at once; its reply to the page waits until the test lets it through.
  let reply!: () => void;
  const replied = new Promise<void>(r => { reply = r; });
  const api = {
    call: async (method: string, input: unknown) => {
      const answer = await fake.harness.behavior.callRpc(method, input ?? null);
      if (method === 'seats.save') await replied;
      return answer;
    },
  };
  const container = document.body.appendChild(document.createElement('div'));
  const root = createRoot(container as never);
  const page = controls(container);
  function Panel() {
    const [subPath, navigate] = useState('seats');
    return createElement(IntakePage, { subPath, navigate });
  }
  const tab = (name: string) => container.findAll(e => e.getAttribute('role') === 'tab' && e.textContent.startsWith(name))[0]!;
  try {
    await act(async () => root.render(createElement(ApiContext.Provider, { value: api as never }, createElement(Panel))));
    await page.settle(() => page.all('ui-author effort').length > 0);
    await page.pick('ui-author effort', 'high');
    await page.pick('light effort', 'xhigh');

    await page.click(page.save('ui-author'));
    await page.settle(() => loadRegistry(path).seats['ui-author']!.effort === 'high');
    await page.click(tab('People'));
    await page.click(tab('Seats'));
    // The new tab reads the file as the save wrote it, before the save's reply arrives.
    await page.settle(() => page.all('light effort').length > 0);
    assert.equal(page.shown('ui-author effort'), 'high');
    assert.equal(page.shown('light effort'), 'xhigh', 'no view discards drafts while a save is in flight');

    reply();
    await page.settle(() => !/Saving…/.test(page.text()));
    assert.equal(page.shown('light effort'), 'xhigh', 'the reply moves the draft to the written file');
    assert.doesNotMatch(page.text(), /discarded/);
    assert.equal(page.save('light').hasAttribute('disabled'), false);
    await page.click(page.save('light'));
    await page.settle(() => loadRegistry(path).seats.light!.effort === 'xhigh');
  } finally { reply(); await act(async () => root.unmount()); await fake.harness.lifecycle.dispose(); }
});

test('once a save is answered: a commit moves the other drafts to the written token, a refusal or an error moves nothing', () => {
  const { afterSave, draftsApply, tokenKey } = seatsUi;
  const t0 = { path: '/r.json', hash: 'a' };
  const t1 = { path: '/r.json', hash: 'b' };
  const draft = { provider: 'claude-code', model: 'claude-sonnet-5-5', effort: 'xhigh', pool: 'claude' };
  const inFlight = { token: tokenKey(t0), drafts: new Map([['ui-author', draft], ['light', draft]]), saving: 'ui-author' };
  const view = { ok: true, token: t1 } as SeatsView;
  assert.equal(draftsApply(view, inFlight), true, 'no view drops drafts while the save is in flight');
  const moved = afterSave(inFlight, 'ui-author', tokenKey(t0), t1);
  assert.deepEqual([moved.token, [...moved.drafts.keys()], moved.saving], [tokenKey(t1), ['light'], null]);
  assert.equal(draftsApply(view, moved), true);
  const refused = afterSave(inFlight, 'ui-author', tokenKey(t0), null);
  assert.deepEqual([refused.token, [...refused.drafts.keys()], refused.saving], [tokenKey(t0), ['ui-author', 'light'], null]);
  assert.equal(draftsApply(view, refused), false, 'after a refusal, a view of another file drops them');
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
