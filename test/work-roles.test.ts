/**
 * Work-type roles as tags (NM-3661, Peter 2026-12-07: "can we have the roles added as the tag in
 * discord too?"; Claudia creates them). Claudia creates one mentionable role with no permissions per
 * registry work type in each server, once, and records its id for that server. A mention of one, in
 * the run of tags at the end of a message, names the work as a typed #tag does; it never addresses
 * the bot. She never edits, renames, assigns or deletes a role. On the fake gateway and a fake
 * server's role endpoints; nothing here talks to Discord.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createFakePluginHost } from '@get-bb/plugin-sdk/testing';
import { parseMessage } from '../src/intake/parse.ts';
import { BOT_USER } from './fakes/discord.ts';
import { AK, CH, hostSetup, nextId, registryPath, until, type Host } from './fakes/host.ts';

const setup = hostSetup(createFakePluginHost as never);
const GUILD = '710000000000000001';
/** The bot's own managed role. */
const BOT_ROLE = '710000000000000002';
/** Roles Claudia did not make: one with a plain name, and one named like a work type. */
const DESIGNERS = '710000000000000003';
const THEIR_TRIAGE = '710000000000000004';
const bit = (n: number) => 1n << BigInt(n);
const CHANNEL_PERMS = bit(10) | bit(16) | bit(35) | bit(38) | bit(6);
const MANAGE_ROLES = bit(28);
const STARTS = [{ discordStarts: true, startsAtOnce: 5, startsPerDay: 20 }, { runsAtOnce: 5 }, { live: true, rolesTickMs: 20 }] as const;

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
 * write with Missing Permissions all the same. Any request but a list or a create is recorded and refused.
 */
function server(t: Host, o: { manage?: boolean; refuse?: boolean; theirTriage?: boolean; holdList?: Promise<void> } = {}) {
  const roles: Role[] = [
    { id: GUILD, name: '@everyone', position: 0, mentionable: false, managed: false, permissions: String(CHANNEL_PERMS) },
    { id: DESIGNERS, name: 'designers', position: 1, mentionable: true, managed: false, permissions: '0' },
    ...(o.theirTriage ? [{ id: THEIR_TRIAGE, name: 'triage', position: 2, mentionable: true, managed: false, permissions: '0' }] : []),
    { id: BOT_ROLE, name: 'factory-bot', position: 10, mentionable: false, managed: true, permissions: String(o.manage === false ? 0n : MANAGE_ROLES) },
  ];
  const writes: Write[] = [];
  const reads: string[] = [];
  const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
  const gatewayRole = (r: Role) => ({ id: r.id, name: r.name, permissions: r.permissions, position: r.position, managed: r.managed });
  t.http.control.respond = call => {
    if (!/^\/guilds\/\d+\/(roles|members)/.test(call.path)) return undefined;
    if (call.method === 'GET') { reads.push(call.path); return o.holdList ? o.holdList.then(() => json(roles)) : json(roles); }
    writes.push({ method: call.method, path: call.path, body: call.body });
    if (o.refuse || call.method !== 'POST' || !/^\/guilds\/\d+\/roles$/.test(call.path)) return json({ message: 'Missing Permissions', code: 50013 }, 403);
    const role: Role = { id: nextId(), name: String(call.body!.name), position: 1, mentionable: call.body!.mentionable === true, managed: false, permissions: String(call.body!.permissions ?? '0') };
    roles.push(role);
    t.gw.dispatch('GUILD_ROLE_CREATE', { guild_id: GUILD, role: gatewayRole(role) });
    return json(role);
  };
  // Discord sends the server once the session is up: its channels, its roles and the bot's own member record.
  t.gw.dispatch('GUILD_CREATE', {
    id: GUILD, name: 'Acme Studio', owner_id: '710000000000000009', roles: roles.map(gatewayRole),
    channels: [{ id: CH, type: 0, name: 'factory', position: 0 }], members: [{ user: { id: BOT_USER.id }, roles: [BOT_ROLE] }],
  });
  const ours = () => roles.filter(r => ![GUILD, BOT_ROLE, DESIGNERS, THEIR_TRIAGE].includes(r.id));
  /** Changes a role as a server admin does in Discord's settings, and tells the gateway. */
  const adminEdit = (id: string, patch: Partial<Role>) => {
    const role = roles.find(r => r.id === id)!;
    Object.assign(role, patch);
    t.gw.dispatch('GUILD_ROLE_UPDATE', { guild_id: GUILD, role: gatewayRole(role) });
  };
  /** Deletes a role as a server admin does. */
  const adminDelete = (id: string) => {
    roles.splice(roles.findIndex(r => r.id === id), 1);
    t.gw.dispatch('GUILD_ROLE_DELETE', { guild_id: GUILD, role_id: id });
  };
  return { roles, writes, reads, ours, adminEdit, adminDelete, roleOf: (work: string) => ours().find(r => r.name === work)! };
}

type ServerStatus = { id: string; roles: string[]; missing: string[]; problems: string[]; unconfirmed: string[]; orphaned: { work: string; roleId: string }[] };
const rolesStatus = async (t: Host) => (await t.status() as unknown as { intake: { bot: { roles: { state: string; servers: ServerStatus[] } } } }).intake.bot.roles;
const stateOf = (t: Host, id: string) => t.rows<{ state: string; detail: string }>('SELECT state, detail FROM bot_messages WHERE id=?', id)[0];
const allMade = (t: Host, n = WORK.length) => until(async () => (await rolesStatus(t)).servers[0]?.roles.length === n, 8000);

test('Claudia creates one mentionable role with no permissions per registry work type, once, and records it per server; she never edits, assigns or deletes a role, and a registry removal leaves its role in place as orphaned', async () => {
  const registry = registryCopy();
  const t = await setup({ registryPath: registry }, {}, { rolesTickMs: 20 });
  try {
    const g = server(t);
    await allMade(t);
    assert.equal((await rolesStatus(t)).state, 'ok');
    assert.deepEqual(g.ours().map(r => r.name).sort(), [...WORK].sort());
    for (const r of g.ours()) assert.deepEqual([r.mentionable, r.permissions], [true, '0'], r.name);
    const recorded = t.rows<{ guild_id: string; work: string; state: string; role_id: string }>('SELECT guild_id, work, state, role_id FROM bot_work_roles ORDER BY work');
    assert.deepEqual(recorded, [...WORK].sort().map(w => ({ guild_id: GUILD, work: w, state: 'made', role_id: g.roleOf(w).id })));

    // A work type added to the registry gets its role.
    editWork(registry, w => { w.docs = ['light']; });
    await allMade(t, WORK.length + 1);
    const docs = g.roleOf('docs').id;
    // One removed keeps its role, in Discord and on record, and status lists it as orphaned.
    editWork(registry, w => { delete w.docs; });
    await until(async () => (await rolesStatus(t)).servers[0]?.orphaned.length === 1, 8000);
    assert.deepEqual((await rolesStatus(t)).servers[0]!.orphaned, [{ work: 'docs', roleId: docs }]);
    assert.ok(g.roles.some(r => r.id === docs));
    // Back in the registry, the same role is its role again.
    editWork(registry, w => { w.docs = ['light']; });
    await until(async () => (await rolesStatus(t)).servers[0]?.orphaned.length === 0, 8000);

    // Only creates, one per work type, ever: nothing is edited, renamed, assigned or deleted.
    assert.deepEqual(g.writes.map(w => `${w.method} ${w.path}`), Array(WORK.length + 1).fill(`POST /guilds/${GUILD}/roles`));
  } finally { await t.stop(); }
});

test('a work-type role mention is a tag only in the run of tags at the end, and never addresses Claudia: alone in a mention-only channel it is not read, and anywhere before the end it refuses the start (rule 2)', async () => {
  const t = await setup(...STARTS);
  try {
    const g = server(t);
    await allMade(t);
    const chore = g.roleOf('chore').id;
    const uiSmall = g.roleOf('ui-small').id;
    const reply = async (content: string, roles: string[], over: Record<string, unknown> = {}) => {
      const m = t.send({ content, mention_roles: roles, guild_id: GUILD, ...over });
      await until(() => t.repliesIn(m).length === 1, 8000);
      return t.repliesIn(m)[0]!;
    };
    // With Claudia mentioned, the role at the end is the tag.
    assert.match(await reply(`Tighten the spacing on the dashboard header <@&${uiSmall}>`, [uiSmall]), /^\*\*Started\.\*\* ui-small → /);
    assert.match((t.world.spawns.at(-1) as { title: string }).title, /^Discord ui-small #factory /);
    // A role mention alone does not address her: in a channel that answers only a mention, nothing is read.
    const alone = t.send({ content: `Fix the dated marketing test <@&${chore}>`, mentions: [], mention_roles: [chore], guild_id: GUILD });
    await t.drain();
    assert.deepEqual([t.repliesIn(alone), stateOf(t, alone)], [[], undefined], 'skipped as on main: no reply, no row');
    // At the start, or in the middle, it is not read, and nothing starts, even with a typed tag at the end.
    const spawns = t.world.spawns.length;
    for (const content of [`<@&${chore}> Fix the dated marketing test #chore`, `Fix the <@&${chore}> dated marketing test #chore`, `Fix the dated (<@&${chore}>) marketing test #chore`]) {
      assert.match(await reply(content, [chore]), /It has a tag before its end, so nothing was started[\s\S]*@chore/, content);
    }
    assert.equal(t.world.spawns.length, spawns);
    // A typed #tag still works.
    assert.match(await reply('Fix the dated marketing test #chore', []), /^\*\*Started\.\*\*/);
    // Owner-only still holds for a role tag.
    assert.match(await reply(`Fix the dated marketing test <@&${chore}>`, [chore], { author: { id: AK } }), /^\*\*Dry run\.\*\* Only the owner's messages start runs/);
  } finally { await t.stop(); }
});

test('a role mention names work only while its id is recorded for that server and the role is still there with no permissions; someone else\'s role of a work type\'s name is never a tag and never taken (rule 2)', async () => {
  const t = await setup({}, {}, { rolesTickMs: 20 });
  try {
    const g = server(t, { theirTriage: true });
    await allMade(t, WORK.length - 1);
    const status = await rolesStatus(t);
    assert.match(status.servers[0]!.problems.join(' '), new RegExp(`a role named triage \\(${THEIR_TRIAGE}\\) that Claudia did not make is in the server, so none is made for triage`));
    assert.ok(!g.ours().some(r => r.name === 'triage'));
    const route = async (role: string) => {
      const m = t.send({ content: `Sort the incoming bug reports <@&${role}>`, mention_roles: [role], guild_id: GUILD });
      await until(() => t.repliesIn(m).length === 1, 8000);
      return t.repliesIn(m)[0]!;
    };
    assert.doesNotMatch(await route(THEIR_TRIAGE), /Route: triage/, 'not recorded: not a tag');
    assert.doesNotMatch(await route(DESIGNERS), /Route: designers/);
    const chore = g.roleOf('chore').id;
    assert.match(await route(chore), /Route: chore → chores-reviews/);
    g.adminEdit(chore, { permissions: '8' });
    await new Promise(r => setTimeout(r, 100));
    assert.doesNotMatch(await route(chore), /Route: chore/, 'a role that gained permissions');
    g.adminEdit(chore, { permissions: '0' });
    await new Promise(r => setTimeout(r, 100));
    assert.match(await route(chore), /Route: chore → chores-reviews/, 'back to no permissions: a tag again');
    const ui = g.roleOf('ui').id;
    g.adminDelete(ui);
    await new Promise(r => setTimeout(r, 100));
    assert.doesNotMatch(await route(ui), /Route: ui /, 'a role deleted from the server');
  } finally { await t.stop(); }
});

test('a role that gains permissions while its request waits to start starts nothing (rule 2)', async () => {
  const t = await setup(...STARTS);
  try {
    const g = server(t);
    await allMade(t);
    const chore = g.roleOf('chore').id;
    let release!: () => void;
    const held = new Promise<void>(r => { release = r; });
    let reached = false;
    t.world.bb.hostsGate = () => { reached = true; return held; };
    const m = t.send({ content: `Fix the dated marketing test <@&${chore}>`, mention_roles: [chore], guild_id: GUILD });
    await until(() => reached, 8000);
    g.adminEdit(chore, { permissions: '8' });
    // Messages wait behind the held one, so the gateway event is given time instead of a sentinel.
    await new Promise(r => setTimeout(r, 300));
    t.world.bb.hostsGate = null;
    release();
    await until(() => !['queued', 'handling', undefined].includes(stateOf(t, m)?.state), 8000);
    assert.equal(t.world.spawns.length, 0, stateOf(t, m)?.detail);
  } finally { await t.stop(); }
});

test('without Manage Roles nothing is asked of Discord and status names the permission; a refusal from Discord says the same and records nothing', async () => {
  const t = await setup({}, {}, { rolesTickMs: 20 });
  try {
    const g = server(t, { manage: false });
    await until(async () => (await rolesStatus(t)).servers[0]?.missing.length === 1, 8000);
    const status = await rolesStatus(t);
    assert.deepEqual([status.state, status.servers[0]!.missing], ['problem', ['Manage Roles']]);
    assert.deepEqual([g.reads, g.writes], [[], []], 'no role request without the permission');
    const m = t.send({ content: 'Fix the dated marketing test #chore' });
    await until(() => t.repliesIn(m).length === 1, 8000);
    assert.match(t.repliesIn(m)[0]!, /Route: chore → chores-reviews/, 'typed tags keep working');
  } finally { await t.stop(); }

  const u = await setup({}, {}, { rolesTickMs: 20 });
  try {
    const g = server(u, { refuse: true });
    await until(async () => (await rolesStatus(u)).servers[0]?.missing.length === 1, 8000);
    assert.equal(g.writes.length, 1, 'the first refusal stops the server\'s work');
    assert.equal(u.rows('SELECT 1 FROM bot_work_roles').length, 0, 'a refused create records nothing');
  } finally { await u.stop(); }
});

test('the grammar reads a work-type role as its tag only in the run of tags at the end, never as meant for the bot, and finds one anywhere before the end by its id (rule 2)', () => {
  const ctx = { workKeys: ['chore', 'ui'], keywords: [], roles: { '1': 'chore', '2': 'ui', '3': 'gone' } };
  const read = (text: string) => { const r = parseMessage(text, ctx); return { text: r.text, work: r.spec.work, tagged: r.tagged, misplaced: r.misplaced, problems: r.problems }; };
  assert.deepEqual(read('Fix the login <@&1>'), { text: 'Fix the login', work: 'chore', tagged: false, misplaced: [], problems: [] }, 'the tag, but not a sign the message is meant for the bot');
  assert.deepEqual(read('Fix the login #dry <@&2>'), { text: 'Fix the login', work: 'ui', tagged: false, misplaced: [], problems: [] });
  assert.deepEqual(read('<@&1> Fix the login'), { text: '<@&1> Fix the login', work: undefined, tagged: false, misplaced: ['@chore'], problems: [] }, 'at the start: not read');
  assert.deepEqual(read(`<@${BOT_USER.id}> <@&1> Fix the login #ui`).misplaced, ['@chore'], 'even right after a mention of the bot');
  assert.deepEqual(read('Fix <@&1> the login').misplaced, ['@chore']);
  assert.equal(read('<@&1> Fix the login <@&2>').work, 'ui');
  assert.match(read('Fix the login <@&1> <@&2>').problems.join(), /work: is given twice/, 'two work types at the end: refused as two tags are');
  assert.deepEqual(read('Fix the login <@&9>'), { text: 'Fix the login <@&9>', work: undefined, tagged: false, misplaced: [], problems: [] }, 'not a work-type role');
  assert.equal(read('Fix the login <@&3>').work, undefined, 'a role whose work left the registry');
  for (const text of ['Fix (<@&1>) the login #ui', 'Fix the login,<@&1>, #ui', 'Fix the login <@&1>. #ui', 'Fix x<@&1>y the login #ui', 'Fix the login\n><@&1>\n#ui', 'Fix the login #ui <@&1>.', '<@&1>, Fix the login #ui']) {
    assert.ok(read(text).misplaced.includes('@chore'), `${text}: ${read(text).misplaced.join()}`);
  }
  assert.equal(parseMessage('Fix the login <@&1>', { workKeys: ['chore'], keywords: [] }).spec.work, undefined, 'no roles given: none is a tag');
});

/**
 * A keeper on its own database against a fake server's role endpoints. `list` holds each role list
 * until it resolves; `lose` makes Discord carry out a create and lose the answer; `later` loses the
 * answer to a create Discord never carries out; `hang` holds a create until the pass is aborted.
 */
async function keeperWorld() {
  const { default: Database } = await import('better-sqlite3');
  const { migrateLocal } = await import('../src/db.ts');
  const { createLimiter } = await import('../src/discord/limiter.ts');
  const { createRoleKeeper } = await import('../src/bot/roles.ts');
  const db = new Database(':memory:');
  migrateLocal(db as never);
  const clock = { now: Date.now() };
  let seq = 0n;
  const roles: Role[] = [{ id: GUILD, name: '@everyone', position: 0, mentionable: false, managed: false, permissions: '0' }, { id: BOT_ROLE, name: 'factory-bot', position: 10, mentionable: false, managed: true, permissions: String(MANAGE_ROLES) }];
  const o = { lose: false, later: false, hang: false, list: null as Promise<void> | null };
  const writes: string[] = [];
  const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
  const fetch = (async (url: string | URL, init?: RequestInit) => {
    const path = new URL(String(url)).pathname.replace('/api/v10', '');
    const method = init?.method ?? 'GET';
    if (method === 'GET') { const snapshot = JSON.parse(JSON.stringify(roles)) as Role[]; if (o.list) await o.list; return json(snapshot); }
    writes.push(`${method} ${path}`);
    if (o.hang) return new Promise<Response>((_, reject) => init!.signal!.addEventListener('abort', () => reject(new Error('aborted')), { once: true }));
    const body = JSON.parse(String(init!.body)) as { name: string };
    const role = { id: String(720000000000000000n + ++seq), name: body.name, position: 1, mentionable: true, managed: false, permissions: '0' };
    if (o.later) return new Response('gateway timeout', { status: 504 });
    roles.push(role);
    if (o.lose) return new Response('bad gateway', { status: 502 });
    return json(role);
  }) as typeof globalThis.fetch;
  const limiter = createLimiter(db as never);
  const input = (work: string[], current = () => true, token = 'x') => ({
    http: { token, limiter, fetch }, work, current,
    servers: [{ id: GUILD, name: 'Acme Studio', permissions: MANAGE_ROLES }],
  });
  const row = (work: string) => db.prepare('SELECT state, role_id FROM bot_work_roles WHERE guild_id=? AND work=?').get(GUILD, work) as { state: string; role_id: string | null } | undefined;
  const keeper = () => createRoleKeeper({ db: db as never, now: () => clock.now });
  const posts = () => writes.filter(x => x.startsWith('POST')).length;
  return { db, clock, roles, o, writes, input, row, keeper, posts };
}
const sync = (k: { sync: (i: never, s: AbortSignal) => Promise<{ state: string; servers: ServerStatus[] }> }, input: unknown, signal = AbortSignal.timeout(5000)) => k.sync(input as never, signal);

test('a recorded role missing from the server is reported, and made again only on a later pass whose list confirms it is still gone (rule 3)', async () => {
  const w = await keeperWorld();
  const k = w.keeper();
  await sync(k, w.input(['chore']));
  const made = w.roles.find(r => r.name === 'chore')!;
  w.roles.splice(w.roles.indexOf(made), 1);
  const noticed = await sync(k, w.input(['chore']));
  assert.equal(w.posts(), 1, 'the pass that first finds it gone makes nothing');
  assert.equal(noticed.state, 'problem');
  assert.match(noticed.servers[0]!.problems.join(' '), new RegExp(`role ${made.id} for chore is not in the server; it is made again on the next pass if it is still gone`));
  assert.equal(w.row('chore')?.role_id, made.id);
  // A list that has it again clears the mark: nothing is made.
  w.roles.push(made);
  assert.equal((await sync(k, w.input(['chore']))).state, 'ok');
  w.roles.splice(w.roles.indexOf(made), 1);
  await sync(k, w.input(['chore']));
  assert.equal(w.posts(), 1, 'gone again: reported again, still nothing made');
  // The next pass lists it gone a second time: now it is made again, once.
  const again = await sync(k, w.input(['chore']));
  assert.equal(w.posts(), 2);
  const remade = w.roles.find(r => r.name === 'chore')!;
  assert.deepEqual([again.state, again.servers[0]!.roles, w.row('chore')], ['ok', ['chore'], { state: 'made', role_id: remade.id }]);
});

test('a create whose outcome is not known is never sent again on its own: it is unconfirmed in status with its work type until Create again (rule 4)', async () => {
  const w = await keeperWorld();
  w.o.later = true;
  const first = await sync(w.keeper(), w.input(['chore', 'ui']));
  w.o.later = false;
  assert.deepEqual([w.row('chore'), w.row('ui')], [{ state: 'unconfirmed', role_id: null }, { state: 'unconfirmed', role_id: null }]);
  assert.deepEqual(first.servers[0]!.unconfirmed, ['chore', 'ui']);
  assert.match(first.servers[0]!.problems.join(' '), /the role for chore may or may not have been made \(Discord HTTP 504\); nothing more is made for it until you choose Create again/);
  // However long it waits, and whichever keeper looks, nothing more is sent for either.
  for (const k of [w.keeper(), w.keeper()]) {
    w.clock.now += 24 * 60 * 60_000;
    const r = await sync(k, w.input(['chore', 'ui']));
    assert.deepEqual([w.posts(), r.servers[0]!.unconfirmed], [2, ['chore', 'ui']]);
  }
  // Create again for chore: the next pass makes it, once. ui still waits.
  const k = w.keeper();
  assert.equal(k.retry(GUILD, 'chore'), true);
  assert.equal(k.retry(GUILD, 'chore'), false, 'nothing left to clear');
  const r = await sync(k, w.input(['chore', 'ui']));
  assert.equal(w.posts(), 3);
  assert.deepEqual([r.servers[0]!.roles, r.servers[0]!.unconfirmed], [['chore'], ['ui']]);
  assert.equal(k.retry(GUILD, 'chore'), false, 'Create again never clears a made role');
});

test('a lost create that did make its role is never taken after Create again: the role of that name is reported and nothing more is made (rule 4)', async () => {
  const w = await keeperWorld();
  w.o.lose = true;
  await sync(w.keeper(), w.input(['chore']));
  w.o.lose = false;
  const k = w.keeper();
  k.retry(GUILD, 'chore');
  const r = await sync(k, w.input(['chore']));
  assert.equal(w.posts(), 1);
  assert.equal(w.row('chore'), undefined);
  assert.match(r.servers[0]!.problems.join(' '), /a role named chore \(\d+\) that Claudia did not make is in the server/);
});

test('a create cut off by a stop is unconfirmed too, and is not sent again by the next pass (rule 4)', async () => {
  const w = await keeperWorld();
  w.o.hang = true;
  const stop = new AbortController();
  const pass = sync(w.keeper(), w.input(['chore']), stop.signal);
  await until(() => w.posts() === 1, 2000);
  stop.abort();
  await pass;
  w.o.hang = false;
  assert.deepEqual(w.row('chore'), { state: 'unconfirmed', role_id: null });
  const r = await sync(w.keeper(), w.input(['chore']));
  assert.deepEqual([w.posts(), r.servers[0]!.unconfirmed], [1, ['chore']]);
});

test('Create again on the Intake page clears an unconfirmed create, and the keeper makes the role (rule 4)', async () => {
  const registry = registryCopy();
  editWork(registry, w => { w.docs = ['light']; });
  const t = await setup({ registryPath: registry }, {}, { rolesTickMs: 20 });
  try {
    // A create for docs that was cut off: recorded as unconfirmed before the server is sent.
    t.database().prepare("INSERT INTO bot_work_roles(guild_id,work,state,role_id,missing_since,updated_at) VALUES(?,?,'unconfirmed',NULL,NULL,0)").run(GUILD, 'docs');
    const g = server(t);
    await until(async () => (await rolesStatus(t)).servers[0]?.unconfirmed.includes('docs') === true, 8000);
    await new Promise(r => setTimeout(r, 200));
    const posts = g.writes.length;
    assert.equal(posts, WORK.length, 'every work type but docs');
    assert.ok(!g.ours().some(r => r.name === 'docs'), 'nothing sent for docs while it is unconfirmed');
    assert.deepEqual(await t.rpc('roles.createAgain', { guildId: GUILD, work: 'docs' }), { cleared: true });
    await allMade(t, WORK.length + 1);
    assert.deepEqual([g.writes.length, g.roleOf('docs').permissions], [posts + 1, '0']);
    assert.deepEqual(await t.rpc('roles.createAgain', { guildId: GUILD, work: 'docs' }), { cleared: false });
  } finally { await t.stop(); }
});

test('one pass per server, whatever the process or bot account: two keepers on one database make a server\'s roles once, and the roles are the server\'s, not an account\'s (rules 1 and 5)', async () => {
  const w = await keeperWorld();
  let release!: () => void;
  w.o.list = new Promise<void>(r => { release = r; });
  const a = sync(w.keeper(), w.input(['chore', 'ui'], () => true, 'token-a'));
  const b = sync(w.keeper(), w.input(['chore', 'ui'], () => true, 'token-b'));
  await new Promise(r => setTimeout(r, 50));
  w.o.list = null;
  release();
  const [ra, rb] = await Promise.all([a, b]);
  assert.equal(w.posts(), 2, w.writes.join('\n'));
  assert.deepEqual([ra, rb].map(r => r.servers[0]!.problems.some(p => /another pass/.test(p))).sort(), [false, true]);
  // The other account's next pass sees the server's roles as made: nothing is made again.
  const again = await sync(w.keeper(), w.input(['chore', 'ui'], () => true, 'token-b'));
  assert.deepEqual([again.state, again.servers[0]!.roles, w.posts()], ['ok', ['chore', 'ui'], 2]);
  const chore = w.roles.find(r => r.name === 'chore')!.id;
  assert.equal(w.keeper().recorded(GUILD, chore), 'chore');
  assert.equal(w.keeper().recorded('710000000000000777', chore), null, 'recorded for its own server only');
  // A claim left by a pass that died lapses.
  w.db.prepare('INSERT INTO bot_role_claims(guild_id,owner,expires_at) VALUES(?,?,?)').run(GUILD, 'dead', w.clock.now + 1000);
  assert.match((await sync(w.keeper(), w.input(['chore']))).servers[0]!.problems.join(), /another pass/);
  w.clock.now += 2000;
  assert.equal((await sync(w.keeper(), w.input(['chore']))).state, 'ok');
});

test('a token cleared in settings while a pass waits on Discord stops the pass: no role write goes out with the old token', async () => {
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

test('the role schema is one step at the end of the migration list, keyed by server', async () => {
  const { default: Database } = await import('better-sqlite3');
  const { MIGRATIONS, migrateLocal } = await import('../src/db.ts');
  const roleStatements = MIGRATIONS.filter(s => /bot_work_roles|bot_role_|role_mentions/.test(s));
  assert.deepEqual(roleStatements, MIGRATIONS.slice(-roleStatements.length), 'one contiguous step, appended last');
  const db = new Database(':memory:');
  migrateLocal(db as never);
  const columns = (table: string) => (db.prepare(`PRAGMA table_info(${table})`).all() as { name: string; pk: number }[]).map(c => [c.name, c.pk]);
  assert.deepEqual(columns('bot_work_roles'), [['guild_id', 1], ['work', 2], ['state', 0], ['role_id', 0], ['missing_since', 0], ['updated_at', 0]]);
  assert.deepEqual(columns('bot_role_claims'), [['guild_id', 1], ['owner', 0], ['expires_at', 0]]);
});
