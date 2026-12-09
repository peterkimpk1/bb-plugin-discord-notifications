/**
 * Review read 1 of PR #19 (NM-3730): what leaves the Contributors reads is redacted or shape-checked,
 * an unset owner fails closed, and People reads survive a database without the GitHub login table
 * and a replay of its step. On the fake BB host and fake Discord.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createFakePluginHost } from '@get-bb/plugin-sdk/testing';
import Database from 'better-sqlite3';
import { AK, CH, hostSetup, JEV_KEY, PETER, until, type Host } from './fakes/host.ts';
import { BOT_USER } from './fakes/discord.ts';
import { MIGRATIONS } from '../src/db.ts';
import { createPeopleStore, type PersonInput } from '../src/intake/people.ts';

const setup = hostSetup(createFakePluginHost as never);
const GUILD = '987000000000000001';

interface Row { threadId: string; guildId: string | null; channelId: string; authorId: string; authorName: string | null; githubLogin: string | null; runThreadId: string | null; taskKey: string | null }
type Threads = { available: true; threads: Row[] } | { available: false; reason: string };
type Authors = Record<string, { authorId: string; authorName: string | null; githubLogin: string | null }> | { available: false; reason: string };
const threads = (t: Host) => t.rpc<Threads>('contributors.threads', {});
const listed = async (t: Host) => {
  const r = await threads(t);
  assert.equal(r.available, true, JSON.stringify(r));
  return (r as { threads: Row[] }).threads;
};

function seedThread(t: Host, row: { id: string; author: string; parent?: string; createdAt?: number }) {
  const db = t.database();
  const at = row.createdAt ?? Date.now();
  db.prepare(`INSERT INTO bot_messages(id,discord_channel_id,author_id,state,created_at,updated_at) VALUES(?,?,?,'replied',?,?)`).run(row.id, row.parent ?? CH, row.author, at, at);
  db.prepare(`INSERT INTO bot_threads(discord_thread_id,origin_message_id,channel,parent_channel_id,author_id,request,created_at) VALUES(?,?,'factory',?,?,'A request',?)`)
    .run(row.id, row.id, row.parent ?? CH, row.author, at);
}
function seedStart(t: Host, row: { request: string; author: string; run: string | null; task?: string | null }) {
  t.database().prepare(`INSERT INTO bot_starts (request_id, channel, author_id, state, project_id, host_id, seat, work, provider, model, effort,
    permission_mode, pull_request, workspace, task, title, run_thread_id, sent_at) VALUES (?, 'factory', ?, 'confirmed', 'p', 'h', 's', 'chore', 'codex', 'm', 'high', 'auto', 'none', 'worktree', ?, 't', ?, 1)`)
    .run(row.request, row.author, row.task ?? null, row.run);
}

// ── Finding 1: author fields bypassed redaction. Class: a stored value leaves a Contributors read
// without redaction or a shape check. ─────────────────────────────────────────────────────────────

test('a People name and GitHub login holding a configured secret never leave either read; a changed login is null, never partly masked', async () => {
  const t = await setup({ typesafeApiKey: JEV_KEY, discordStarts: true }, {}, { live: true });
  try {
    await t.setPerson(AK, { name: `AK ${JEV_KEY}`, githubLogin: JEV_KEY });
    await t.setPerson(PETER, { name: `Peter ${JEV_KEY}`, githubLogin: JEV_KEY });
    seedThread(t, { id: '840000000000000001', author: AK });
    const m = t.send({ content: 'Fix the dated marketing test #chore' });
    await until(() => t.repliesIn(m).length >= 1);
    const [row] = await listed(t);
    const authors = await t.rpc<Authors>('starts.authors', { runThreadIds: ['thr_run1'] });
    const text = JSON.stringify([row, authors]);
    assert.ok(!text.includes(JEV_KEY), text);
    assert.equal(row!.githubLogin, null);
    assert.match(row!.authorName ?? '', /^AK /);
    const peter = (authors as Record<string, { authorName: string | null; githubLogin: string | null }>).thr_run1!;
    assert.equal(peter.githubLogin, null);
    assert.match(peter.authorName ?? '', /^Peter /);
  } finally { await t.stop(); }
});

test('a stored id, run thread or task key of any other shape is never shown', async () => {
  const t = await setup();
  try {
    t.gw.dispatch('GUILD_CREATE', { id: GUILD, name: 'Factory', owner_id: BOT_USER.id, roles: [], channels: [{ id: CH, type: 0, name: 'factory' }] });
    await until(() => !!t.database().prepare('SELECT 1 FROM bot_directory WHERE key=?').get(`guild:${GUILD}`));
    seedThread(t, { id: '850000000000000001', author: AK });
    seedStart(t, { request: '850000000000000001', author: AK, run: 'thr_ok <@everyone>', task: 'NM-1 <@everyone>' });
    seedThread(t, { id: '850000000000000002', author: 'not-a-snowflake', createdAt: Date.now() - 1000 });
    seedThread(t, { id: 'thread <@everyone>', author: AK, createdAt: Date.now() - 2000 });
    seedThread(t, { id: '850000000000000004', author: AK, parent: 'channel <@everyone>', createdAt: Date.now() - 3000 });
    const list = await listed(t);
    assert.deepEqual(list.map(r => r.threadId), ['850000000000000001'], 'rows whose ids are not Discord ids are left out');
    assert.deepEqual([list[0]!.runThreadId, list[0]!.taskKey, list[0]!.guildId], [null, null, GUILD]);
    seedStart(t, { request: '850000000000000009', author: 'not-a-snowflake', run: 'thr_bad' });
    assert.deepEqual(await t.rpc<Authors>('starts.authors', { runThreadIds: ['thr_bad'] }), {});
  } finally { await t.stop(); }
});

test('a well-formed run thread and task key from the start record are shown as stored', async () => {
  const t = await setup();
  try {
    seedThread(t, { id: '860000000000000001', author: AK });
    seedStart(t, { request: '860000000000000001', author: AK, run: 'thr_abc123', task: 'NM-3730' });
    const [row] = await listed(t);
    assert.deepEqual([row!.runThreadId, row!.taskKey], ['thr_abc123', 'NM-3730']);
  } finally { await t.stop(); }
});

// ── Finding 2: an unset owner exposed the owner's requests. Class: an owner check that fails open. ──

test('with no owner set, contributors.threads is unavailable and says why; starts.authors still answers', async () => {
  const t = await setup({ ownerDiscordUserId: '' });
  try {
    seedThread(t, { id: '870000000000000001', author: PETER });
    const r = await threads(t);
    assert.equal(r.available, false);
    assert.match((r as { reason: string }).reason, /owner/i);
    assert.ok(!JSON.stringify(r).includes('870000000000000001'));
    seedStart(t, { request: '870000000000000001', author: PETER, run: 'thr_owner' });
    assert.deepEqual(await t.rpc<Authors>('starts.authors', { runThreadIds: ['thr_owner'] }), { thr_owner: { authorId: PETER, authorName: 'Peter', githubLogin: null } });
  } finally { await t.stop(); }
});

// ── Finding 3: People reads failed without the GitHub login storage. Class: a People read or write
// that assumes the login storage exists. ──────────────────────────────────────────────────────────

const base: PersonInput = { discordUserId: AK, name: 'AK', hostId: null, projectIds: [], ceiling: { seats: [], permissionMode: 'accept-edits', pullRequest: 'draft' } };

test('on a main-schema database People reads work and read no login; a save without a login works too', () => {
  const db = new Database(':memory:');
  for (const sql of MIGRATIONS.slice(0, -1)) db.exec(sql);
  db.prepare('INSERT INTO intake_people(id,body,updated_at) VALUES(?,?,?)').run(AK, JSON.stringify(base), 5);
  const people = createPeopleStore(db as never);
  assert.deepEqual(people.get(AK), { ...base, githubLogin: null, updatedAt: 5 });
  assert.deepEqual(people.list().map(p => p.githubLogin), [null]);
  assert.equal(people.save({ ...base, name: 'AK two' }).name, 'AK two');
  assert.equal(people.remove(AK), true);
});

test('replaying the GitHub login step keeps every stored login', () => {
  const db = new Database(':memory:');
  for (const sql of MIGRATIONS) db.exec(sql);
  const people = createPeopleStore(db as never);
  people.save({ ...base, githubLogin: 'octo-cat' });
  db.exec(MIGRATIONS.at(-1)!);
  assert.equal(people.get(AK)!.githubLogin, 'octo-cat');
});

test('removing a person removes their login, so adding them again starts with none', () => {
  const db = new Database(':memory:');
  for (const sql of MIGRATIONS) db.exec(sql);
  const people = createPeopleStore(db as never);
  people.save({ ...base, githubLogin: 'octo-cat' });
  people.remove(AK);
  assert.equal(people.save(base).githubLogin, null);
  assert.equal(db.prepare('SELECT count(*) FROM intake_people_github').pluck().get(), 0);
});

test('with the login table gone, people.list and both reads still answer, with no login', async () => {
  const t = await setup({ discordStarts: true }, {}, { live: true });
  try {
    seedThread(t, { id: '880000000000000001', author: AK });
    const m = t.send({ content: 'Fix the dated marketing test #chore' });
    await until(() => t.repliesIn(m).length >= 1);
    t.database().exec('DROP TABLE intake_people_github');
    const people = (await t.rpc<{ people: { githubLogin: string | null }[] }>('people.list')).people;
    assert.deepEqual(people.map(p => p.githubLogin), [null, null]);
    assert.deepEqual((await listed(t)).map(r => [r.authorName, r.githubLogin]), [['AK', null]]);
    assert.deepEqual(await t.rpc<Authors>('starts.authors', { runThreadIds: ['thr_run1'] }), { thr_run1: { authorId: PETER, authorName: 'Peter', githubLogin: null } });
  } finally { await t.stop(); }
});
