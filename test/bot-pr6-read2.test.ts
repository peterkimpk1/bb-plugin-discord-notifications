/**
 * PR 6 review read 2 (NM-3471, at fcaa9f0): each of the ten findings as a scenario, on the fake host,
 * the fake gateway and the fake Discord HTTP side, at the production thresholds. Every test here
 * fails on fcaa9f0 (`proof/pr6-read2.sh`).
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createFakePluginHost } from '@get-bb/plugin-sdk/testing';
import type { DirectoryView } from '../src/rpc.ts';
import { BOT_USER } from './fakes/discord.ts';
import { AK, ceiling, CH, hostSetup, registryPath, until, type Host } from './fakes/host.ts';

const setup = hostSetup(createFakePluginHost as never);
/** Starting runs on, the channel starting chores and small UI work. */
const live = (settings: Record<string, string | number | boolean> = {}, channel: Record<string, unknown> = {}) =>
  setup({ discordStarts: true, ...settings }, { startWork: ['chore', 'ui-small'], ...channel }, { live: true });
const reactions = (t: Host, id: string) => t.http.reactions(id).map(r => r.sign);
const stateOf = (t: Host, id: string) => t.rows<{ state: string; detail: string }>('SELECT state, detail FROM bot_messages WHERE id=?', id)[0];
const settled = (t: Host, id: string) => until(() => !['queued', 'handling', undefined].includes(stateOf(t, id)?.state), 8000);
/** Nothing queued for a message is still waiting to be sent. */
const sent = (t: Host, id: string) => until(() => t.rows("SELECT 1 FROM notices WHERE id LIKE ? AND status IN ('pending','sending')", `bot:${id}%`).length === 0, 8000);
const trigger = async (t: Host) => (await t.rpc<{ channels: { id: string; trigger: string }[] }>('channels.list')).channels.find(c => c.id === 'factory')!.trigger;
const GUILDS = 1, GUILD_MESSAGES = 1 << 9, MESSAGE_CONTENT = 1 << 15;
const BOT = BOT_USER.id;

// Class 1: the mention rule holds from admission to the start, and across a change of connection.

test('an unmentioned request that waited while its channel was set to answer only a mention starts nothing and gets no reply (read 2, P0)', async () => {
  const t = await live({ startsAtOnce: 9 }, { runsAtOnce: 9, trigger: 'every' });
  try {
    // The first request is held at the start's read of BB's machines; the second waits behind it.
    let release!: () => void;
    let waiting = false;
    const wait = new Promise<void>(r => { release = r; });
    t.world.bb.hostsGate = () => { waiting = true; return wait; };
    const first = t.send({ content: 'Tidy the fixture records #chore' });
    await until(() => waiting);
    const plain = t.send({ content: 'Fix the dated marketing test #chore', mentions: [] });
    await until(() => stateOf(t, plain)?.state === 'queued');
    await t.setChannel({ trigger: 'mention' });
    t.world.bb.hostsGate = null;
    release();
    await settled(t, first);
    await settled(t, plain);
    await t.drain();
    assert.deepEqual(t.world.spawns, [], 'nothing started');
    assert.equal(stateOf(t, plain)!.state, 'ignored');
    assert.match(stateOf(t, plain)!.detail, /answers only when the bot is mentioned/);
    assert.deepEqual(t.repliesIn(plain), [], 'and it is not answered');
    // Its 👀 does not stay.
    await sent(t, plain);
    assert.deepEqual(reactions(t, plain), ['+👀', '-👀']);
    // Mentioned, the same words start.
    const again = t.send({ content: 'Fix the dated marketing test #chore' });
    await until(() => t.repliesIn(again).length === 1);
    assert.match(t.repliesIn(again)[0]!, /^\*\*Started\.\*\*/);
  } finally { await t.stop(); }
});

test('a channel reads every message only from the moment the connection being read carries message text: the save waits for it, and the first unmentioned request after it is answered (read 2, P0)', { timeout: 30_000 }, async () => {
  const t = await setup();
  try {
    const identifies = () => t.gw.sent(2).map(p => (p.d as { intents: number }).intents);
    // The last session start was a moment ago: Discord's 5-second spacing holds the new Identify for about two seconds.
    t.database().prepare('UPDATE bot_identify SET at=?').run(Date.now() - 3000);
    // While the save waits for that connection, the channel is still the one it was.
    let done = false;
    const saved = t.setChannel({ trigger: 'every' }).then(() => { done = true; });
    await new Promise(r => setTimeout(r, 300));
    const during = { done, trigger: await trigger(t), identifies: identifies().length };
    await saved;
    // Sent the moment the save answered: it is on a connection that carries its text, and it is answered.
    const plain = t.send({ content: 'Fix the dated marketing test #chore', mentions: [] });
    await until(() => t.repliesIn(plain).length === 1);
    assert.match(t.repliesIn(plain)[0]!, /^\*\*Dry run\.\*\*/);
    assert.deepEqual(identifies(), [GUILDS | GUILD_MESSAGES, GUILDS | GUILD_MESSAGES | MESSAGE_CONTENT]);
    assert.equal(await trigger(t), 'every');
    assert.deepEqual(during, { done: false, trigger: 'mention', identifies: 1 }, 'until then the save had not answered and the channel answered only a mention');
    assert.ok(!t.logs.some(l => /not read \(this connection does not carry the text/.test(l)), 'nothing was left unread');
  } finally { await t.stop(); }
});

test('a 4014 close on the connection being replaced does not stop the mention-only connection replacing it (read 2, P1)', { timeout: 30_000 }, async () => {
  const t = await setup();
  try {
    // Saved as every message while the bot is not running; Discord will refuse Message Content.
    await t.stopService('discord-bot');
    await t.stopService('deliver');
    await t.setChannel({ trigger: 'every' });
    t.database().prepare('DELETE FROM bot_session').run();
    t.database().prepare('UPDATE bot_identify SET at=0').run();
    t.gw.refuseContent = true;
    t.gw.hello = false;
    const before = t.gw.sockets.length;
    await t.reload();
    // The first connection is open and Discord has not said Hello yet.
    await until(() => t.gw.sockets.length === before + 1);
    const first = t.gw.sockets[before]!;
    // Set to mention first: a connection without the intent is on its way.
    await t.setChannel({ trigger: 'mention' });
    await until(() => t.gw.sockets.length === before + 2);
    const second = t.gw.sockets[before + 1]!;
    // Now the first identifies, asking for Message Content, and Discord closes it with 4014.
    first.push({ op: 10, d: { heartbeat_interval: 60_000 } });
    await until(() => first.closedWith === 4014);
    await new Promise(r => setTimeout(r, 50));
    assert.equal(second.closedWith, null, 'the replacement was not closed');
    assert.notEqual((await t.status()).intake.bot.state, 'stopped');
    // The replacement identifies without the intent and the bot is online, with no further save.
    t.database().prepare('UPDATE bot_identify SET at=0').run();
    second.push({ op: 10, d: { heartbeat_interval: 60_000 } });
    await t.online();
    assert.equal((t.gw.sent(2).at(-1)!.d as { intents: number }).intents, GUILDS | GUILD_MESSAGES);
    const m = t.send({ content: 'Fix the dated marketing test #chore' });
    await until(() => t.repliesIn(m).length === 1);
  } finally { await t.stop(); }
});

// Class 2: what a summary channel shows, the thread's name included, passes through the summary renderer.

test('the Discord thread under a request is never named from the channel\'s name, in a summary channel or one switched to summaries later (read 2, P0)', async () => {
  const t = await live({}, { name: 'Acme Tenant src/specimen.ts', level: 'summary' });
  try {
    const TOLD = /acme|tenant|specimen|src/i;
    const m = t.send({ content: 'Fix the dated marketing test #chore' });
    await until(() => t.repliesIn(m).length === 1);
    const name = () => String(t.http.threads().at(-1)!.body?.name);
    assert.equal(name(), `Discord chore ${m.slice(-6)}`);
    assert.doesNotMatch(name(), TOLD);
    assert.doesNotMatch(t.repliesIn(m)[0]!, TOLD);
    // A full channel names it the same way, so a thread asked for just before a switch to summaries tells nothing either.
    await t.setChannel({ level: 'full' });
    const full = t.send({ content: 'Fix the other dated marketing test #chore' });
    await until(() => t.repliesIn(full).length === 1);
    assert.equal(name(), `Discord chore ${full.slice(-6)}`);
    assert.deepEqual(t.http.threads().map(c => String(c.body?.name)).filter(n => TOLD.test(n)), []);
  } finally { await t.stop(); }
});

test('a summary of choices says to add a hashtag and shows one, and every option arrives however many parts it takes (read 2, P1)', async () => {
  // Thirty kinds of work with 39-character names, each on a seat with a 64-character name.
  const dir = mkdtempSync(join(tmpdir(), 'pr6-read2-'));
  const SEAT = `seat-${'s'.repeat(59)}`;
  const works = Array.from({ length: 30 }, (_, i) => `work-${String(i + 1).padStart(2, '0')}-${'w'.repeat(31)}`);
  assert.deepEqual([SEAT.length, works[0]!.length], [64, 39]);
  const base = JSON.parse(readFileSync(registryPath, 'utf8')) as { seats: Record<string, unknown>; work: Record<string, string[]>; effortByWork?: unknown; escalation?: unknown };
  const { effortByWork: _e, escalation: _x, ...rest } = base;
  const path = join(dir, 'registry.json');
  writeFileSync(path, JSON.stringify({ ...rest, seats: { ...base.seats, [SEAT]: base.seats['chores-reviews'] }, work: Object.fromEntries(works.map(w => [w, [SEAT]])) }));
  const t = await setup({ registryPath: path }, { level: 'summary', keywords: [], ceiling: { seats: [SEAT], permissionMode: 'accept-edits', pullRequest: 'ready' } });
  try {
    await t.setPerson(AK, { ceiling: { ...ceiling, seats: [...ceiling.seats, SEAT] } });
    const m = t.send({ content: 'Fix the dated marketing test', author: { id: AK } });
    await until(() => t.repliesIn(m).length >= 1);
    await sent(t, m);
    const parts = t.repliesIn(m);
    const said = parts.join('\n');
    assert.ok(parts.length >= 2, `it takes more than one message: ${parts.length}`);
    assert.match(parts[0]!, /^\*\*Possible routes\.\*\* Send it again in the channel with the hashtag of the one you mean\./);
    assert.match(parts[0]!, new RegExp(`A hashtag is \`#\` and the name, for example \`#${works[0]}\`\\.`));
    for (const [i, w] of works.entries()) assert.ok(said.includes(`${i + 1}. ${w} → ${SEAT}`), `option ${i + 1} is shown`);
    // The only parts not sent are the full form's, which a summary channel never gets.
    assert.deepEqual([...new Set(t.rows<{ error: string }>("SELECT error FROM notices WHERE id LIKE ? AND status != 'sent'", `bot:${m}#%`).map(r => r.error))], ['Not sent in full: this channel shows summaries only']);
    // As written: the request again with that hashtag is read.
    const again = t.send({ content: `Fix the dated marketing test #${works[29]}`, author: { id: AK } });
    await until(() => t.repliesIn(again).length === 1);
    assert.match(t.repliesIn(again)[0]!, new RegExp(`^\\*\\*Dry run\\.\\*\\*[\\s\\S]*Route: ${works[29]} → ${SEAT}`));
  } finally { await t.stop(); rmSync(dir, { recursive: true, force: true }); }
});

// Class 3: every write to a message needs a verified place and a message the bot answers.

test('nothing is written to a message in a thread that was saved by its typed ID while Discord could not say what it is: no reaction, no reply (read 2, P1)', async () => {
  const t = await setup();
  try {
    const FOREIGN = '700000000000000031';
    // Discord does not answer for the id, so the Channels page's save of a typed id cannot check it.
    t.http.control.respond = call => (call.method === 'GET' && call.path === `/channels/${FOREIGN}` ? new Response(JSON.stringify({ message: 'Service Unavailable', code: 0 }), { status: 503, headers: { 'content-type': 'application/json' } }) : undefined);
    assert.equal((await t.saveChannel({ discordChannelId: FOREIGN })).ok, true, 'the save takes an id Discord could not check');
    // Discord answers again: the id is someone's thread.
    t.http.control.respond = null;
    t.http.control.types.set(FOREIGN, 11);
    const m = t.send({ content: 'Fix the dated marketing test #chore', channel_id: FOREIGN });
    await settled(t, m);
    await sent(t, m);
    assert.equal(stateOf(t, m)!.state, 'ignored');
    assert.deepEqual(t.http.reactions(m), [], 'no reaction was put on, or taken off, the message');
    assert.deepEqual(t.repliesIn(m), []);
    assert.deepEqual(t.http.threads(), []);
  } finally { await t.stop(); }
});

test('in a channel that reads every message with no key, an unmentioned quote, a file the bot skips and chatter under an open question get no reply; an answer to the question still does (read 2, P1)', async () => {
  const t = await setup({}, { trigger: 'every', keywords: [] });
  try {
    const quote = t.send({ content: '> A quote from lunch', mentions: [] });
    const file = t.send({ content: 'Lunch notes', mentions: [], attachments: [{ id: '700000000000000041', filename: 'notes.txt', content_type: 'text/plain', size: 30, url: `https://cdn.discordapp.com/attachments/${CH}/700000000000000041/notes.txt` }] });
    // The owner's plain request, addressed to the bot, opens a question.
    const asked = t.send({ content: 'Fix the dated marketing test' });
    await until(() => t.repliesIn(asked).length === 1);
    assert.match(t.repliesIn(asked)[0]!, /^\*\*Which kind of work is this\?\*\*/);
    const lunch = t.send({ content: 'Lunch anyone?', channel_id: asked, mentions: [] });
    await settled(t, lunch);
    await t.drain();
    for (const id of [quote, file]) {
      await sent(t, id);
      assert.deepEqual(t.repliesIn(id), [], 'not answered');
      assert.notEqual(stateOf(t, id)?.state, 'replied');
    }
    const threads = t.http.threads().map(c => c.path.split('/')[4]);
    assert.ok(threads.includes(asked) && !threads.includes(quote) && !threads.includes(file), 'no thread was opened under either');
    assert.equal(stateOf(t, lunch)!.state, 'ignored');
    assert.equal(t.repliesIn(asked).length, 1, 'chatter under the open question is not answered');
    // The owner's number is an answer, mentioned or not.
    const answer = t.send({ content: '1', channel_id: asked, mentions: [] });
    await until(() => t.repliesIn(asked).length === 2);
    assert.equal(stateOf(t, answer)!.state, 'replied');
    assert.match(t.repliesIn(asked)[1]!, /^\*\*Dry run\.\*\*/);
  } finally { await t.stop(); }
});

// Class 4: every way a message settles ends its 👀.

test('a start BB did not confirm ends with ⚠️, and so does a message that settled as failed: 👀 never stays alone (read 2, P1)', async () => {
  const t = await live();
  try {
    // BB refuses the spawn and shows no thread for it.
    t.world.bb.spawn = 'error';
    const m = t.send({ content: 'Fix the dated marketing test #chore' });
    await until(() => t.repliesIn(m).length === 1);
    assert.match(t.repliesIn(m)[0]!, /^\*\*Not (confirmed|started)\.\*\*/);
    const state = stateOf(t, m)!.state;
    await until(() => reactions(t, m).length === 3);
    assert.deepEqual(reactions(t, m), state === 'unconfirmed' ? ['+👀', '+⚠️', '-👀'] : ['+👀', '+🚫', '-👀'], state);
    assert.equal(state, 'unconfirmed');
    t.world.bb.spawn = 'ok';

    // A message whose handling was cut off too many times settles as failed, outside any reply.
    let release!: () => void;
    let waiting = false;
    const wait = new Promise<void>(r => { release = r; });
    t.world.bb.hostsGate = () => { waiting = true; return wait; };
    const cut = t.send({ content: 'Tidy the fixture records #chore' });
    await until(() => waiting);
    await until(() => reactions(t, cut).length === 1);
    await t.stopService('discord-bot');
    await t.stopService('deliver');
    t.world.bb.hostsGate = null;
    release();
    t.database().prepare("UPDATE bot_messages SET state='handling', attempts=3, claim='gone' WHERE id=?").run(cut);
    await t.reload();
    await until(() => stateOf(t, cut)?.state === 'failed');
    await until(() => reactions(t, cut).length === 3);
    assert.deepEqual(reactions(t, cut), ['+👀', '+⚠️', '-👀']);
    assert.deepEqual(t.repliesIn(cut), []);
  } finally { await t.stop(); }
});

// Class 5: a server's channels are current only once this session has sent them.

const GUILD = '700000000000000001';
const TEXT = '700000000000000021';
const guild = () => ({
  id: GUILD, name: 'Acme Studio', owner_id: '700000000000000009',
  roles: [{ id: GUILD, permissions: String((1n << 10n) | (1n << 11n) | (1n << 16n) | (1n << 35n) | (1n << 38n) | (1n << 6n)) }],
  channels: [{ id: TEXT, type: 0, name: 'factory', position: 0 }], members: [{ user: { id: BOT }, roles: [] }],
});

test('after Discord marks a server unavailable and a new session starts, the channel list waits for that server instead of showing what it had (read 2, P1)', async () => {
  const t = await setup();
  try {
    const list = () => t.rpc<DirectoryView>('discord.channels');
    const ready = (session: string) => t.gw.dispatch('READY', { session_id: session, resume_gateway_url: 'wss://resume.test', user: BOT_USER, application: { id: '700000000000000099' }, guilds: [{ id: GUILD, unavailable: true }] });
    const channels = async () => (await list()).guilds.flatMap(g => g.channels.map(c => c.id));
    ready('sess-9');
    t.gw.dispatch('GUILD_CREATE', guild());
    await until(async () => (await channels()).length === 1);
    assert.equal((await list()).waiting, 0);
    const { pickerNote, pickerOptions } = await import('../src/ui/picker.ts');
    const offered = pickerOptions(await list());
    assert.equal(offered.length, 1);

    // An outage: the server goes unavailable, and the bot's next session names it before sending it.
    t.gw.dispatch('GUILD_DELETE', { id: GUILD, unavailable: true });
    ready('sess-10');
    await until(async () => (await list()).waiting === 1);
    assert.deepEqual(await channels(), [], 'what the last session knew is not shown as current');
    assert.deepEqual(pickerOptions(await list()), []);
    assert.equal(pickerNote(await list(), null), 'waiting');

    // The session sends the server: its channels are current again.
    t.gw.dispatch('GUILD_CREATE', guild());
    await until(async () => (await list()).waiting === 0);
    assert.deepEqual(await channels(), [TEXT]);
    assert.deepEqual(pickerOptions(await list()), offered);
  } finally { await t.stop(); }
});

// Class 6: the owner's words reach the run as typed.

test('only the mention that addresses the bot is taken off a request: a literal mention in a code span reaches the run as typed (read 2, P1)', async () => {
  const t = await live();
  try {
    const typed = `Replace the literal \`<@${BOT}>\` in the fixture and keep <@${BOT}> in the notes`;
    const m = t.send({ content: `<@${BOT}> ${typed} #chore`, mentions: [{ id: BOT }] });
    await until(() => t.repliesIn(m).length === 1);
    assert.match(t.repliesIn(m)[0]!, /^\*\*Started\.\*\*/);
    assert.equal(t.world.spawns.length, 1);
    assert.ok(JSON.stringify(t.world.spawns[0]).includes(JSON.stringify(typed).slice(1, -1)), JSON.stringify(t.world.spawns[0]));
  } finally { await t.stop(); }
});
