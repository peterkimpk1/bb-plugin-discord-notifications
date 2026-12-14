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
import { BOT_USER, historyPage } from './fakes/discord.ts';
import { AK, CH, hostSetup, nextId, PETER, registryPath, until, type Host } from './fakes/host.ts';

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
function server(t: Host, o: { manage?: boolean; refuse?: boolean; theirTriage?: boolean; holdList?: Promise<void>; create?: { hold: Promise<void> | null; status: number | null } } = {}) {
  const roles: Role[] = [
    { id: GUILD, name: '@everyone', position: 0, mentionable: false, managed: false, permissions: String(CHANNEL_PERMS) },
    { id: DESIGNERS, name: 'designers', position: 1, mentionable: true, managed: false, permissions: '0' },
    ...(o.theirTriage ? [{ id: THEIR_TRIAGE, name: 'triage', position: 2, mentionable: true, managed: false, permissions: '0' }] : []),
    { id: BOT_ROLE, name: 'factory-bot', position: 10, mentionable: false, managed: true, permissions: String(o.manage === false ? 0n : MANAGE_ROLES) },
  ];
  const writes: Write[] = [];
  const reads: string[] = [];
  const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
  // Discord tags the role it made for a bot with that bot's user id.
  const gatewayRole = (r: Role) => ({ id: r.id, name: r.name, permissions: r.permissions, position: r.position, managed: r.managed, ...(r.id === BOT_ROLE ? { tags: { bot_id: BOT_USER.id } } : {}) });
  t.http.control.respond = call => {
    if (!/^\/guilds\/\d+\/(roles|members)/.test(call.path)) return undefined;
    if (call.method === 'GET') { reads.push(call.path); return o.holdList ? o.holdList.then(() => json(roles)) : json(roles); }
    writes.push({ method: call.method, path: call.path, body: call.body });
    if (o.refuse || call.method !== 'POST' || !/^\/guilds\/\d+\/roles$/.test(call.path)) return json({ message: 'Missing Permissions', code: 50013 }, 403);
    // A create held on its way, then answered with `status` and never carried out.
    const create = o.create;
    if (create && (create.hold || create.status)) return (create.hold ?? Promise.resolve()).then(() => create.status ? new Response('gateway timeout', { status: create.status }) : made(call.body!));
    return made(call.body!);
  };
  const made = (body: Record<string, unknown>) => {
    const role: Role = { id: nextId(), name: String(body.name), position: 1, mentionable: body.mentionable === true, managed: false, permissions: String(body.permissions ?? '0') };
    roles.push(role);
    t.gw.dispatch('GUILD_ROLE_CREATE', { guild_id: GUILD, role: gatewayRole(role) });
    return json(role);
  };
  // Discord sends the server once a session is up: its channels, its roles and the bot's own member record.
  const snapshot = () => t.gw.dispatch('GUILD_CREATE', {
    id: GUILD, name: 'Acme Studio', owner_id: '710000000000000009', roles: roles.map(gatewayRole),
    channels: [{ id: CH, type: 0, name: 'factory', position: 0 }], members: [{ user: { id: BOT_USER.id }, roles: [BOT_ROLE] }],
  });
  snapshot();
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
  return { roles, writes, reads, ours, adminEdit, adminDelete, snapshot, roleOf: (work: string) => ours().find(r => r.name === work)! };
}

type ServerStatus = { id: string; roles: string[]; missing: string[]; problems: string[]; unconfirmed: { work: string; attempt: number }[]; orphaned: { work: string; roleId: string }[]; others: { work: string; roleId: string }[] };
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

test('a mention of the role Discord made for Claudia addresses her as a mention of her user does: `@Claudia` can pick that role (Peter, 2026-12-14)', async () => {
  const t = await setup(...STARTS);
  try {
    server(t);
    await allMade(t);
    const m = t.send({ content: `<@&${BOT_ROLE}> Fix the dated marketing test #chore`, mentions: [], mention_roles: [BOT_ROLE], guild_id: GUILD });
    await until(() => t.repliesIn(m).length === 1, 8000);
    assert.match(t.repliesIn(m)[0]!, /^\*\*Started\.\*\* chore → /);
    assert.match((t.world.spawns.at(-1) as { title: string }).title, /^Fix the dated marketing test$/, 'the role mention is not part of the request');
    // Another role Claudia did not make addresses nobody.
    const other = t.send({ content: `<@&${DESIGNERS}> Fix the dated marketing test #chore`, mentions: [], mention_roles: [DESIGNERS], guild_id: GUILD });
    await t.drain();
    assert.deepEqual([t.repliesIn(other), stateOf(t, other)], [[], undefined]);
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
    assert.match((t.world.spawns.at(-1) as { title: string }).title, /^Tighten the spacing on the dashboard header$/);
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
    assert.match(status.servers[0]!.problems.join(' '), new RegExp(`a role \\(${THEIR_TRIAGE}\\) is named for triage; Claudia does not use it; if Claudia made it, it is safe to delete`));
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

test('the reviewer\'s rename replay: Claudia\'s chore role renamed to ui in Discord is reported as renamed and never as another role safe to delete; a mention of it does not route chore, and no replacement is made while it exists (read 7)', async () => {
  const t = await setup({}, {}, { rolesTickMs: 20 });
  try {
    const g = server(t);
    await allMade(t);
    const chore = g.roleOf('chore').id;
    const ui = g.roleOf('ui').id;
    const creates = g.writes.length;
    const route = async (role: string) => {
      const m = t.send({ content: `Fix the dated marketing test <@&${role}>`, mention_roles: [role], guild_id: GUILD });
      await until(() => t.repliesIn(m).length === 1, 8000);
      return t.repliesIn(m)[0]!;
    };
    assert.match(await route(chore), /Route: chore → chores-reviews/);
    g.adminEdit(chore, { name: 'ui' });
    await new Promise(r => setTimeout(r, 100));
    // In Discord it reads @ui now: it routes neither chore nor ui; Claudia's ui role still routes ui.
    const renamed = await route(chore);
    assert.doesNotMatch(renamed, /Route: chore/, 'the renamed role does not route chore');
    assert.doesNotMatch(renamed, /Route: ui/);
    assert.match(await route(ui), /Route: ui /);
    await until(async () => (await rolesStatus(t)).servers[0]?.problems.some(p => p.includes(chore)) === true, 8000);
    const s = (await rolesStatus(t)).servers[0]!;
    assert.deepEqual(s.problems.filter(p => p.includes(chore)), [`Claudia's chore role (${chore}) no longer has the name chore; rename it back`], 'no delete advice');
    assert.deepEqual(s.others, []);
    assert.ok(!s.roles.includes('chore') && s.roles.includes('ui'), 'status and intake agree');
    await new Promise(r => setTimeout(r, 200));
    assert.equal(g.writes.length, creates, 'no replacement while it exists');
    // Renamed back, it is the chore tag again.
    g.adminEdit(chore, { name: 'chore' });
    await new Promise(r => setTimeout(r, 100));
    assert.match(await route(chore), /Route: chore → chores-reviews/);
    await allMade(t);
    assert.equal(g.writes.length, creates);
  } finally { await t.stop(); }
});

/** Every text value the plugin's database holds, in every table. */
const everything = (t: Host) => (t.rows<{ name: string }>("SELECT name FROM sqlite_master WHERE type='table'"))
  .map(({ name }) => JSON.stringify(t.rows(`SELECT * FROM "${name}"`))).join('\n');
const SECRET_NAME = `ghp_${'Zq7'.repeat(12)}`;

test('the reviewer\'s secret-name replay: Claudia\'s chore role renamed to a credential, and someone\'s role with a secret name, never reach status, the CLI, the logs or the database; status names them by work type and id only (read 8, finding 1)', async () => {
  const t = await setup({}, {}, { rolesTickMs: 20 });
  try {
    const g = server(t);
    await allMade(t);
    const chore = g.roleOf('chore').id;
    g.adminEdit(chore, { name: SECRET_NAME });
    g.adminEdit(DESIGNERS, { name: `designers ${SECRET_NAME}` });
    await until(async () => (await rolesStatus(t)).servers[0]?.problems.some(p => p.includes(chore)) === true, 8000);
    const s = (await rolesStatus(t)).servers[0]!;
    assert.deepEqual(s.problems.filter(p => p.includes(chore)), [`Claudia's chore role (${chore}) no longer has the name chore; rename it back`]);
    assert.deepEqual(s.others, []);
    for (const [where, text] of [['status', await t.cli(['status'])], ['logs', JSON.stringify(t.logs)], ['database', everything(t)]] as const) {
      assert.ok(!text.includes(SECRET_NAME.slice(4, 20)), `${where} holds the secret`);
    }
    // No role's name is stored at all, sealed or not: not even the part of one that is harmless.
    assert.ok(!everything(t).includes('designers'), 'the database holds a role name');
  } finally { await t.stop(); }
});

for (const key of [`ghp_${'Kw4'.repeat(12)}`, '[redacted]']) {
  test(`a work key ${key.startsWith('ghp_') ? 'shaped like a credential' : 'that reads [redacted]'} gives the same answer in intake and status, named and renamed (read 8, finding 2)`, async () => {
    const registry = registryCopy();
    editWork(registry, w => { w[key] = ['chores-reviews']; });
    const t = await setup({ registryPath: registry }, {}, { rolesTickMs: 20 });
    try {
      const g = server(t);
      await allMade(t, WORK.length + 1);
      const role = g.roleOf(key).id;
      const routes = async () => {
        const m = t.send({ content: `Fix the dated marketing test <@&${role}>`, mention_roles: [role], guild_id: GUILD });
        await until(() => t.repliesIn(m).length === 1, 8000);
        return /Route: \[redacted\] → /.test(t.repliesIn(m)[0]!);
      };
      const tag = async () => (await rolesStatus(t)).servers[0]!.roles.includes(key);
      assert.deepEqual([await routes(), await tag()], [true, true], 'named for its work type: a tag in both');
      // Renamed to a secret, which the sealer would turn into [redacted].
      g.adminEdit(role, { name: SECRET_NAME });
      await until(async () => !(await tag()), 8000);
      assert.deepEqual([await routes(), await tag()], [false, false], 'renamed: a tag in neither');
      g.adminEdit(role, { name: key });
      await until(tag, 8000);
      assert.deepEqual([await routes(), await tag()], [true, true], 'named back: a tag in both');
    } finally { await t.stop(); }
  });
}

/** Whether a mention of `role` routes `work`, as intake reads it now. */
const routesAs = async (t: Host, role: string, work: string) => {
  const m = t.send({ content: `Fix the dated marketing test <@&${role}>`, mention_roles: [role], guild_id: GUILD });
  await until(() => t.repliesIn(m).length === 1, 8000);
  return new RegExp(`Route: ${work} → `).test(t.repliesIn(m)[0]!);
};

test('a directory row an older format wrote (2e3fc94: role names, no format) with a stored session is never used: the bot identifies fresh, the recorded role is a tag again from the snapshot, and no role name is left in SQLite (read 9)', async () => {
  const t = await setup({}, {}, { rolesTickMs: 20 });
  try {
    const g = server(t);
    await allMade(t);
    const chore = g.roleOf('chore').id;
    await t.stopService('discord-bot');
    await t.stopService('deliver');
    // The server's row as 2e3fc94's writer kept it: every role's name, no format, no work keys.
    const db = t.database();
    const row = db.prepare('SELECT token_hash, key, body FROM bot_directory WHERE key=?').get(`guild:${GUILD}`) as { token_hash: string; key: string; body: string };
    const { format: _f, roleWork: _w, ...older } = JSON.parse(row.body) as Record<string, unknown>;
    db.prepare('UPDATE bot_directory SET body=? WHERE token_hash=? AND key=?').run(JSON.stringify({ ...older, roleNames: Object.fromEntries(g.roles.map(r => [r.id, r.name])) }), row.token_hash, row.key);
    assert.equal(t.rows('SELECT id FROM bot_session').length, 1, 'a stored session to resume');
    const [identified, resumed] = [t.gw.sent(2).length, t.gw.sent(6).length];
    await t.reload();
    await until(() => t.gw.sent(2).length === identified + 1, 8000);
    assert.equal(t.gw.sent(6).length, resumed, 'the stored session was not resumed');
    assert.ok(!everything(t).includes('designers'), 'the older row\'s role names are gone');
    // Discord sends the server whole to the new session; the recorded role is a tag from it.
    g.snapshot();
    assert.equal(await routesAs(t, chore, 'chore'), true);
    assert.ok(!everything(t).includes('designers'), 'no role name is stored from the snapshot');
  } finally { await t.stop(); }
});

/**
 * Stops the bot and rewrites its server row as 2e3fc94's writer kept it (every role's name, no format,
 * no work keys), with the server list Discord's READY gave in production. The stored session stays.
 */
async function olderRow(t: Host, g: ReturnType<typeof server>) {
  await t.stopService('discord-bot');
  await t.stopService('deliver');
  const db = t.database();
  const row = db.prepare('SELECT token_hash, key, body FROM bot_directory WHERE key=?').get(`guild:${GUILD}`) as { token_hash: string; key: string; body: string };
  const { format: _f, roleWork: _w, ...older } = JSON.parse(row.body) as Record<string, unknown>;
  db.prepare('UPDATE bot_directory SET body=? WHERE token_hash=? AND key=?').run(JSON.stringify({ ...older, roleNames: Object.fromEntries(g.roles.map(r => [r.id, r.name])) }), row.token_hash, row.key);
  db.prepare("INSERT INTO bot_directory(token_hash,key,body,updated_at) VALUES(?,'member',?,0) ON CONFLICT(token_hash,key) DO UPDATE SET body=excluded.body").run(row.token_hash, JSON.stringify({ guildIds: [GUILD] }));
  assert.equal(t.rows('SELECT id FROM bot_session').length, 1, 'a stored session to resume');
  return row.token_hash;
}

test('the reviewer\'s interrupted upgrade: the session delete fails after the older rows were dropped; both go or neither, and the restart identifies fresh and the role tag routes after the snapshot (read 10)', async () => {
  const t = await setup({}, {}, { rolesTickMs: 20 });
  try {
    const g = server(t);
    await allMade(t);
    const chore = g.roleOf('chore').id;
    await olderRow(t, g);
    const db = t.database();
    // The delete of the stored session fails, as a stop or a disk error between the two would leave it.
    db.exec("CREATE TRIGGER fail_session_delete BEFORE DELETE ON bot_session BEGIN SELECT RAISE(ABORT, 'disk I/O error'); END");
    const [identified, resumed] = [t.gw.sent(2).length, t.gw.sent(6).length];
    await assert.rejects(t.reload(), /disk I\/O error/);
    assert.equal(t.rows("SELECT key FROM bot_directory WHERE key LIKE 'guild:%'").length, 1, 'the older row was not dropped without the session');
    db.exec('DROP TRIGGER fail_session_delete');
    await t.reload();
    await until(() => t.gw.sent(2).length === identified + 1, 8000);
    assert.equal(t.gw.sent(6).length, resumed, 'the stored session was not resumed');
    assert.ok(!everything(t).includes('designers'), 'no role name is left');
    g.snapshot();
    assert.equal(await routesAs(t, chore, 'chore'), true);
  } finally { await t.stop(); }
});

test('a stored session is not resumed onto a directory that holds no current server row while Discord listed servers: the bot identifies fresh, and the role tag routes after the snapshot (read 10)', async () => {
  const t = await setup({}, {}, { rolesTickMs: 20 });
  try {
    const g = server(t);
    await allMade(t);
    const chore = g.roleOf('chore').id;
    const hash = await olderRow(t, g);
    // What an upgrade stopped between its two deletes left: the rows gone, the session kept.
    t.database().prepare("DELETE FROM bot_directory WHERE token_hash=? AND key LIKE 'guild:%'").run(hash);
    const [identified, resumed] = [t.gw.sent(2).length, t.gw.sent(6).length];
    await t.reload();
    await until(() => t.gw.sent(2).length === identified + 1, 8000);
    assert.equal(t.gw.sent(6).length, resumed, 'the stored session was not resumed');
    g.snapshot();
    assert.equal(await routesAs(t, chore, 'chore'), true);
  } finally { await t.stop(); }
});

/** Stops both services and empties the directory and the stored session: the next start identifies on an empty directory. */
async function emptied(t: Host) {
  await t.stopService('discord-bot');
  await t.stopService('deliver');
  t.database().prepare('DELETE FROM bot_directory').run();
  t.database().prepare('DELETE FROM bot_session').run();
}
const serverSeen = async (t: Host) => (await rolesStatus(t)).servers.some(s => s.id === GUILD && s.roles.length === WORK.length);

test('the reviewer\'s failed-READY-write sequence: READY\'s directory write fails, so its session is not saved either; the restart identifies fresh, and a later GUILD_CREATE is visible to the keeper (read 11)', async () => {
  const t = await setup({}, {}, { rolesTickMs: 20 });
  try {
    const g = server(t);
    await allMade(t);
    await emptied(t);
    // The directory's write of READY fails: its session record and its server list.
    t.database().exec("CREATE TRIGGER fail_ready BEFORE INSERT ON bot_directory WHEN NEW.key IN ('session','member') BEGIN SELECT RAISE(ABORT, 'disk I/O error'); END");
    const identified = t.gw.sent(2).length;
    await t.reload();
    await until(() => t.gw.sent(2).length > identified, 8000);
    await new Promise(r => setTimeout(r, 100));
    await t.stopService('discord-bot');
    await t.stopService('deliver');
    assert.equal(t.rows('SELECT id FROM bot_session').length, 0, 'no session was saved without its READY');
    t.database().exec('DROP TRIGGER fail_ready');
    const [again, resumed] = [t.gw.sent(2).length, t.gw.sent(6).length];
    await t.reload();
    await until(() => t.gw.sent(2).length === again + 1, 8000);
    assert.equal(t.gw.sent(6).length, resumed, 'nothing was resumed onto the empty directory');
    g.snapshot();
    await until(() => serverSeen(t), 8000);
  } finally { await t.stop(); }
});

test('a stored session with no recorded server list is never resumed: an absent list is unknown, not none, and the bot identifies fresh; a recorded empty list still resumes (read 11)', async () => {
  const t = await setup({}, {}, { rolesTickMs: 20 });
  try {
    const g = server(t);
    await allMade(t);
    await t.stopService('discord-bot');
    await t.stopService('deliver');
    const hash = (t.database().prepare('SELECT token_hash FROM bot_session').get() as { token_hash: string }).token_hash;
    // The session kept, and the directory with no server rows and no recorded list.
    t.database().prepare("DELETE FROM bot_directory WHERE key LIKE 'guild:%' OR key='member'").run();
    let [identified, resumed] = [t.gw.sent(2).length, t.gw.sent(6).length];
    await t.reload();
    await until(() => t.gw.sent(2).length === identified + 1, 8000);
    assert.equal(t.gw.sent(6).length, resumed, 'not resumed');
    g.snapshot();
    await until(() => serverSeen(t), 8000);
    // A recorded empty list is none: that session resumes.
    await t.stopService('discord-bot');
    await t.stopService('deliver');
    t.database().prepare("DELETE FROM bot_directory WHERE key LIKE 'guild:%'").run();
    t.database().prepare("UPDATE bot_directory SET body=? WHERE token_hash=? AND key='member'").run(JSON.stringify({ guildIds: [] }), hash);
    [identified, resumed] = [t.gw.sent(2).length, t.gw.sent(6).length];
    await t.reload();
    await until(() => t.gw.sent(6).length === resumed + 1, 8000);
    assert.equal(t.gw.sent(2).length, identified, 'no fresh identify');
  } finally { await t.stop(); }
});

test('the reviewer\'s read-12 case: a current-format server row with a null directory session and no recorded server list leads to a fresh identify, whatever rows are kept (read 12)', async () => {
  const t = await setup({}, {}, { rolesTickMs: 20 });
  try {
    const g = server(t);
    await allMade(t);
    await t.stopService('discord-bot');
    await t.stopService('deliver');
    const row = t.database().prepare('SELECT token_hash, key, body FROM bot_directory WHERE key=?').get(`guild:${GUILD}`) as { token_hash: string; key: string; body: string };
    t.database().prepare('UPDATE bot_directory SET body=? WHERE token_hash=? AND key=?').run(JSON.stringify({ ...JSON.parse(row.body), session: null }), row.token_hash, row.key);
    t.database().prepare("DELETE FROM bot_directory WHERE key IN ('session','member')").run();
    assert.equal(t.rows('SELECT id FROM bot_session').length, 1, 'a stored session to resume');
    const [identified, resumed] = [t.gw.sent(2).length, t.gw.sent(6).length];
    await t.reload();
    await until(() => t.gw.sent(2).length === identified + 1, 8000);
    assert.equal(t.gw.sent(6).length, resumed, 'not resumed');
    g.snapshot();
    await until(() => serverSeen(t), 8000);
  } finally { await t.stop(); }
});

test('a directory row of the current format is kept: a restart resumes the stored session, and the recorded role is a tag at once (read 9)', async () => {
  const t = await setup({}, {}, { rolesTickMs: 20 });
  try {
    const g = server(t);
    await allMade(t);
    const chore = g.roleOf('chore').id;
    await t.stopService('discord-bot');
    await t.stopService('deliver');
    const [identified, resumed] = [t.gw.sent(2).length, t.gw.sent(6).length];
    await t.reload();
    await until(() => t.gw.sent(6).length === resumed + 1, 8000);
    assert.equal(t.gw.sent(2).length, identified, 'no fresh identify');
    assert.equal(await routesAs(t, chore, 'chore'), true, 'a tag with no new snapshot');
  } finally { await t.stop(); }
});

test('a trailing @chore role mention and a typed #chore get the same outcome in every channel mode, mentioned or not, with no classifier: the role never addresses Claudia in a mention-only channel (read 2, finding 2)', async () => {
  const t = await setup({}, { keywords: [] }, { rolesTickMs: 20 });
  try {
    const g = server(t);
    await allMade(t);
    const chore = g.roleOf('chore').id;
    const outcome = async (content: string, mentioned: boolean) => {
      const m = t.send({ content, guild_id: GUILD, mention_roles: content.includes('<@&') ? [chore] : [], ...(mentioned ? {} : { mentions: [] }) });
      await t.drain();
      await new Promise(r => setTimeout(r, 50));
      return { row: stateOf(t, m) ?? null, replies: t.repliesIn(m) };
    };
    for (const trigger of ['mention', 'every'] as const) {
      assert.equal((await t.saveChannel({ trigger })).ok, true);
      for (const mentioned of [true, false]) {
        const typed = await outcome('Fix the dated marketing test #chore', mentioned);
        const role = await outcome(`Fix the dated marketing test <@&${chore}>`, mentioned);
        assert.deepEqual(role, typed, `${trigger}, ${mentioned ? 'mentioned' : 'not mentioned'}`);
        if (trigger === 'mention' && !mentioned) assert.deepEqual(role, { row: null, replies: [] }, 'not read at all: no mention of the bot');
        else assert.match(role.replies[0] ?? '', /Route: chore → chores-reviews/, `${trigger}, ${mentioned}: routed as #chore`);
      }
    }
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
    assert.deepEqual(u.rows('SELECT state, role_id FROM bot_work_roles'), [{ state: 'open', role_id: null }], 'a refused create records no role, only its attempt');
  } finally { await u.stop(); }
});

test('the grammar reads a work-type role exactly as its typed tag: the tag only in the run at the end, `tagged` as #chore is, and found anywhere before the end by its id (read 2, finding 2)', () => {
  const ctx = { workKeys: ['chore', 'ui'], keywords: [], roles: { '1': 'chore', '2': 'ui', '3': 'gone' } };
  const read = (text: string) => { const r = parseMessage(text, ctx); return { text: r.text, work: r.spec.work, tagged: r.tagged, misplaced: r.misplaced, problems: r.problems }; };
  assert.deepEqual(read('Fix the login <@&1>'), { text: 'Fix the login', work: 'chore', tagged: true, misplaced: [], problems: [] }, 'the tag, read as #chore is');
  assert.deepEqual(read('Fix the login #dry <@&2>'), { text: 'Fix the login', work: 'ui', tagged: true, misplaced: [], problems: [] });
  assert.deepEqual(read('<@&1> Fix the login'), { text: '<@&1> Fix the login', work: undefined, tagged: true, misplaced: ['@chore'], problems: [] }, 'at the start: not read, and tagged as a #chore there is');
  // The same message with the typed tag reads the same way.
  for (const [role, typed] of [['Fix the login <@&1>', 'Fix the login #chore'], ['<@&1> Fix the login', '#chore Fix the login'], ['Fix <@&1> the login #ui', 'Fix #chore the login #ui']] as const) {
    const [a, b] = [read(role), read(typed)];
    assert.deepEqual([a.work, a.tagged, a.misplaced.map(m => m.slice(1)), a.problems], [b.work, b.tagged, b.misplaced.map(m => m.slice(1)), b.problems], role);
  }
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
  const o = { lose: false, later: false, hang: false, list: null as Promise<void> | null, hold: null as Promise<void> | null, locked: 0 };
  const writes: string[] = [];
  /** Creates Discord carried out after answering 504 (`later`), not in the server until `land`. */
  const pending: Role[] = [];
  const reads = { n: 0 };
  const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
  const fetch = (async (url: string | URL, init?: RequestInit) => {
    const path = new URL(String(url)).pathname.replace('/api/v10', '');
    const method = init?.method ?? 'GET';
    if (method === 'GET') { reads.n++; const snapshot = JSON.parse(JSON.stringify(roles)) as Role[]; if (o.list) await o.list; return json(snapshot); }
    writes.push(`${method} ${path}`);
    if (o.hold) await o.hold;
    if (o.hang) return new Promise<Response>((_, reject) => init!.signal!.addEventListener('abort', () => reject(new Error('aborted')), { once: true }));
    const body = JSON.parse(String(init!.body)) as { name: string };
    const role = { id: String(720000000000000000n + ++seq), name: body.name, position: 1, mentionable: true, managed: false, permissions: '0' };
    if (o.later) { pending.push(role); return new Response('gateway timeout', { status: 504 }); }
    roles.push(role);
    if (o.lose) return new Response('bad gateway', { status: 502 });
    return json(role);
  }) as typeof globalThis.fetch;
  const limiter = createLimiter(db as never);
  const input = (work: string[], current = () => true, token = 'x') => ({
    http: { token, limiter, fetch }, work, current,
    servers: [{ id: GUILD, name: 'Acme Studio', permissions: MANAGE_ROLES }],
  });
  const row = (work: string) => db.prepare('SELECT state, attempt, role_id FROM bot_work_roles WHERE guild_id=? AND work=?').get(GUILD, work) as { state: string; attempt: number; role_id: string | null } | undefined;
  // The database as the keeper sees it: with `locked`, that many writes of how a create ended fail as
  // SQLite's busy lock does (a row's state, or, on c8fce62, a duplicate's record).
  const seen = new Proxy(db, {
    get(target, key, receiver) {
      if (key !== 'prepare') { const v = Reflect.get(target, key, receiver); return typeof v === 'function' ? v.bind(target) : v; }
      return (sql: string) => {
        const st = target.prepare(sql);
        if (!/^(UPDATE bot_work_roles SET state|INSERT INTO bot_role_duplicates)/.test(sql)) return st;
        return new Proxy(st, { get(t, k) {
          if (k !== 'run') { const v = Reflect.get(t, k); return typeof v === 'function' ? v.bind(t) : v; }
          return (...a: unknown[]) => { if (o.locked > 0) { o.locked--; throw Object.assign(new Error('database is locked'), { code: 'SQLITE_BUSY' }); } return t.run(...a); };
        } });
      };
    },
  });
  const sleeps: number[] = [];
  const keeper = () => createRoleKeeper({ db: seen as never, now: () => clock.now, sleep: async ms => { sleeps.push(ms); } });
  const posts = () => writes.filter(x => x.startsWith('POST')).length;
  const land = () => { roles.push(...pending.splice(0)); };
  return { db, clock, roles, o, writes, reads, sleeps, input, row, keeper, posts, land };
}
const sync = (k: { sync: (i: never, s: AbortSignal) => Promise<{ state: string; servers: ServerStatus[] }> }, input: unknown, signal = AbortSignal.timeout(5000)) => k.sync(input as never, signal);

test('a recorded role is never reported as another role, whatever it is named now; one renamed away from its work type is reported as renamed, is not a tag, and is not replaced while it exists (read 7)', async () => {
  const w = await keeperWorld();
  const k = w.keeper();
  await sync(k, w.input(['chore', 'ui']));
  const chore = w.roles.find(r => r.name === 'chore')!;
  for (const name of ['ui', 'misc']) {
    chore.name = name;
    const r = await sync(k, w.input(['chore', 'ui']));
    assert.deepEqual([r.servers[0]!.others, r.servers[0]!.roles], [[], ['ui']], name);
    assert.deepEqual(r.servers[0]!.problems, [`Claudia's chore role (${chore.id}) no longer has the name chore; rename it back`]);
    assert.equal(w.posts(), 2, 'no replacement');
  }
  chore.name = 'chore';
  const back = await sync(k, w.input(['chore', 'ui']));
  assert.deepEqual([back.state, back.servers[0]!.roles.sort()], ['ok', ['chore', 'ui']]);
});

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
  assert.deepEqual([again.state, again.servers[0]!.roles, w.row('chore')], ['ok', ['chore'], { state: 'made', attempt: 2, role_id: remade.id }]);
});

test('a create whose outcome is not known is never sent again on its own: it is unconfirmed in status with its work type until Create again (rule 4)', async () => {
  const w = await keeperWorld();
  w.o.later = true;
  const first = await sync(w.keeper(), w.input(['chore', 'ui']));
  w.o.later = false;
  assert.deepEqual([w.row('chore'), w.row('ui')], [{ state: 'unconfirmed', attempt: 1, role_id: null }, { state: 'unconfirmed', attempt: 1, role_id: null }]);
  assert.deepEqual(first.servers[0]!.unconfirmed, [{ work: 'chore', attempt: 1 }, { work: 'ui', attempt: 1 }]);
  assert.match(first.servers[0]!.problems.join(' '), /the role for chore \(attempt 1\) may or may not have been made \(Discord HTTP 504\); nothing more is made for it until you choose Create again/);
  // However long it waits, and whichever keeper looks, nothing more is sent for either.
  for (const k of [w.keeper(), w.keeper()]) {
    w.clock.now += 24 * 60 * 60_000;
    const r = await sync(k, w.input(['chore', 'ui']));
    assert.deepEqual([w.posts(), r.servers[0]!.unconfirmed.map(u => u.work)], [2, ['chore', 'ui']]);
  }
  // Create again for chore: the next pass makes it, once. ui still waits.
  const k = w.keeper();
  assert.equal(k.retry(GUILD, 'chore', 1), true);
  assert.equal(k.retry(GUILD, 'chore', 1), false, 'nothing left to clear');
  const r = await sync(k, w.input(['chore', 'ui']));
  assert.equal(w.posts(), 3);
  assert.deepEqual([r.servers[0]!.roles, r.servers[0]!.unconfirmed], [['chore'], [{ work: 'ui', attempt: 1 }]]);
  for (const attempt of [1, 2]) assert.equal(k.retry(GUILD, 'chore', attempt), false, 'Create again never opens a made role');
});

test('Create again never opens a create still in flight, and names the attempt it was shown: a second Create again during the replacement create, then a 504, sends nothing more without a new click (read 2, finding 1)', async () => {
  const w = await keeperWorld();
  w.o.later = true;
  await sync(w.keeper(), w.input(['chore']));
  const k = w.keeper();
  assert.equal(k.retry(GUILD, 'chore', 1), true, 'the owner clicks Create again on attempt 1');
  // The replacement create goes out and is held; Discord answers it with a 504.
  let release!: () => void;
  w.o.hold = new Promise<void>(r => { release = r; });
  const pass = sync(k, w.input(['chore']));
  await until(() => w.posts() === 2, 2000);
  assert.deepEqual(w.row('chore'), { state: 'sending', attempt: 2, role_id: null });
  assert.equal(k.retry(GUILD, 'chore', 1), false, 'a second click from the page that showed attempt 1');
  assert.equal(k.retry(GUILD, 'chore', 2), false, 'nor the attempt in flight');
  release();
  const ended = await pass;
  w.o.hold = null;
  w.o.later = false;
  assert.deepEqual([w.row('chore'), ended.servers[0]!.unconfirmed], [{ state: 'unconfirmed', attempt: 2, role_id: null }, [{ work: 'chore', attempt: 2 }]]);
  for (let i = 0; i < 3; i++) await sync(w.keeper(), w.input(['chore']));
  assert.equal(w.posts(), 2, 'no create without a new click');
  assert.equal(k.retry(GUILD, 'chore', 1), false, 'a stale page still names attempt 1');
  assert.equal(k.retry(GUILD, 'chore', 2), true, 'a new click on attempt 2');
  const made = await sync(w.keeper(), w.input(['chore']));
  assert.deepEqual([w.posts(), made.servers[0]!.roles, w.row('chore')?.state], [3, ['chore'], 'made']);
});

test('a create a process that exited left sending is read as unconfirmed once, when the next process starts, before its first pass; then only Create again for its attempt opens it (read 5)', async () => {
  const w = await keeperWorld();
  w.db.prepare("INSERT INTO bot_work_roles(guild_id,work,state,attempt,role_id,missing_since,updated_at) VALUES(?,?,'sending',4,NULL,NULL,0)").run(GUILD, 'chore');
  const k = w.keeper();
  const r = await sync(k, w.input(['chore']));
  assert.deepEqual([w.posts(), w.row('chore'), r.servers[0]!.unconfirmed], [0, { state: 'unconfirmed', attempt: 4, role_id: null }, [{ work: 'chore', attempt: 4 }]]);
  assert.equal(k.retry(GUILD, 'chore', 3), false);
  assert.equal(k.retry(GUILD, 'chore', 4), true);
  await sync(k, w.input(['chore']));
  assert.deepEqual([w.posts(), w.row('chore')?.state, w.row('chore')?.attempt], [1, 'made', 5]);
});

test('a create the same process has out is never changed by its own next pass, nor by a pass that took over the claim', async () => {
  const { CLAIM_MS } = await import('../src/bot/roles.ts');
  const w = await keeperWorld();
  const k = w.keeper();
  await sync(k, w.input([]));
  let release!: () => void;
  w.o.hold = new Promise<void>(r => { release = r; });
  const first = sync(k, w.input(['chore']));
  await until(() => w.posts() === 1, 2000);
  w.clock.now += CLAIM_MS + 1;
  const second = await sync(k, w.input(['chore']));
  assert.deepEqual([w.row('chore')?.state, second.servers[0]!.unconfirmed, k.retry(GUILD, 'chore', 1)], ['sending', [], false]);
  assert.match(second.servers[0]!.problems.join(' '), /the create for chore \(attempt 1\) is still waiting on Discord/);
  release();
  await first;
  w.o.hold = null;
  assert.deepEqual(w.row('chore'), { state: 'made', attempt: 1, role_id: w.roles.find(r => r.name === 'chore')!.id });
  assert.equal(w.posts(), 1);
});

/**
 * The reviewer's two-process setup: process 1's create is held; process 2 starts, reads it unconfirmed,
 * Create again makes attempt 2's role. Resolves with the role recorded, process 1's pass still out
 * and the hand that lets its create land.
 */
async function twoProcesses(w: Awaited<ReturnType<typeof keeperWorld>>) {
  const k1 = w.keeper();
  let release!: () => void;
  w.o.hold = new Promise<void>(r => { release = r; });
  const first = sync(k1, w.input(['chore']));
  await until(() => w.posts() === 1, 2000);
  // A second process starts while the first create is out, its claim lapsed by a clock step.
  w.clock.now += 10 * 60_000 + 1;
  const k2 = w.keeper();
  const seen = await sync(k2, w.input(['chore']));
  assert.deepEqual(seen.servers[0]!.unconfirmed, [{ work: 'chore', attempt: 1 }]);
  assert.equal(k2.retry(GUILD, 'chore', 1), true, 'Create again on the unconfirmed row');
  w.o.hold = null;
  const second = await sync(k2, w.input(['chore']));
  const recorded = w.roles.find(r => r.name === 'chore')!;
  assert.deepEqual([second.servers[0]!.roles, w.row('chore')], [['chore'], { state: 'made', attempt: 2, role_id: recorded.id }]);
  return { k2, first, release, recorded };
}
const extraOf = (w: Awaited<ReturnType<typeof keeperWorld>>, recorded: { id: string }) => {
  const both = w.roles.filter(r => r.name === 'chore');
  assert.equal(both.length, 2);
  return both.find(r => r.id !== recorded.id)!;
};

test('the reviewer\'s two-process replay: the first create\'s late 200 is never adopted, and every pass after it reports the extra role from its own list, until it is deleted in Discord (read 5; read 6)', async () => {
  const w = await keeperWorld();
  const { k2, first, release, recorded } = await twoProcesses(w);
  release();
  const late = await first;
  const extra = extraOf(w, recorded);
  assert.deepEqual(w.row('chore'), { state: 'made', attempt: 2, role_id: recorded.id }, 'the recorded role stays the work type\'s');
  assert.deepEqual(late.servers[0]!.others, [{ work: 'chore', roleId: extra.id }], 'the late pass lists the server after its create');
  const after = await sync(k2, w.input(['chore']));
  assert.deepEqual(after.servers[0]!.others, [{ work: 'chore', roleId: extra.id }]);
  assert.match(after.servers[0]!.problems.join(' '), new RegExp(`a role \\(${extra.id}\\) is named for chore; Claudia does not use it; if Claudia made it, it is safe to delete`));
  assert.ok(!w.writes.some(x => x.includes(extra.id)), 'never edited or deleted');
  w.roles.splice(w.roles.indexOf(extra), 1);
  const cleared = await sync(k2, w.input(['chore']));
  assert.deepEqual([cleared.state, cleared.servers[0]!.others], ['ok', []]);
  assert.equal(w.posts(), 2);
});

test('the reviewer\'s stale-list replay: a pass whose list was taken before the extra role landed never hides it; the next pass\'s list shows it (read 6, finding 1)', async () => {
  const w = await keeperWorld();
  const { k2, first, release, recorded } = await twoProcesses(w);
  // Process 2's next pass takes its list; process 1's create lands before that pass finishes.
  let listed!: () => void;
  w.o.list = new Promise<void>(r => { listed = r; });
  const reads = w.reads.n;
  const stale = sync(k2, w.input(['chore']));
  await until(() => w.reads.n === reads + 1, 2000);
  release();
  await until(() => w.roles.filter(r => r.name === 'chore').length === 2, 2000);
  await new Promise(r => setTimeout(r, 50));
  w.o.list = null;
  listed();
  await Promise.all([stale, first]);
  const extra = extraOf(w, recorded);
  const next = await sync(k2, w.input(['chore']));
  assert.ok(next.servers[0]!.problems.join(' ').includes(extra.id), 'the extra role is in status');
  assert.deepEqual(next.servers[0]!.others, [{ work: 'chore', roleId: extra.id }]);
  assert.deepEqual(w.row('chore'), { state: 'made', attempt: 2, role_id: recorded.id });
});

test('the reviewer\'s exit replay: the end of a create that made an extra role cannot be written, and the process exits; the next pass of the other process reports the role from its list (read 6, finding 2)', async () => {
  const w = await keeperWorld();
  const { k2, first, release, recorded } = await twoProcesses(w);
  w.o.locked = 1000;
  release();
  await first;
  w.o.locked = 0;
  // Process 1 exits here, with whatever it held only in memory.
  const extra = extraOf(w, recorded);
  const next = await sync(k2, w.input(['chore']));
  assert.ok(next.servers[0]!.problems.join(' ').includes(extra.id), 'the extra role is in status');
  assert.deepEqual(next.servers[0]!.others, [{ work: 'chore', roleId: extra.id }]);
  assert.deepEqual(w.row('chore'), { state: 'made', attempt: 2, role_id: recorded.id });
  assert.equal(w.posts(), 2);
});

test('a create that made its role but whose end was never written, in a process that exited, is unconfirmed on the next start, and the role is reported from the list, never adopted (read 6)', async () => {
  const w = await keeperWorld();
  const k1 = w.keeper();
  await sync(k1, w.input([]));
  w.o.locked = 1000;
  await sync(k1, w.input(['chore']));
  w.o.locked = 0;
  const made = w.roles.find(r => r.name === 'chore')!;
  const k2 = w.keeper();
  const r = await sync(k2, w.input(['chore']));
  assert.deepEqual([w.row('chore'), r.servers[0]!.unconfirmed, r.servers[0]!.others], [{ state: 'unconfirmed', attempt: 1, role_id: null }, [{ work: 'chore', attempt: 1 }], [{ work: 'chore', roleId: made.id }]]);
  assert.equal(k2.retry(GUILD, 'chore', 1), true);
  const again = await sync(k2, w.input(['chore']));
  assert.deepEqual([w.posts(), w.row('chore'), again.servers[0]!.others], [1, { state: 'open', attempt: 1, role_id: null }, [{ work: 'chore', roleId: made.id }]], 'no second create, nothing adopted');
});

test('the SQLite-lock replay: the write of how a create ended fails while the database is locked; it is tried again with backoff and lands, recording the role, with no restart (read 5)', async () => {
  const w = await keeperWorld();
  const k = w.keeper();
  await sync(k, w.input([]));
  // Locked for five tries in a row: the sixth lands.
  w.o.locked = 5;
  const r = await sync(k, w.input(['chore']));
  assert.deepEqual([w.row('chore'), r.servers[0]!.roles], [{ state: 'made', attempt: 1, role_id: w.roles.find(x => x.name === 'chore')!.id }, ['chore']]);
  assert.deepEqual(w.sleeps, [50, 100, 200, 400, 800], 'backoff between tries');
});

test('the SQLite-lock replay: a lock that outlasts every try leaves the end of the create to be written before the next pass of the same process, to unconfirmed or the role, with no restart (read 5)', async () => {
  const w = await keeperWorld();
  const k = w.keeper();
  await sync(k, w.input([]));
  w.o.locked = 1000;
  w.o.later = true;
  const r = await sync(k, w.input(['chore', 'ui']));
  w.o.later = false;
  assert.match(r.servers[0]!.problems.join(' '), /how the create for chore \(attempt 1\) ended could not be written yet; it is written again before the next pass/);
  assert.deepEqual([w.row('chore')?.state, w.row('ui')?.state], ['sending', 'sending']);
  w.o.locked = 0;
  const next = await sync(k, w.input(['chore', 'ui']));
  assert.deepEqual([w.row('chore')?.state, w.row('ui')?.state], ['unconfirmed', 'unconfirmed']);
  assert.deepEqual(next.servers[0]!.unconfirmed, [{ work: 'chore', attempt: 1 }, { work: 'ui', attempt: 1 }]);
  assert.equal(w.posts(), 2, 'nothing sent again');
  // And a success the lock held back is recorded the same way.
  assert.equal(k.retry(GUILD, 'chore', 1), true);
  w.roles.length = 2;
  w.o.locked = 1000;
  await sync(k, w.input(['chore']));
  w.o.locked = 0;
  await sync(k, w.input(['chore']));
  assert.deepEqual(w.row('chore'), { state: 'made', attempt: 2, role_id: w.roles.find(x => x.name === 'chore')!.id });
});

test('a role an earlier attempt made that lands between attempts is found by the list right before the create: no second POST, and it is reported from that list (read 4; read 6)', async () => {
  const w = await keeperWorld();
  const k = w.keeper();
  w.o.later = true;
  await sync(k, w.input(['chore']));
  w.o.later = false;
  assert.equal(k.retry(GUILD, 'chore', 1), true);
  // The next pass lists the roles before attempt 1's role lands; it lands right after that list.
  let release!: () => void;
  w.o.list = new Promise<void>(r => { release = r; });
  const reads = w.reads.n;
  const pass = sync(k, w.input(['chore']));
  await until(() => w.reads.n === reads + 1, 2000);
  w.land();
  w.o.list = null;
  release();
  const r = await pass;
  const landed = w.roles.find(x => x.name === 'chore')!;
  assert.equal(w.posts(), 1, 'no second create');
  assert.deepEqual(r.servers[0]!.others, [{ work: 'chore', roleId: landed.id }]);
  assert.match(r.servers[0]!.problems.join(' '), new RegExp(`a role \\(${landed.id}\\) is named for chore; Claudia does not use it; if Claudia made it, it is safe to delete`));
  assert.deepEqual(w.row('chore'), { state: 'open', attempt: 1, role_id: null }, 'never taken as hers');
  await sync(k, w.input(['chore']));
  assert.equal(w.posts(), 1);
});

test('on the Intake page, Create again during the replacement create is refused, and after its 504 nothing more is sent until a click names the new attempt (read 2, finding 1)', async () => {
  const registry = registryCopy();
  editWork(registry, w => { w.docs = ['light']; });
  const t = await setup({ registryPath: registry }, {}, { rolesTickMs: 20 });
  try {
    t.database().prepare("INSERT INTO bot_work_roles(guild_id,work,state,attempt,role_id,missing_since,updated_at) VALUES(?,?,'unconfirmed',1,NULL,NULL,0)").run(GUILD, 'docs');
    const create = { hold: null as Promise<void> | null, status: null as number | null };
    const g = server(t, { create });
    await allMade(t);
    const posts = () => g.writes.length;
    const before = posts();
    let release!: () => void;
    create.hold = new Promise<void>(r => { release = r; });
    create.status = 504;
    assert.deepEqual(await t.rpc('roles.createAgain', { guildId: GUILD, work: 'docs', attempt: 1 }), { cleared: true });
    await until(() => posts() === before + 1, 8000);
    assert.deepEqual(await t.rpc('roles.createAgain', { guildId: GUILD, work: 'docs', attempt: 1 }), { cleared: false }, 'the second click while it is in flight');
    release();
    await until(async () => (await rolesStatus(t)).servers[0]?.unconfirmed.some(u => u.work === 'docs' && u.attempt === 2) === true, 8000);
    create.hold = null;
    create.status = null;
    await new Promise(r => setTimeout(r, 300));
    assert.equal(posts(), before + 1, 'no further create without a new click');
    assert.deepEqual(await t.rpc('roles.createAgain', { guildId: GUILD, work: 'docs', attempt: 1 }), { cleared: false }, 'a page still showing attempt 1');
    assert.deepEqual(await t.rpc('roles.createAgain', { guildId: GUILD, work: 'docs', attempt: 2 }), { cleared: true });
    await allMade(t, WORK.length + 1);
    assert.equal(posts(), before + 2);
  } finally { await t.stop(); }
});

test('a lost create that did make its role is never taken after Create again: the role of that name is reported and nothing more is made (rule 4)', async () => {
  const w = await keeperWorld();
  w.o.lose = true;
  await sync(w.keeper(), w.input(['chore']));
  w.o.lose = false;
  const k = w.keeper();
  k.retry(GUILD, 'chore', 1);
  const r = await sync(k, w.input(['chore']));
  assert.equal(w.posts(), 1);
  assert.deepEqual(w.row('chore'), { state: 'open', attempt: 1, role_id: null }, 'no role recorded');
  assert.match(r.servers[0]!.problems.join(' '), /a role \(\d+\) is named for chore; Claudia does not use it; if Claudia made it, it is safe to delete/);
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
  assert.deepEqual(w.row('chore'), { state: 'unconfirmed', attempt: 1, role_id: null });
  const r = await sync(w.keeper(), w.input(['chore']));
  assert.deepEqual([w.posts(), r.servers[0]!.unconfirmed], [1, [{ work: 'chore', attempt: 1 }]]);
});

test('Create again on the Intake page clears an unconfirmed create, and the keeper makes the role (rule 4)', async () => {
  const registry = registryCopy();
  editWork(registry, w => { w.docs = ['light']; });
  const t = await setup({ registryPath: registry }, {}, { rolesTickMs: 20 });
  try {
    // A create for docs that was cut off: recorded as unconfirmed before the server is sent.
    t.database().prepare("INSERT INTO bot_work_roles(guild_id,work,state,attempt,role_id,missing_since,updated_at) VALUES(?,?,'unconfirmed',1,NULL,NULL,0)").run(GUILD, 'docs');
    const g = server(t);
    await until(async () => (await rolesStatus(t)).servers[0]?.unconfirmed.some(u => u.work === 'docs') === true, 8000);
    await new Promise(r => setTimeout(r, 200));
    const posts = g.writes.length;
    assert.equal(posts, WORK.length, 'every work type but docs');
    assert.ok(!g.ours().some(r => r.name === 'docs'), 'nothing sent for docs while it is unconfirmed');
    assert.deepEqual(await t.rpc('roles.createAgain', { guildId: GUILD, work: 'docs', attempt: 1 }), { cleared: true });
    await allMade(t, WORK.length + 1);
    assert.deepEqual([g.writes.length, g.roleOf('docs').permissions], [posts + 1, '0']);
    assert.deepEqual(await t.rpc('roles.createAgain', { guildId: GUILD, work: 'docs', attempt: 1 }), { cleared: false });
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

test('the role schema is one contiguous group before the history migration, keyed by server', async () => {
  const { default: Database } = await import('better-sqlite3');
  const { MIGRATIONS, migrateLocal } = await import('../src/db.ts');
  const roleStatements = MIGRATIONS.filter(s => /bot_work_roles|bot_role_|role_mentions/.test(s));
  const historyIndex = MIGRATIONS.findIndex(sql => sql.startsWith('CREATE TABLE bot_history ('));
  assert.deepEqual(roleStatements, MIGRATIONS.slice(historyIndex - roleStatements.length, historyIndex), 'all deployed role statements precede the history step');
  const db = new Database(':memory:');
  migrateLocal(db as never);
  const columns = (table: string) => (db.prepare(`PRAGMA table_info(${table})`).all() as { name: string; pk: number }[]).map(c => [c.name, c.pk]);
  assert.deepEqual(columns('bot_work_roles'), [['guild_id', 1], ['work', 2], ['state', 0], ['attempt', 0], ['role_id', 0], ['missing_since', 0], ['updated_at', 0]]);
  assert.deepEqual(columns('bot_role_duplicates'), [], 'no duplicate bookkeeping');
  assert.deepEqual(columns('bot_role_claims'), [['guild_id', 1], ['owner', 0], ['expires_at', 0]]);
  assert.deepEqual(columns('bot_role_work_keys'), [['id', 1], ['work', 0]]);
});

test('fresh history waits for the guild snapshot before admitting a misplaced role tag', async () => {
  const t = await setup(...STARTS);
  try {
    const g = server(t);
    await allMade(t);
    const role = g.roleOf('chore').id;
    const content = `Fix <@&${role}> the dated fixture #chore`;
    const live = t.send({ content, guild_id: GUILD, mention_roles: [role] });
    await until(() => t.repliesIn(live).length === 1);
    assert.match(t.repliesIn(live)[0]!, /tag before its end/);
    const id = t.idSentAt(0);
    const other = t.http.control.respond;
    const history = { id, channel_id: CH, author: { id: PETER }, type: 0,
      content, mentions: [{ id: BOT_USER.id }], mention_roles: [role] };
    let fetched = false;
    t.http.control.respond = call => {
      if (call.method !== 'GET' || call.path !== `/channels/${CH}/messages`) return other?.(call);
      fetched = true;
      return historyPage(call, [history]);
    };
    t.step(6000);
    t.gw.current.serverClose(4007);
    await until(() => t.gw.sent(2).length === 2);
    await new Promise<void>(resolve => setImmediate(resolve));
    assert.equal(fetched, false, 'no GET before GUILD_CREATE');
    assert.equal(stateOf(t, id), undefined, 'no admission before GUILD_CREATE');
    g.snapshot();
    await until(() => t.repliesIn(id).length === 1);
    assert.match(t.repliesIn(id)[0]!, /tag before its end/);
    assert.deepEqual(stateOf(t, id), stateOf(t, live));
    assert.equal(t.world.spawns.length, 0);
  } finally { await t.stop(); }
});

test('the four-bucket registry swap (FV-42): Claudia makes general\'s role, keeps every retired role in Discord and on record, and status names the retired ones for Peter to delete by hand', async () => {
  const registry = registryCopy();
  const t = await setup({ registryPath: registry }, {}, { rolesTickMs: 20 });
  try {
    const g = server(t);
    await allMade(t);
    const before = new Map(g.ours().map(r => [r.name, r.id]));
    const four = JSON.parse(readFileSync(new URL('./fixtures/registry-four.json', import.meta.url), 'utf8')) as Record<string, unknown>;
    writeFileSync(registry, JSON.stringify(four));
    const retired = WORK.filter(w => !['ui', 'complex-backend', 'long-horizon'].includes(w)).sort();
    await until(async () => (await rolesStatus(t)).servers[0]?.orphaned.length === retired.length && g.ours().some(r => r.name === 'general'), 8000);
    assert.deepEqual((await rolesStatus(t)).servers[0]!.orphaned.map(o => o.work).sort(), retired);
    for (const w of retired) assert.ok(g.roles.some(r => r.id === before.get(w)), `${w} stays in Discord`);
    for (const w of ['ui', 'complex-backend', 'long-horizon']) assert.equal(g.roleOf(w).id, before.get(w), `${w} keeps its role`);
    // Only creates: one per old work type, then general's.
    assert.deepEqual(g.writes.map(w => `${w.method} ${w.path}`), Array(WORK.length + 1).fill(`POST /guilds/${GUILD}/roles`));
  } finally { await t.stop(); }
});
