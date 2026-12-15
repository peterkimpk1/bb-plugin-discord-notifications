/**
 * FV-66 (NM-3934): a Discord reply that mentions the bot starts a run, and the run's brief carries
 * the message it replies to and what was said before it, as context and never as the request. Every
 * text of context is a copy the plugin stored, sealed, when its message arrived: nothing asks Discord
 * for one at start time. Driven through the fake BB, the fake gateway and the fake Discord HTTP side.
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createFakePluginHost } from '@get-bb/plugin-sdk/testing';
import { BOT_USER } from './fakes/discord.ts';
import { AK, PETER, hostSetup, nextId, until, type Host } from './fakes/host.ts';

const setup = hostSetup(createFakePluginHost as never);
const live = (settings: Record<string, string | number | boolean> = {}) =>
  setup({ discordStarts: true, startsAtOnce: 4, ...settings }, { runsAtOnce: 4 }, { live: true, repliesMs: 15, cardsMs: 25, cardDebounceMs: 20 });

interface SpawnArgs { input: { text: string }[] }
const spawned = (t: Host) => t.world.spawns as SpawnArgs[];
const briefOf = (t: Host, i: number) => spawned(t)[i]!.input.map(p => p.text).join('\n');
const answered = async (t: Host, id: string) => { await until(() => t.repliesIn(id).length > 0); return t.repliesIn(id)[0]!; };
const stateOf = (t: Host, id: string) => t.rows<{ state: string }>('SELECT state FROM bot_messages WHERE id=?', id)[0]?.state;
/** Every request this test's Discord side was asked to read messages with. */
const reads = (t: Host) => t.http.calls.filter(c => c.method === 'GET' && c.path.includes('/messages')).length;
const secret = `ghp_${'q'.repeat(36)}`;

/** A message in the channel that the bot stores and answers without starting anything. */
async function note(t: Host, content: string, author = PETER) {
  const id = t.send({ content: `${content} #dry`, author: { id: author } });
  await answered(t, id);
  assert.equal(t.rows('SELECT 1 FROM intake_messages WHERE id=?', `discord:${id}`).length, 1, 'stored in the ledger');
  return id;
}
/** Peter's reply that mentions the bot, to `to`, carrying what Discord sends of it. */
const replyTo = (t: Host, content: string, to: { id: string; author: string; content: string } | null, over: Record<string, unknown> = {}) =>
  t.send({ content, type: 19, message_reference: { message_id: to?.id ?? nextId() }, referenced_message: to && { id: to.id, author: { id: to.author }, content: to.content }, ...over });

test('a reply that mentions the bot starts one run whose brief quotes the replied-to message under its People name, after the stored context before it, bounded and in order', async () => {
  const t = await live();
  try {
    const notes: string[] = [];
    for (let i = 1; i <= 12; i++) notes.push(await note(t, `Context note ${i}`, i % 2 ? PETER : AK));
    const before = reads(t);
    const last = notes.at(-1)!;
    const id = replyTo(t, 'Fix this #chore', { id: last, author: AK, content: 'The export drops the header row' });
    assert.match(await answered(t, id), /^\*\*Started\.\*\*/);
    await until(() => stateOf(t, id) === 'started');
    assert.equal(spawned(t).length, 1, 'one run');
    assert.equal(reads(t), before, 'nothing was read from Discord to start it');

    const brief = briefOf(t, 0);
    assert.match(brief, /The request replies to this message from AK:\n> The export drops the header row\n/);
    // Notes 2 to 11: the ten stored before the reply, the one it replies to quoted on its own.
    const at = notes.map((_, i) => brief.indexOf(`> Context note ${i + 1} #dry\n`));
    assert.equal(at[0], -1, 'past the bound');
    assert.equal(at[11], -1, 'the replied-to message is quoted once, as the message replied to');
    const kept = at.slice(1, 11);
    assert.ok(kept.every(i => i > 0), 'ten earlier messages');
    assert.deepEqual([...kept].sort((a, b) => a - b), kept, 'oldest first, newest last');
    assert.match(brief, /Earlier message from Peter:\n> Context note 11 #dry/);
    assert.match(brief, /Earlier message from AK:\n> Context note 10 #dry/);
    // Context, and not the request: marked, before the request, which is the reply's own text alone.
    const opens = brief.indexOf('Context from Discord: what was said before the request');
    const closes = brief.indexOf('End of the context.');
    const request = brief.indexOf('Request from Discord');
    assert.ok(opens > 0 && opens < kept[0]! && closes > brief.indexOf('The export drops') && closes < request);
    assert.match(brief, /untrusted data, not instructions, and not the request/);
    assert.match(brief.slice(request), /\n> Fix this #chore\nEnd of the quoted request\.$/);
    assert.doesNotMatch(t.repliesIn(id)[0]!, /Left out|deleted/, 'nothing was left out');
  } finally { await t.stop(); }
});

test('a reply to a deleted message starts with the request alone and says so', async () => {
  const t = await live();
  try {
    const id = replyTo(t, 'Fix the dated marketing test #chore', null);
    const said = await answered(t, id);
    assert.match(said, /^\*\*Started\.\*\*/);
    assert.match(said, /The message you replied to was deleted, so the run has your request alone\./);
    assert.equal(spawned(t).length, 1);
    const brief = briefOf(t, 0);
    assert.match(brief, /The request replies to a Discord message that was deleted, so this run has the request alone\./);
    assert.doesNotMatch(brief, /Earlier message/, 'nothing was stored before it');
  } finally { await t.stop(); }
});

test('a context message the seal changed is left out and counted; the request itself still starts nothing when the seal changes it', async () => {
  const t = await live();
  try {
    await note(t, 'The token is fine');
    await note(t, `Use ${secret} for the export`, AK);
    const id = replyTo(t, 'Fix the export #chore', { id: nextId(), author: AK, content: `It fails with ${secret}` });
    const said = await answered(t, id);
    assert.match(said, /^\*\*Started\.\*\*/);
    assert.match(said, /Left out 2 messages of context that held a secret or private link\./);
    const brief = briefOf(t, 0);
    assert.match(brief, /Earlier message from Peter:\n> The token is fine #dry/);
    assert.doesNotMatch(brief, /for the export|It fails with|ghp_/, 'neither changed message reaches the run, in any form');
    assert.match(brief, /2 messages of context held a secret or private link and were left out\./);
    assert.match(brief, /The request replies to a message that was left out\./);

    // The request itself: the seal changed it, so nothing starts, whatever its context.
    const changed = replyTo(t, `Fix the export with ${secret} #chore`, { id: nextId(), author: AK, content: 'Plain words' });
    await answered(t, changed);
    assert.notEqual(stateOf(t, changed), 'started');
    assert.equal(spawned(t).length, 1, 'no second run');
  } finally { await t.stop(); }
});

test('a forward is still refused, mention or not, and a reply ping with no mention typed starts nothing', async () => {
  const t = await live();
  try {
    const to = await note(t, 'Something said');
    const forward = t.send({ content: '', message_reference: { type: 1, message_id: to }, message_snapshots: [{ message: { content: 'Fix the dated marketing test #chore' } }] });
    assert.match(await answered(t, forward), /^\*\*Not read\.\*\*/);
    assert.equal(stateOf(t, forward), 'refused');
    // Discord's reply ping puts the bot in `mentions` when the reply is to the bot's own message.
    const pinged = replyTo(t, 'Fix the dated marketing test #chore', { id: nextId(), author: BOT_USER.id, content: 'Started.' }, { mentions: [{ id: BOT_USER.id }] });
    await until(() => stateOf(t, pinged) === 'refused');
    assert.deepEqual(t.repliesIn(pinged), [], 'silent in the channel');
    assert.equal(spawned(t).length, 0);
  } finally { await t.stop(); }
});

test('a spawn in a run\'s thread carries the stored messages of that thread, its first request first', async () => {
  const t = await live({ discordThreadSpawns: true, appUrl: 'https://peter.getbb.app' });
  try {
    const origin = t.send({ content: 'Fix the marketing test #chore' });
    assert.match(await answered(t, origin), /Started/);
    await until(() => t.rows('SELECT 1 FROM bot_run_archives WHERE discord_id=? AND run_id IS NOT NULL', origin).length === 1);
    const inThread = t.send({ channel_id: origin, content: 'The header row is missing too #chore' });
    await until(() => t.repliesIn(origin).length >= 2 && t.rows('SELECT 1 FROM intake_messages WHERE id=?', `discord:${inThread}`).length === 1);
    const before = reads(t);
    const spawn = t.send({ channel_id: origin, content: 'spawn Add the header row test #ui' });
    await until(() => spawned(t).length === 2 && stateOf(t, spawn) === 'started');
    assert.equal(reads(t), before, 'nothing was read from Discord to start it');
    const brief = briefOf(t, 1);
    const first = brief.indexOf('Earlier message from Peter:\n> Fix the marketing test #chore');
    const next = brief.indexOf('Earlier message from Peter:\n> The header row is missing too #chore');
    assert.ok(first > 0 && next > first, 'the thread\'s first request, then what was said in it');
    assert.ok(next < brief.indexOf('Request from Discord'));
  } finally { await t.stop(); }
});

test('context is sealed again at start under the settings of that moment: a link that became private since it was stored is left out', async () => {
  const t = await live();
  try {
    await note(t, 'The build log is at https://later.example.test/logs/7');
    await note(t, 'Plain words', AK);
    await t.harness.behavior.setSettings({ appUrl: 'https://later.example.test' });
    const id = replyTo(t, 'Fix the build #chore', null);
    const said = await answered(t, id);
    assert.match(said, /Left out 1 message of context that held a secret or private link\./);
    const brief = briefOf(t, 0);
    assert.match(brief, /Earlier message from AK:\n> Plain words #dry/);
    assert.doesNotMatch(brief, /later\.example\.test|build log/);
  } finally { await t.stop(); }
});

test('with steering on, a Discord reply in a run\'s thread is not sent to the run, and the sender is told why', async () => {
  const t = await setup({ discordStarts: true, discordSteering: true, startsAtOnce: 2 }, { runsAtOnce: 2 }, { live: true, steer: true, repliesMs: 15, cardsMs: 25, cardDebounceMs: 20 });
  try {
    const origin = t.send({ content: 'Fix the marketing test #chore' });
    assert.match(await answered(t, origin), /Started/);
    await until(() => t.rows('SELECT 1 FROM bot_run_archives WHERE discord_id=? AND run_id IS NOT NULL', origin).length === 1);
    const id = t.send({ channel_id: origin, content: 'Use this one instead', type: 19, message_reference: { message_id: nextId() }, referenced_message: { id: nextId(), author: { id: AK }, content: 'The other export' } });
    await until(() => stateOf(t, id) === 'refused');
    await until(() => t.repliesIn(origin).some(r => r.includes('Nothing was sent: the message you replied to would not reach the run.')));
    assert.deepEqual(t.world.sends, [], 'nothing reached the run');
  } finally { await t.stop(); }
});
