/**
 * The People page's GitHub login box (NM-3730), mounted in a DOM: the owner types the login, a login
 * GitHub would refuse is never sent, an emptied box clears it, and the page sends it in lowercase.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { installDom, type FakeElement } from './fakes/dom.ts';
import type { Overview, PersonView } from '../src/rpc.ts';

const document = installDom();
const { act, createElement } = await import('react');
const { createRoot } = await import('react-dom/client');
const { ApiContext } = await import('../src/ui/api.ts');
const { PeoplePage } = await import('../src/ui/PeoplePage.tsx');

const overview = {
  registry: { ok: true, error: null, path: '', version: 1, seats: [], work: [] },
  jevConfigured: false, threshold: 0.7, learning: { mode: 'propose', minDiscord: 100 }, ownerSet: true, projects: [],
  options: { permissionModes: ['accept-edits'], pullRequest: ['draft'] }, hosts: [],
  bot: { state: 'off', reason: null, user: null, paused: false, startsOn: false, channels: 0, today: {}, starts: {}, roles: { state: 'off', checkedAt: null, servers: [] } },
} as unknown as Overview;
const ana: PersonView = {
  discordUserId: '222222222222222222', name: 'Ana', hostId: null, projectIds: [], githubLogin: 'ana-old',
  ceiling: { seats: [], permissionMode: 'accept-edits', pullRequest: 'draft' }, updatedAt: 1, isOwner: false,
};

async function mount(person: PersonView) {
  const saves: { person: { githubLogin?: string | null } }[] = [];
  const api = {
    call: async (method: string, input: { person: PersonView }) => {
      assert.equal(method, 'people.save');
      saves.push(input as never);
      return { ok: true, person: { ...person, ...input.person, updatedAt: person.updatedAt + 1 } };
    },
  };
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container as never);
  await act(async () => root.render(createElement(ApiContext.Provider, { value: api as never },
    createElement(PeoplePage, { overview, people: [person], selected: person.discordUserId, creating: false, onSelect() {}, onSaved() {}, onRemoved() {}, onCreated() {}, onCancelCreate() {} }))));
  const box = () => {
    const el = container.findAll(e => e.localName === 'input' && e.getAttribute('aria-label') === 'GitHub login')[0];
    assert.ok(el, 'no GitHub login box');
    return el;
  };
  const type = (value: string) => act(async () => {
    const el = box() as unknown as Record<string, unknown>;
    const props = Object.entries(el).find(([k]) => k.startsWith('__reactProps'))?.[1] as { onChange(e: unknown): void };
    el.value = value;
    props.onChange({ target: el, currentTarget: el });
  });
  const button = (text: string) => container.findAll(e => e.localName === 'button' && e.textContent.trim() === text)[0] as FakeElement | undefined;
  const save = () => act(async () => { const b = button('Save'); assert.ok(b, 'no Save button'); b.click(); });
  return { saves, box, type, save, text: () => container.textContent, unmount: () => act(async () => root.unmount()) };
}

test('the GitHub login box shows the stored login and saves what the owner types, in lowercase', async () => {
  const page = await mount(ana);
  try {
    assert.equal(page.box().getAttribute('value') ?? (page.box() as unknown as { value: string }).value, 'ana-old');
    await page.type('Ana-New');
    await page.save();
    assert.equal(page.saves.length, 1);
    assert.equal(page.saves[0]!.person.githubLogin, 'ana-new');
  } finally { await page.unmount(); }
});

test('a login GitHub would refuse is never sent, and says why', async () => {
  const page = await mount(ana);
  try {
    await page.type('bad--name');
    assert.equal(page.box().getAttribute('aria-invalid'), 'true');
    await page.save();
    assert.equal(page.saves.length, 0);
    assert.match(page.text(), /GitHub login/i);
    assert.match(page.text(), /letters, digits and single hyphens/);
  } finally { await page.unmount(); }
});

test('emptying the box clears the login', async () => {
  const page = await mount(ana);
  try {
    await page.type('   ');
    await page.save();
    assert.equal(page.saves[0]!.person.githubLogin, null);
  } finally { await page.unmount(); }
});
