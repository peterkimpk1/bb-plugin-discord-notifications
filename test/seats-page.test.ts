/**
 * The Seats page itself, mounted in a DOM (NM-3670 review read 3): each seat saves on its own, and a
 * pool the person picked stays until the provider changes. Saves go through the same write and view
 * the server uses, against a copy of the registry.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { installDom, type FakeElement } from './fakes/dom.ts';
import { loadRegistry, readRegistryFile } from '../src/intake/registry.ts';
import { catalogFrom, seatsView, writeSeats, type SeatChange } from '../src/intake/seats.ts';
import type { SeatsView } from '../src/rpc.ts';
import { fakeProviders } from './fakes/models.ts';
import { registryPath } from './fakes/host.ts';

const document = installDom();
const { act, createElement } = await import('react');
const { createRoot } = await import('react-dom/client');
const { ApiContext } = await import('../src/ui/api.ts');
const { SeatsPage } = await import('../src/ui/SeatsPage.tsx');

/** Mounts the page on a registry copy. `saves` is every change list the page sent. */
async function mount(registry: Record<string, any>) {
  const path = join(realpathSync(mkdtempSync(join(tmpdir(), 'discord-seats-page-'))), 'registry.json');
  writeFileSync(path, JSON.stringify(registry, null, 2));
  const catalog = await catalogFrom(fakeProviders().area);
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
  const render = () => root.render(createElement(ApiContext.Provider, { value: api as never },
    createElement(SeatsPage, { view, onSaved: (v: SeatsView) => { view = v; render(); }, onReload: async () => { view = read(); render(); } })));
  await act(async () => render());

  const byLabel = (label: string) => {
    const [el] = container.findAll(e => e.getAttribute('aria-label') === label);
    assert.ok(el, `no control labelled ${label}`);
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
  return { path, saves, byLabel, pick, shown, save, click, unmount: () => act(async () => root.unmount()) };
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
