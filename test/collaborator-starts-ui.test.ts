/**
 * The Intake page's switch for collaborator starts (NM-3455), mounted in a DOM: it says what is on
 * now, asks before turning starts on for collaborators, turns them off in one click, and says when
 * starting runs from Discord is off, so the switch alone starts nothing.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { installDom, type FakeElement } from './fakes/dom.ts';
import type { Overview } from '../src/rpc.ts';

const document = installDom();
const { act, createElement } = await import('react');
const { createRoot } = await import('react-dom/client');
const { ApiContext } = await import('../src/ui/api.ts');
const { CollaboratorStarts } = await import('../src/ui/CollaboratorStarts.tsx');

const bot = (over: Partial<Overview['bot']>): Overview['bot'] => ({
  state: 'ready', reason: null, user: 'factory-bot', paused: false, startsOn: true, threadSpawns: { on: false, active: false },
  collaboratorStarts: { on: false, active: false }, channels: 1, today: {}, starts: {}, roles: { state: 'off', checkedAt: null, servers: [] }, ...over,
});

async function mount(status: Overview['bot']) {
  const calls: [string, unknown][] = [];
  let changed = 0;
  const api = { call: async (method: string, input: { on: boolean }) => { calls.push([method, input]); return { on: input.on }; } };
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container as never);
  await act(async () => root.render(createElement(ApiContext.Provider, { value: api as never },
    createElement(CollaboratorStarts, { bot: status, onChange: () => { changed++; } }))));
  const button = (text: string) => document.body.findAll(e => e.localName === 'button' && e.textContent.trim() === text)[0] as FakeElement | undefined;
  const click = (text: string) => act(async () => { const b = button(text); assert.ok(b, `no ${text} button`); b.click(); });
  return { calls, changed: () => changed, button, click, text: () => document.body.textContent, unmount: () => act(async () => { root.unmount(); document.body.removeChild(container); }) };
}

test('off, the switch says collaborators stay dry run, and turning it on asks first', async () => {
  const page = await mount(bot({}));
  try {
    assert.match(page.text(), /Collaborators: dry run only/);
    await page.click('Let collaborators start runs');
    assert.deepEqual(page.calls, [], 'nothing changes before the owner confirms');
    assert.match(page.text(), /on the machine you assigned them in People/);
    await page.click('Cancel');
    assert.deepEqual(page.calls, []);
    await page.click('Let collaborators start runs');
    await page.click('Turn on');
    assert.deepEqual(page.calls, [['starts.collaborators', { on: true }]]);
    assert.equal(page.changed(), 1);
  } finally { await page.unmount(); }
});

test('on, the switch says so and turns off in one click', async () => {
  const page = await mount(bot({ collaboratorStarts: { on: true, active: true } }));
  try {
    assert.match(page.text(), /Collaborators start runs/);
    await page.click('Turn off');
    assert.deepEqual(page.calls, [['starts.collaborators', { on: false }]]);
    assert.equal(page.changed(), 1);
  } finally { await page.unmount(); }
});

test('on while starting runs from Discord is off, it says nothing starts until that is on too', async () => {
  const page = await mount(bot({ startsOn: false, collaboratorStarts: { on: true, active: false } }));
  try {
    assert.match(page.text(), /Nothing starts until "Start runs from Discord" is on too/);
  } finally { await page.unmount(); }
});
