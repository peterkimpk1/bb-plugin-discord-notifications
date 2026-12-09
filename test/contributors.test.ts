/**
 * What the plugin serves Factory's Contributors view (NM-3730, the shared contract with Amendment 1):
 * the owner-entered GitHub login on a People record, the contributor threads the bot answered, and
 * who started each run it started. Runs on the fake BB host and fake Discord; nothing reaches either.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createFakePluginHost } from '@get-bb/plugin-sdk/testing';
import Database from 'better-sqlite3';
import { AK, BOT_TOKEN, CH, hostSetup, NO_RECORD, PETER, until, type Host } from './fakes/host.ts';
import { BOT_USER } from './fakes/discord.ts';
import { MIGRATIONS } from '../src/db.ts';

/** The login's own step, found by its text: steps appended after it (FV-40) move it from the end. */
const LOGIN_STEP = MIGRATIONS.findIndex(sql => /^CREATE TABLE IF NOT EXISTS intake_people_github \(/.test(sql));
import { createPeopleStore, personInputSchema, type PersonInput } from '../src/intake/people.ts';

const setup = hostSetup(createFakePluginHost as never);
const DAY = 24 * 60 * 60 * 1000;
const GUILD = '987000000000000001';

interface ContributorThread {
  threadId: string; guildId: string | null; channelId: string; authorId: string; authorName: string | null; githubLogin: string | null;
  request: string; state: string; openQuestion: string | null; runThreadId: string | null; taskKey: string | null; createdAt: number;
}
type Threads = { available: true; threads: ContributorThread[] } | { available: false; reason: string };
type Authors = Record<string, { authorId: string; authorName: string | null; githubLogin: string | null }> | { available: false; reason: string };

const threads = (t: Host, input: { sinceMs?: number; limit?: number } = {}) => t.rpc<Threads>('contributors.threads', input);
const listed = async (t: Host, input: { sinceMs?: number; limit?: number } = {}) => {
  const r = await threads(t, input);
  assert.equal(r.available, true, JSON.stringify(r));
  return (r as { threads: ContributorThread[] }).threads;
};

/** A bot thread and its origin message, written as `bind` and `settle` leave them. */
function seedThread(t: Host, row: { id: string; author: string; state: string; request?: string; createdAt?: number; choice?: unknown; parent?: string }) {
  const db = t.database();
  const at = row.createdAt ?? Date.now();
  db.prepare(`INSERT INTO bot_messages(id,discord_channel_id,author_id,state,created_at,updated_at) VALUES(?,?,?,?,?,?)`).run(row.id, row.parent ?? CH, row.author, row.state, at, at);
  db.prepare(`INSERT INTO bot_threads(discord_thread_id,origin_message_id,channel,parent_channel_id,author_id,request,choice,created_at) VALUES(?,?,?,?,?,?,?,?)`)
    .run(row.id, row.id, 'factory', row.parent ?? CH, row.author, row.request ?? 'A request', row.choice === undefined ? null : JSON.stringify(row.choice), at);
}

async function withGuild(t: Host) {
  t.gw.dispatch('GUILD_CREATE', { id: GUILD, name: 'Factory', owner_id: BOT_USER.id, roles: [], channels: [{ id: CH, type: 0, name: 'factory' }] });
  await until(() => !!t.database().prepare('SELECT 1 FROM bot_directory WHERE key=?').get(`guild:${GUILD}`));
}

// ── The GitHub login on a People record ───────────────────────────────────────────────────────────

const base: PersonInput = { discordUserId: AK, name: 'AK', hostId: null, projectIds: [], ceiling: { seats: [], permissionMode: 'accept-edits', pullRequest: 'draft' } };

test('a GitHub login follows GitHub\'s login syntax and is kept in lowercase', () => {
  const login = (githubLogin: unknown) => personInputSchema.safeParse({ ...base, githubLogin });
  for (const ok of ['a', 'octocat', 'Octo-Cat', 'a1-b2-c3', 'x'.repeat(39), '  padded  ']) assert.equal(login(ok).success, true, ok);
  assert.equal(login('Octo-Cat').data?.githubLogin, 'octo-cat');
  assert.equal(login('  padded  ').data?.githubLogin, 'padded');
  for (const bad of ['', '-lead', 'trail-', 'two--hyphens', 'under_score', 'dot.name', 'x'.repeat(40), 'sp ace', 'ünï']) assert.equal(login(bad).success, false, bad);
  assert.equal(login(null).success, true, 'null: no login');
  assert.equal(personInputSchema.safeParse(base).success, true, 'a record without the field still parses');
});

test('the login is stored by its own appended step; leaving it out keeps it and null clears it', () => {
  const db = new Database(':memory:');
  for (const sql of MIGRATIONS) db.exec(sql);
  assert.ok(LOGIN_STEP > 0, 'the login has its own appended step');
  const people = createPeopleStore(db as never);
  assert.equal(people.save({ ...base, githubLogin: 'Octo-Cat' }).githubLogin, 'octo-cat');
  const row = db.prepare('SELECT p.body, g.login FROM intake_people p JOIN intake_people_github g ON g.discord_user_id=p.id WHERE p.id=?').get(AK) as { body: string; login: string };
  assert.equal(row.login, 'octo-cat');
  assert.equal('githubLogin' in JSON.parse(row.body), false, 'the body keeps the fields it had');
  assert.equal(people.save({ ...base, name: 'AK two' }).githubLogin, 'octo-cat', 'a save without the field keeps the login');
  assert.equal(people.save({ ...base, githubLogin: null }).githubLogin, null);
  assert.equal(people.get(AK)!.githubLogin, null);
});

test('a People record saved before this version reads with no login and is otherwise unchanged', () => {
  const db = new Database(':memory:');
  for (const sql of MIGRATIONS.slice(0, LOGIN_STEP)) db.exec(sql);
  db.prepare('INSERT INTO intake_people(id,body,updated_at) VALUES(?,?,?)').run(AK, JSON.stringify(base), 5);
  db.exec(MIGRATIONS[LOGIN_STEP]!);
  const before = createPeopleStore(db as never).get(AK)!;
  assert.deepEqual(before, { ...base, githubLogin: null, updatedAt: 5 });
});

test('people.save and people.list carry the login, and an invalid login is refused with a reason', async () => {
  const t = await setup();
  try {
    await t.setPerson(AK, { githubLogin: 'AK-Dev' });
    const ak = (await t.rpc<{ people: { discordUserId: string; githubLogin: string | null }[] }>('people.list')).people.find(p => p.discordUserId === AK)!;
    assert.equal(ak.githubLogin, 'ak-dev');
    const peter = (await t.rpc<{ people: { discordUserId: string; githubLogin: string | null }[] }>('people.list')).people.find(p => p.discordUserId === PETER)!;
    assert.equal(peter.githubLogin, null);
    const stamp = (await t.rpc<{ people: { discordUserId: string; updatedAt: number }[] }>('people.list')).people.find(p => p.discordUserId === AK)!.updatedAt;
    // The RPC's input schema refuses it before anything is saved, as it does any other invalid field.
    await assert.rejects(t.rpc('people.save', { person: { ...base, githubLogin: '-nope' }, expectedUpdatedAt: stamp }));
    const after = (await t.rpc<{ people: { discordUserId: string; githubLogin: string | null; updatedAt: number }[] }>('people.list')).people.find(p => p.discordUserId === AK)!;
    assert.deepEqual([after.githubLogin, after.updatedAt], ['ak-dev', stamp], 'nothing was saved');
  } finally { await t.stop(); }
});

// ── contributors.threads ──────────────────────────────────────────────────────────────────────────

test('a contributor\'s thread the bot answered is listed with their People name, GitHub login and the thread\'s server; the owner\'s are not', async () => {
  const t = await setup();
  try {
    await withGuild(t);
    await t.setPerson(AK, { githubLogin: 'AK-Dev' });
    const mine = t.send({ content: 'Fix the css on the login page' });
    await until(() => t.repliesIn(mine).length >= 1);
    const theirs = t.send({ content: 'Fix the css on the pricing page', author: { id: AK } });
    await until(() => t.repliesIn(theirs).length >= 1);
    const list = await listed(t);
    assert.deepEqual(list.map(x => x.threadId), [theirs], 'the owner\'s own thread is left out');
    const row = list[0]!;
    const state = t.database().prepare('SELECT state FROM bot_messages WHERE id=?').pluck().get(theirs);
    assert.deepEqual({ ...row, createdAt: typeof row.createdAt }, {
      threadId: theirs, guildId: GUILD, channelId: CH, authorId: AK, authorName: 'AK', githubLogin: 'ak-dev',
      request: 'Fix the css on the pricing page', state, openQuestion: null, runThreadId: null, taskKey: null, createdAt: 'number',
    });
    assert.ok(['replied', 'asked'].includes(row.state));
  } finally { await t.stop(); }
});

test('each origin state maps to the contract\'s, and an open choice is the question', async () => {
  const t = await setup();
  try {
    const now = Date.now();
    const cases: [string, string][] = [['replied', 'replied'], ['asked', 'asked'], ['refused', 'refused'], ['started', 'started'], ['failed', 'failed'], ['unconfirmed', 'started'], ['ignored', 'open'], ['paused', 'open'], ['handling', 'open']];
    cases.forEach(([state], i) => seedThread(t, { id: String(800000000000000000n + BigInt(i)), author: AK, state, createdAt: now - i * 1000,
      ...(state === 'asked' ? { choice: { options: ['ui-small', 'chore', 'bug-fix'], request: 'x', messageId: String(800000000000000001n) } } : {}) }));
    const list = await listed(t);
    assert.deepEqual(list.map(x => x.state), cases.map(([, to]) => to));
    assert.deepEqual(list.map(x => x.openQuestion), cases.map(([s]) => (s === 'asked' ? 'Pick one: ui-small, chore, bug-fix' : null)));
  } finally { await t.stop(); }
});

test('an author without a People record has no name or login, and a thread whose server the directory does not know has no guild', async () => {
  const t = await setup();
  try {
    seedThread(t, { id: '810000000000000001', author: NO_RECORD, state: 'replied', parent: '555555555555555555' });
    const [row] = await listed(t);
    assert.deepEqual([row!.authorId, row!.authorName, row!.githubLogin, row!.guildId, row!.channelId], [NO_RECORD, null, null, null, '555555555555555555']);
  } finally { await t.stop(); }
});

test('the request is trimmed to 280 characters and sealed again as it leaves', async () => {
  const t = await setup();
  try {
    const now = Date.now();
    seedThread(t, { id: '820000000000000001', author: AK, state: 'replied', request: `token ${BOT_TOKEN} ${'y'.repeat(400)}`, createdAt: now });
    seedThread(t, { id: '820000000000000002', author: AK, state: 'replied', request: `${'é'.repeat(279)}😀😀`, createdAt: now - 1000 });
    const [secret, emoji] = await listed(t);
    assert.ok(!secret!.request.includes(BOT_TOKEN), 'no secret leaves');
    assert.ok([...secret!.request].length <= 280);
    assert.equal([...emoji!.request].length, 280);
    assert.ok(emoji!.request.endsWith('é😀'), 'no character is cut in half');
  } finally { await t.stop(); }
});

test('newest first, 30 days by default, sinceMs and limit narrow it, and limit is capped at 500', async () => {
  const t = await setup();
  try {
    const now = Date.now();
    seedThread(t, { id: '830000000000000001', author: AK, state: 'replied', createdAt: now - 31 * DAY });
    seedThread(t, { id: '830000000000000002', author: AK, state: 'replied', createdAt: now - 2 * DAY });
    seedThread(t, { id: '830000000000000003', author: AK, state: 'replied', createdAt: now - 1 * DAY });
    assert.deepEqual((await listed(t)).map(x => x.threadId), ['830000000000000003', '830000000000000002']);
    assert.deepEqual((await listed(t, { sinceMs: 0 })).map(x => x.threadId), ['830000000000000003', '830000000000000002', '830000000000000001']);
    assert.deepEqual((await listed(t, { sinceMs: now - 1.5 * DAY })).map(x => x.threadId), ['830000000000000003']);
    assert.deepEqual((await listed(t, { sinceMs: 0, limit: 1 })).map(x => x.threadId), ['830000000000000003']);
    await assert.rejects(threads(t, { limit: 501 }));
    await assert.rejects(threads(t, { limit: 0 }));
  } finally { await t.stop(); }
});

test('with the bot off, or the store unreadable, contributors.threads says it is unavailable instead of listing nothing', async () => {
  const off = await setup({ discordBotToken: '' });
  try {
    const r = await threads(off);
    assert.equal(r.available, false);
    assert.equal(typeof (r as { reason: string }).reason, 'string');
  } finally { await off.stop(); }
  const t = await setup();
  try {
    t.database().exec('ALTER TABLE bot_threads RENAME TO bot_threads_away');
    const r = await threads(t);
    t.database().exec('ALTER TABLE bot_threads_away RENAME TO bot_threads');
    assert.equal(r.available, false);
    assert.ok(!JSON.stringify(r).includes('bot_threads'), 'the reason names no table');
  } finally { await t.stop(); }
});

// ── starts.authors ────────────────────────────────────────────────────────────────────────────────

test('starts.authors names who started each run this plugin started, the owner included, and leaves out the rest', async () => {
  const t = await setup({ discordStarts: true }, {}, { live: true });
  try {
    await t.setPerson(PETER, { githubLogin: 'PeterKimPK1' });
    const m = t.send({ content: 'Fix the dated marketing test #chore' });
    await until(() => t.repliesIn(m).length >= 1);
    assert.match(t.repliesIn(m)[0]!, /^\*\*Started\.\*\*/);
    const r = await t.rpc<Authors>('starts.authors', { runThreadIds: ['thr_run1', 'thr_elsewhere', 'thr_run1'] });
    assert.deepEqual(r, { thr_run1: { authorId: PETER, authorName: 'Peter', githubLogin: 'peterkimpk1' } });
    assert.deepEqual(await t.rpc<Authors>('starts.authors', { runThreadIds: [] }), {});
    assert.deepEqual(await listed(t), [], 'the owner\'s own thread is not a contributor thread');
    await assert.rejects(t.rpc('starts.authors', { runThreadIds: Array.from({ length: 501 }, (_, i) => `thr_${i}`) }));
    assert.deepEqual(Object.keys(await t.rpc<Authors>('starts.authors', { runThreadIds: Array.from({ length: 500 }, (_, i) => `thr_${i}`) })), []);
  } finally { await t.stop(); }
});

test('with the bot off, or the store unreadable, starts.authors says it is unavailable', async () => {
  const off = await setup({ discordBotToken: '' });
  try {
    const r = await off.rpc<Authors>('starts.authors', { runThreadIds: ['thr_run1'] });
    assert.equal((r as { available: boolean }).available, false);
  } finally { await off.stop(); }
  const t = await setup();
  try {
    t.database().exec('ALTER TABLE bot_starts RENAME TO bot_starts_away');
    const r = await t.rpc<Authors>('starts.authors', { runThreadIds: ['thr_run1'] });
    t.database().exec('ALTER TABLE bot_starts_away RENAME TO bot_starts');
    assert.equal((r as { available: boolean }).available, false);
  } finally { await t.stop(); }
});
