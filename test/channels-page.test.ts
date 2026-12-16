/**
 * The Channels page (NM-3860): the server's channels come from the bot's own Discord connection,
 * grouped by category and synced (new, renamed, deleted), intake turns on in one click with sane
 * defaults, and a route is edited in one drawer with pickers and one Save. No channel id is typed.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { installDom, type FakeElement } from './fakes/dom.ts';
import type { ChannelInput } from '../src/intake/channels.ts';
import type { ChannelView, DirectoryView, Overview, PersonView } from '../src/rpc.ts';
import { defaultRoute, routeId, routeProblems, syncChannels } from '../src/ui/channel-sync.ts';

const document = installDom();
const { act, createElement, useState } = await import('react');
const { createRoot } = await import('react-dom/client');
const { ApiContext } = await import('../src/ui/api.ts');
const { ChannelsPage } = await import('../src/ui/ChannelsPage.tsx');

const PETER = '111111111111111111';
const AK = '222222222222222222';
const NEEDED = ['View Channel', 'Read Message History', 'Create Public Threads', 'Send Messages in Threads', 'Add Reactions'];
const ch = (id: string, name: string, category: string | null, missing: string[] = [], kind: 'text' | 'announcement' = 'text') =>
  ({ id, name, label: `#${name}`, missing, kind, category });
const directory = (channels = [
  ch('100000000000000001', 'factory-test', 'Factory'),
  ch('100000000000000002', 'ui', 'Factory'),
  ch('100000000000000003', 'chores', 'Factory'),
  ch('100000000000000004', 'general', 'Team'),
  ch('100000000000000005', 'private', 'Team', NEEDED),
], waiting = 0, senders: DirectoryView['senders'] = []): DirectoryView => ({
  state: 'ready', user: 'factory-bot', inviteUrl: null, needed: NEEDED, waiting, senders,
  guilds: [{ id: '900000000000000001', name: 'NPI Factory', channels }],
});

const overview: Overview = {
  registry: { ok: true, error: null, path: '/r.json', version: 2, seats: [{ name: 'general', provider: 'claude-code', model: 'claude-opus-5-5', effort: 'high' }, { name: 'light', provider: 'claude-code', model: 'claude-sonnet-5-5', effort: 'medium' }], work: [{ key: 'general', seats: ['general'] }] },
  jevConfigured: true, threshold: 0.6, learning: { mode: 'off', minDiscord: 20 }, ownerSet: true,
  projects: [{ id: 'proj_npi', name: 'npi-manager' }, { id: 'proj_other', name: 'other' }],
  options: { permissionModes: ['accept-edits', 'auto', 'full'], pullRequest: ['none', 'draft', 'ready'] },
  hosts: [{ id: 'host_peter', name: 'mini', status: 'connected' }],
  bot: {
    state: 'ready', reason: null, user: 'factory-bot', paused: false, startsOn: true, threadSpawns: { on: false, active: false },
    collaboratorStarts: { on: false, active: false }, channels: 1, today: {}, starts: {}, roles: { state: 'off', checkedAt: null, servers: [] },
  },
  outsideIntake: { total: 0, today: 0 },
};
const people: PersonView[] = [
  { discordUserId: PETER, name: 'Peter', hostId: 'host_peter', projectIds: ['proj_npi'], ceiling: { seats: ['general'], permissionMode: 'auto', pullRequest: 'ready' }, githubLogin: null, updatedAt: 1, isOwner: true },
  { discordUserId: AK, name: 'AK', hostId: null, projectIds: ['proj_npi'], ceiling: { seats: ['general'], permissionMode: 'auto', pullRequest: 'draft' }, githubLogin: null, updatedAt: 1, isOwner: false },
];
const view = (c: ChannelInput, over: Partial<ChannelView> = {}): ChannelView => ({
  ...c, isDefault: false, updatedAt: 5, webhookSet: false, stats: { messages: 0, today: 0, routed: 0, asked: 0, refused: 0 }, ...over,
});
const route = (id: string, name: string, discordChannelId: string, over: Partial<ChannelInput> = {}): ChannelView => view({
  id, name, area: '', projectId: 'proj_npi', otherProjectIds: [], discordChannelId, keywords: [], allowedUserIds: [PETER],
  ceiling: { seats: ['general', 'light'], permissionMode: 'auto', pullRequest: 'draft' }, perUserDailyCap: 3, channelDailyCap: 10,
  unknownSenders: 'silent', runsAtOnce: 1, trigger: 'mention', level: 'full', ...over,
});
const notifications: ChannelView = { ...route('default', 'Default', ''), isDefault: true };

test('the list is the server\'s channels by category; a renamed channel keeps its route, a deleted one is flagged, a new one is marked', () => {
  const routes = [route('factory-test', 'factory-test', '100000000000000001'), route('ui-old', 'ui-old', '100000000000000002'), route('gone', 'gone', '100000000000000099'), notifications];
  const s = syncChannels(directory(), routes, new Set(['100000000000000001', '100000000000000002', '100000000000000004', '100000000000000005']));
  assert.deepEqual(s.groups.map(g => [g.title, g.rows.map(r => r.live!.name)]), [['Factory', ['factory-test', 'ui', 'chores']], ['Team', ['general', 'private']]]);
  assert.deepEqual(s.renamed.map(r => [r.renamedFrom, r.live!.name]), [['ui-old', 'ui']]);
  assert.deepEqual(s.deleted.map(r => r.id), ['gone']);
  assert.deepEqual(s.fresh.map(r => r.live!.name), ['chores']);
  assert.deepEqual(s.unlinked.map(r => r.id), ['default']);
  // The first visit marks nothing new, and a server Discord has not sent yet deletes nothing.
  assert.deepEqual(syncChannels(directory(), routes, null).fresh, []);
  const partial = syncChannels(directory(undefined, 1), routes, null);
  assert.deepEqual(partial.deleted, []);
  assert.deepEqual(partial.unlinked.map(r => r.id), ['gone', 'default']);
  // A bot that is not online lists nothing and deletes nothing.
  const offline = syncChannels({ ...directory(), state: 'stopped' }, routes, null);
  assert.deepEqual([offline.live, offline.groups, offline.deleted, offline.unlinked.length], [false, [], [], routes.length]);
});

test('intake turns on with the default project, every seat, every message and a ready PR, and lists nobody: who is answered is set per person', () => {
  const live = { ...ch('100000000000000003', 'chores', 'Factory'), guild: 'NPI Factory', guildId: '900000000000000001' };
  const made = defaultRoute(live, [{ ...notifications, projectId: 'proj_other' }, route('chores', 'chores', '1')], overview);
  assert.deepEqual(made, {
    id: 'chores-2', name: 'chores', area: '', projectId: 'proj_other', otherProjectIds: [], discordChannelId: '100000000000000003', keywords: [], allowedUserIds: [],
    ceiling: { seats: ['general', 'light'], permissionMode: 'auto', pullRequest: 'ready' }, perUserDailyCap: 3, channelDailyCap: 10,
    unknownSenders: 'silent', runsAtOnce: 20, trigger: 'every', level: 'full',
  });
  assert.equal(routeId('Ünïcode Room!!', new Set()), 'n-code-room');
  assert.equal(routeId('', new Set()), 'channel');
});

test('a route\'s problems say how to fix them, and only a missing project or seat holds Save; nobody is checked per channel but the owner', () => {
  const r = { ...route('x', 'x', '100000000000000005', { allowedUserIds: [AK, '333333333333333333'], projectId: '' }) };
  const live = { ...ch('100000000000000005', 'private', 'Team', NEEDED), guild: 'NPI Factory', guildId: '900000000000000001' };
  const found = routeProblems(r, live, overview, people, 'factory-bot');
  assert.deepEqual(found.map(p => [p.tone, p.blocks ?? false]), [['bad', false], ['bad', true]], 'a stored list of people is not read');
  assert.match(found[0]!.text, /@factory-bot cannot see this channel\. In Discord: Edit Channel, Permissions/);
  const offline = { ...overview, hosts: [{ id: 'host_peter', name: 'mini', status: 'disconnected' as const }] };
  assert.deepEqual(routeProblems(route('y', 'y', '100000000000000001'), null, offline, people, null).map(p => p.text), ['Your machine is offline, so your messages start nothing until it is back.']);
  assert.deepEqual(routeProblems(route('y', 'y', '100000000000000001'), null, overview, people.filter(p => !p.isOwner), null).map(p => p.text), ['You have no People record, so your messages start nothing. Add yourself on the People tab.']);
});

async function mount(routes: ChannelView[], dir: DirectoryView = directory()) {
  const calls: [string, any][] = [];
  const api = {
    call: async (method: string, input: any) => {
      calls.push([method, input]);
      if (method === 'discord.channels') return dir;
      if (method === 'channels.save') return { ok: true, channel: view(input.channel, { updatedAt: 9 }) };
      if (method === 'channels.remove') return { ok: true, problems: [] };
      if (method === 'people.save') return { ok: true, person: { ...input.person, githubLogin: null, updatedAt: 3, isOwner: false } };
      if (method === 'channels.try') return { kind: 'route', headline: 'general → general', jev: [], why: ['Jev reads general'], commands: ["bb thread spawn --title 'Fix the login page' --prompt-file -"] };
      throw new Error(`unexpected ${method}`);
    },
  };
  const container = document.body.appendChild(document.createElement('div'));
  const root = createRoot(container as never);
  let list = routes;
  const added: PersonView[] = [];
  function Page() {
    const [items, setItems] = useState(routes);
    const [selected, setSelected] = useState<string | null>(null);
    list = items;
    return createElement(ChannelsPage, {
      overview, channels: items, people, selected, onSelect: setSelected,
      onSaved: (c: ChannelView) => setItems(xs => (xs.some(x => x.id === c.id) ? xs.map(x => (x.id === c.id ? c : x)) : [...xs, c])),
      onRemoved: (id: string) => setItems(xs => xs.filter(x => x.id !== id)),
      onPersonAdded: (p: PersonView) => { added.push(p); },
    });
  }
  await act(async () => root.render(createElement(ApiContext.Provider, { value: api as never }, createElement(Page))));
  await act(async () => { await new Promise(r => setTimeout(r, 0)); });
  const find = (pred: (e: FakeElement) => boolean) => container.findAll(pred)[0];
  const byLabel = (label: string) => { const el = find(e => e.getAttribute('aria-label') === label); assert.ok(el, `no control labelled ${label}`); return el!; };
  const button = (text: string) => { const el = find(e => e.localName === 'button' && e.textContent.trim() === text); assert.ok(el, `no button ${text}`); return el!; };
  const click = (el: FakeElement) => act(async () => { el.click(); await new Promise(r => setTimeout(r, 0)); });
  return {
    calls, added, list: () => list, byLabel, button, click, text: () => container.textContent, find,
    unmount: () => act(async () => { root.unmount(); document.body.removeChild(container); }),
  };
}

test('the page lists the server\'s channels with a switch each, and no field for a channel id', async () => {
  const page = await mount([route('factory-test', 'factory-test', '100000000000000001'), notifications]);
  try {
    const text = page.text();
    for (const words of ['Factory', 'Team', '#factory-test', '#ui', '#general', 'NPI Factory', 'Intake off', 'npi-manager · when mentioned']) assert.ok(text.includes(words), words);
    assert.doesNotMatch(text, /channel ID|Copy Channel ID/i);
    assert.equal(page.byLabel('Intake in #factory-test').getAttribute('aria-checked'), 'true');
    assert.equal(page.byLabel('Intake in #ui').getAttribute('aria-checked'), 'false');
    assert.ok(page.byLabel('Intake in #private').hasAttribute('disabled'), 'a channel the bot cannot see cannot be turned on');
    assert.match(text, /The bot cannot see this channel/);
  } finally { await page.unmount(); }
});

test('one click turns intake on with the defaults, and turning it off asks first', async () => {
  const page = await mount([notifications]);
  try {
    await page.click(page.byLabel('Intake in #ui'));
    const saved = page.calls.find(c => c[0] === 'channels.save')!;
    assert.deepEqual([saved[1].expectedUpdatedAt, saved[1].channel.id, saved[1].channel.discordChannelId, saved[1].channel.allowedUserIds, saved[1].channel.trigger],
      [null, 'ui', '100000000000000002', [], 'every']);
    assert.equal(page.byLabel('Intake in #ui').getAttribute('aria-checked'), 'true');

    await page.click(page.byLabel('Intake in #ui'));
    assert.ok(!page.calls.some(c => c[0] === 'channels.remove'), 'nothing is removed before the owner confirms');
    assert.match(page.text(), /Turn intake off in #ui\?/);
    await page.click(page.button('Turn off'));
    assert.deepEqual(page.calls.filter(c => c[0] === 'channels.remove').map(c => c[1]), [{ id: 'ui' }]);
    assert.equal(page.byLabel('Intake in #ui').getAttribute('aria-checked'), 'false');
  } finally { await page.unmount(); }
});

test('a route is edited in one drawer with pickers and one Save, and Test shows the run title', async () => {
  const page = await mount([route('factory-test', 'factory-test', '100000000000000001'), notifications]);
  try {
    await page.click(page.find(e => e.localName === 'button' && e.textContent.includes('#factory-test') && e.getAttribute('role') !== 'switch')!);
    assert.ok(page.byLabel('Route for #factory-test'));
    assert.ok(page.button('Save').hasAttribute('disabled'), 'nothing to save yet');
    await page.click(page.find(e => e.getAttribute('role') === 'radio' && e.textContent === 'Every message')!);
    await page.click(page.find(e => e.getAttribute('role') === 'radio' && e.textContent === 'A summary')!);
    assert.doesNotMatch(page.text(), /Pull request limit|Runs at once/, 'no limit on pull requests or runs is offered');
    assert.match(page.text(), /Not saved/);
    await page.click(page.button('Save'));
    const saved = page.calls.filter(c => c[0] === 'channels.save').at(-1)![1];
    assert.equal(saved.expectedUpdatedAt, 5);
    assert.deepEqual([saved.channel.trigger, saved.channel.level], ['every', 'summary']);
    assert.match(page.text(), /npi-manager · every message/);

    await page.click(page.find(e => e.getAttribute('role') === 'tab' && e.textContent === 'Test')!);
    assert.match(page.text(), /Try a message. Nothing is recorded or started/);
    assert.ok(page.find(e => e.localName === 'textarea'));
  } finally { await page.unmount(); }
});

test('renamed and deleted channels are shown with a fix', async () => {
  const page = await mount([route('ui-old', 'ui-old', '100000000000000002'), route('gone', 'gone', '100000000000000099'), notifications]);
  try {
    assert.match(page.text(), /Changed in Discord/);
    assert.match(page.text(), /#ui-old is now #ui/);
    assert.match(page.text(), /#gone is gone from Discord/);
    await page.click(page.button('Use Discord\'s name'));
    const saved = page.calls.find(c => c[0] === 'channels.save')![1];
    assert.deepEqual([saved.channel.id, saved.channel.name], ['ui-old', 'ui']);
    await page.click(page.button('Remove route'));
    assert.deepEqual(page.calls.filter(c => c[0] === 'channels.remove').map(c => c[1]), [{ id: 'gone' }]);
  } finally { await page.unmount(); }
});

test('a route shows who posts in its channel, from the gateway, with what the bot does for each; someone not in People is added in one click', async () => {
  const JORDAN = '333333333333333333';
  const senders = [
    { channelId: '100000000000000001', id: AK, name: 'ak', bot: false, lastAt: 3 },
    { channelId: '100000000000000001', id: JORDAN, name: 'Jordan', bot: false, lastAt: 2 },
    { channelId: '100000000000000001', id: '444444444444444444', name: 'Jordan\'s Claudia', bot: true, lastAt: 2 },
    { channelId: '100000000000000002', id: '555555555555555555', name: 'Elsewhere', bot: false, lastAt: 1 },
  ];
  const page = await mount([route('factory-test', 'factory-test', '100000000000000001'), notifications], directory(undefined, 0, senders));
  try {
    await page.click(page.find(e => e.localName === 'button' && e.textContent.includes('#factory-test') && e.getAttribute('role') !== 'switch')!);
    const who = page.byLabel('Who posts here').textContent;
    assert.match(who, /PeterYouStarts runs on mini/);
    assert.match(who, /AKNo machine in People, so their requests start nothing/, 'a collaborator in People is shown by their People name');
    assert.match(who, /JordanNot in People, so the bot ignores them\./);
    assert.match(who, /Jordan's ClaudiaBotAnother bot/);
    assert.doesNotMatch(who, /Elsewhere/, 'only this channel\'s senders');
    assert.doesNotMatch(page.text(), /Who the bot answers here|Discord user ID/, 'nobody is picked per channel');
    await page.click(page.button('Add to People'));
    assert.deepEqual(page.calls.filter(c => c[0] === 'people.save').map(c => [c[1].person.discordUserId, c[1].person.name, c[1].person.hostId]), [[JORDAN, 'Jordan', null]]);
    assert.deepEqual(page.added.map(p => p.discordUserId), [JORDAN], 'their new record is opened to pick a machine');
  } finally { await page.unmount(); }
});
