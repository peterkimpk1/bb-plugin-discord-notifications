/**
 * PR 6 review read 3 (NM-3471, at 084618a): its findings as scenarios, on the fake host, the fake
 * gateway and the fake Discord HTTP side, at the production thresholds. Every test here fails on
 * 084618a (`proof/pr6-read3.sh`).
 *
 * The read's P0 was a message lost while the bot changed its connection for a channel's setting. That
 * change is gone (NM-3577 A): the bot always asks for message text, on one connection. The first two
 * tests hold that; the rest are findings 2 to 5.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createFakePluginHost } from '@get-bb/plugin-sdk/testing';
import { dryRoute, reachOf, render, skipped, type DryWhy } from '../src/bot/replies.ts';
import type { SkipReason } from '../src/intake/images.ts';
import type { DirectoryView } from '../src/rpc.ts';
import { pickerNote, pickerOptions } from '../src/ui/picker.ts';
import { BOT_USER } from './fakes/discord.ts';
import { hostSetup, until, type Host } from './fakes/host.ts';

const setup = hostSetup(createFakePluginHost as never);
/** Starting runs on, the channel starting chores and small UI work. */
const live = (settings: Record<string, string | number | boolean> = {}, channel: Record<string, unknown> = {}) =>
  setup({ discordStarts: true, ...settings }, { ...channel }, { live: true });
const reactions = (t: Host, id: string) => t.http.reactions(id).map(r => r.sign);
const stateOf = (t: Host, id: string) => t.rows<{ state: string; detail: string }>('SELECT state, detail FROM bot_messages WHERE id=?', id)[0];
const settled = (t: Host, id: string) => until(() => !['queued', 'handling', undefined].includes(stateOf(t, id)?.state), 8000);
/** Nothing queued for a message is still waiting to be sent. */
const sent = (t: Host, id: string) => until(() => t.rows("SELECT 1 FROM notices WHERE id LIKE ? AND status IN ('pending','sending')", `bot:${id}%`).length === 0, 8000);
const BOT = BOT_USER.id;
const IDENTIFY = 2;
/** GUILDS, GUILD_MESSAGES and MESSAGE_CONTENT: what the bot asks Discord for, in every setup. */
const INTENTS = (1 << 0) | (1 << 9) | (1 << 15);
const MENTION = /Mention @factory-bot in your answer or any new message; here I read only messages that mention me\./;
const SUMMARY_MENTION = /Mention the bot in your answer or any new message; here it reads only messages that mention it\./;
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

// The connection: one Identify, always with message text, whatever any channel is set to.

test('saving a channel\'s setting in either direction sends no new Identify, opens no new connection and drops no message (read 3, P0)', async () => {
  const t = await setup({}, { trigger: 'mention' });
  try {
    const identifies = () => t.gw.sent(IDENTIFY).map(p => (p.d as { intents: number }).intents);
    assert.deepEqual(identifies(), [INTENTS], 'one Identify, asking for message text in a channel that answers only a mention');

    // Messages arrive before, while and after each save. Each is one the channel answers when it arrives.
    const asked: string[] = [];
    asked.push(t.send({ content: 'Fix the first dated fixture #chore' }));
    const toEvery = t.saveChannel({ trigger: 'every' });
    asked.push(t.send({ content: 'Fix the second dated fixture #chore' }));
    assert.equal((await toEvery).ok, true);
    // An unmentioned message is read at once after the save, on the connection the bot already had.
    const unmentioned = t.send({ content: 'Fix the third dated fixture #chore', mentions: [] });
    await until(() => t.repliesIn(unmentioned).length === 1);
    assert.deepEqual(identifies(), [INTENTS]);
    const atTheSave = t.send({ content: 'Fix the fourth dated fixture #chore', mentions: [] });
    const toMention = t.saveChannel({ trigger: 'mention' });
    asked.push(t.send({ content: 'Fix the fifth dated fixture #chore' }));
    assert.equal((await toMention).ok, true);
    asked.push(t.send({ content: 'Fix the sixth dated fixture #chore' }));
    const plain = t.send({ content: 'Fix the seventh dated fixture #chore', mentions: [] });
    await t.drain();

    assert.deepEqual(identifies(), [INTENTS], 'no save identified again');
    assert.equal(t.gw.sockets.length, 1, 'and none opened another connection');
    assert.equal(t.gw.sockets[0]!.closedWith, null);
    // Nothing was dropped: every message sent with a mention got its reply, whichever side of a save it arrived on.
    assert.equal(asked.length, 4);
    for (const id of asked) assert.match(t.repliesIn(id)[0] ?? '', /^\*\*Dry run\.\*\*/, id);
    // The unmentioned one that arrived as the channel went back to a mention was taken in, and met the channel's rule when it was handled.
    assert.ok(['replied', 'ignored'].includes(stateOf(t, atTheSave)!.state), stateOf(t, atTheSave)!.state);
    // One that arrives in a mention channel is not answered by rule, whatever text Discord sent with it.
    assert.deepEqual(t.repliesIn(plain), []);
    assert.deepEqual(t.http.reactions(plain), []);
    assert.equal((await t.status()).intake.bot.state, 'ready');
  } finally { await t.stop(); }
});

test('Discord refusing Message Content stops the bot with Discord\'s reason, in a channel that answers only a mention too (read 3, P0)', async () => {
  const t = await setup({}, { trigger: 'mention' });
  try {
    // Discord closes the connection with 4014: the intent the Identify asked for is not turned on.
    t.gw.refuseContent = true;
    t.gw.current.serverClose(4014);
    await until(async () => (await t.status()).intake.bot.state === 'stopped');
    const bot = (await t.status()).intake.bot;
    assert.match(String(bot.reason), /Message Content intent is not enabled for this bot in the Discord developer portal/);
    const identifies = t.gw.sent(IDENTIFY).map(p => (p.d as { intents: number }).intents);
    assert.ok(identifies.every(i => i === INTENTS), 'it never identifies without message text to get around the refusal');
    const before = t.gw.sockets.length;
    assert.equal((await t.saveChannel({ trigger: 'every' })).ok, true);
    assert.equal((await t.saveChannel({ trigger: 'mention' })).ok, true);
    await new Promise(r => setTimeout(r, 50));
    assert.equal(t.gw.sockets.length, before, 'a save does not connect again');
  } finally { await t.stop(); }
});

// Finding 2: a write is allowed after everything it waited for, never before.

test('a 👀 that waited for Discord to say what kind of channel it is in is not put on once the channel answers only a mention (read 3, finding 2)', async () => {
  const t = await setup({}, { trigger: 'every' });
  try {
    const TYPED = '700000000000000041';
    const unavailable = () => json({ message: 'Service Unavailable', code: 0 }, 503);
    const held: (() => void)[] = [];
    let mode: 'down' | 'hold' | 'up' = 'down';
    t.http.control.respond = call => {
      if (call.method !== 'GET' || call.path !== `/channels/${TYPED}`) return undefined;
      if (mode === 'down') return unavailable();
      if (mode === 'up') return undefined;
      return new Promise<Response>(resolve => held.push(() => resolve(json({ id: TYPED, type: 0 }))));
    };
    // A real text channel, linked by its typed ID while Discord could not say what it is.
    assert.equal((await t.saveChannel({ discordChannelId: TYPED, trigger: 'every' })).ok, true);
    mode = 'hold';
    const m = t.send({ content: 'Fix the fixture records #chore', channel_id: TYPED, mentions: [] });
    // The 👀 and the handling of the message each ask Discord what the channel is, and wait.
    await until(() => held.length >= 1);
    await new Promise(r => setTimeout(r, 100));
    const waiting = held.length;
    assert.deepEqual(t.http.reactions(m), [], 'nothing is written while the kind is not known');
    // The channel is set to answer only a mention while they wait.
    mode = 'down';
    assert.equal((await t.saveChannel({ trigger: 'mention' })).ok, true);
    // Discord answers: a text channel.
    mode = 'up';
    assert.ok(waiting >= 1);
    for (const answer of held.splice(0)) answer();
    await settled(t, m);
    await sent(t, m);
    assert.equal(stateOf(t, m)!.state, 'ignored');
    assert.deepEqual(reactions(t, m), [], 'no 👀 was put on after the save, so none had to come off');
    assert.deepEqual(t.repliesIn(m), []);
    assert.deepEqual(t.http.threads(), []);
    // A 👀 that was never asked for leaves nothing to take off, and its rows say so.
    const rows = t.rows<{ id: string; status: string; attempts: number }>('SELECT id, status, attempts FROM notices WHERE id LIKE ? ORDER BY id', `bot:${m}%`);
    assert.ok(rows.length >= 1);
    assert.ok(rows.every(r => r.status !== 'sent'), JSON.stringify(rows));
    // Mentioned, the same words are answered in that channel, with its 👀.
    const again = t.send({ content: 'Fix the fixture records #chore', channel_id: TYPED });
    await until(() => t.repliesIn(again).length === 1);
    await sent(t, again);
    assert.equal(reactions(t, again)[0], '+👀');
  } finally { await t.stop(); }
});

// Finding 3: a reply goes in one form.

test('a full reply whose post was out when its channel was set to summaries is not followed by its summary (read 3, finding 3)', async () => {
  const t = await setup({}, { level: 'full' });
  try {
    let release!: () => void;
    const out = new Promise<void>(r => { release = r; });
    let reached = false;
    t.http.control.respond = call => {
      if (call.method !== 'POST' || !/^\/channels\/\d+\/messages$/.test(call.path) || reached) return undefined;
      reached = true;
      // The request has reached Discord; its answer is held.
      return out.then(() => json({ id: '800000000000000777', channel_id: call.path.split('/')[2] }));
    };
    const m = t.send({ content: 'Fix fixture labels #chore' });
    await until(() => reached);
    assert.equal(t.repliesIn(m).length, 1, 'the full reply is with Discord');
    await t.setChannel({ level: 'summary' });
    release();
    await sent(t, m);
    await t.drain();
    assert.equal(t.repliesIn(m).length, 1, 'one reply, not the full one and then its summary');
    assert.match(t.repliesIn(m)[0]!, /^\*\*Dry run\.\*\* This bot starts nothing\.\nRoute: chore → /);
    const rows = t.rows<{ status: string; error: string | null }>('SELECT status, error FROM notices WHERE id LIKE ? ORDER BY id', `bot:${m}#%`);
    assert.deepEqual(rows.map(r => r.status).sort(), ['sent', 'skipped'], JSON.stringify(rows));
    assert.equal(rows.find(r => r.status === 'skipped')!.error, 'Not needed: this reply went in its full form');

    // The other way round, and across a restart: a summary that may have gone is not followed by the full form.
    const s = t.send({ content: 'Fix fixture titles #chore' });
    await until(() => t.repliesIn(s).length === 1);
    await sent(t, s);
    await t.setChannel({ level: 'full' });
    await t.reload();
    await t.drain();
    assert.equal(t.repliesIn(s).length, 1);
    assert.doesNotMatch(t.repliesIn(s)[0]!, /Machine:/, 'it stayed the summary');

    // A reply none of which has been posted follows the channel: set to summaries first, it goes as its summary.
    await t.setChannel({ level: 'summary' });
    const later = t.send({ content: 'Fix fixture captions #chore' });
    await until(() => t.repliesIn(later).length === 1);
    assert.doesNotMatch(t.repliesIn(later)[0]!, /Machine:/);
  } finally { await t.stop(); }
});

// Finding 4: only a running session says what the bot can see.

const GUILD = '700000000000000001';
const TEXT = '700000000000000021';
const guild = () => ({
  id: GUILD, name: 'Acme Studio', owner_id: '700000000000000009',
  roles: [{ id: GUILD, permissions: String((1n << 10n) | (1n << 11n) | (1n << 16n) | (1n << 35n) | (1n << 38n) | (1n << 6n)) }],
  channels: [{ id: TEXT, type: 0, name: 'factory', position: 0 }], members: [{ user: { id: BOT }, roles: [] }],
});

for (const [code, what] of [[4004, 'Discord rejects the token'], [4014, 'Discord refuses an intent'], [4013, 'any other close that ends the connection for good']] as const) {
  test(`once ${what} (${code}), the picker offers no channel as Ready and says the bot has stopped (read 3, finding 4)`, async () => {
    const t = await setup();
    try {
      const list = () => t.rpc<DirectoryView>('discord.channels');
      t.gw.dispatch('READY', { session_id: 'sess-9', resume_gateway_url: 'wss://resume.test', user: BOT_USER, application: { id: '700000000000000099' }, guilds: [{ id: GUILD, unavailable: true }] });
      t.gw.dispatch('GUILD_CREATE', guild());
      await until(async () => (await list()).guilds.length === 1);
      const running = await list();
      assert.deepEqual(pickerOptions(running).map(o => [o.value, o.detail]), [[TEXT, 'Ready']]);
      assert.equal(pickerNote(running, null), null);

      t.gw.current.serverClose(code);
      await until(async () => (await list()).state === 'stopped');
      const stopped = await list();
      assert.deepEqual(stopped.guilds, [], 'what the ended session saw is not given out as current');
      assert.deepEqual(pickerOptions(stopped), []);
      assert.equal(pickerNote(stopped, null), 'stopped');
      // The page's own check, for a result that still carried channels: none is offered or called Ready.
      const stale: DirectoryView = { ...running, state: 'stopped' };
      assert.deepEqual(pickerOptions(stale), []);
      assert.equal(pickerNote(stale, null), 'stopped');
    } finally { await t.stop(); }
  });
}

test('a bot that is off, connecting or waiting to connect again offers no channel either; one whose session resumed does (read 3, finding 4)', async () => {
  const t = await setup();
  try {
    const list = () => t.rpc<DirectoryView>('discord.channels');
    t.gw.dispatch('READY', { session_id: 'sess-9', resume_gateway_url: 'wss://resume.test', user: BOT_USER, application: { id: '700000000000000099' }, guilds: [{ id: GUILD, unavailable: true }] });
    t.gw.dispatch('GUILD_CREATE', guild());
    await until(async () => (await list()).guilds.length === 1);
    const running = await list();
    for (const state of ['off', 'connecting', 'waiting', 'stopped'] as const) {
      const view: DirectoryView = { ...running, state };
      assert.deepEqual(pickerOptions(view), [], state);
      assert.equal(pickerNote(view, null), state === 'off' ? 'off' : state === 'stopped' ? 'stopped' : 'not-online', state);
    }
    // The connection drops and Discord does not take the next one yet: not connected.
    t.gw.hello = false;
    t.gw.current.serverClose(1006);
    await until(async () => (await list()).state !== 'ready');
    const down = await list();
    assert.deepEqual(down.guilds, []);
    assert.deepEqual(pickerOptions(down), []);
    assert.equal(pickerNote(down, null), 'not-online');
    // Discord takes the connection and the session resumes. It does not send the server again, and
    // what this same session saw is current once more.
    t.gw.hello = true;
    await until(() => t.gw.current.closedWith === null);
    for (const s of t.gw.sockets) if (s.closedWith === null) s.push({ op: 10, d: { heartbeat_interval: 45_000 } });
    await until(async () => (await list()).state === 'ready', 8000);
    assert.deepEqual(pickerOptions(await list()).map(o => [o.value, o.detail]), [[TEXT, 'Ready']]);
    assert.equal((await list()).waiting, 0);
  } finally { await t.stop(); }
});

// Finding 5: a reply that asks for a message says how a message reaches the bot here.

test('a route shown because a tag stood before the end says to mention the bot when it is sent again, in both forms (read 3, finding 5; no work tag is needed since NM-3854)', async () => {
  const t = await live({}, { trigger: 'mention' });
  try {
    const m = t.send({ content: 'Fix the #chore dated fixture seat:chores-reviews' });
    await until(() => t.repliesIn(m).length === 1);
    const full = t.repliesIn(m)[0]!;
    assert.match(full, /^\*\*Dry run\.\*\* It has a tag before its end, so nothing was started\./);
    assert.match(full, /send the message again with every tag after the last word/);
    assert.match(full, MENTION);
    assert.deepEqual(t.world.spawns, []);

    // Sent again with the tag at the end and no mention, as the reply would have allowed before: nothing at all.
    const plain = t.send({ content: 'Fix the dated fixture seat:chores-reviews #chore', mentions: [] });
    await t.drain();
    assert.deepEqual(t.repliesIn(plain), []);
    assert.deepEqual(t.http.reactions(plain), []);
    assert.deepEqual(t.world.spawns, []);
    // Sent again as the reply says: it starts, once.
    const again = t.send({ content: 'Fix the dated fixture seat:chores-reviews #chore' });
    await until(() => t.repliesIn(again).length === 1);
    assert.match(t.repliesIn(again)[0]!, /^\*\*Started\.\*\*/);
    assert.equal(t.world.spawns.length, 1);

    // The summary form says it too.
    await t.setChannel({ level: 'summary' });
    const s = t.send({ content: 'Fix the #chore other dated fixture seat:chores-reviews' });
    await until(() => t.repliesIn(s).length === 1);
    assert.match(t.repliesIn(s)[0]!, /It has a tag before its end/);
    assert.match(t.repliesIn(s)[0]!, SUMMARY_MENTION);
  } finally { await t.stop(); }
});

test('every reply sentence that asks for a message carries the mention line in a mention channel, and none is left unclassified (read 3, finding 5)', () => {
  const r = reachOf(true, 'factory-bot');
  const route = { kind: 'route' as const, work: 'chore', seats: [{ seat: 'chores-reviews', model: 'gpt-6.2-sol', effort: 'high' }], task: null, why: ['#chore was given'] };
  const ASKS = /\b(again|new message)\b/i;
  // Every reason a route is shown and not started; the type makes a new one fail to compile until it is listed.
  const REASONS: Record<DryWhy, true> = { redacted: true, 'no-request': true, 'tag-place': true, unaddressed: true, 'not-owner': true, 'asked-dry': true, thread: true, 'thread-run': true };
  let asking = 0;
  for (const why of Object.keys(REASONS) as DryWhy[]) {
    const reply = dryRoute(route as never, { hostId: 'host_peter' }, why, r);
    const full = render(reply, 'full');
    // A reason whose own words ask for a message, the same again or a new one, carries the line; no other does.
    const asks = ASKS.test(full.split('\n')[0]!);
    if (asks) asking++;
    assert.equal(MENTION.test(full), asks, `${why}: ${full.split('\n')[0]}`);
    assert.equal(SUMMARY_MENTION.test(render(reply, 'summary')), asks, why);
    // Where the bot reads every message there is nothing to add.
    assert.doesNotMatch(render(dryRoute(route as never, { hostId: 'host_peter' }, why, reachOf(false, 'factory-bot')), 'full'), MENTION);
  }
  // A file the bot did not keep: the reasons that ask for it again say how, the others do not.
  assert.equal(asking, 6, 'a redacted part, no words, a tag before the end, no tag, a reply in a thread, a reply in a run\'s thread');
  const SKIPS: Record<SkipReason, true> = { 'too-large': true, oversize: true, 'not-image': true, failed: true, lost: true, busy: true, 'no-room': true, 'bad-name': true, 'too-many': true, unread: true };
  for (const reason of Object.keys(SKIPS) as SkipReason[]) {
    const note = skipped([{ name: 'shot.png', reason }], 8 * 1024 * 1024, r);
    const full = render(note, 'full');
    assert.equal(MENTION.test(full), /send it again/.test(full), reason);
    assert.equal(SUMMARY_MENTION.test(render(note, 'summary')), /send it again/.test(full), reason);
  }
});
