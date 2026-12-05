/**
 * PR 6 review read 1 (NM-3471): each finding as a scenario, on the fake host, the fake gateway and
 * the fake Discord HTTP side. Every test here fails on 0c3d4c8 (`proof/pr6-read1.sh`).
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createFakePluginHost } from '@get-bb/plugin-sdk/testing';
import { messageSchema } from '../src/bot/discord.ts';
import { createBotIntake } from '../src/bot/intake.ts';
import * as say from '../src/bot/replies.ts';
import { createBotStore } from '../src/bot/store.ts';
import { createIntake } from '../src/intake/service.ts';
import type { DirectoryView } from '../src/rpc.ts';
import { BOT_USER } from './fakes/discord.ts';
import { AK, CH, factory, hostSetup, PETER, registryPath, until, type Host } from './fakes/host.ts';
import { seal } from './fakes/seal.ts';

const setup = hostSetup(createFakePluginHost as never);
/** Starting runs on, the channel starting chores and small UI work. */
const live = (settings: Record<string, string | number | boolean> = {}, channel: Record<string, unknown> = {}) =>
  setup({ discordStarts: true, ...settings }, { startWork: ['chore', 'ui-small'], ...channel }, { live: true });
const reactions = (t: Host, id: string) => t.http.reactions(id).map(r => r.sign);
const deferred = <T>() => { let resolve!: (value: T) => void; const promise = new Promise<T>(r => { resolve = r; }); return { promise, resolve }; };
const GUILDS = 1, GUILD_MESSAGES = 1 << 9, MESSAGE_CONTENT = 1 << 15;
/** What a full form shows and a summary channel must never get. */
const FULL_ONLY = /specimen|src\/|\.tsx?\b|\/Users\/|\.env|Peter's mini|github\.com|NPI-manager|acme|tenant|```|tests failed|pricing math|Machine:|Thread:|claude-|gpt-/;

// Finding 1 (P0): what a message shows is decided when it is sent, from the channel as it is then.

test('a reply queued in full and sent after its channel switched to summaries is sent as its summary (read 1, finding 1)', async () => {
  const t = await setup();
  try {
    // The reply's first request, the thread, is out when the owner switches the channel to summaries.
    const thread = deferred<Response>();
    t.http.control.respond = call => (call.path.endsWith('/threads') ? thread.promise : undefined);
    const m = t.send({ content: 'Rework the pricing math in src/pricing.ts #complex-backend' });
    await until(() => t.http.threads().some(c => c.path === `/channels/${CH}/messages/${m}/threads`));
    await t.setChannel({ level: 'summary' });
    thread.resolve(Response.json({ id: m, type: 11, parent_id: CH }));
    t.http.control.respond = null;
    await until(() => t.repliesIn(m).length === 1);
    await t.drain();
    assert.equal(t.repliesIn(m).length, 1, 'one reply: the summary, in place of the full one');
    const said = t.repliesIn(m)[0]!;
    assert.match(said, /^\*\*No route\.\*\*/);
    assert.match(said, /the reason is in the plugin's log in BB/);
    assert.doesNotMatch(said, FULL_ONLY, said);
    assert.doesNotMatch(said, /complex-backend|ceiling|not in/, 'no reason');
  } finally { await t.stop(); }
});

// Finding 2 (P0): a summary is built from an allow-list of typed fields.

test('a summary channel never shows the BB thread\'s name, its id or the machine in the started reply (read 1, finding 2)', async () => {
  const t = await live({}, { level: 'summary' });
  try {
    t.world.bb.tasks['NM-9'] = { id: 'tsk_nm9', tracker: 'trk_nm', threads: [] };
    const m = t.send({ content: 'Fix the save button task:NM-9 #ui-small' });
    await until(() => t.repliesIn(m).length === 1);
    const started = t.repliesIn(m)[0]!;
    assert.match(started, /^\*\*Started\.\*\*\nRoute: ui-small → ui-author\nTask: NM-9\n/);
    // The thread is named by the plugin from trusted fields; the reply in it never names the BB thread.
    for (const r of t.http.replies().filter(x => x.thread === m)) assert.doesNotMatch(JSON.stringify(r.body), /thr_run|BB thread|Discord NM-9|Peter's mini|Machine:|claude-/, JSON.stringify(r.body));
  } finally { await t.stop(); }
});

test('every reply\'s summary is made of fixed sentences and typed values only: no title, machine, reason, link or file name reaches it (read 1, finding 2)', () => {
  const hostile = 'Review src/specimen.ts on Peter\'s mini https://github.com/peterkimpk1/NPI-manager/pull/12 /Users/peter/.env';
  const route = { kind: 'route' as const, source: 'specifier' as const, work: 'ui-small', confidence: 1, seats: [{ seat: 'ui-author', model: 'claude-opus-5-5', effort: 'high', provider: 'claude-code' }], projectId: 'proj_npi', task: 'NM-9', dry: false, needsDecision: false, machine: 'host_peter', why: [hostile] } as never;
  const option = { work: 'ui-small', seats: [{ seat: 'ui-author', model: 'claude-opus-5-5', effort: 'high' }], refusals: [], confidence: 0 } as never;
  const reach = say.reachOf(true, 'factory-bot');
  const machine = { hostId: hostile, logins: [hostile] };
  const replies: say.Reply[] = [
    say.dryRoute(route, machine, 'thread', reach), say.dryRoute(route, machine, null),
    say.question([option], machine, reach), say.unsure([option], () => hostile, machine, reach),
    say.pickKind([option], () => hostile, machine, { startsNothing: true, channel: hostile }, true, reach),
    say.twoRoutes([option], machine, true, reach), say.refused([hostile], true, reach), say.notStarted(hostile, route, reach),
    say.started({ work: 'ui-small', seat: 'ui-author', model: 'claude-opus-5-5', effort: 'high', hostId: hostile, title: hostile, threadId: hostile, task: 'NM-9', permissionMode: 'full', pullRequest: 'draft' }),
    say.unconfirmed({ hostId: hostile, title: hostile, task: 'NM-9', requestId: hostile }), say.bbRefused(reach),
    say.pickAgain(3, reach), say.setupUnavailable(true, reach), say.typedOnly(true, reach), say.skipped([{ name: hostile, reason: 'failed' }], 1024),
  ];
  for (const r of replies) {
    const summary = say.render(r, 'summary');
    assert.ok(summary.length > 0);
    assert.doesNotMatch(summary, /specimen|Peter's mini|github|\/Users|\.env|claude-opus/, summary);
  }
  // The command a "Not confirmed" reply gives works as written in both forms: the request's ID is a typed value.
  for (const level of ['full', 'summary'] as const) assert.match(say.render(say.unconfirmed({ hostId: 'host_peter', title: 'Discord request', task: 'NM-9', requestId: '900000000000000301' }), level), /`bb discord-notifications clear-start 900000000000000301`/);
  // The next step the owner's question gives works as written: in a mention channel its example carries the mention,
  // and it is offered only when the channel starts every kind listed.
  const resend = say.render(say.unsure([option], () => 'UI work', machine, reach, 'resend'), 'full');
  assert.match(resend, /for example `@factory-bot #ui-small`/);
  assert.match(resend, /Mention @factory-bot in your answer or any new message/);
  assert.doesNotMatch(say.render(say.unsure([option], () => 'UI work', machine, reach, { startsNothing: true, channel: 'factory' }), 'full'), /To start it/);
  // A file the bot did not keep is named in full and left unnamed in a summary.
  assert.equal(say.render(say.skipped([{ name: 'specimen.png', reason: 'not-image' }], 1024), 'summary'), '**Skipped 1 file:**\n- not an image type (PNG, JPEG, WebP or GIF)');
  // A typed value that is not shaped as its kind is left out or named as unnamed.
  assert.equal(say.renderSummary([{ route: { work: 'src/specimen.ts', seats: ['Peter\'s mini'] } }, { task: 'not a key' }, { skippedFiles: ['../specimen' as never], maxBytes: -1 }]), 'Route: (unnamed) → (unnamed)');
});

// Finding 3 (P0): a change of intents drops nothing.

test('a request sent while the bot identifies with new intents is read on the old connection, which closes only once the new one is READY (read 1, finding 3)', { timeout: 30_000 }, async () => {
  const t = await setup();
  try {
    const identifies = () => t.gw.sent(2).map(p => (p.d as { intents: number }).intents);
    assert.deepEqual(identifies(), [GUILDS | GUILD_MESSAGES]);
    // The last session start was a moment ago: Discord's 5-second spacing holds the new Identify for about two seconds.
    t.database().prepare('UPDATE bot_identify SET at=?').run(Date.now() - 3000);
    // The save waits for the connection that carries message text (read 2): until then the channel answers a mention only.
    const saved = t.setChannel({ trigger: 'every' });
    const old = t.gw.sockets[0]!;
    const m = t.send({ content: 'Fix the dated marketing test #chore' });
    await until(() => t.repliesIn(m).length === 1);
    assert.equal(identifies().length, 1, 'answered before the new connection identified');
    assert.equal(old.closedWith, null, 'the old connection is still reading');

    await saved;
    assert.equal(identifies().length, 2);
    assert.equal(identifies()[1], GUILDS | GUILD_MESSAGES | MESSAGE_CONTENT);
    await until(() => old.closedWith !== null);
    // The new connection reads what the old one could not: a message that does not mention the bot.
    const plain = t.send({ content: 'Fix the dated marketing test #chore', mentions: [] });
    await until(() => t.repliesIn(plain).length === 1);
    await t.drain();
    assert.equal(t.repliesIn(m).length, 1, 'each message is answered once');
    assert.equal(t.repliesIn(plain).length, 1);
    // A restart resumes the new session, not the old one.
    await t.stopService('discord-bot');
    await t.stopService('deliver');
    await t.reload();
    await t.online();
    assert.equal((t.gw.sent(6).at(-1)!.d as { session_id: string }).session_id, 'sess-2');
  } finally { await t.stop(); }
});

test('an unmentioned message that a connection without message text delivers is left for one that carries it, not settled as empty (read 1, finding 3)', async () => {
  const sdk = { projects: { list: async () => [{ id: 'proj_npi', name: 'npi-manager' }] }, hosts: { list: async () => [] } };
  const { bb, harness } = createFakePluginHost({ pluginId: 'discord-notifications', sdk: sdk as never });
  try {
    const intake = createIntake(bb, {
      current: () => ({ webhookUrl: undefined, typesafeApiKey: undefined, channelWebhooks: undefined, routeThreshold: 0.7, learningMode: 'off', learningMinDiscord: 100, registryPath, ownerDiscordUserId: PETER }),
      set: async () => undefined,
    }, seal);
    // No People record here: the channel answers such a sender as a dry run.
    assert.equal((await intake.saveChannel({ ...factory, trigger: 'every', unknownSenders: 'dry-run' }, null)).ok, true);
    const handler = createBotIntake({ intake, store: createBotStore(intake.db, seal), current: () => ({ owner: PETER, paused: false, imageMaxBytes: 1024, running: true, bot: BOT_USER }), kinds: { known: () => 'channel', of: async () => 'channel' }, delivery: { postPayloads: () => true }, download: () => { throw new Error('no image here'); } });
    // Discord sends a connection without Message Content this message with its text blanked.
    const m = messageSchema.parse({ id: '900000000000000301', channel_id: CH, author: { id: PETER }, type: 0, content: '', mentions: [], edited_timestamp: null });
    assert.equal(handler.admit(m, false).kind, 'skip', 'left for the connection that carries text');
    // The same message from a connection with Message Content, with its text, is read.
    assert.equal(handler.admit({ ...m, content: 'Fix the dated marketing test #chore' }, true).kind, 'admitted');
  } finally { await harness.lifecycle.dispose(); }
});

// Finding 4 (P1): a 4014 close wakes up when the channel setting that caused it is set back.

test('after Discord refuses Message Content, setting the channel back to mentions brings the bot back; while connected, the old connection keeps reading (read 1, finding 4)', { timeout: 30_000 }, async () => {
  const t = await setup();
  try {
    t.gw.refuseContent = true;
    // Connected with mention intents, a channel switches to every message: the new connection is refused,
    // so the save is refused with Discord's reason (read 2), and the old connection reads on.
    t.database().prepare('UPDATE bot_identify SET at=0').run();
    const refused = await t.saveChannel({ trigger: 'every' });
    assert.equal(refused.ok, false);
    assert.match(refused.problems!.join(' '), /Message Content intent.*Nothing was saved/);
    assert.ok(t.gw.sockets.some(s => s.closedWith === 4014));
    assert.equal((await t.rpc<{ channels: { id: string; trigger: string }[] }>('channels.list')).channels.find(c => c.id === 'factory')!.trigger, 'mention');
    assert.equal((await t.status()).intake.bot.state, 'ready');
    const m = t.send({ content: 'Fix the dated marketing test #chore' });
    await until(() => t.repliesIn(m).length === 1);

    // Saved as every message while the bot is not running, then started: the only connection is refused and the bot stops.
    await t.stopService('discord-bot');
    await t.stopService('deliver');
    await t.setChannel({ trigger: 'every' });
    t.database().prepare('DELETE FROM bot_session').run();
    t.database().prepare('UPDATE bot_identify SET at=0').run();
    await t.reload();
    await until(async () => (await t.status()).intake.bot.state === 'stopped');
    assert.match((await t.status()).intake.bot.reason ?? '', /Message Content intent/);
    // Set back, as the error says: the bot identifies again without the intent and is online.
    t.database().prepare('UPDATE bot_identify SET at=0').run();
    await t.setChannel({ trigger: 'mention' });
    await t.online();
    assert.equal((t.gw.sent(2).at(-1)!.d as { intents: number }).intents, GUILDS | GUILD_MESSAGES);
    const n = t.send({ content: 'Fix the dated marketing test #chore' });
    await until(() => t.repliesIn(n).length === 1);
  } finally { await t.stop(); }
});

// Finding 5 (P1): the reaction says how the reply went.

test('a reply Discord did not confirm gets ⚠️ and loses 👀; a refused one too; only a delivered reply gets its mark (read 1, finding 5)', async () => {
  const t = await setup();
  try {
    for (const [status, label] of [[502, 'unknown'], [403, 'failed']] as const) {
      t.http.control.respond = call => (call.method === 'POST' && /^\/channels\/\d+\/messages$/.test(call.path) ? new Response('{}', { status, headers: { 'content-type': 'application/json' } }) : undefined);
      const m = t.send({ content: 'Fix the dated marketing test #chore' });
      await until(() => reactions(t, m).length === 3);
      assert.deepEqual(reactions(t, m), ['+👀', '+⚠️', '-👀'], label);
      t.http.control.respond = null;
    }
    const ok = t.send({ content: 'Fix the dated marketing test #chore' });
    await until(() => reactions(t, ok).length === 3);
    assert.deepEqual(reactions(t, ok), ['+👀', '+✅', '-👀']);
  } finally { await t.stop(); }
});

// Finding 6 (P1): with no classifier, the addressing rule comes before anything that answers.

test('in a channel that reads every message with no key, work:, project: and a thread reply are not answered unless the message is addressed to the bot (read 1, finding 6)', async () => {
  const t = await setup({}, { trigger: 'every', keywords: [] });
  try {
    const ignored = [
      t.send({ content: 'Check the sample work:chore', mentions: [] }),
      t.send({ content: 'Try project:unknown', mentions: [] }),
    ];
    const routed = t.send({ content: 'Fix the dated marketing test #chore', mentions: [] });
    await until(() => t.repliesIn(routed).length === 1);
    // In the bot's thread, with no question open, an unmentioned reply is chatter.
    const lunch = t.send({ content: 'Lunch anyone?', channel_id: routed, mentions: [] });
    const asked = t.send({ content: 'Check the sample work:chore', channel_id: routed });
    await until(() => t.repliesIn(routed).length >= 2);
    await t.drain();
    for (const id of ignored) assert.deepEqual(t.repliesIn(id), [], 'not answered');
    assert.equal(t.repliesIn(routed).length, 2, 'only the mentioned reply in the thread is answered');
    assert.equal(t.rows<{ state: string }>('SELECT state FROM bot_messages WHERE id=?', lunch)[0]?.state, 'ignored');
    assert.equal(t.rows<{ state: string }>('SELECT state FROM bot_messages WHERE id=?', asked)[0]?.state, 'replied');
  } finally { await t.stop(); }
});

// Finding 7 (P1): every next step a reply gives works as written.

test('the routes shown to a sender who is not the owner say a request sent again has to mention the bot, and one that does is read (read 1, finding 7)', async () => {
  const t = await setup({}, { keywords: [] });
  try {
    const m = t.send({ content: 'Fix the dated marketing test', author: { id: AK } });
    await until(() => t.repliesIn(m).length === 1);
    const said = t.repliesIn(m)[0]!;
    const example = /for example `(@factory-bot #[a-z-]+)`/.exec(said);
    assert.ok(example, said);
    assert.match(said, /Mention @factory-bot in your answer or any new message/);
    // As written: the mention and the hashtag.
    const again = t.send({ content: example[1]!.replace('@factory-bot ', 'Fix the dated marketing test '), author: { id: AK } });
    await until(() => t.repliesIn(again).length === 1);
    assert.match(t.repliesIn(again)[0]!, /^\*\*Dry run\.\*\*/);
  } finally { await t.stop(); }
});

test('a question promises a start only when the channel starts every kind it lists; with no work to start it says so, and the answer starts nothing (read 1, finding 7)', async () => {
  const t = await live({}, { startWork: [], keywords: [] });
  try {
    const m = t.send({ content: 'Fix the dated marketing test' });
    await until(() => t.repliesIn(m).length === 1);
    const asked = t.repliesIn(m)[0]!;
    assert.match(asked, /^\*\*Which kind of work is this\?\*\*/);
    assert.doesNotMatch(asked, /starts the run/);
    assert.match(asked, /#factory starts no work yet, so your answer shows the route and starts nothing/);
    const answer = t.send({ content: '1', channel_id: m });
    await until(() => t.repliesIn(m).length === 2);
    assert.equal(t.world.spawns.length, 0);
    const reply = t.repliesIn(m)[1]!;
    assert.match(reply, /^\*\*Dry run\.\*\* This channel starts no work yet/);
    assert.doesNotMatch(reply, /to start a run|starts the run/);
    assert.ok(answer);
  } finally { await t.stop(); }
});

// Finding 8 (P1): the picker knows a server Discord has not sent, a server with no text channel, and a hidden channel.

const GUILD = '700000000000000001';
const guild = (channels: Record<string, unknown>[]) => ({
  id: GUILD, name: 'Acme Studio', owner_id: '700000000000000009',
  roles: [{ id: GUILD, permissions: String((1n << 10n) | (1n << 16n) | (1n << 35n) | (1n << 38n) | (1n << 6n)) }],
  channels, members: [{ user: { id: BOT_USER.id }, roles: [] }],
});

test('the channel list waits for a server READY named, tells a server with no text channel from no server, and labels each hidden channel by its ID (read 1, finding 8)', async () => {
  const t = await setup();
  try {
    const list = () => t.rpc<DirectoryView>('discord.channels');
    // A real READY lists each server as an unavailable stub; its GUILD_CREATE follows.
    t.gw.dispatch('READY', { session_id: 'sess-9', resume_gateway_url: 'wss://resume.test', user: BOT_USER, application: { id: '700000000000000099' }, guilds: [{ id: GUILD, unavailable: true }] });
    await until(async () => (await list()).waiting === 1);
    // Imported here, after the behaviour above, so a build without it fails on the behaviour.
    const { pickerNote, pickerOptions } = await import('../src/ui/picker.ts');
    assert.equal(pickerNote(await list(), null), 'waiting', 'not "in no server"');

    // Joined, with only a voice channel.
    t.gw.dispatch('GUILD_CREATE', guild([{ id: '700000000000000006', type: 2, name: 'Voice', position: 0 }]));
    await until(async () => (await list()).waiting === 0);
    assert.equal(pickerNote(await list(), null), 'no-text-channels');

    // Two private channels whose names Discord hides from the bot.
    const hidden = (id: string) => ({ id, type: 0, name: '', position: 1, flags: 1 << 17, permission_overwrites: [{ id: GUILD, type: 0, allow: '0', deny: String(1n << 10n) }] });
    t.gw.dispatch('GUILD_CREATE', guild([hidden('700000000000000011'), hidden('700000000000000012')]));
    await until(async () => (await list()).guilds[0]?.channels.length === 2);
    const labels = pickerOptions(await list()).map(o => o.label);
    assert.deepEqual(labels, ['Hidden channel 700000000000000011', 'Hidden channel 700000000000000012']);
    assert.equal(pickerNote(await list(), null), null);

    // In no server at all: the invite steps.
    t.gw.dispatch('GUILD_DELETE', { id: GUILD });
    await until(async () => (await list()).guilds.length === 0);
    assert.equal(pickerNote(await list(), null), 'no-server');
  } finally { await t.stop(); }
});
