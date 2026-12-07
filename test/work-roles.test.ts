/**
 * Work-type roles (NM-3645, Peter 2026-12-07: "can we have the roles added as the tag in discord
 * too?"). The plugin keeps one mentionable role per registry work type and gives each to the bot; a
 * mention of one addresses the bot and names the work, as a typed #tag does. It never touches a role
 * it did not make, and a missing Manage Roles shows in status. On the fake gateway and a fake server's
 * role endpoints; nothing here talks to Discord.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createFakePluginHost } from '@get-bb/plugin-sdk/testing';
import { withWorkRoles } from '../src/bot/gate.ts';
import { BOT_USER } from './fakes/discord.ts';
import { AK, CH, hostSetup, nextId, registryPath, until, type Host } from './fakes/host.ts';

const setup = hostSetup(createFakePluginHost as never);
const GUILD = '710000000000000001';
/** The bot's own managed role, at the top of what it can manage. */
const BOT_ROLE = '710000000000000002';
/** Roles the plugin did not make: one the bot was given by hand, and one named like a work type. */
const DESIGNERS = '710000000000000003';
const THEIR_TRIAGE = '710000000000000004';
const bit = (n: number) => 1n << BigInt(n);
const CHANNEL_PERMS = bit(10) | bit(16) | bit(35) | bit(38) | bit(6);
const MANAGE_ROLES = bit(28);

interface Role { id: string; name: string; position: number; mentionable: boolean; managed: boolean; permissions: string }
interface Write { method: string; path: string; body: Record<string, unknown> | null }

const registryCopy = () => {
  const path = join(mkdtempSync(join(tmpdir(), 'discord-registry-')), 'registry.json');
  writeFileSync(path, readFileSync(registryPath, 'utf8'));
  return path;
};
const editWork = (path: string, edit: (work: Record<string, string[]>) => void) => {
  const r = JSON.parse(readFileSync(path, 'utf8')) as { work: Record<string, string[]> };
  edit(r.work);
  writeFileSync(path, JSON.stringify(r));
};
const WORK = Object.keys((JSON.parse(readFileSync(registryPath, 'utf8')) as { work: Record<string, string[]> }).work);

/**
 * One Discord server with the bot in it, as its role endpoints and the gateway events that follow
 * each change. `manage`: whether the bot's role carries Manage Roles. `refuse`: Discord answers every
 * write with Missing Permissions all the same.
 */
function server(t: Host, o: { manage?: boolean; refuse?: boolean; theirTriage?: boolean } = {}) {
  const roles: Role[] = [
    { id: GUILD, name: '@everyone', position: 0, mentionable: false, managed: false, permissions: String(CHANNEL_PERMS) },
    { id: DESIGNERS, name: 'designers', position: 1, mentionable: true, managed: false, permissions: '0' },
    ...(o.theirTriage ? [{ id: THEIR_TRIAGE, name: 'triage', position: 2, mentionable: false, managed: false, permissions: '0' }] : []),
    { id: BOT_ROLE, name: 'factory-bot', position: 10, mentionable: false, managed: true, permissions: String(o.manage === false ? 0n : MANAGE_ROLES) },
  ];
  // The bot holds its own role and, given by hand, `designers`.
  const held = new Set([BOT_ROLE, DESIGNERS]);
  const writes: Write[] = [];
  const reads: string[] = [];
  const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
  const gatewayRole = (r: Role) => ({ id: r.id, name: r.name, permissions: r.permissions });
  const memberUpdate = () => t.gw.dispatch('GUILD_MEMBER_UPDATE', { guild_id: GUILD, user: { id: BOT_USER.id }, roles: [...held] });
  t.http.control.respond = call => {
    const roleAt = call.path.match(/^\/guilds\/(\d+)\/roles(?:\/(\d+))?$/);
    const give = call.path.match(/^\/guilds\/(\d+)\/members\/(\d+)\/roles\/(\d+)$/);
    if (!roleAt && !give) return undefined;
    if (call.method === 'GET') { reads.push(call.path); return json(roles); }
    writes.push({ method: call.method, path: call.path, body: call.body });
    if (o.refuse) return json({ message: 'Missing Permissions', code: 50013 }, 403);
    if (give) {
      held.add(give[3]!);
      memberUpdate();
      return new Response(null, { status: 204 });
    }
    if (call.method === 'POST') {
      for (const r of roles) if (r.position >= 1) r.position++;
      const role: Role = { id: nextId(), name: String(call.body!.name), position: 1, mentionable: call.body!.mentionable === true, managed: false, permissions: String(call.body!.permissions ?? '0') };
      roles.push(role);
      t.gw.dispatch('GUILD_ROLE_CREATE', { guild_id: GUILD, role: gatewayRole(role) });
      return json(role);
    }
    const role = roles.find(r => r.id === roleAt![2]);
    if (!role) return json({ message: 'Unknown Role', code: 10011 }, 404);
    if (call.method === 'PATCH') {
      Object.assign(role, call.body);
      t.gw.dispatch('GUILD_ROLE_UPDATE', { guild_id: GUILD, role: gatewayRole(role) });
      return json(role);
    }
    roles.splice(roles.indexOf(role), 1);
    held.delete(role.id);
    t.gw.dispatch('GUILD_ROLE_DELETE', { guild_id: GUILD, role_id: role.id });
    return new Response(null, { status: 204 });
  };
  // Discord sends the server once the session is up: its channels, its roles and the bot's own member record.
  t.gw.dispatch('GUILD_CREATE', {
    id: GUILD, name: 'Acme Studio', owner_id: '710000000000000009', roles: roles.map(gatewayRole),
    channels: [{ id: CH, type: 0, name: 'factory', position: 0 }], members: [{ user: { id: BOT_USER.id }, roles: [...held] }],
  });
  const ours = () => roles.filter(r => r.id !== GUILD && r.id !== BOT_ROLE && r.id !== DESIGNERS && r.id !== THEIR_TRIAGE);
  return { roles, held, writes, reads, ours, roleOf: (work: string) => ours().find(r => r.name === work)! };
}

const rolesStatus = async (t: Host) => (await t.status() as unknown as { intake: { bot: { roles: { state: string; servers: { id: string; roles: string[]; missing: string[]; problems: string[] }[] } } } }).intake.bot.roles;
const stateOf = (t: Host, id: string) => t.rows<{ state: string; detail: string }>('SELECT state, detail FROM bot_messages WHERE id=?', id)[0];

test('the plugin makes one mentionable role per registry work type, gives each to the bot and records each by id; a registry addition gets its role, and a removal deletes only the plugin\'s own', async () => {
  const registry = registryCopy();
  const t = await setup({ registryPath: registry }, {}, { rolesTickMs: 20 });
  try {
    const g = server(t);
    await until(async () => (await rolesStatus(t)).servers[0]?.roles.length === WORK.length, 8000);
    const status = await rolesStatus(t);
    assert.equal(status.state, 'ok', JSON.stringify(status));
    assert.deepEqual(g.ours().map(r => r.name).sort(), [...WORK].sort());
    for (const r of g.ours()) {
      assert.equal(r.mentionable, true, `${r.name} autocompletes as @${r.name}`);
      assert.equal(r.permissions, '0', `${r.name} grants nothing`);
      assert.ok(r.position < 10, `${r.name} sits below the bot's own role`);
      assert.ok(g.held.has(r.id), `the bot holds ${r.name}`);
    }
    // Recorded by id, so only these are ever edited or deleted.
    const recorded = t.rows<{ work: string; role_id: string }>('SELECT work, role_id FROM bot_work_roles ORDER BY work');
    assert.deepEqual(recorded.map(r => [r.work, r.role_id]), [...WORK].sort().map(w => [w, g.roleOf(w).id]));

    // A work type added to the registry gets its role at the next look.
    editWork(registry, w => { w.docs = ['light']; });
    await until(() => g.held.has(g.roleOf('docs')?.id ?? 'none'), 8000);
    // And one removed loses the role the plugin made for it, and nothing else.
    const docs = g.roleOf('docs').id;
    editWork(registry, w => { delete w.docs; });
    await until(() => !g.roles.some(r => r.id === docs), 8000);
    assert.equal(t.rows('SELECT 1 FROM bot_work_roles WHERE work=?', 'docs').length, 0);

    // Nothing was written to a role the plugin did not make: not the bot's own, not one it was given, not @everyone.
    for (const w of g.writes) {
      for (const id of [GUILD, BOT_ROLE, DESIGNERS]) assert.ok(!w.path.endsWith(`/roles/${id}`), `${w.method} ${w.path}`);
      if (w.method === 'PUT') assert.match(w.path, new RegExp(`/members/${BOT_USER.id}/roles/`), 'roles go to the bot only');
    }
    assert.deepEqual(g.writes.filter(w => w.method === 'DELETE').map(w => w.path), [`/guilds/${GUILD}/roles/${docs}`]);
    assert.equal(g.writes.filter(w => w.method === 'PATCH').length, 0);
  } finally { await t.stop(); }
});

test('a mention of a work-type role starts that work type with no @bot mention, at the start or the end of the message', async () => {
  const t = await setup({ discordStarts: true, startsAtOnce: 5, startsPerDay: 20 }, { runsAtOnce: 5 }, { live: true, rolesTickMs: 20 });
  try {
    const g = server(t);
    await until(async () => (await rolesStatus(t)).servers[0]?.roles.length === WORK.length, 8000);
    const chore = g.roleOf('chore').id;
    const uiSmall = g.roleOf('ui-small').id;
    // The channel answers only a mention; the role is the only one in either message.
    const sent: [string, string, string][] = [
      [`<@&${chore}> Fix the dated marketing test`, chore, 'chore'],
      [`Tighten the spacing on the dashboard header <@&${uiSmall}>`, uiSmall, 'ui-small'],
    ];
    for (const [content, role, work] of sent) {
      const before = t.world.spawns.length;
      const m = t.send({ content, mentions: [], mention_roles: [role], guild_id: GUILD });
      await until(() => t.repliesIn(m).length === 1, 8000);
      assert.match(t.repliesIn(m)[0]!, new RegExp(`^\\*\\*Started\\.\\*\\* ${work} → `), t.repliesIn(m)[0]);
      assert.equal(t.world.spawns.length, before + 1);
      assert.match((t.world.spawns.at(-1) as { title: string }).title, new RegExp(`^Discord ${work} #factory `));
    }
    // A typed #tag still works beside it.
    const typed = t.send({ content: 'Fix the dated marketing test #chore' });
    await until(() => t.repliesIn(typed).length === 1, 8000);
    assert.match(t.repliesIn(typed)[0]!, /^\*\*Started\.\*\*/);
    // Owner-only still holds for a role mention.
    const theirs = t.send({ content: `<@&${chore}> Fix the dated marketing test`, mentions: [], mention_roles: [chore], guild_id: GUILD, author: { id: AK } });
    await until(() => t.repliesIn(theirs).length === 1, 8000);
    assert.match(t.repliesIn(theirs)[0]!, /^\*\*Dry run\.\*\* Only the owner's messages start runs/);
  } finally { await t.stop(); }
});

test('a role the bot does not hold, or one whose name is not a registry work type, is never a tag; a role of a work type\'s name the plugin did not make is left alone', async () => {
  const t = await setup({}, {}, { rolesTickMs: 20 });
  try {
    const g = server(t, { theirTriage: true });
    // Every work type but triage gets the plugin's role: someone else's `triage` is not taken over or copied.
    await until(async () => (await rolesStatus(t)).servers[0]?.roles.length === WORK.length - 1, 8000);
    const status = await rolesStatus(t);
    assert.equal(status.state, 'problem');
    assert.match(status.servers[0]!.problems.join(' '), new RegExp(`a role named triage \\(${THEIR_TRIAGE}\\) exists that the plugin did not make; it was left alone`));
    assert.ok(!g.ours().some(r => r.name === 'triage'));
    for (const w of g.writes) assert.ok(!w.path.includes(THEIR_TRIAGE), `${w.method} ${w.path}`);

    // Mentioned alone, neither addresses the bot: no reply at all.
    const notHeld = t.send({ content: `<@&${THEIR_TRIAGE}> Sort the incoming bug reports`, mentions: [], mention_roles: [THEIR_TRIAGE], guild_id: GUILD });
    const notWork = t.send({ content: `<@&${DESIGNERS}> Fix the dated marketing test`, mentions: [], mention_roles: [DESIGNERS], guild_id: GUILD });
    await t.drain();
    assert.deepEqual([t.repliesIn(notHeld), t.repliesIn(notWork)], [[], []]);
    assert.equal(stateOf(t, notHeld), undefined, 'not a message the bot reads');
    // With the bot mentioned, such a role stays as typed and names no work.
    const m = t.send({ content: `Fix the dated marketing test <@&${DESIGNERS}>` });
    await until(() => t.repliesIn(m).length === 1, 8000);
    assert.doesNotMatch(t.repliesIn(m)[0]!, /Route: designers/);
  } finally { await t.stop(); }
});

test('without Manage Roles nothing is asked of Discord and status names the permission; a refusal from Discord says the same and breaks nothing', async () => {
  const t = await setup({}, {}, { rolesTickMs: 20 });
  try {
    const g = server(t, { manage: false });
    await until(async () => (await rolesStatus(t)).servers[0]?.missing.length === 1, 8000);
    const status = await rolesStatus(t);
    assert.deepEqual([status.state, status.servers[0]!.missing], ['problem', ['Manage Roles']]);
    assert.deepEqual([g.reads, g.writes], [[], []], 'no role request without the permission');
    // Typed tags keep working.
    const m = t.send({ content: 'Fix the dated marketing test #chore' });
    await until(() => t.repliesIn(m).length === 1, 8000);
    assert.match(t.repliesIn(m)[0]!, /Route: chore → chores-reviews/);
  } finally { await t.stop(); }

  const u = await setup({}, {}, { rolesTickMs: 20 });
  try {
    const g = server(u, { refuse: true });
    await until(async () => (await rolesStatus(u)).servers[0]?.missing.length === 1, 8000);
    assert.equal(g.writes.length, 1, 'the first refusal stops the server\'s work');
    assert.equal(u.rows('SELECT 1 FROM bot_work_roles').length, 0, 'a refused create records nothing');
  } finally { await u.stop(); }
});

test('a work-type role at the start or end of the message is its tag at the end; anywhere else it stays as typed', () => {
  const self = BOT_USER.id;
  const roles = new Map([['1', 'chore'], ['2', 'ui']]);
  assert.equal(withWorkRoles('<@&1> Fix the login', self, roles), 'Fix the login #chore');
  assert.equal(withWorkRoles(`<@${self}> <@&1> Fix the login`, self, roles), 'Fix the login #chore');
  assert.equal(withWorkRoles(`<@&1> <@${self}> Fix the login`, self, roles), 'Fix the login #chore');
  assert.equal(withWorkRoles('Fix the login <@&2>', self, roles), 'Fix the login #ui');
  assert.equal(withWorkRoles('Fix the login #dry <@&1>', self, roles), 'Fix the login #dry #chore');
  assert.equal(withWorkRoles('<@&1> Fix the login <@&2>', self, roles), 'Fix the login #chore #ui', 'two work types: the grammar refuses them as it does two tags');
  assert.equal(withWorkRoles('Fix <@&1> the login', self, roles), 'Fix <@&1> the login');
  assert.equal(withWorkRoles('<@&9> Fix the login', self, roles), '<@&9> Fix the login', 'not a work-type role');
  assert.equal(withWorkRoles(`<@${self}> Fix the login`, self, new Map()), 'Fix the login', 'no role: the bot mention alone comes off, as before');
});

test('the keeper takes back a role whose create answer was lost, makes again one someone deleted, and never adopts a role of that name made at another time', async () => {
  const { default: Database } = await import('better-sqlite3');
  const { migrateLocal } = await import('../src/db.ts');
  const { createLimiter } = await import('../src/discord/limiter.ts');
  const { createRoleKeeper } = await import('../src/bot/roles.ts');
  const db = new Database(':memory:');
  migrateLocal(db as never);
  let clock = Date.now();
  const keeper = createRoleKeeper({ db: db as never, now: () => clock });
  const idAt = (ms: number) => String((BigInt(ms - 1_420_070_400_000) << 22n) + 1n);
  const roles: Role[] = [{ id: GUILD, name: '@everyone', position: 0, mentionable: false, managed: false, permissions: '0' }, { id: BOT_ROLE, name: 'factory-bot', position: 10, mentionable: false, managed: true, permissions: String(MANAGE_ROLES) }];
  let lose = false;
  const writes: string[] = [];
  const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
  const fetch = (async (url: string | URL, init?: RequestInit) => {
    const path = new URL(String(url)).pathname.replace('/api/v10', '');
    const method = init?.method ?? 'GET';
    if (method === 'GET') return json(roles);
    writes.push(`${method} ${path}`);
    if (method === 'POST') {
      const body = JSON.parse(String(init!.body)) as { name: string };
      roles.push({ id: idAt(clock), name: body.name, position: 1, mentionable: true, managed: false, permissions: '0' });
      // Discord made it, and the answer never came back.
      if (lose) return new Response('bad gateway', { status: 502 });
      return json(roles.at(-1));
    }
    return new Response(null, { status: 204 });
  }) as typeof globalThis.fetch;
  const input = (work: string[]) => ({
    http: { token: 'x', limiter: createLimiter(db as never), fetch }, tokenHash: 'h', self: BOT_USER.id, work,
    servers: [{ id: GUILD, name: 'Acme Studio', permissions: MANAGE_ROLES, held: new Map([[BOT_ROLE, 'factory-bot']]) }],
  });
  const row = (work: string) => db.prepare('SELECT role_id FROM bot_work_roles WHERE work=?').get(work) as { role_id: string | null } | undefined;

  lose = true;
  const first = await keeper.sync(input(['chore']), AbortSignal.timeout(5000));
  assert.equal(first.state, 'problem');
  assert.deepEqual(row('chore'), { role_id: null }, 'the lost create is remembered, not forgotten');
  lose = false;
  clock += 1000;
  await keeper.sync(input(['chore']), AbortSignal.timeout(5000));
  const made = roles.find(r => r.name === 'chore')!;
  assert.equal(row('chore')?.role_id, made.id, 'the role it made is taken back');
  assert.equal(roles.filter(r => r.name === 'chore').length, 1, 'and not made twice');

  // Someone deletes the plugin's role: it is made again.
  roles.splice(roles.indexOf(made), 1);
  await keeper.sync(input(['chore']), AbortSignal.timeout(5000));
  assert.notEqual(row('chore')?.role_id, made.id);
  assert.equal(roles.filter(r => r.name === 'chore').length, 1);

  // A lost create for `ui`, and a `ui` someone made an hour later: that one is someone else's and stays so.
  lose = true;
  await keeper.sync(input(['chore', 'ui']), AbortSignal.timeout(5000));
  roles.splice(roles.findIndex(r => r.name === 'ui'), 1);
  roles.push({ id: idAt(clock + 3_600_000), name: 'ui', position: 1, mentionable: false, managed: false, permissions: '0' });
  lose = false;
  const later = await keeper.sync(input(['chore', 'ui']), AbortSignal.timeout(5000));
  assert.equal(row('ui'), undefined);
  assert.match(later.servers[0]!.problems.join(' '), /a role named ui \(\d+\) exists that the plugin did not make; it was left alone/);
  const theirs = roles.find(r => r.name === 'ui')!.id;
  assert.ok(!writes.some(w => w.includes(theirs)), writes.join('\n'));
});
