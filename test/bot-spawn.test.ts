/**
 * FV-44 (NM-3776): spawn a child run from a run's Discord thread. The owner's typed
 * `spawn <request> #work [model:<id>] [effort:<level>]` in the thread of a run that is still going
 * starts a new, visible BB thread whose parent is that run, in its own linked Discord thread, under
 * the same caps and the same claim machinery as a start from the channel. It is off until
 * `discordThreadSpawns` is on, and every check is read again from the settings of the moment.
 * Driven through the fake BB, the fake gateway and the fake Discord HTTP side: nothing here reaches
 * Discord or BB.
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createFakePluginHost } from '@get-bb/plugin-sdk/testing';
import { GUILD_ID } from './fakes/discord.ts';
import { AK, CH, NO_RECORD, PETER, hostSetup, until, type Host } from './fakes/host.ts';

const setup = hostSetup(createFakePluginHost as never);
/** Spawning on, with room for the parent and one child at once, in the channel and across channels. */
const live = (settings: Record<string, string | number | boolean> = {}, channel = {}, extra = {}) =>
  setup({ discordStarts: true, discordThreadSpawns: true, discordSteering: true, startsAtOnce: 2, appUrl: 'https://peter.getbb.app', ...settings }, { runsAtOnce: 2, ...channel },
    { live: true, steer: true, repliesMs: 15, cardsMs: 25, cardDebounceMs: 20, ...extra });
const ticks = (ms = 150) => new Promise(resolve => setTimeout(resolve, ms));

interface SpawnArgs { projectId: string; parentThreadId?: string; providerId: string; model: string; reasoningLevel?: string; visibility: string; input: { text: string }[] }
const spawned = (t: Host) => t.world.spawns as SpawnArgs[];

async function start(t: Host, content = 'Fix the marketing test #chore') {
  const id = t.send({ content });
  await until(() => t.repliesIn(id).length > 0);
  assert.match(t.repliesIn(id)[0]!, /Started/);
  await until(() => t.rows('SELECT 1 FROM bot_run_archives WHERE discord_id=? AND run_id IS NOT NULL', id).length === 1);
  return { id, run: t.world.bb.threads.at(-1)! };
}
/** Peter's message in a run's Discord thread. It mentions the bot, as the channel's default trigger asks. */
const reply = (t: Host, id: string, content: string, author = PETER) => t.send({ channel_id: id, content, author: { id: author } });
const settled = (t: Host, message: string) => until(() => {
  const row = t.rows<{ state: string }>('SELECT state FROM bot_messages WHERE id=?', message)[0];
  return !!row && row.state !== 'queued' && row.state !== 'handling';
});
const said = (t: Host, thread: string, pattern: RegExp) => until(() => t.repliesIn(thread).some(r => pattern.test(r)));
const cardPosts = (t: Host, id: string) => t.http.replies().filter(r => r.thread === id && Array.isArray(r.body.embeds));
const jump = (thread: string) => `https://discord.com/channels/${GUILD_ID}/${thread}`;
/** Every message the bot posted or edited in these threads, as text. */
const everything = (t: Host, ...threads: string[]) => JSON.stringify([
  ...t.http.replies().filter(r => threads.includes(r.thread)).map(r => r.body),
  ...t.http.edits().filter(e => threads.includes(e.thread)).map(e => e.body),
]);

test('with discordThreadSpawns off (the default) a spawn command starts nothing and sends nothing to the run', async () => {
  const t = await setup({ discordStarts: true, discordSteering: true, startsAtOnce: 2 }, { runsAtOnce: 2 }, { live: true, steer: true, repliesMs: 15, cardsMs: 25, cardDebounceMs: 20 });
  try {
    const { id } = await start(t);
    assert.deepEqual((await t.status()).intake.bot.threadSpawns, { on: false, active: false });
    const m = reply(t, id, 'spawn Add the card tests #ui');
    await settled(t, m);
    await said(t, id, /Spawning runs from Discord is off/);
    assert.equal(spawned(t).length, 1, 'only the parent was started');
    assert.deepEqual(t.world.sends, [], 'nor was it sent to the parent as a reply');
    assert.deepEqual(t.http.created(), []);

    // Turned on, a spawn sent at least a minute later starts a child.
    await t.harness.behavior.setSettings({ discordThreadSpawns: true });
    assert.deepEqual((await t.status()).intake.bot.threadSpawns, { on: true, active: true });
    await t.pastSlack();
    reply(t, id, 'spawn Add the card tests #ui');
    await until(() => spawned(t).length === 2);
  } finally { await t.stop(); }
});

test('the owner\'s spawn command starts a child run with the model and effort asked for, in its own linked Discord thread, with no BB link', async () => {
  const t = await live();
  try {
    const { id: parent, run } = await start(t);
    const m = reply(t, parent, 'spawn Add the card tests #ui model:claude-sonnet-5-5 effort:high');
    await until(() => spawned(t).length === 2);
    const args = spawned(t)[1]!;
    assert.equal(args.parentThreadId, run.id, 'the child\'s parent is the run this thread follows');
    assert.deepEqual([args.providerId, args.model, args.reasoningLevel, args.projectId, args.visibility], ['claude-code', 'claude-sonnet-5-5', 'high', 'proj_npi', 'visible']);
    assert.match(args.input[0]!.text, /Add the card tests/);
    const child = t.world.bb.threads.at(-1)!;

    // Its own Discord thread, in the channel the parent's thread is in, named as its BB thread is: for what it asks.
    await until(() => t.http.created().length === 1);
    const opened = t.http.created()[0]!;
    assert.deepEqual([opened.channel, opened.type], [CH, 11]);
    assert.equal(opened.name, (args as { title?: string }).title);
    assert.equal(opened.name, 'Add the card tests');
    await settled(t, m);
    await said(t, parent, /Spawned/);
    const confirmation = t.repliesIn(parent).find(r => /Spawned/.test(r))!;
    assert.ok(confirmation.includes(jump(opened.id)), 'the confirmation links the child\'s Discord thread');
    await said(t, opened.id, /Started/);
    assert.ok(t.repliesIn(opened.id).some(r => r.includes(jump(parent))), 'the child\'s thread links back to the parent\'s');
    assert.ok(!everything(t, parent, opened.id).includes('getbb.app'), 'no BB link');

    // The child's card is in its own thread; a reply there steers the child, and Stop stops it.
    await until(() => cardPosts(t, opened.id).length === 1);
    reply(t, opened.id, 'Use the shared fixture');
    await until(() => t.world.sends.length === 1);
    assert.deepEqual(t.world.sends[0], { threadId: child.id, input: [{ type: 'text', text: 'Use the shared fixture', mentions: [] }], mode: 'steer-if-active' });

    // An ordinary reply in the parent's thread still steers the parent.
    reply(t, parent, 'Also update the README');
    await until(() => t.world.sends.length === 2);
    assert.deepEqual(t.world.sends[1], { threadId: run.id, input: [{ type: 'text', text: 'Also update the README', mentions: [] }], mode: 'steer-if-active' });

    const card = cardPosts(t, opened.id)[0]!;
    const stop = (card.body.components as { components: { label: string; custom_id: string }[] }[]).flatMap(r => r.components).find(b => b.label === 'Stop')!;
    t.gw.interaction({ channel: opened.id, message: card.message, custom: stop.custom_id });
    await until(() => t.world.bb.stops.length === 1);
    assert.deepEqual(t.world.bb.stops, [child.id]);
    assert.equal(spawned(t).length, 2);
    assert.equal(t.http.created().length, 1);
  } finally { await t.stop(); }
});

test('only the owner\'s spawn command in a going run\'s thread starts anything', async () => {
  const t = await live();
  try {
    const { id, run } = await start(t);
    const tried: string[] = [];
    const nothingStarted = async (m: string) => {
      tried.push(m);
      await settled(t, m);
      await ticks(60);
      assert.equal(spawned(t).length, 1, 'nothing more was started');
      assert.deepEqual(t.http.created(), [], 'no Discord thread was opened');
      assert.deepEqual(t.world.sends, [], 'nothing was sent to the parent');
    };

    // Someone else, though the channel lets them post.
    await nothingStarted(reply(t, id, 'spawn Add the card tests #ui', AK));
    // An edit, whether it arrives as an edit or as a message Discord marks edited.
    t.gw.dispatch('MESSAGE_UPDATE', { id: tried[0], channel_id: id, author: { id: PETER }, type: 0, content: 'spawn Add the card tests #ui', edited_timestamp: new Date().toISOString() });
    await nothingStarted(t.send({ channel_id: id, content: 'spawn Add the card tests #ui', edited_timestamp: new Date().toISOString() }));
    // A Discord reply, a forward and a quote carry someone else's words.
    await nothingStarted(t.send({ channel_id: id, content: 'spawn Add the card tests #ui', type: 19, message_reference: { message_id: id, channel_id: id } }));
    await nothingStarted(t.send({ channel_id: id, content: 'spawn Add the card tests #ui', message_snapshots: [{}] }));
    // The channel no longer lists the owner.
    await t.setChannel({ allowedUserIds: [AK, NO_RECORD] });
    await nothingStarted(reply(t, id, 'spawn Add the card tests #ui'));
    await t.setChannel({ allowedUserIds: [PETER, AK, NO_RECORD] });
    // Intake is paused.
    await t.harness.behavior.setSettings({ intakePaused: true });
    await nothingStarted(reply(t, id, 'spawn Add the card tests #ui'));
    await t.harness.behavior.setSettings({ intakePaused: false });
    await t.pastSlack();
    // Merging, deploying and production stay in BB.
    const approval = reply(t, id, 'spawn Merge the PR when checks pass #chore');
    await nothingStarted(approval);
    await said(t, id, /Do it in BB/);
    // The switch is turned off.
    await t.harness.behavior.setSettings({ discordThreadSpawns: false });
    const off = reply(t, id, 'spawn Add the card tests #ui');
    await nothingStarted(off);
    await said(t, id, /Spawning runs from Discord is off/);
    await t.harness.behavior.setSettings({ discordThreadSpawns: true });
    await t.pastSlack();
    // The parent run has finished.
    run.status = 'idle';
    await nothingStarted(reply(t, id, 'spawn Add the card tests #ui'));
    await said(t, id, /has finished, so nothing was started/);
  } finally { await t.stop(); }
});

test('a spawn command without a work tag, or with an unknown or retired model or an effort the model does not take, is refused and starts nothing', async () => {
  const t = await live();
  try {
    const { id } = await start(t);
    const refusals: [string, RegExp][] = [
      ['spawn Add the card tests', /work tag/],
      ['spawn Add the card tests model:claude-opus-5-5', /work tag/],
      ['spawn Add the card tests #ui model:claude-nonesuch-9', /not a model BB lists/],
      ['spawn Add the card tests #ui model:gpt-6.2-sol', /retired/],
      ['spawn Add the card tests #ui model:gpt-6.2-astra effort:high', /retired/],
      ['spawn Add the card tests #ui model:claude-haiku-5-5 effort:max', /effort/],
      ['spawn Add the card tests #ui effort:ultra', /effort/],
    ];
    for (const [content, why] of refusals) {
      const before = t.repliesIn(id).length;
      const m = reply(t, id, content);
      await settled(t, m);
      await until(() => t.repliesIn(id).length > before);
      const said = t.repliesIn(id).slice(before).join('\n');
      assert.match(said, why, content);
      assert.match(said, /[Nn]othing was started|Not started|No route/, content);
      // The typed value is never repeated.
      assert.ok(!said.includes('nonesuch'), content);
    }
    assert.equal(spawned(t).length, 1, 'only the parent was started');
    assert.deepEqual(t.http.created(), []);
    assert.deepEqual(t.world.sends, [], 'no refused command reached the parent');
  } finally { await t.stop(); }
});

test('a child counts against the runs at once, and no daily cap; with no override it runs as the work tag routes', async () => {
  const t = await live({ startsAtOnce: 1 });
  try {
    const { id, run } = await start(t);
    const capped = reply(t, id, 'spawn Add the card tests #ui');
    await settled(t, capped);
    await said(t, id, /most at once/);
    assert.equal(spawned(t).length, 1);

    await t.harness.behavior.setSettings({ startsAtOnce: 3 });
    reply(t, id, 'spawn Add the card tests #ui');
    await until(() => spawned(t).length === 2);
    const args = spawned(t)[1]!;
    assert.deepEqual([args.parentThreadId, args.providerId, args.model, args.reasoningLevel], [run.id, 'claude-code', 'claude-opus-5-5', 'max'], 'the ui seat as the registry routes it');
    await said(t, id, /Spawned/);

    // No daily cap: a third run starts while the runs at once allow it.
    await t.setChannel({ runsAtOnce: 3 });
    reply(t, id, 'spawn Add the dialog tests #ui');
    await until(() => spawned(t).length === 3);
    await until(() => t.http.created().length === 2);
  } finally { await t.stop(); }
});

test('a spawn BB answers late or not at all is never made twice, and only a confirmed child gets a Discord thread', async () => {
  // BB creates the thread and never answers: the start is found in BB and confirmed, once.
  const t = await live({}, {}, { spawnMs: 100 });
  try {
    const { id } = await start(t);
    t.world.bb.spawn = 'hang';
    const m = reply(t, id, 'spawn Add the card tests #ui');
    await settled(t, m);
    await said(t, id, /Spawned/);
    await t.restart();
    await ticks(300);
    assert.equal(spawned(t).length, 2, 'one spawn call for the command');
    assert.equal(t.http.created().length, 1, 'one child thread');
    assert.equal(t.repliesIn(id).filter(r => /Spawned/.test(r)).length, 1);
  } finally { await t.stop(); }

  // A shutdown while BB holds the call: handled again after the restart, the command reads BB and never calls again.
  const u = await live();
  try {
    const { id } = await start(u);
    let release!: () => void;
    u.world.bb.hold = new Promise<void>(resolve => { release = resolve; });
    const m = reply(u, id, 'spawn Add the card tests #ui');
    await until(() => spawned(u).length === 2);
    await u.restart();
    await settled(u, m);
    await said(u, id, /Not confirmed/);
    release();
    await ticks(300);
    assert.equal(spawned(u).length, 2, 'never spawned again');
    assert.deepEqual(u.http.created(), [], 'a start BB did not confirm opens no thread');
  } finally { await u.stop(); }

  // BB refuses: nothing is running, and no thread is opened.
  const w = await live();
  try {
    const { id } = await start(w);
    w.world.bb.spawn = 'error';
    const m = reply(w, id, 'spawn Add the card tests #ui');
    await settled(w, m);
    await ticks(100);
    assert.equal(spawned(w).length, 2);
    assert.deepEqual(w.http.created(), []);
    assert.ok(!w.repliesIn(id).some(r => /Spawned/.test(r)));
  } finally { await w.stop(); }
});

test('a summary-only channel still links the child\'s thread, and a thread Discord refuses to open is said plainly, once', async () => {
  const t = await live({}, { level: 'summary' });
  try {
    const { id } = await start(t);
    const m = reply(t, id, 'spawn Add the card tests #ui');
    await settled(t, m);
    await said(t, id, /Spawned/);
    const opened = t.http.created()[0]!;
    const confirmation = t.repliesIn(id).find(r => /Spawned/.test(r))!;
    assert.ok(confirmation.includes(jump(opened.id)), 'the summary carries the link');
    assert.doesNotMatch(confirmation, /card tests|claude-/, 'and no word of the request or model name');
  } finally { await t.stop(); }

  const u = await live();
  try {
    const { id } = await start(u);
    u.http.control.respond = c => c.method === 'POST' && c.path === `/channels/${CH}/threads`
      ? new Response(JSON.stringify({ message: 'Missing Permissions', code: 50013 }), { status: 403, headers: { 'content-type': 'application/json' } })
      : undefined;
    const m = reply(u, id, 'spawn Add the card tests #ui');
    await settled(u, m);
    await said(u, id, /Its Discord thread could not be opened, so follow it in BB/);
    assert.equal(spawned(u).length, 2, 'the child runs');
    assert.equal(u.http.calls.filter(c => c.method === 'POST' && c.path === `/channels/${CH}/threads`).length, 1);
    assert.deepEqual(u.http.created(), []);
  } finally { await u.stop(); }
});
