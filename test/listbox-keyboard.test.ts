/**
 * FV-39 (NM-3563): keyboard navigation in a long kit Listbox keeps the active option in view. Found
 * by review read 1 of PR #6: in a 32-project list, 20 Down presses left the list unscrolled and Enter
 * picked an option nobody could see. Every Listbox in the plugin is this one component.
 *
 * The fake DOM has no layout, so this file gives it the least that a list needs: every row of the
 * menu is 32 px tall, the menu shows 288 px (`max-h-72`), and `scrollIntoView({ block: 'nearest' })`
 * scrolls the menu as a browser does. An option is shown when its whole row is inside the menu.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { FakeEvent, installDom, type FakeElement } from './fakes/dom.ts';

const document = installDom();
const { act, createElement, useState } = await import('react');
const { createRoot } = await import('react-dom/client');
const { Listbox } = await import('../src/ui/kit.tsx');

const ROW = 32;
const VIEW = 288;
const menuOf = (el: FakeElement) => {
  for (let n: FakeElement | null = el; n; n = n.parentNode as FakeElement | null) if (n.getAttribute?.('role') === 'listbox') return n;
  return null;
};
const rowOf = (menu: FakeElement, el: FakeElement) => menu.findAll(e => e.localName === 'li').indexOf(el);
const proto = Object.getPrototypeOf(document.createElement('li')) as { scrollIntoView?: (options?: ScrollIntoViewOptions) => void };
proto.scrollIntoView = function (this: FakeElement, options?: ScrollIntoViewOptions) {
  assert.equal(options?.block, 'nearest', 'only as far as needed');
  assert.equal(options?.behavior ?? 'auto', 'auto', 'no new motion');
  const menu = menuOf(this);
  if (!menu) return;
  const top = rowOf(menu, this) * ROW;
  if (top < menu.scrollTop) menu.scrollTop = top;
  else if (top + ROW > menu.scrollTop + VIEW) menu.scrollTop = top + ROW - VIEW;
};
const isShown = (menu: FakeElement, el: FakeElement) => {
  const top = rowOf(menu, el) * ROW;
  return top >= menu.scrollTop && top + ROW <= menu.scrollTop + VIEW;
};

const PROJECTS = Array.from({ length: 32 }, (_, i) => ({ value: `proj_${i + 1}`, label: `Project ${i + 1}` }));

async function mount(start = '') {
  const container = document.body.appendChild(document.createElement('div'));
  const root = createRoot(container as never);
  const picked: string[] = [];
  function Owner() {
    const [value, setValue] = useState(start);
    return createElement(Listbox<string>, { label: 'Project', value, options: PROJECTS, onChange: v => { picked.push(v); setValue(v); } });
  }
  await act(async () => root.render(createElement(Owner)));
  const trigger = () => container.findAll(e => e.localName === 'button' && e.getAttribute('aria-label') === 'Project')[0]!;
  const menu = () => container.findAll(e => e.getAttribute('role') === 'listbox')[0] ?? null;
  const options = () => menu()!.findAll(e => e.getAttribute('role') === 'option');
  const active = () => options().filter(o => o.getAttribute('class')!.split(' ').includes('bg-accent'));
  const press = (key: string, times = 1) => act(async () => {
    for (let i = 0; i < times; i++) menu()!.dispatchEvent(new FakeEvent('keydown', { bubbles: true, cancelable: true, key }));
  });
  return {
    picked, trigger, menu, options, active, press,
    open: () => act(async () => trigger().click()),
    unmount: () => act(async () => root.unmount()),
  };
}

test('arrowing past the visible options scrolls the active one into view, and Enter picks the option shown', async () => {
  const list = await mount();
  try {
    await list.open();
    const menu = list.menu()!;
    assert.equal(menu.scrollTop, 0);
    // Nine rows fit; the first eight Down presses stay inside them and scroll nothing.
    await list.press('ArrowDown', 8);
    assert.equal(menu.scrollTop, 0);
    // Past the last visible row, the menu follows the active option.
    await list.press('ArrowDown', 12);
    const [active] = list.active();
    assert.equal(active?.textContent, 'Project 21');
    assert.ok(menu.scrollTop > 0, 'the menu scrolled');
    assert.ok(isShown(menu, active!), `Project 21 is in view at scrollTop ${menu.scrollTop}`);
    // Up again, the menu follows back to the top.
    await list.press('ArrowUp', 20);
    assert.equal(list.active()[0]?.textContent, 'Project 1');
    assert.equal(menu.scrollTop, 0);
    await list.press('ArrowDown', 20);
    const shown = list.active()[0]!;
    assert.ok(isShown(menu, shown));
    await list.press('Enter');
    assert.deepEqual(list.picked, ['proj_21']);
    assert.equal(list.menu(), null, 'the menu closed');
    assert.equal(list.trigger().textContent, 'Project 21');
  } finally { await list.unmount(); }
});

test('opening a long list on a chosen option far down shows that option', async () => {
  const list = await mount('proj_26');
  try {
    await list.open();
    const [active] = list.active();
    assert.equal(active?.textContent, 'Project 26');
    assert.ok(isShown(list.menu()!, active!), `Project 26 is in view at scrollTop ${list.menu()!.scrollTop}`);
    await list.press('Enter');
    assert.deepEqual(list.picked, ['proj_26']);
  } finally { await list.unmount(); }
});

test('the last option is reached and shown, and Down stops there', async () => {
  const list = await mount();
  try {
    await list.open();
    await list.press('ArrowDown', 40);
    const [active] = list.active();
    assert.equal(active?.textContent, 'Project 32');
    assert.ok(isShown(list.menu()!, active!));
    assert.equal(list.menu()!.scrollTop, 32 * ROW - VIEW);
  } finally { await list.unmount(); }
});
