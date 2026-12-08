/**
 * Work-type roles (NM-3645, Peter 2026-12-07: "can we have the roles added as the tag in discord
 * too?"). The plugin keeps one mentionable role per registry work type and gives each to the bot; a
 * mention of one addresses the bot, and at the end of a message names the work as a typed #tag does.
 * It never touches a role it did not make, deletes none, and a missing Manage Roles shows in status.
 * On the fake gateway and a fake server's role endpoints; nothing here talks to Discord.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createFakePluginHost } from '@get-bb/plugin-sdk/testing';
import { parseMessage } from '../src/intake/parse.ts';
import { SETTLE_MS } from '../src/bot/roles.ts';
import { BOT_USER } from './fakes/discord.ts';
import { sealer } from './fakes/seal.ts';
import { AK, BOT_TOKEN, CH, hostSetup, nextId, registryPath, until, type Host } from './fakes/host.ts';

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
function server(t: Host, o: { manage?: boolean; refuse?: boolean; theirTriage?: boolean; heldTriage?: boolean; holdList?: Promise<void> } = {}) {
  const roles: Role[] = [
    { id: GUILD, name: '@everyone', position: 0, mentionable: false, managed: false, permissions: String(CHANNEL_PERMS) },
    { id: DESIGNERS, name: 'designers', position: 1, mentionable: true, managed: false, permissions: '0' },
    ...(o.theirTriage ? [{ id: THEIR_TRIAGE, name: 'triage', position: 2, mentionable: false, managed: false, permissions: '0' }] : []),
    { id: BOT_ROLE, name: 'factory-bot', position: 10, mentionable: false, managed: true, permissions: String(o.manage === false ? 0n : MANAGE_ROLES) },
  ];
  // The bot holds its own role and, given by hand, `designers`, and with `heldTriage` someone else's `triage`.
  const held = new Set([BOT_ROLE, DESIGNERS, ...(o.heldTriage ? [THEIR_TRIAGE] : [])]);
  const writes: Write[] = [];
  const reads: string[] = [];
  /** Discord refuses to give a role to the bot, as when the role was moved above the bot's own. */
  const gives = { blocked: false };
  const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
  const gatewayRole = (r: Role) => ({ id: r.id, name: r.name, permissions: r.permissions, position: r.position, managed: r.managed });
  const memberUpdate = () => t.gw.dispatch('GUILD_MEMBER_UPDATE', { guild_id: GUILD, user: { id: BOT_USER.id }, roles: [...held] });
  t.http.control.respond = call => {
    const roleAt = call.path.match(/^\/guilds\/(\d+)\/roles(?:\/(\d+))?$/);
    const give = call.path.match(/^\/guilds\/(\d+)\/members\/(\d+)\/roles\/(\d+)$/);
    if (!roleAt && !give) return undefined;
    if (call.method === 'GET') { reads.push(call.path); return o.holdList ? o.holdList.then(() => json(roles)) : json(roles); }
    writes.push({ method: call.method, path: call.path, body: call.body });
    if (o.refuse || (give && gives.blocked)) return json({ message: 'Missing Permissions', code: 50013 }, 403);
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
  const snapshot = () => t.gw.dispatch('GUILD_CREATE', {
    id: GUILD, name: 'Acme Studio', owner_id: '710000000000000009', roles: roles.map(gatewayRole),
    channels: [{ id: CH, type: 0, name: 'factory', position: 0 }], members: [{ user: { id: BOT_USER.id }, roles: [...held] }],
  });
  snapshot();
  const ours = () => roles.filter(r => r.id !== GUILD && r.id !== BOT_ROLE && r.id !== DESIGNERS && r.id !== THEIR_TRIAGE);
  /** Takes a role from the bot, as a server admin does. */
  const revoke = (id: string) => { held.delete(id); memberUpdate(); };
  /** Changes a role as a server admin does in Discord's settings, and tells the gateway. */
  const adminEdit = (id: string, patch: Partial<Role>) => {
    const role = roles.find(r => r.id === id)!;
    Object.assign(role, patch);
    t.gw.dispatch('GUILD_ROLE_UPDATE', { guild_id: GUILD, role: gatewayRole(role) });
  };
  return { roles, held, writes, reads, ours, gives, revoke, adminEdit, snapshot, roleOf: (work: string) => ours().find(r => r.name === work)! };
}

type ServerStatus = { id: string; roles: string[]; missing: string[]; problems: string[]; orphaned: { work: string; roleId: string }[] };
const rolesStatus = async (t: Host) => (await t.status() as unknown as { intake: { bot: { roles: { state: string; servers: ServerStatus[] } } } }).intake.bot.roles;
const stateOf = (t: Host, id: string) => t.rows<{ state: string; detail: string }>('SELECT state, detail FROM bot_messages WHERE id=?', id)[0];

test('the plugin makes one mentionable role per registry work type, gives each to the bot and records each by id; a registry addition gets its role, and a removal deletes nothing: the role stays and status lists it as orphaned (read 1, finding 1)', async () => {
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
    // Recorded by id, so only these are ever edited.
    const recorded = t.rows<{ work: string; role_id: string }>('SELECT work, role_id FROM bot_work_roles ORDER BY work');
    assert.deepEqual(recorded.map(r => [r.work, r.role_id]), [...WORK].sort().map(w => [w, g.roleOf(w).id]));

    // A work type added to the registry gets its role at the next look.
    editWork(registry, w => { w.docs = ['light']; });
    await until(() => g.held.has(g.roleOf('docs')?.id ?? 'none'), 8000);
    // One removed keeps its role, in Discord and on record, and status lists it as orphaned.
    const docs = g.roleOf('docs').id;
    editWork(registry, w => { delete w.docs; });
    await until(async () => (await rolesStatus(t)).servers[0]?.orphaned.length === 1, 8000);
    assert.deepEqual((await rolesStatus(t)).servers[0]!.orphaned, [{ work: 'docs', roleId: docs }]);
    assert.ok(g.roles.some(r => r.id === docs), 'the role is still in the server');
    assert.equal(t.rows('SELECT 1 FROM bot_work_roles WHERE work=? AND role_id=?', 'docs', docs).length, 1);
    // Back in the registry, the same role is its role again: nothing new is made.
    const posts = g.writes.filter(w => w.method === 'POST').length;
    editWork(registry, w => { w.docs = ['light']; });
    await until(async () => (await rolesStatus(t)).servers[0]?.orphaned.length === 0, 8000);
    assert.equal(g.writes.filter(w => w.method === 'POST').length, posts);

    // Nothing was written to a role the plugin did not make: not the bot's own, not one it was given, not @everyone.
    for (const w of g.writes) {
      for (const id of [GUILD, BOT_ROLE, DESIGNERS]) assert.ok(!w.path.endsWith(`/roles/${id}`), `${w.method} ${w.path}`);
      if (w.method === 'PUT') assert.match(w.path, new RegExp(`/members/${BOT_USER.id}/roles/`), 'roles go to the bot only');
    }
    assert.deepEqual(g.writes.filter(w => w.method === 'DELETE'), [], 'no role is ever deleted');
    assert.equal(g.writes.filter(w => w.method === 'PATCH').length, 0);
  } finally { await t.stop(); }
});

test('a work-type role names the work only where a typed tag would, at the end; at the start it only addresses the bot, and in the middle it is not read (read 1, finding 5)', async () => {
  const t = await setup({ discordStarts: true, startsAtOnce: 5, startsPerDay: 20 }, { runsAtOnce: 5 }, { live: true, rolesTickMs: 20 });
  try {
    const g = server(t);
    await until(async () => (await rolesStatus(t)).servers[0]?.roles.length === WORK.length, 8000);
    const chore = g.roleOf('chore').id;
    const uiSmall = g.roleOf('ui-small').id;
    const started = async (content: string, roles: string[], work: string) => {
      const before = t.world.spawns.length;
      const m = t.send({ content, mentions: [], mention_roles: roles, guild_id: GUILD });
      await until(() => t.repliesIn(m).length === 1, 8000);
      assert.match(t.repliesIn(m)[0]!, new RegExp(`^\\*\\*Started\\.\\*\\* ${work} → `), t.repliesIn(m)[0]);
      assert.equal(t.world.spawns.length, before + 1);
      assert.match((t.world.spawns.at(-1) as { title: string }).title, new RegExp(`^Discord ${work} #factory `));
      return m;
    };
    const notStarted = async (content: string, roles: string[]) => {
      const before = t.world.spawns.length;
      const m = t.send({ content, mentions: [], mention_roles: roles, guild_id: GUILD });
      await until(() => t.repliesIn(m).length === 1, 8000);
      assert.equal(t.world.spawns.length, before, t.repliesIn(m)[0]);
      return t.repliesIn(m)[0]!;
    };
    // At the end, with no @bot mention in a channel that answers only a mention: the role is the tag.
    await started(`Tighten the spacing on the dashboard header <@&${uiSmall}>`, [uiSmall], 'ui-small');
    // At the start, it addresses the bot and names nothing: no work tag, no start.
    assert.match(await notStarted(`<@&${chore}> Fix the dated marketing test`, [chore]), /^\*\*Which kind of work is this\?\*\*/, 'asked, as a message with no tag is');
    // At the start beside a typed tag at the end: addressed by the role, the work named by the tag.
    await started(`<@&${uiSmall}> Fix the dated marketing test #chore`, [uiSmall], 'chore');
    // In the middle it is not read, like a tag before the end, even with a tag after it.
    assert.match(await notStarted(`Fix the <@&${chore}> dated marketing test #chore`, [chore]), /It has a tag before its end, so nothing was started[\s\S]*not read, because tags count only at the end of the message: @chore/);
    // A typed #tag still works with the bot mentioned.
    const typed = t.send({ content: 'Fix the dated marketing test #chore' });
    await until(() => t.repliesIn(typed).length === 1, 8000);
    assert.match(t.repliesIn(typed)[0]!, /^\*\*Started\.\*\*/);
    // Owner-only still holds for a role mention.
    const theirs = t.send({ content: `Fix the dated marketing test <@&${chore}>`, mentions: [], mention_roles: [chore], guild_id: GUILD, author: { id: AK } });
    await until(() => t.repliesIn(theirs).length === 1, 8000);
    assert.match(t.repliesIn(theirs)[0]!, /^\*\*Dry run\.\*\* Only the owner's messages start runs/);
  } finally { await t.stop(); }
});

test('a role taken from the bot after the message arrived and before the start neither addresses the bot nor names the work: nothing starts (read 1, finding 6)', async () => {
  const t = await setup({ discordStarts: true, startsAtOnce: 5, startsPerDay: 20 }, { runsAtOnce: 5 }, { live: true, rolesTickMs: 20 });
  try {
    const g = server(t);
    await until(async () => (await rolesStatus(t)).servers[0]?.roles.length === WORK.length, 8000);
    const chore = g.roleOf('chore').id;
    let release!: () => void;
    const held = new Promise<void>(r => { release = r; });
    let reached = false;
    t.world.bb.hostsGate = () => { reached = true; return held; };
    const m = t.send({ content: `Fix the dated marketing test <@&${chore}>`, mentions: [], mention_roles: [chore], guild_id: GUILD });
    await until(() => reached, 8000);
    // An admin takes the role from the bot, and Discord will not let the keeper give it back.
    g.gives.blocked = true;
    const puts = () => g.writes.filter(w => w.method === 'PUT' && w.path.endsWith(`/${chore}`)).length;
    const before = puts();
    g.revoke(chore);
    await until(() => puts() > before, 8000);
    t.world.bb.hostsGate = null;
    release();
    await until(() => !['queued', 'handling', undefined].includes(stateOf(t, m)?.state), 8000);
    assert.equal(t.world.spawns.length, 0, stateOf(t, m)?.detail);
    assert.deepEqual(stateOf(t, m), { state: 'ignored', detail: 'the channel answers only when the bot is mentioned' });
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

test('the grammar reads a work-type role as its tag only in the run of tags at the end; at the opening it names nothing, and anywhere else it is not read (read 1, finding 5)', () => {
  const ctx = { workKeys: ['chore', 'ui'], keywords: [], roles: { '1': 'chore', '2': 'ui', '3': 'gone' } };
  const read = (text: string) => { const r = parseMessage(text, ctx); return { text: r.text, work: r.spec.work, tagged: r.tagged, misplaced: r.misplaced, problems: r.problems }; };
  assert.deepEqual(read('Fix the login <@&1>'), { text: 'Fix the login', work: 'chore', tagged: true, misplaced: [], problems: [] });
  assert.deepEqual(read('Fix the login #dry <@&2>'), { text: 'Fix the login', work: 'ui', tagged: true, misplaced: [], problems: [] });
  assert.deepEqual(read('<@&1> Fix the login'), { text: '<@&1> Fix the login', work: undefined, tagged: false, misplaced: [], problems: [] }, 'the opening mention addresses the bot only');
  assert.deepEqual(read(`<@${BOT_USER.id}> <@&1> Fix the login #ui`), { text: `<@${BOT_USER.id}> <@&1> Fix the login`, work: 'ui', tagged: true, misplaced: [], problems: [] });
  assert.deepEqual(read('Fix <@&1> the login'), { text: 'Fix <@&1> the login', work: undefined, tagged: false, misplaced: ['@chore'], problems: [] }, 'in the middle: not read, and said so');
  assert.deepEqual(read('Fix <@&1> the login #ui').misplaced, ['@chore']);
  assert.equal(read('<@&1> Fix the login <@&2>').work, 'ui', 'the opening one names nothing; the one at the end is the tag');
  assert.match(read('Fix the login <@&1> <@&2>').problems.join(), /work: is given twice/, 'two work types at the end: refused as two tags are');
  assert.deepEqual(read('Fix the login <@&9>'), { text: 'Fix the login <@&9>', work: undefined, tagged: false, misplaced: [], problems: [] }, 'not a role the bot holds');
  assert.equal(read('Fix the login <@&3>').work, undefined, 'a role whose work left the registry');
  assert.equal(parseMessage('Fix the login <@&1>', { workKeys: ['chore'], keywords: [] }).spec.work, undefined, 'no roles given: none is a tag');
});

/**
 * A keeper on its own database against a fake server's role endpoints. `list` holds each role list
 * until it resolves; `lose` makes Discord carry out a create and lose the answer; `refuseGive` makes
 * Discord refuse to give those role ids to the bot.
 */
async function keeperWorld() {
  const { default: Database } = await import('better-sqlite3');
  const { migrateLocal } = await import('../src/db.ts');
  const { createLimiter } = await import('../src/discord/limiter.ts');
  const { createRoleKeeper } = await import('../src/bot/roles.ts');
  const db = new Database(':memory:');
  migrateLocal(db as never);
  const clock = { now: Date.now() };
  const idAt = (ms: number) => String((BigInt(ms - 1_420_070_400_000) << 22n) + BigInt(Math.floor(Math.random() * 4_000_000)));
  const roles: Role[] = [{ id: GUILD, name: '@everyone', position: 0, mentionable: false, managed: false, permissions: '0' }, { id: BOT_ROLE, name: 'factory-bot', position: 10, mentionable: false, managed: true, permissions: String(MANAGE_ROLES) }];
  const o = { lose: false, later: false, list: null as Promise<void> | null, refuseGive: new Set<string>() };
  /** Creates Discord took in and has not carried out yet (`later`). */
  const pending: Role[] = [];
  const writes: string[] = [];
  const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
  const fetch = (async (url: string | URL, init?: RequestInit) => {
    const path = new URL(String(url)).pathname.replace('/api/v10', '');
    const method = init?.method ?? 'GET';
    if (method === 'GET') { const snapshot = JSON.parse(JSON.stringify(roles)) as Role[]; if (o.list) await o.list; return json(snapshot); }
    writes.push(`${method} ${path}`);
    if (method === 'POST') {
      const body = JSON.parse(String(init!.body)) as { name: string };
      const role = { id: idAt(clock.now), name: body.name, position: 1, mentionable: true, managed: false, permissions: '0' };
      // The request timed out on its way, and Discord carries it out later.
      if (o.later) { pending.push(role); return new Response('gateway timeout', { status: 504 }); }
      roles.push(role);
      // Discord made it, and the answer never came back.
      if (o.lose) return new Response('bad gateway', { status: 502 });
      return json(roles.at(-1));
    }
    if (method === 'PUT' && o.refuseGive.has(path.split('/').at(-1)!)) return json({ message: 'Missing Permissions', code: 50013 }, 403);
    return new Response(null, { status: 204 });
  }) as typeof globalThis.fetch;
  const limiter = createLimiter(db as never);
  // `token` stands for a bot token and its hash; `self` for the bot's Discord user.
  const input = (work: string[], current = () => true, token = 'x', self = BOT_USER.id) => ({
    http: { token, limiter, fetch }, tokenHash: `hash-of-${token}`, self, work, current,
    servers: [{ id: GUILD, name: 'Acme Studio', permissions: MANAGE_ROLES, held: new Map([[BOT_ROLE, 'factory-bot']]) }],
  });
  /** The role a bot recorded as its own for `work`; a create whose outcome is not known is a server's hold (`held`), never a role. */
  const row = (work: string) => db.prepare('SELECT role_id FROM bot_work_roles WHERE work=?').get(work) as { role_id: string } | undefined;
  const held = (work: string) => db.prepare('SELECT 1 FROM bot_role_creates WHERE guild_id=? AND work=?').get(GUILD, work) !== undefined;
  const keeper = () => createRoleKeeper({ db: db as never, now: () => clock.now });
  const land = () => { roles.push(...pending.splice(0)); };
  return { db, clock, idAt, roles, o, writes, input, row, held, keeper, land };
}
const sync = (k: { sync: (i: never, s: AbortSignal) => Promise<{ state: string; servers: ServerStatus[] }> }, input: unknown) => k.sync(input as never, AbortSignal.timeout(5000));

test('a create whose answer was lost is recorded as unknown and never claimed by name or time; it is made again only once no role of that name is left (read 1, finding 2)', async () => {
  const w = await keeperWorld();
  const k = w.keeper();
  w.o.lose = true;
  const first = await sync(k, w.input(['chore']));
  assert.equal(first.state, 'problem');
  assert.match(first.servers[0]!.problems.join(' '), /the role for chore may or may not have been made/);
  assert.deepEqual([w.row('chore'), w.held('chore')], [undefined, true], 'held as unknown, and no role recorded');
  w.o.lose = false;
  w.clock.now += SETTLE_MS;
  // The lost create did make it: a role named chore made ten minutes ago. It is not taken, and nothing more is made.
  const again = await sync(k, w.input(['chore']));
  assert.deepEqual([w.row('chore'), w.held('chore')], [undefined, true]);
  assert.equal(w.roles.filter(r => r.name === 'chore').length, 1, 'not made twice');
  assert.match(again.servers[0]!.problems.join(' '), /the role for chore may have been made, and a role of that name exists \(\d+\); the plugin does not take it as its own/);
  assert.deepEqual(again.servers[0]!.roles, []);
  const made = w.roles.find(r => r.name === 'chore')!;
  assert.ok(!w.writes.some(x => x.includes(made.id)), 'never edited or given');

  // Someone made a role of that name in the very second the create was lost: still never taken.
  w.roles.splice(w.roles.indexOf(made), 1);
  w.roles.push({ id: w.idAt(w.clock.now - 1000), name: 'chore', position: 1, mentionable: false, managed: false, permissions: '0' });
  await sync(k, w.input(['chore']));
  assert.deepEqual([w.row('chore'), w.held('chore')], [undefined, true]);
  assert.equal(w.writes.filter(x => x.startsWith('POST')).length, 1, 'the one lost create, and no other');

  // With no role of that name left, it is made again, and this answer comes back.
  w.roles.splice(w.roles.findIndex(r => r.name === 'chore'), 1);
  const last = await sync(k, w.input(['chore']));
  assert.equal(w.row('chore')?.role_id, w.roles.find(r => r.name === 'chore')!.id);
  assert.equal(w.held('chore'), false, 'the hold goes once the role is made');
  assert.deepEqual([last.state, last.servers[0]!.roles], ['ok', ['chore']]);
});

test('a role someone deleted is made again, and a role of a work type\'s name someone else made is never taken', async () => {
  const w = await keeperWorld();
  const k = w.keeper();
  await sync(k, w.input(['chore']));
  const made = w.roles.find(r => r.name === 'chore')!;
  w.roles.splice(w.roles.indexOf(made), 1);
  await sync(k, w.input(['chore']));
  assert.notEqual(w.row('chore')?.role_id, made.id);
  assert.equal(w.roles.filter(r => r.name === 'chore').length, 1);
  w.roles.push({ id: w.idAt(w.clock.now), name: 'ui', position: 1, mentionable: false, managed: false, permissions: '0' });
  const theirs = w.roles.at(-1)!.id;
  const later = await sync(k, w.input(['chore', 'ui']));
  assert.equal(w.row('ui'), undefined);
  assert.match(later.servers[0]!.problems.join(' '), /a role named ui \(\d+\) exists that the plugin did not make; it was left alone/);
  assert.ok(!w.writes.some(x => x.includes(theirs)), w.writes.join('\n'));
});

test('two keepers on one database never both make a server\'s roles: a pass claims the server first (read 1, finding 3)', async () => {
  const w = await keeperWorld();
  let release!: () => void;
  w.o.list = new Promise<void>(r => { release = r; });
  const a = sync(w.keeper(), w.input(['chore', 'ui']));
  const b = sync(w.keeper(), w.input(['chore', 'ui']));
  await new Promise(r => setTimeout(r, 50));
  w.o.list = null;
  release();
  const [ra, rb] = await Promise.all([a, b]);
  assert.deepEqual(w.writes.filter(x => x.startsWith('POST')).length, 2, w.writes.join('\n'));
  assert.deepEqual(w.roles.filter(r => r.name === 'chore' || r.name === 'ui').map(r => r.name).sort(), ['chore', 'ui']);
  assert.deepEqual([ra, rb].map(r => r.servers[0]!.problems.some(p => /another pass/.test(p))).sort(), [false, true]);
  // The claim is let go after the pass: the next one works.
  const next = await sync(w.keeper(), w.input(['chore', 'ui']));
  assert.deepEqual([next.state, next.servers[0]!.roles], ['ok', ['chore', 'ui']]);
  // And a claim left by a pass that died lapses.
  w.db.prepare('INSERT INTO bot_role_claims(guild_id,owner,expires_at) VALUES(?,?,?)').run(GUILD, 'dead', w.clock.now + 1000);
  assert.match((await sync(w.keeper(), w.input(['chore']))).servers[0]!.problems.join(), /another pass/);
  w.clock.now += 2000;
  assert.equal((await sync(w.keeper(), w.input(['chore']))).state, 'ok');
});

test('a role of the plugin\'s that gained permissions or sits at or above the bot\'s own is neither given nor called healthy, and Discord refusing one role leaves the others kept (read 1, finding 4)', async () => {
  const w = await keeperWorld();
  const k = w.keeper();
  const add = (work: string, position: number, permissions: string) => {
    const id = w.idAt(w.clock.now);
    w.roles.push({ id, name: work, position, mentionable: true, managed: false, permissions });
    w.db.prepare('INSERT INTO bot_work_roles(bot_id,guild_id,work,role_id) VALUES(?,?,?,?)').run(BOT_USER.id, GUILD, work, id);
    return id;
  };
  const admin = add('chore', 2, '8');
  const above = add('ui', 10, '0');
  const refused = add('review', 3, '0');
  const fine = add('planning', 4, '0');
  w.o.refuseGive.add(refused);
  const r = await sync(k, w.input(['chore', 'ui', 'review', 'planning']));
  const s = r.servers[0]!;
  assert.deepEqual(w.writes.filter(x => x.startsWith('PUT')).map(x => x.split('/').at(-1)), [refused, fine], w.writes.join('\n'));
  assert.ok(!w.writes.some(x => x.includes(admin) || x.includes(above)));
  assert.deepEqual([r.state, s.roles, s.missing], ['problem', ['planning'], []], 'one refused role is not a missing Manage Roles');
  assert.match(s.problems.join(' '), new RegExp(`role ${admin} for chore has permissions`));
  assert.match(s.problems.join(' '), new RegExp(`role ${above} for ui is not below the bot's highest role`));
  assert.match(s.problems.join(' '), new RegExp(`role ${refused} for review was not given to the bot`));
});

test('a token cleared in settings while a pass waits on Discord stops the pass: no role write goes out with the old token (read 1, finding 7)', async () => {
  let release!: () => void;
  const t = await setup({}, {}, { rolesTickMs: 20 });
  try {
    const g = server(t, { holdList: new Promise<void>(r => { release = r; }) });
    await until(() => g.reads.length > 0, 8000);
    await t.harness.behavior.setSettings({ discordBotToken: '' });
    release();
    await new Promise(r => setTimeout(r, 300));
    assert.deepEqual(g.writes, [], 'nothing written after the token was cleared');
  } finally { release?.(); await t.stop(); }
});

test('after a create whose outcome is unknown, no create for that work type is sent until it has settled, whichever pass or keeper looks; then a role of that name is never made again or taken (read 2, finding 2)', async () => {
  const w = await keeperWorld();
  w.o.later = true;
  const first = await sync(w.keeper(), w.input(['chore']));
  assert.match(first.servers[0]!.problems.join(' '), /the role for chore may or may not have been made/);
  w.o.later = false;
  // The claim is released, and another keeper lists the roles before Discord has carried out the first create.
  const posts = () => w.writes.filter(x => x.startsWith('POST')).length;
  for (const k of [w.keeper(), w.keeper()]) {
    w.clock.now += 60_000;
    const r = await sync(k, w.input(['chore']));
    assert.equal(posts(), 1, 'no second create while the first may still land');
    assert.match(r.servers[0]!.problems.join(' '), /the role for chore may have been made; no create is sent for it until \d+ more minutes have passed/);
  }
  // It lands. Once settled, the role of that name is reported, never taken, and nothing more is made.
  w.land();
  w.clock.now += SETTLE_MS;
  const settled = await sync(w.keeper(), w.input(['chore']));
  assert.equal(posts(), 1);
  assert.deepEqual([w.roles.filter(r => r.name === 'chore').length, w.row('chore'), w.held('chore')], [1, undefined, true]);
  assert.match(settled.servers[0]!.problems.join(' '), /a role of that name exists/);
});

test('a create that never landed is sent again only once the settle period has passed since it ended', async () => {
  const w = await keeperWorld();
  w.o.later = true;
  await sync(w.keeper(), w.input(['chore']));
  w.o.later = false;
  w.clock.now += SETTLE_MS - 1;
  await sync(w.keeper(), w.input(['chore']));
  assert.equal(w.writes.filter(x => x.startsWith('POST')).length, 1);
  w.clock.now += 1;
  const r = await sync(w.keeper(), w.input(['chore']));
  assert.equal(w.writes.filter(x => x.startsWith('POST')).length, 2);
  assert.deepEqual([r.state, r.servers[0]!.roles, w.row('chore')?.role_id], ['ok', ['chore'], w.roles.find(x => x.name === 'chore')!.id]);
});

test('one rule decides whether a role counts: recorded by the plugin, held, no permissions, not managed, below the bot\'s own; a role that fails it neither addresses the bot nor names the work (read 2, finding 1)', async () => {
  const t = await setup({ discordStarts: true, startsAtOnce: 5, startsPerDay: 20 }, { runsAtOnce: 5 }, { live: true, rolesTickMs: 20 });
  try {
    const g = server(t, { theirTriage: true, heldTriage: true });
    await until(async () => (await rolesStatus(t)).servers[0]?.roles.length === WORK.length - 1, 8000);
    const unanswered = async (role: string, why: string) => {
      await t.drain();
      const m = t.send({ content: `Fix the dated marketing test <@&${role}>`, mentions: [], mention_roles: [role], guild_id: GUILD });
      await t.drain();
      assert.deepEqual([t.repliesIn(m), stateOf(t, m)], [[], undefined], why);
    };
    // Someone else's role named after a work type, held by the bot: not recorded, so it does not count.
    await unanswered(THEIR_TRIAGE, 'a role the plugin did not make');
    const chore = g.roleOf('chore').id;
    const review = g.roleOf('review').id;
    const planning = g.roleOf('planning').id;
    g.adminEdit(chore, { permissions: '8' });
    await unanswered(chore, 'a role that gained permissions');
    g.adminEdit(review, { position: 10 });
    await unanswered(review, 'a role moved up to the bot\'s own');
    g.adminEdit(planning, { managed: true });
    await unanswered(planning, 'a role an integration manages');
    assert.equal(t.world.spawns.length, 0);
  } finally { await t.stop(); }
});

test('a role that stops counting while its request waits to start starts nothing (read 2, finding 1)', async () => {
  const t = await setup({ discordStarts: true, startsAtOnce: 5, startsPerDay: 20 }, { runsAtOnce: 5 }, { live: true, rolesTickMs: 20 });
  try {
    const g = server(t);
    await until(async () => (await rolesStatus(t)).servers[0]?.roles.length === WORK.length, 8000);
    const chore = g.roleOf('chore').id;
    let release!: () => void;
    const held = new Promise<void>(r => { release = r; });
    let reached = false;
    t.world.bb.hostsGate = () => { reached = true; return held; };
    const m = t.send({ content: `Fix the dated marketing test <@&${chore}>`, mentions: [], mention_roles: [chore], guild_id: GUILD });
    await until(() => reached, 8000);
    // The bot still holds it; an admin gives it Administrator.
    g.adminEdit(chore, { permissions: '8' });
    // Messages wait behind the held one, so the gateway event is given time instead of a sentinel.
    await new Promise(r => setTimeout(r, 300));
    t.world.bb.hostsGate = null;
    release();
    await until(() => !['queued', 'handling', undefined].includes(stateOf(t, m)?.state), 8000);
    assert.equal(t.world.spawns.length, 0, stateOf(t, m)?.detail);
    assert.deepEqual(stateOf(t, m), { state: 'ignored', detail: 'the channel answers only when the bot is mentioned' });
  } finally { await t.stop(); }
});

test('a work-type role mentioned in the body is found by its id whatever punctuation touches it, and starts nothing (read 2, finding 3)', async () => {
  const ctx = { workKeys: ['chore', 'ui'], keywords: [], roles: { '1': 'chore' } };
  const misplaced = (text: string) => parseMessage(text, ctx).misplaced;
  for (const text of ['Fix (<@&1>) the login #ui', 'Fix the login,<@&1>, #ui', 'Fix the login <@&1>. #ui', 'Fix x<@&1>y the login #ui', 'Fix the login\n><@&1>\n#ui', 'Fix the login #ui <@&1>.']) {
    assert.ok(misplaced(text).includes('@chore'), `${text}: ${misplaced(text).join()}`);
  }
  for (const text of ['<@&1> Fix the login #ui', '<@&1>, Fix the login #ui', `<@${BOT_USER.id}><@&1> Fix the login #ui`, 'Fix the login <@&1>', 'Fix the login #dry <@&1>']) {
    assert.deepEqual(misplaced(text), [], text);
  }

  const t = await setup({ discordStarts: true, startsAtOnce: 5, startsPerDay: 20 }, { runsAtOnce: 5 }, { live: true, rolesTickMs: 20 });
  try {
    const g = server(t);
    await until(async () => (await rolesStatus(t)).servers[0]?.roles.length === WORK.length, 8000);
    const chore = g.roleOf('chore').id;
    for (const content of [`Fix the dated (<@&${chore}>) marketing test #chore`, `Fix the dated marketing test,<@&${chore}> #chore`]) {
      const m = t.send({ content, mentions: [], mention_roles: [chore], guild_id: GUILD });
      await until(() => t.repliesIn(m).length === 1, 8000);
      assert.match(t.repliesIn(m)[0]!, /It has a tag before its end, so nothing was started[\s\S]*@chore/, content);
    }
    assert.equal(t.world.spawns.length, 0);
  } finally { await t.stop(); }
});

test('only role ids are stored with a message: work keys of 41 and 100 characters start from their roles (read 2, finding 4)', async () => {
  const registry = registryCopy();
  const long41 = `docs-${'a'.repeat(36)}`;
  const long100 = `docs-${'b'.repeat(95)}`;
  assert.deepEqual([long41.length, long100.length], [41, 100]);
  editWork(registry, w => { w[long41] = ['chores-reviews']; w[long100] = ['chores-reviews']; });
  const t = await setup({ registryPath: registry, discordStarts: true, startsAtOnce: 5, startsPerDay: 20 }, { runsAtOnce: 5 }, { live: true, rolesTickMs: 20 });
  try {
    const g = server(t);
    await until(async () => (await rolesStatus(t)).servers[0]?.roles.length === WORK.length + 2, 8000);
    for (const work of [long41, long100]) {
      const role = g.roleOf(work).id;
      const m = t.send({ content: `Write the onboarding notes <@&${role}>`, mentions: [], mention_roles: [role], guild_id: GUILD });
      await until(() => t.repliesIn(m).length === 1, 8000);
      assert.match(t.repliesIn(m)[0]!, new RegExp(`^\\*\\*Started\\.\\*\\* ${work} → `), t.repliesIn(m)[0]);
      const stored = t.rows<{ role_mentions: string }>('SELECT role_mentions FROM bot_messages WHERE id=?', m)[0]!.role_mentions;
      assert.deepEqual(JSON.parse(stored), { guildId: GUILD, ids: [role] }, 'ids only, no name');
    }
    assert.equal(t.world.spawns.length, 2);
  } finally { await t.stop(); }
});

test('a directory an older version kept is never resumed: the gateway identifies again, and a role counts once the new session has sent its server (read 3, finding 1)', async () => {
  const t = await setup({}, {}, { rolesTickMs: 20 });
  try {
    const g = server(t);
    await until(async () => (await rolesStatus(t)).servers[0]?.roles.length === WORK.length, 8000);
    const chore = g.roleOf('chore').id;
    // As the version before kept it: a session with no version, and servers with no role positions.
    t.database().prepare("UPDATE bot_directory SET body=json_remove(body,'$.version') WHERE key='session'").run();
    t.database().prepare("UPDATE bot_directory SET body=json_remove(body,'$.roleFacts') WHERE key LIKE 'guild:%'").run();
    const [identified, resumed] = [t.gw.sent(2).length, t.gw.sent(6).length];
    await t.restart();
    await until(() => t.gw.sent(2).length > identified, 8000);
    assert.equal(t.gw.sent(6).length, resumed, 'the stored session was not resumed');
    // Until the new session sends the server, nothing is known of the role and it does not count.
    const early = t.send({ content: `Fix the dated marketing test <@&${chore}>`, mentions: [], mention_roles: [chore], guild_id: GUILD });
    await t.drain();
    assert.deepEqual(t.repliesIn(early), []);
    g.snapshot();
    const m = t.send({ content: `Fix the dated marketing test <@&${chore}>`, mentions: [], mention_roles: [chore], guild_id: GUILD });
    await until(() => t.repliesIn(m).length === 1, 8000);
    assert.match(t.repliesIn(m)[0]!, /Route: chore → chores-reviews/);
  } finally { await t.stop(); }
});

test('a role whose position, or the position of any role the bot holds, is not known does not count: the bot\'s highest role is never guessed (read 3, finding 1)', async () => {
  const { default: Database } = await import('better-sqlite3');
  const { migrateLocal } = await import('../src/db.ts');
  const { createDirectory } = await import('../src/bot/directory.ts');
  const db = new Database(':memory:') as never as import('../src/db.ts').Db;
  migrateLocal(db as never);
  const dir = createDirectory(db, sealer([], []));
  const WORK_ROLE = '710000000000000005';
  dir.apply('h', 'READY', { session_id: 's1', guilds: [{ id: GUILD }] }, BOT_USER.id);
  const create = (botRole: Record<string, unknown>) => dir.apply('h', 'GUILD_CREATE', {
    id: GUILD, name: 'Acme Studio', owner_id: '710000000000000009',
    roles: [{ id: GUILD, name: '@everyone', permissions: '0', position: 0 }, botRole, { id: WORK_ROLE, name: 'chore', permissions: '0', position: 1, managed: false }],
    channels: [{ id: CH, type: 0, name: 'factory', position: 0 }], members: [{ user: { id: BOT_USER.id }, roles: [BOT_ROLE, WORK_ROLE] }],
  }, BOT_USER.id);
  create({ id: BOT_ROLE, name: 'factory-bot', permissions: String(MANAGE_ROLES), managed: true });
  assert.equal(dir.roleFacts('h', GUILD, WORK_ROLE), null, 'the bot\'s own role came with no position');
  create({ id: BOT_ROLE, name: 'factory-bot', permissions: String(MANAGE_ROLES), managed: true, position: 10 });
  assert.deepEqual(dir.roleFacts('h', GUILD, WORK_ROLE), { role: { id: WORK_ROLE, name: 'chore', position: 1, managed: false, permissions: '0' }, held: true, top: 10 });
});

test('a role\'s record and a create still settling belong to the bot user, not its token: a new token keeps both, and another bot starts clean (read 3, finding 2)', async () => {
  const w = await keeperWorld();
  w.o.later = true;
  await sync(w.keeper(), w.input(['chore'], () => true, 'token-1'));
  w.o.later = false;
  const posts = () => w.writes.filter(x => x.startsWith('POST')).length;
  // The token is reset in the developer portal: the same bot, a new token, inside the settle period.
  w.clock.now += 60_000;
  const rotated = await sync(w.keeper(), w.input(['chore'], () => true, 'token-2'));
  assert.equal(posts(), 1, 'the hold holds across a new token');
  assert.match(rotated.servers[0]!.problems.join(' '), /no create is sent for it until/);
  // It settles without landing, and the role is made under the new token, still the same bot's.
  w.clock.now += SETTLE_MS;
  await sync(w.keeper(), w.input(['chore'], () => true, 'token-2'));
  const made = w.roles.find(r => r.name === 'chore')!;
  // A third token: the role is still the bot's own, healthy, and nothing more is made.
  const third = await sync(w.keeper(), w.input(['chore'], () => true, 'token-3'));
  assert.deepEqual([third.state, third.servers[0]!.roles, posts()], ['ok', ['chore'], 2]);
  assert.equal(w.keeper().recorded(BOT_USER.id, GUILD, made.id), 'chore');
  // Another bot in the same server starts clean: the role is someone else's to it, and left alone.
  const other = await sync(w.keeper(), w.input(['chore'], () => true, 'token-4', '888888888888888888'));
  assert.match(other.servers[0]!.problems.join(' '), new RegExp(`a role named chore \\(${made.id}\\) exists that the plugin did not make`));
  assert.equal(w.keeper().recorded('888888888888888888', GUILD, made.id), null);
  assert.equal(posts(), 2);
});

test('a new token for the same bot keeps its roles: mentions still count, and nothing is made again (read 3, finding 2)', async () => {
  const t = await setup({}, {}, { rolesTickMs: 20 });
  try {
    const g = server(t);
    await until(async () => (await rolesStatus(t)).servers[0]?.roles.length === WORK.length, 8000);
    const posts = g.writes.filter(w => w.method === 'POST').length;
    const identified = t.gw.sent(2).length;
    await t.harness.behavior.setSettings({ discordBotToken: BOT_TOKEN.replace(/0123$/, '4567') });
    await until(() => t.gw.sent(2).length > identified, 8000);
    g.snapshot();
    await until(async () => (await rolesStatus(t)).servers[0]?.roles.length === WORK.length, 8000);
    assert.equal((await rolesStatus(t)).state, 'ok', JSON.stringify(await rolesStatus(t)));
    assert.equal(g.writes.filter(w => w.method === 'POST').length, posts, 'no role made again');
    const chore = g.roleOf('chore').id;
    const m = t.send({ content: `Fix the dated marketing test <@&${chore}>`, mentions: [], mention_roles: [chore], guild_id: GUILD });
    await until(() => t.repliesIn(m).length === 1, 8000);
    assert.match(t.repliesIn(m)[0]!, /Route: chore → chores-reviews/);
  } finally { await t.stop(); }
});

test('the role schema is one step at the end of the migration list, keyed the final way, with no earlier shape to upgrade from (read 4, finding 1)', async () => {
  const { default: Database } = await import('better-sqlite3');
  const { MIGRATIONS, migrateLocal } = await import('../src/db.ts');
  const roleStatements = MIGRATIONS.filter(s => /bot_work_roles|bot_role_|role_mentions/.test(s));
  assert.deepEqual(roleStatements, MIGRATIONS.slice(-roleStatements.length), 'one contiguous step, appended last');
  for (const s of roleStatements) assert.doesNotMatch(s, /RENAME|DROP|token_hash/, s);
  const db = new Database(':memory:');
  migrateLocal(db as never);
  const columns = (table: string) => (db.prepare(`PRAGMA table_info(${table})`).all() as { name: string; pk: number }[]).map(c => [c.name, c.pk]);
  assert.deepEqual(columns('bot_work_roles'), [['bot_id', 1], ['guild_id', 2], ['work', 3], ['role_id', 0]], 'ownership: per bot user and server');
  assert.deepEqual(columns('bot_role_creates'), [['guild_id', 1], ['work', 2], ['asked_at', 0]], 'the create hold: per server');
  assert.deepEqual(columns('bot_role_claims'), [['guild_id', 1], ['owner', 0], ['expires_at', 0]], 'the claim: per server');
});

test('two bot accounts on one database never both make a server\'s roles: one pass per server, whatever the account (read 4, finding 2)', async () => {
  const w = await keeperWorld();
  let release!: () => void;
  w.o.list = new Promise<void>(r => { release = r; });
  const OTHER = '888888888888888888';
  const a = sync(w.keeper(), w.input(['chore', 'ui'], () => true, 'token-a'));
  const b = sync(w.keeper(), w.input(['chore', 'ui'], () => true, 'token-b', OTHER));
  await new Promise(r => setTimeout(r, 50));
  w.o.list = null;
  release();
  const [ra, rb] = await Promise.all([a, b]);
  assert.equal(w.writes.filter(x => x.startsWith('POST')).length, 2, w.writes.join('\n'));
  assert.deepEqual(w.roles.filter(r => r.name === 'chore' || r.name === 'ui').map(r => r.name).sort(), ['chore', 'ui']);
  assert.deepEqual([ra.servers[0]!.problems, rb.servers[0]!.problems], [[], ['another pass is keeping this server\'s roles']]);
  // Next time the other account looks, the roles are someone else's to it: left alone, never made again.
  const again = await sync(w.keeper(), w.input(['chore', 'ui'], () => true, 'token-b', OTHER));
  assert.match(again.servers[0]!.problems.join(' '), /a role named chore \(\d+\) exists that the plugin did not make/);
  assert.equal(w.writes.filter(x => x.startsWith('POST')).length, 2);
});

test('a create still settling holds the work type in the server for every bot account (read 4, finding 2)', async () => {
  const w = await keeperWorld();
  const OTHER = '888888888888888888';
  w.o.later = true;
  await sync(w.keeper(), w.input(['chore'], () => true, 'token-a'));
  w.o.later = false;
  w.clock.now += 60_000;
  const other = await sync(w.keeper(), w.input(['chore'], () => true, 'token-b', OTHER));
  assert.equal(w.writes.filter(x => x.startsWith('POST')).length, 1, 'no second create from another account while the first may land');
  assert.match(other.servers[0]!.problems.join(' '), /the role for chore may have been made; no create is sent for it until/);
  // It lands, and settles: to either account a role of that name exists, and none takes it or makes another.
  w.land();
  w.clock.now += SETTLE_MS;
  for (const self of [BOT_USER.id, OTHER]) {
    const r = await sync(w.keeper(), w.input(['chore'], () => true, 'token-c', self));
    assert.match(r.servers[0]!.problems.join(' '), /a role of that name exists/);
  }
  assert.deepEqual([w.writes.filter(x => x.startsWith('POST')).length, w.roles.filter(r => r.name === 'chore').length, w.row('chore')], [1, 1, undefined]);
});
