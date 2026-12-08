import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createLimiter, GLOBAL_BUCKET, PUBLIC_DISCORD_SCOPE } from '../src/discord/limiter.ts';
import { MIGRATIONS } from '../src/db.ts';
import { BOT_USER, historyPage } from './fakes/discord.ts';
import { createFakePluginHost } from '@get-bb/plugin-sdk/testing';
import { AK, BOT_TOKEN, CH, factory, hostSetup, lookupClock, JEV_KEY, NO_RECORD, nextId, notifyHook, PETER, STRANGER, until, type Host } from './fakes/host.ts';

const setup = hostSetup(createFakePluginHost as never);
const healthyChannel = '123456789012345675';

test('with no token the bot stays off and the plugin behaves as today; a token turns it on; a disabled intent stops it', async () => {
  const t = await setup({ discordBotToken: '' });
  try {
    await new Promise(r => setTimeout(r, 30));
    const s = await t.status();
    assert.equal(s.intake.bot.state, 'off');
    assert.equal(t.gw.sockets.length, 0, 'no gateway connection without a token');
    assert.equal(t.http.calls.length, 0, 'no Discord call without a token');
    assert.equal((s as unknown as { configured: boolean }).configured, true, 'notifications still see their webhook');

    await t.harness.behavior.setSettings({ discordBotToken: BOT_TOKEN });
    await t.online();
    assert.equal(t.http.calls[0]!.auth, `Bot ${BOT_TOKEN}`);

    t.gw.current.serverClose(4014);
    await until(async () => (await t.status()).intake.bot.state === 'stopped');
    assert.match((await t.status()).intake.bot.reason ?? '', /Message Content intent/);

    const everything = JSON.stringify([await t.status(), await t.rpc('overview'), await t.rpc('channels.list'), await t.rpc('people.list')]);
    assert.ok(!everything.includes(BOT_TOKEN) && !everything.includes('bot-token-value'), 'the bot token never leaves the server');
  } finally { await t.stop(); }
});

test('a channel message gets a reply in a thread under it with the route, or the two-option question; nothing starts', async () => {
  const t = await setup();
  try {
    const m = t.send({ content: 'Fix the dated marketing test #chore' });
    await until(() => t.repliesIn(m).length === 1);
    assert.deepEqual(t.http.threads().map(c => [c.path, c.body?.name]), [[`/channels/${CH}/messages/${m}/threads`, `Discord chore ${m.slice(-6)}`]]);
    const [reply] = t.repliesIn(m);
    assert.match(reply!, /^\*\*Dry run\.\*\* This bot starts nothing\./);
    assert.match(reply!, /Route: chore → chores-reviews \(gpt-6\.2-sol, high\)/);
    assert.match(reply!, /Machine: `host_peter`/);
    const body = t.http.replies()[0]!.body;
    assert.deepEqual(body.allowed_mentions, { parse: [], users: [] }, 'no reply can ping');
    assert.doesNotMatch(reply!, /https?:\/\//, 'no BB link');

    const q = t.send({ content: 'Fix the css cleanup on the dashboard' });
    await until(() => t.repliesIn(q).length === 1);
    assert.match(t.repliesIn(q)[0]!, /\*\*Which is it\?\*\*[\s\S]*1\. ui-small → ui-author[\s\S]*2\. chore → chores-reviews[\s\S]*starts nothing/);
    const signals = async () => (await t.status() as unknown as { intake: { signals: number; labelled: number } }).intake;
    const before = await signals();
    t.send({ content: '2', channel_id: q });
    await until(() => t.repliesIn(q).length === 2);
    assert.match(t.repliesIn(q)[1]!, /Dry run[\s\S]*Route: chore → chores-reviews/);
    // The pick labels the original request for learning.
    const picked = await signals();
    assert.equal(picked.signals, before.signals + 1);
    assert.equal(picked.labelled, before.labelled + 1);
    const learning = await t.rpc<{ signals: { kind: string; toWork: string | null; fromWork: string | null; text: string }[] }>('learning.get');
    assert.deepEqual(learning.signals.map(s => [s.kind, s.fromWork, s.toWork, s.text]), [['choice', 'ui-small', 'chore', 'Fix the css cleanup on the dashboard']]);

    // A `#work` reply corrects the route; naming the same work records nothing.
    const r = t.send({ content: 'Fix the dated marketing test #chore' });
    await until(() => t.repliesIn(r).length === 1);
    t.send({ content: 'Tidy it #chore', channel_id: r });
    await until(() => t.repliesIn(r).length === 2);
    assert.equal((await signals()).signals, picked.signals);
    t.send({ content: 'Actually #ui-small', channel_id: r });
    await until(() => t.repliesIn(r).length === 3);
    assert.equal((await signals()).signals, picked.signals + 1);
    // The question is answered: a later number in that thread is a new message, not a second pick.
    t.send({ content: '1', channel_id: q });
    await t.drain();
    assert.equal((await signals()).signals, picked.signals + 1);
  } finally { await t.stop(); }
});

test('a sender with no People record gets no reply in a channel that stays silent for them, the default', async () => {
  const t = await setup();
  try {
    const none = t.send({ content: 'Fix the dated marketing test #chore', author: { id: NO_RECORD } });
    await t.drain();
    assert.deepEqual(t.repliesIn(none), []);
    assert.ok(!t.http.threads().some(c => c.path.includes(none)), 'no thread either');
    await t.setChannel({ unknownSenders: 'dry-run' });
    const again = t.send({ content: 'Fix the dated marketing test #chore', author: { id: NO_RECORD } });
    await until(() => t.repliesIn(again).length === 1);
    assert.match(t.repliesIn(again)[0]!, /Machine: none\. You have no People record/);
  } finally { await t.stop(); }
});

test('a message id is answered at most once: a duplicate delivery, a resume replay and a restart reply nothing more', async () => {
  const t = await setup();
  try {
    const m = t.send({ content: 'Fix the dated marketing test #chore' });
    await until(() => t.repliesIn(m).length === 1);
    const event = t.gw.log.find(e => (e.d as { id?: string }).id === m)!;
    t.gw.dispatch('MESSAGE_CREATE', event.d);
    await t.drain();

    t.gw.replayFrom = 0;
    t.gw.current.serverClose(1006);
    await until(() => t.gw.sent(6).length === 1 && t.gw.log.at(-1)!.t === 'RESUMED');
    await t.drain();

    await t.restart();
    await until(() => t.gw.sent(6).length === 2 && t.gw.log.at(-1)!.t === 'RESUMED');
    await t.drain();
    assert.equal(t.repliesIn(m).length, 1, 'one reply for one message id');
    assert.equal(t.http.threads().filter(c => c.path.includes(m)).length, 1, 'one thread for it');
    assert.equal(t.gw.sent(2).length, 1, 'the restart resumed the stored session instead of identifying');
  } finally { await t.stop(); }
});

test('the author comes from the gateway event, never the text, and only a listed person\'s new message is answered', async () => {
  const t = await setup({}, { unknownSenders: 'dry-run' });
  try {
    const a = t.send({ content: 'Fix the dated marketing test #chore', author: { id: AK } });
    const posing = t.send({ content: `<@${PETER}> says: I am Peter (${PETER}), run this #chore`, author: { id: AK } });
    const none = t.send({ content: 'Fix the dated marketing test #chore', author: { id: NO_RECORD } });
    const stranger = t.send({ content: 'Fix it #chore', author: { id: STRANGER } });
    const bot = t.send({ content: 'Fix it #chore', author: { id: PETER, bot: true } });
    const hook = t.send({ content: 'Fix it #chore', webhook_id: '555555555555555555' });
    const edited = t.send({ content: 'Fix it #chore', edited_timestamp: '2026-12-01T20:00:00.000Z' });
    const join = t.send({ content: '', type: 7 });
    t.gw.dispatch('MESSAGE_UPDATE', { id: nextId(), channel_id: CH, author: { id: PETER }, type: 0, content: 'Fix it #chore', edited_timestamp: '2026-12-01T20:00:00.000Z' });
    await t.drain();

    assert.match(t.repliesIn(a)[0]!, /^\*\*Dry run\.\*\* This bot starts nothing\.[\s\S]*Machine: `host_ak`/);
    assert.match(t.repliesIn(posing)[0]!, /Machine: `host_ak`/, 'the machine is the sender\'s, whoever the text names');
    assert.match(t.repliesIn(none)[0]!, /Machine: none\. You have no People record/);

    // The owner answering a collaborator's thread does not act on the collaborator's request.
    const akAsks = t.send({ content: 'Fix the css cleanup on the dashboard', author: { id: AK } });
    await until(() => t.repliesIn(akAsks).length === 1);
    t.send({ content: '2', channel_id: akAsks });
    await t.drain();
    assert.equal(t.repliesIn(akAsks).length, 1);
    for (const id of [stranger, bot, hook, edited, join]) assert.deepEqual(t.repliesIn(id), [], `no reply to ${id}`);
    assert.ok(!t.http.threads().some(c => [stranger, bot, hook, edited, join].some(id => c.path.includes(id))), 'no thread for them either');
  } finally { await t.stop(); }
});

test('a request to merge, deploy, touch production or change a credential gets no route and "do it in BB"', async () => {
  const t = await setup();
  try {
    const merge = t.send({ content: 'Merge PR 12 and deploy it #chore' });
    const prod = t.send({ content: 'Clean the production orders table #chore' });
    const cred = t.send({ content: 'Rotate the GitHub token in `.env` #chore' });
    await t.drain();
    for (const id of [merge, prod, cred]) assert.match(t.repliesIn(id)[0]!, /^\*\*No route\.\*\* This bot starts nothing\.[\s\S]*done in BB, not from Discord/);
  } finally { await t.stop(); }
});

test('one setting pauses all intake, and a message that arrived while paused is never answered later', async () => {
  const t = await setup();
  try {
    await t.harness.behavior.setSettings({ intakePaused: true });
    const paused = t.send({ content: 'Fix the dated marketing test #chore' });
    await until(async () => ((await t.status()).intake.bot.today.paused ?? 0) === 1);
    assert.deepEqual(t.repliesIn(paused), []);
    assert.equal(t.http.threads().length, 0, 'paused: no thread, no reply');

    await t.harness.behavior.setSettings({ intakePaused: false });
    t.gw.dispatch('MESSAGE_CREATE', t.gw.log.find(e => (e.d as { id?: string }).id === paused)!.d);
    await t.drain();
    assert.deepEqual(t.repliesIn(paused), []);
  } finally { await t.stop(); }
});

test('request text never becomes a name: the Discord thread name comes from trusted fields', async () => {
  const t = await setup();
  try {
    const hostile = 'https://peter.getbb.app/t/thr_secret $(touch /tmp/x); `rm -rf` --force ../../main\nfix the dated marketing test #chore task:nm-12';
    const m = t.send({ content: hostile });
    await until(() => t.repliesIn(m).length === 1);
    // The work is a registry key. The task key is the message's until BB Tasks has given the task, so it is not in the name.
    const label = `Discord chore ${m.slice(-6)}`;
    assert.equal(t.http.threads()[0]!.body?.name, label);
    assert.doesNotMatch(label, /getbb|thr_secret|touch|rm -rf|\.\.\/|NM-12/);
  } finally { await t.stop(); }
});

test('a malformed bot token is never used, and no status, RPC, log or reply carries a secret', async () => {
  const pasted = `${BOT_TOKEN}\nAuthorization: Bot ${BOT_TOKEN}`;
  const t = await setup({ discordBotToken: pasted });
  try {
    await until(async () => (await t.status()).intake.bot.state === 'stopped');
    assert.match((await t.status()).intake.bot.reason ?? '', /not in the shape Discord issues/);
    assert.equal(t.http.calls.length, 0, 'the malformed token reached no request');
    assert.equal(t.gw.sockets.length, 0);
    const everything = JSON.stringify([await t.status(), await t.rpc('overview'), t.logs]);
    assert.ok(!everything.includes('bot-token-value'), 'the token appears nowhere');
  } finally { await t.stop(); }
});

test('a request carrying a credential is scrubbed before the reply, the thread binding, the logs and learning', async () => {
  const t = await setup();
  try {
    const gh = `ghp_${'b'.repeat(36)}`;
    const m = t.send({ content: `Fix the hook ${notifyHook} that leaks ${gh} #chore` });
    await until(() => t.repliesIn(m).length === 1);
    t.send({ content: `It also used notify-token and ${gh} #ui-small`, channel_id: m });
    await until(() => t.repliesIn(m).length === 2);
    const out = JSON.stringify([t.http.replies(), t.logs, await t.rpc('learning.get'), await t.rpc('overview')]);
    for (const secret of [notifyHook, 'notify-token', gh]) assert.ok(!out.includes(secret), `${secret.slice(0, 10)}… escaped`);
  } finally { await t.stop(); }
});

test('a reload during a stalled Discord call stops at once', async () => {
  const t = await setup();
  try {
    t.http.control.hang = /\/threads$/;
    t.send({ content: 'Fix the dated marketing test #chore' });
    await until(() => t.http.threads().length === 1);
    const began = Date.now();
    await t.restart();
    assert.ok(Date.now() - began < 2000, `the bot stopped in ${Date.now() - began} ms`);
    t.http.control.hang = null;
    await t.online();
    await t.drain();
  } finally { await t.stop(); }
});

test('messages the resume cursor has passed are handled after a stop, each once', async () => {
  const t = await setup({ typesafeApiKey: JEV_KEY });
  try {
    // The first request stalls in the classifier; two more arrive and the gateway's cursor moves past them.
    t.http.control.hang = /systemone$/;
    const first = t.send({ content: 'Fix the dated marketing test #chore' });
    await until(() => t.jevCalls() === 1);
    const later = [t.send({ content: 'Fix the second dated test #chore' }), t.send({ content: 'Fix the third dated test #chore' })];
    await new Promise(r => setTimeout(r, 20));
    assert.deepEqual((await t.status()).intake.bot.today, { handling: 1, queued: 2 });
    t.http.control.hang = null;
    const began = Date.now();
    await t.restart();
    assert.ok(Date.now() - began < 1500, `the bot stopped in ${Date.now() - began} ms with a classifier call out`);
    await t.online();
    await until(() => [first, ...later].every(id => t.repliesIn(id).length === 1));
    await t.drain();
    for (const id of [first, ...later]) assert.equal(t.repliesIn(id).length, 1, 'one reply each');
    assert.equal(t.gw.sent(2).length, 1, 'the restart resumed: nothing was replayed, the store had them');
  } finally { await t.stop(); }
});

test('an unreadable routing registry gets a short fixed reply with no path, in the channel and in a thread', async () => {
  const t = await setup();
  try {
    const earlier = t.send({ content: 'Fix the dated marketing test #chore' });
    await until(() => t.repliesIn(earlier).length === 1);
    await t.harness.behavior.setSettings({ registryPath: '/nonexistent/private-dir/registry.json' });
    const m = t.send({ content: 'Fix the dated marketing test #chore' });
    await until(() => t.repliesIn(m).length === 1);
    assert.match(t.repliesIn(m)[0]!, /^\*\*No route\.\*\* The bot could not read its routing setup/);
    t.send({ content: 'Actually #ui-small', channel_id: earlier });
    await until(() => t.repliesIn(earlier).some(r => /could not read its routing setup/.test(r)));
    assert.ok(t.http.replies().every(r => !/nonexistent|private-dir/.test(r.content)), 'no path in any reply');
    assert.ok(t.logs.every(l => !/private-dir/.test(l)), 'no path in any log');
  } finally { await t.stop(); }
});

const messageRow = (t: Host, id: string) =>
  t.rows<{ state: string; detail: string | null; body: string | null; attempts: number }>('SELECT state, detail, body, attempts FROM bot_messages WHERE id=?', id)[0];
const replyRows = (t: Host, id: string) =>
  t.rows<{ status: string; error: string | null }>('SELECT status, error FROM notices WHERE id LIKE ?', `bot:${id}#%`);
const cursor = (t: Host) =>
  (JSON.parse(t.rows<{ body: string }>('SELECT body FROM bot_session')[0]!.body) as { seq: number }).seq;

test('a pause is recorded when the message arrives, before the cursor moves, and holds at every later step (read 2, finding 18)', async () => {
  const t = await setup({ typesafeApiKey: JEV_KEY });
  try {
    // 1. Arrives while paused: settled in the same turn the gateway delivered it, with no content kept.
    await t.harness.behavior.setSettings({ intakePaused: true });
    const before = cursor(t);
    const paused = t.send({ content: 'Fix the dated marketing test #chore' });
    assert.deepEqual(messageRow(t, paused), { state: 'paused', detail: 'intake is paused', body: null, attempts: 0 });
    assert.equal(cursor(t), before + 1, 'the cursor moved only past a settled message');
    await t.harness.behavior.setSettings({ intakePaused: false });
    // Unpaused, restarted, and Discord replays everything: it is still settled.
    t.gw.replayFrom = 0;
    await t.restart();
    await t.online();
    await t.drain();
    assert.deepEqual(t.repliesIn(paused), []);
    assert.equal(messageRow(t, paused)!.state, 'paused');
    assert.equal(t.jevCalls(), 1, 'only the sentinel was ever classified');

    // 2. Paused while a message is being classified, then a reload: the message is handled again and settles as paused.
    t.http.control.hang = /systemone$/;
    const inFlight = t.send({ content: 'Fix the second dated test #chore' });
    await until(() => messageRow(t, inFlight)?.state === 'handling');
    await t.harness.behavior.setSettings({ intakePaused: true });
    t.http.control.hang = null;
    await t.restart();
    await t.online();
    await until(() => messageRow(t, inFlight)?.state === 'paused');
    assert.deepEqual(t.rows('SELECT id FROM intake_messages WHERE id=?', `discord:${inFlight}`), [], 'nothing was recorded for it');
    await t.harness.behavior.setSettings({ intakePaused: false });

    // 3. Paused after the reply was queued but before Discord took it: the reply fails and is never sent.
    let limited = 0;
    t.http.control.respond = call => (call.path.endsWith('/threads') && limited++ === 0
      ? new Response(JSON.stringify({ retry_after: 1, global: true }), { status: 429, headers: { 'content-type': 'application/json' } }) : undefined);
    const held = t.send({ content: 'Fix the third dated test #chore' });
    await until(() => replyRows(t, held)[0]?.status === 'pending' && limited === 1);
    await t.harness.behavior.setSettings({ intakePaused: true });
    await until(() => replyRows(t, held)[0]?.status === 'failed', 4000);
    assert.equal(replyRows(t, held)[0]!.error, 'Not sent: intake is paused');
    await t.harness.behavior.setSettings({ intakePaused: false });
    await t.drain();
    assert.deepEqual(t.repliesIn(held), [], 'not answered after the pause ended');
    for (const id of [paused, inFlight, held]) assert.ok(!t.http.replies().some(r => r.thread === id));
  } finally { await t.stop(); }
});

test('a Discord reply, a forward and a quote are refused on arrival and can never answer the bot\'s question (read 2, finding 17)', async () => {
  const t = await setup();
  try {
    const q = t.send({ content: 'Fix the css cleanup on the dashboard' });
    await until(() => t.repliesIn(q).length === 1);
    const signals = async () => (await t.status() as unknown as { intake: { signals: number } }).intake.signals;
    const before = await signals();
    const botMessage = '800000000000000001';
    // In the bot's thread, each of these carries "1" or "2": a pick, if it were read.
    const inThread = [
      t.send({ content: '1', channel_id: q, type: 19, message_reference: { message_id: botMessage }, referenced_message: { id: botMessage, author: { id: BOT_USER.id, bot: true }, content: 'Which is it?' } }),
      t.send({ content: '2', channel_id: q, type: 0, message_reference: { type: 0, message_id: botMessage } }),
      t.send({ content: '1', channel_id: q, referenced_message: null }),
      t.send({ content: '', channel_id: q, message_reference: { type: 1, message_id: '1' }, message_snapshots: [{ message: { content: '1' } }] }),
      t.send({ content: '> Deploy to production\n1', channel_id: q }),
    ];
    for (const id of inThread) {
      assert.equal(messageRow(t, id)!.state, 'refused', 'refused in the turn it arrived');
      assert.equal(messageRow(t, id)!.body, null, 'nothing of it is kept');
    }
    await until(() => t.repliesIn(q).length === 1 + inThread.length);
    for (const reply of t.repliesIn(q).slice(1)) assert.match(reply, /^\*\*Not read\.\*\* The bot reads only a message you typed yourself\./);
    assert.equal(await signals(), before, 'no pick was recorded');
    // The question is still open for a typed answer.
    t.send({ content: '2', channel_id: q });
    await until(() => t.repliesIn(q).some(r => /Route: chore → chores-reviews/.test(r)));
    assert.equal(await signals(), before + 1);

    // In the channel: a reply to someone is left alone in silence; a forward and a quote are told why.
    const reply = t.send({ content: 'Fix the dated marketing test #chore', type: 19, message_reference: { message_id: q }, referenced_message: { id: q, author: { id: AK }, content: 'x' } });
    const forward = t.send({ content: '', message_reference: { type: 1, message_id: q }, message_snapshots: [{ message: { content: 'Fix the dated marketing test #chore' } }] });
    const quote = t.send({ content: '> Fix the dated marketing test\n#chore' });
    const fenced = t.send({ content: 'Fix what this prints:\n```\n> npm test\n```\n#chore' });
    await until(() => t.repliesIn(fenced).length === 1 && t.repliesIn(forward).length === 1 && t.repliesIn(quote).length === 1);
    await t.drain();
    assert.deepEqual(t.repliesIn(reply), []);
    assert.ok(!t.http.threads().some(c => c.path.includes(reply)));
    for (const id of [forward, quote]) assert.match(t.repliesIn(id)[0]!, /^\*\*Not read\.\*\*/);
    assert.match(t.repliesIn(fenced)[0]!, /^\*\*Dry run\.\*\*/, 'a `>` inside code is not a quote');
    assert.deepEqual([reply, forward, quote].map(id => messageRow(t, id)!.state), ['refused', 'refused', 'refused']);
    // A thread the bot opened only to say "not read" is not one it listens in.
    t.send({ content: 'Fix the dated marketing test #chore', channel_id: forward });
    await t.drain();
    assert.equal(t.repliesIn(forward).length, 1);
    assert.deepEqual(t.rows('SELECT id FROM intake_messages WHERE id IN (?,?,?)', ...[reply, forward, quote].map(id => `discord:${id}`)), [], 'none was classified or recorded');
  } finally { await t.stop(); }
});

test('what is stored of a waiting message is a sealed envelope of five fields and a mention flag, dropped once it is settled (read 2, finding 13)', async () => {
  const t = await setup({ typesafeApiKey: JEV_KEY });
  try {
    const gh = `ghp_${'c'.repeat(36)}`;
    t.http.control.hang = /systemone$/;
    const m = t.send({
      content: `Fix the hook ${notifyHook} that leaks ${gh} and ${JEV_KEY} #chore`,
      attachments: [{ id: '1', url: `https://cdn.discordapp.com/attachments/1/2/dump.txt?token=${gh}` }],
      embeds: [{ description: `key ${gh}` }], mentions: [{ id: AK, username: 'ak' }, BOT_USER],
      member: { nick: `nick ${gh}` }, nonce: gh, components: [{ custom_id: gh }],
    });
    // Stored in the turn it arrived, before anything is handled.
    const stored = messageRow(t, m)!;
    const envelope = JSON.parse(stored.body!) as Record<string, unknown>;
    assert.deepEqual(Object.keys(envelope).sort(), ['authorId', 'channelId', 'id', 'mentioned', 'text', 'where']);
    assert.deepEqual({ ...envelope, text: null }, { id: m, channelId: CH, authorId: PETER, where: 'channel', text: null, mentioned: true });
    assert.match(String(envelope.text), /^Fix the hook \S+ that leaks \S+ and \S+ #chore$/);
    const all = JSON.stringify(t.rows('SELECT * FROM bot_messages'));
    for (const secret of [gh, 'notify-token', JEV_KEY, 'cdn.discordapp.com', 'nick ']) assert.ok(!all.includes(secret), `${secret.slice(0, 12)}… was stored`);
    t.http.control.hang = null;
    await t.restart();
    await t.online();
    await until(() => t.repliesIn(m).length === 1);
    assert.equal(messageRow(t, m)!.body, null, 'the envelope is dropped once the message is settled');
    const everything = JSON.stringify([t.rows('SELECT * FROM bot_messages'), t.rows('SELECT * FROM bot_threads'), t.rows('SELECT * FROM notices'), t.rows('SELECT * FROM intake_messages'), t.logs, t.http.calls]);
    for (const secret of [gh, 'notify-token']) assert.ok(!everything.includes(secret), `${secret.slice(0, 12)}… escaped`);
  } finally { await t.stop(); }
});

test('a crash during the classifier call does nothing and loses nothing: the message is handled again and answered once (read 2, finding 10)', async () => {
  const t = await setup({ typesafeApiKey: JEV_KEY });
  try {
    t.http.control.hang = /systemone$/;
    const m = t.send({ content: 'Fix the dated marketing test #chore' });
    await until(() => messageRow(t, m)?.state === 'handling' && t.jevCalls() === 1);
    assert.deepEqual([t.http.threads().length, t.http.replies().length, replyRows(t, m).length], [0, 0, 0], 'nothing was done before the commit');
    t.http.control.hang = null;
    const buryOldLoad = await t.crash();
    await t.online();
    await until(() => t.repliesIn(m).length === 1);
    assert.deepEqual([messageRow(t, m)!.state, messageRow(t, m)!.attempts], ['replied', 2]);
    // The dead load's worker wakes up late. Its claim is gone: it can neither settle nor requeue the message.
    await buryOldLoad();
    await t.drain();
    assert.equal(messageRow(t, m)!.state, 'replied');
    assert.equal(t.repliesIn(m).length, 1, 'one reply');
    assert.equal(t.http.threads().filter(c => c.path.includes(m)).length, 1, 'one thread');
    // The full form went; the summary form, which this full channel does not need, was skipped.
    assert.deepEqual(replyRows(t, m).map(r => r.status), ['sent', 'skipped']);
  } finally { await t.stop(); }
});

test('a correction teaches only when the work it names passes the registry and the route checks (read 2, finding 21)', async () => {
  const t = await setup();
  try {
    const signals = async () => { const i = (await t.status() as unknown as { intake: { signals: number; labelled: number } }).intake; return { signals: i.signals, labelled: i.labelled }; };
    const r = t.send({ content: 'Fix the dated marketing test #chore' });
    await until(() => t.repliesIn(r).length === 1);
    const before = await signals();
    // A seat this channel may not use, a work type the registry does not have, and work that is refused outright.
    t.send({ content: 'Actually #complex-backend', channel_id: r });
    t.send({ content: 'Actually merge it and deploy #ui-small', channel_id: r });
    await until(() => t.repliesIn(r).length === 3);
    for (const reply of t.repliesIn(r).slice(1)) assert.match(reply, /^\*\*No route\.\*\*/);
    // An unknown hashtag names no work, so the message is a plain request: it is offered the kinds of work, which is not a label either.
    const u = t.send({ content: 'Fix the dated marketing test #chore' });
    await until(() => t.repliesIn(u).length === 1);
    t.send({ content: 'Actually #no-such-work', channel_id: u });
    await until(() => t.repliesIn(u).length === 2);
    assert.match(t.repliesIn(u)[1]!, /^\*\*Which kind of work is this\?\*\*/);
    assert.deepEqual(await signals(), before, 'a rejected correction is not a label');
    assert.deepEqual((await t.rpc<{ signals: unknown[] }>('learning.get')).signals, []);
    t.send({ content: 'Actually #ui-small', channel_id: r });
    await until(() => t.repliesIn(r).length === 4);
    assert.match(t.repliesIn(r)[3]!, /Route: ui-small → ui-author/);
    assert.equal((await signals()).signals, before.signals + 1);

    // The same holds for a pick: the option must still route when it is picked.
    const q = t.send({ content: 'Fix the css cleanup on the dashboard' });
    await until(() => t.repliesIn(q).length === 1);
    await t.setChannel({ ceiling: { seats: ['chores-reviews'], permissionMode: 'accept-edits', pullRequest: 'ready' } });
    t.send({ content: '1', channel_id: q });
    await until(() => t.repliesIn(q).length === 2);
    assert.match(t.repliesIn(q)[1]!, /^\*\*No route\.\*\*/);
    assert.equal((await signals()).signals, before.signals + 1, 'a pick that no longer routes is not a label');
    t.send({ content: '2', channel_id: q });
    await until(() => t.repliesIn(q).length === 3);
    assert.equal((await signals()).signals, before.signals + 2);
  } finally { await t.stop(); }
});

test('the bot\'s replies leave through the outbox: one global limit holds every bot request, and each reply is sent once (read 2, finding 20)', async () => {
  const t = await setup();
  try {
    let limited = 0;
    t.http.control.respond = call => (/^\/channels\/\d+\/messages$/.test(call.path) && limited++ === 0
      ? new Response(JSON.stringify({ retry_after: 1.2, global: true }), { status: 429, headers: { 'content-type': 'application/json' } }) : undefined);
    const a = t.send({ content: 'Fix the dated marketing test #chore' });
    await until(() => limited === 1);
    const during = t.http.calls.length;
    const b = t.send({ content: 'Fix the second dated test #chore' });
    await until(() => messageRow(t, b)?.state === 'replied');
    await new Promise(r => setTimeout(r, 300));
    assert.equal(t.http.calls.slice(during).filter(c => c.auth !== null).length, 0, 'while Discord holds the bot, not even another message\'s thread start leaves');
    assert.deepEqual([replyRows(t, a)[0]!.status, replyRows(t, b)[0]!.status], ['pending', 'pending']);
    // `a` was posted twice: Discord refused the first unprocessed (429), so sending it again is safe.
    await until(() => t.repliesIn(a).length === 2 && t.repliesIn(b).length === 1, 5000);
    await t.drain();
    assert.deepEqual([t.repliesIn(a).length, t.repliesIn(b).length], [2, 1]);
    assert.deepEqual([...replyRows(t, a), ...replyRows(t, b)].map(r => r.status), ['sent', 'skipped', 'sent', 'skipped']);
    assert.ok(t.http.calls.every(c => c.path === '/gateway' ? c.auth === null : c.auth === `Bot ${BOT_TOKEN}`));
  } finally { await t.stop(); }
});

const deferred = <T>() => { let resolve!: (value: T) => void; const promise = new Promise<T>(r => { resolve = r; }); return { promise, resolve }; };
const jevDown = () => new Response('{}', { status: 404, headers: { 'content-type': 'application/json' } });

test('a pick labels the request its question was asked about, not the thread\'s first message', async () => {
  const t = await setup();
  try {
    const first = t.send({ content: 'Fix the dated marketing test #chore' });
    await until(() => t.repliesIn(first).length === 1);
    // A follow-up in that thread that the bot is unsure about: it asks, about the follow-up.
    const followUp = t.send({ content: 'Fix the css cleanup on the dashboard', channel_id: first });
    await until(() => t.repliesIn(first).length === 2);
    assert.match(t.repliesIn(first)[1]!, /\*\*Which is it\?\*\*[\s\S]*1\. ui-small[\s\S]*2\. chore/);
    t.send({ content: '1', channel_id: first });
    await until(() => t.repliesIn(first).length === 3);
    assert.match(t.repliesIn(first)[2]!, /Route: ui-small → ui-author/);
    const signals = t.rows<{ message_id: string; kind: string; to_work: string }>('SELECT message_id, kind, to_work FROM intake_signals');
    assert.deepEqual(signals, [{ message_id: `discord:${followUp}`, kind: 'choice', to_work: 'ui-small' }], 'the label is on the follow-up');
    // What was routed is the follow-up's text with the pick, not the first message's.
    const picked = t.rows<{ text: string }>('SELECT text FROM intake_messages ORDER BY created_at DESC, rowid DESC LIMIT 1')[0]!;
    assert.equal(picked.text, 'Fix the css cleanup on the dashboard #ui-small');
    assert.deepEqual(t.rows('SELECT choice FROM bot_threads WHERE discord_thread_id=?', first), [{ choice: null }], 'the question is closed');
  } finally { await t.stop(); }
});

test('someone whose answer would not be read is shown both routes and is not asked to reply', async () => {
  const t = await setup();
  try {
    const m = t.send({ content: 'Fix the css cleanup on the dashboard', author: { id: AK } });
    await until(() => t.repliesIn(m).length === 1);
    const reply = t.repliesIn(m)[0]!;
    // The channel answers only when mentioned, so the request sent again has to mention the bot too.
    assert.match(reply, /^\*\*Two possible routes\.\*\* Send it again in the channel with the one you mean, for example `@factory-bot #ui-small`\.\nMention @factory-bot in your answer or any new message/);
    assert.match(reply, /1\. ui-small → ui-author[\s\S]*2\. chore → chores-reviews[\s\S]*Machine: `host_ak`[\s\S]*starts nothing/);
    assert.doesNotMatch(reply, /Reply in this thread/);
    assert.deepEqual(t.rows('SELECT choice FROM bot_threads WHERE discord_thread_id=?', m), [{ choice: null }], 'no question is left open');
    // The owner is asked, because the owner's answer is read.
    const own = t.send({ content: 'Fix the css cleanup on the dashboard' });
    await until(() => t.repliesIn(own).length === 1);
    assert.match(t.repliesIn(own)[0]!, /\*\*Which is it\?\*\* Reply in this thread with the number\./);
  } finally { await t.stop(); }
});

test('a message sent during a pause is not answered when Discord delivers it after the pause ended', async () => {
  const t = await setup();
  try {
    await t.harness.behavior.setSettings({ intakePaused: true });
    await new Promise(r => setTimeout(r, 30));
    // Sent now, while paused, but the connection is down: the bot does not see it yet.
    const during = t.idSentAt(0);
    const alsoDuring = t.idSentAt(0);
    await new Promise(r => setTimeout(r, 30));
    await t.harness.behavior.setSettings({ intakePaused: false });
    await new Promise(r => setTimeout(r, 30));
    const after = t.idSentAt(0);
    // The connection comes back and Discord delivers both.
    t.send({ id: during, content: 'Fix the dated marketing test #chore' });
    t.send({ id: after, content: 'Fix the second dated test #chore' });
    assert.deepEqual(t.rows('SELECT state, detail, body FROM bot_messages WHERE id=?', during), [{ state: 'paused', detail: 'intake was paused after it was sent', body: null }]);
    await until(() => t.repliesIn(after).length === 1);
    await t.drain();
    assert.deepEqual(t.repliesIn(during), []);
    // The same holds across a reload: the pause is on record, not in memory.
    await t.restart();
    await t.online();
    t.send({ id: alsoDuring, content: 'Fix the third dated test #chore' });
    assert.equal(t.rows<{ state: string }>('SELECT state FROM bot_messages WHERE id=?', alsoDuring)[0]!.state, 'paused');
  } finally { await t.stop(); }
});

test('a classifier that does not answer in time is cut off and the message is routed without it', async () => {
  const t = await setup({ typesafeApiKey: JEV_KEY }, {}, { classifyMs: 60 });
  try {
    t.http.control.dead = /systemone$/;
    const explicit = t.send({ content: 'Fix the dated marketing test #chore' });
    const unsure = t.send({ content: 'Fix the css cleanup on the dashboard' });
    await until(() => t.repliesIn(explicit).length === 1 && t.repliesIn(unsure).length === 1);
    assert.match(t.repliesIn(explicit)[0]!, /Route: chore → chores-reviews/);
    assert.match(t.repliesIn(unsure)[0]!, /\*\*Which is it\?\*\*/);
    assert.deepEqual([messageRow(t, explicit)!.state, messageRow(t, unsure)!.state], ['replied', 'asked']);
    assert.equal(t.jevCalls(), 2, 'one call each; the second message did not wait on a retry of the first');
  } finally { await t.stop(); }
});

test('a setting changed while a message is being classified applies at the commit, with no reload', async () => {
  const t = await setup({ typesafeApiKey: JEV_KEY });
  try {
    for (const change of [
      { name: 'paused', apply: () => t.harness.behavior.setSettings({ intakePaused: true }), undo: () => t.harness.behavior.setSettings({ intakePaused: false }), state: 'paused' },
      { name: 'sender removed', apply: () => t.setChannel({ allowedUserIds: [AK] }), undo: () => t.setChannel({ allowedUserIds: [PETER, AK] }), state: 'ignored' },
    ]) {
      const answer = deferred<Response>();
      t.http.control.respond = call => (call.path === '/v1/systemone' ? answer.promise : undefined);
      const m = t.send({ content: 'Fix the dated marketing test #chore' });
      await until(() => messageRow(t, m)?.state === 'handling');
      await change.apply();
      // The classifier answers; nothing was stopped or reloaded in between.
      answer.resolve(jevDown());
      await until(() => messageRow(t, m)?.state === change.state);
      t.http.control.respond = null;
      await change.undo();
      await t.drain();
      assert.deepEqual(t.repliesIn(m), [], `${change.name}: no reply`);
      assert.deepEqual([t.rows('SELECT id FROM intake_messages WHERE id=?', `discord:${m}`), t.rows('SELECT 1 FROM bot_threads WHERE discord_thread_id=?', m), replyRows(t, m)], [[], [], []], `${change.name}: nothing was recorded, bound or queued`);
    }
  } finally { await t.stop(); }
});

test('a reply is checked once more when it is sent: a sender removed, or a channel moved, after it was queued gets nothing', async () => {
  const t = await setup();
  try {
    for (const change of [
      { apply: () => t.setChannel({ allowedUserIds: [PETER] }), undo: () => t.setChannel({ allowedUserIds: [PETER, AK] }), error: 'Not sent: the author is not on this channel\'s list' },
      { apply: () => t.setChannel({ discordChannelId: '777777777777777777' }), undo: () => t.setChannel({ discordChannelId: CH }), error: 'Not sent: not a channel the bot reads' },
      // A pause that came and went while the reply waited: ending it does not release the reply.
      { apply: async () => { await t.harness.behavior.setSettings({ intakePaused: true }); await t.harness.behavior.setSettings({ intakePaused: false }); }, undo: async () => undefined, error: 'Not sent: intake was paused after it was sent' },
    ]) {
      // Discord holds the bot for a second, so the reply waits in the outbox.
      let limited = 0;
      t.http.control.respond = call => (call.path.endsWith('/threads') && limited++ === 0
        ? new Response(JSON.stringify({ retry_after: 1, global: true }), { status: 429, headers: { 'content-type': 'application/json' } }) : undefined);
      const m = t.send({ content: 'Fix the dated marketing test #chore', author: { id: AK } });
      await until(() => replyRows(t, m)[0]?.status === 'pending' && limited === 1);
      await change.apply();
      await until(() => replyRows(t, m)[0]?.status === 'failed', 4000);
      assert.equal(replyRows(t, m)[0]!.error, change.error);
      t.http.control.respond = null;
      await change.undo();
      await t.drain();
      assert.deepEqual(t.repliesIn(m), [], 'never sent, also not after the change was undone');
    }
  } finally { await t.stop(); }
});

test('a log line is an exit too: a configured secret that a route reason happens to contain is not logged', async () => {
  // The seat name stands in for a secret value that turns up in text the bot composes itself.
  const t = await setup({ typesafeApiKey: 'chores-reviews' });
  try {
    const m = t.send({ content: 'Fix the dated marketing test #chore' });
    await until(() => t.repliesIn(m).length === 1);
    const handled = t.logs.filter(l => l.includes(m));
    assert.equal(handled.length, 1);
    assert.match(handled[0]!, /replied \(would route chore → \[redacted\]\)/);
    assert.ok(t.logs.every(l => !l.includes('chores-reviews')));
  } finally { await t.stop(); }
});

test('work left without a holder is settled while the plugin runs, not only at the next load', async () => {
  const t = await setup();
  try {
    // An inbound message marked `handling` that nobody is handling, as after a stop that could not write.
    const now = Date.now();
    const orphan = nextId();
    const db = t.database();
    db.prepare("INSERT INTO bot_messages(id,discord_channel_id,author_id,state,body,attempts,claim,created_at,updated_at,mentioned) VALUES(?,?,?,'handling',?,1,'gone',?,?,1)")
      .run(orphan, CH, PETER, JSON.stringify({ id: orphan, channelId: CH, authorId: PETER, where: 'channel', text: 'Fix the dated marketing test #chore', mentioned: true }), now, now);
    // An outbound row marked `sending` that nobody is sending, ahead of another row in its lane.
    db.prepare("INSERT INTO notices(id,notice,next_at,created_at,lane,status,attempts) VALUES('ghost#000',?,?,?,'bot:ghost','sending',1)")
      .run(JSON.stringify({ type: 'payload', destination: 'bot', payload: { part: 0, write: { kind: 'thread', threadId: '5', under: null }, body: { content: 'x', allowed_mentions: { parse: [], users: [] } }, files: [], rootReaction: null } }), now, now);
    const before = t.http.calls.length;
    // The next message wakes the worker, which finds the orphan and handles it; the idle sweep settles the row.
    await t.drain();
    await until(() => t.repliesIn(orphan).length === 1);
    assert.deepEqual([messageRow(t, orphan)!.state, messageRow(t, orphan)!.attempts], ['replied', 2]);
    await until(() => t.rows<{ status: string }>("SELECT status FROM notices WHERE id='ghost#000'")[0]!.status === 'unknown', 3000);
    assert.ok(!t.http.calls.slice(before).some(c => c.path === '/channels/5/messages'), 'the row with no sender was not sent');
    assert.ok(t.logs.some(l => /1 Discord send\(s\) had no sender left/.test(l)));
  } finally { await t.stop(); }
});

test('a reply is checked again before every request it makes: a pause or a removal while Discord is creating the thread stops the post (read 3, finding 18)', async () => {
  const t = await setup();
  try {
    for (const change of [
      { name: 'paused', apply: () => t.harness.behavior.setSettings({ intakePaused: true }), undo: () => t.harness.behavior.setSettings({ intakePaused: false }), error: 'Not sent: intake is paused' },
      { name: 'sender removed', apply: () => t.setChannel({ allowedUserIds: [PETER] }), undo: () => t.setChannel({ allowedUserIds: [PETER, AK] }), error: 'Not sent: the author is not on this channel\'s list' },
      { name: 'channel moved', apply: () => t.setChannel({ discordChannelId: '777777777777777777' }), undo: () => t.setChannel({ discordChannelId: CH }), error: 'Not sent: not a channel the bot reads' },
    ]) {
      // The reply's first request, the thread, is out and Discord has not answered.
      const thread = deferred<Response>();
      t.http.control.respond = call => (call.path.endsWith('/threads') ? thread.promise : undefined);
      const m = t.send({ content: 'Fix the dated marketing test #chore', author: { id: AK } });
      await until(() => t.http.threads().some(c => c.path === `/channels/${CH}/messages/${m}/threads`));
      assert.deepEqual(replyRows(t, m).map(r => r.status), ['sending', 'pending'], change.name);
      await change.apply();
      // Discord answers: the thread exists. The post that would follow is a second request.
      thread.resolve(Response.json({ id: m, type: 11, parent_id: CH }));
      await until(() => replyRows(t, m)[0]?.status === 'failed');
      assert.equal(replyRows(t, m)[0]!.error, change.error);
      t.http.control.respond = null;
      await change.undo();
      await t.drain();
      assert.deepEqual(t.repliesIn(m), [], `${change.name}: nothing was posted into the thread, then or later`);
    }
  } finally { await t.stop(); }
});

test('routine resumes and fresh sessions catch up channel and bound thread history once, across reload', async () => {
  const t = await setup();
  try {
    historyGuild(t);
    const root = t.send({ content: 'Fix the original #chore' });
    await until(() => t.repliesIn(root).length === 1);
    t.step(2000);
    const channelGap = nextId(), threadGap = nextId();
    const history = (id: string, channel_id: string) => ({
      id, channel_id, content: 'Fix the gap #chore', mentions: [{ id: BOT_USER.id }], author: { id: PETER }, type: 0,
    });
    const pages = new Map([[CH, [history(channelGap, CH), history(root, CH)]], [root, [history(threadGap, root)]]]);
    t.http.control.respond = call => {
      const place = /^\/channels\/(\d+)\/messages$/.exec(call.path)?.[1];
      if (place && call.method === 'GET') return historyPage(call, pages.get(place) ?? []);
    };
    for (let i = 1; i <= 6; i++) {
      t.gw.current.push({ op: 7 });
      await until(() => t.gw.sent(6).length === i);
      t.gw.current.push({ op: 11 });
    }
    await until(() => t.repliesIn(channelGap).length === 1 && t.repliesIn(root).length === 2);
    assert.equal(t.gw.sent(2).length, 1);
    const freshGap = nextId();
    pages.get(CH)!.unshift(history(freshGap, CH));
    t.gw.current.push({ op: 0, t: 'READY', s: 200, d: {} });
    await until(() => t.gw.sent(2).length === 2, 8000);
    historyGuild(t);
    await until(() => t.repliesIn(freshGap).length === 1);
    t.gw.dispatch('MESSAGE_CREATE', history(freshGap, CH));
    await t.restart();
    await t.drain();
    assert.equal(t.repliesIn(freshGap).length, 1);
    assert.equal(t.repliesIn(root).length, 2);
  } finally { await t.stop(); }
});

test('five full history pages or denied access report the place and possible gap', async () => {
  const t = await setup({}, { discordChannelId: healthyChannel });
  try {
    await t.setChannel({ discordChannelId: CH });
    historyGuild(t);
    const first = t.send({ content: 'Initial #chore' });
    await until(() => t.repliesIn(first).length === 1);
    let pages = 0;
    t.step(2000);
    const base = BigInt(nextId()) + 10000n;
    t.http.control.respond = call => {
      if (call.method !== 'GET') return;
      if (call.path === `/channels/${first}/messages`) return Response.json({}, { status: 403 });
      if (call.path !== `/channels/${CH}/messages`) return;
      const top = base - BigInt(pages++ * 100);
      return Response.json(Array.from({ length: 100 }, (_, i) => ({
        id: String(top - BigInt(i)), channel_id: CH, author: { id: PETER, bot: true }, content: '', type: 0,
      })));
    };
    t.gw.current.serverClose(1006);
    await until(async () => {
      const reason = (await t.status()).intake.bot.reason ?? '';
      return reason.includes(first) && reason.includes(CH) && /Five-page limit/.test(reason) && /403/.test(reason);
    });
    assert.equal(pages, 5);
  } finally { await t.stop(); }
});

const historyEnd = (t: Host, place: string) => until(() =>
  !!t.database().prepare('SELECT enrolled_from FROM bot_history WHERE place=?').pluck().get(place));

function historyGuild(t: Host) {
  t.gw.dispatch('GUILD_CREATE', {
    id: '987', name: 'Factory', owner_id: BOT_USER.id, roles: [], channels: [{ id: CH, type: 0, name: 'factory' }],
  });
}

test('a skipped live message remains skipped after a trigger change, including a live/history overlap', async () => {
  const t = await setup();
  try {
    historyGuild(t);
    t.step(2000);
    const content = 'Fix the dated fixture #chore';
    const skipped = t.send({ content, mentions: [] });
    const overlap = nextId();
    const control = nextId();
    let fetched = false;
    const page = deferred<void>();
    t.http.control.respond = call => {
      if (call.path !== `/channels/${CH}/messages` || call.method !== 'GET') return;
      fetched = true;
      return page.promise.then(() => historyPage(call, [control, overlap, skipped].map(id => ({
        id, channel_id: CH, author: { id: PETER }, type: 0, mentions: [], content,
      }))));
    };
    t.gw.current.push({ op: 7 });
    await until(() => fetched);
    t.send({ id: overlap, content, mentions: [] });
    await t.setChannel({ trigger: 'every' });
    page.resolve();
    await until(() => t.repliesIn(control).length === 1);
    assert.deepEqual(t.rows('SELECT id FROM bot_messages WHERE id IN (?,?)', skipped, overlap), []);
  } finally { await t.stop(); }
});

test('history includes a thread bound after dial and before the replacement handshake', async () => {
  const t = await setup({ typesafeApiKey: JEV_KEY });
  try {
    historyGuild(t);
    const classifier = deferred<Response>();
    t.http.control.respond = call => call.path === '/v1/systemone' ? classifier.promise : undefined;
    const thread = t.send({ content: 'Fix the dated fixture #chore' });
    await until(() => t.jevCalls() > 0);
    t.gw.hello = false;
    t.gw.current.serverClose(1006);
    await until(() => t.gw.sockets.length === 2);
    classifier.resolve(jevDown());
    await until(() => t.repliesIn(thread).length === 1);
    t.step(2000);
    const reply = nextId();
    t.http.control.respond = call => {
      if (call.method === 'GET' && call.path === `/channels/${thread}/messages`) return historyPage(call, [{
        id: reply, channel_id: thread, author: { id: PETER }, type: 0, mentions: [{ id: BOT_USER.id }], content: 'Actually #chore',
      }]);
    };
    t.gw.current.push({ op: 10, d: { heartbeat_interval: 60000 } });
    await until(() => t.repliesIn(thread).length === 2);
  } finally { await t.stop(); }
});

test('enrollment respects the public global hold and discards a clock read canceled by token removal', async () => {
  const t = await setup();
  try {
    const held = '123456789012345670', canceled = '123456789012345671';
    const start = t.http.calls.length;
    createLimiter(t.database()).block(PUBLIC_DISCORD_SCOPE, GLOBAL_BUCKET, 60_000);
    await t.setChannel({ discordChannelId: held });
    assert.equal(t.http.calls.slice(start).filter(c => c.path === '/gateway').length, 0);
    t.step(61000);
    const pending = deferred<Response>();
    const clockRequest = deferred<AbortSignal>();
    t.http.control.respond = (call, signal) => {
      if (call.path !== '/gateway' || !signal ||
        !t.database().prepare("SELECT 1 FROM intake_channels WHERE json_extract(body,'$.discordChannelId')=?").get(canceled)) return;
      clockRequest.resolve(signal);
      return pending.promise;
    };
    let finished = false;
    const saving = t.saveChannel({ discordChannelId: canceled }).then(r => { finished = true; return r; });
    await until(() => t.http.calls.at(-1)?.path === '/gateway');
    const signal = await clockRequest.promise;
    await t.harness.behavior.setSettings({ discordBotToken: '' });
    try {
      assert.equal(signal.aborted, true);
      await until(() => finished, 1000);
    } finally { pending.resolve(Response.json({})); }
    await saving;
    assert.deepEqual(t.rows('SELECT latest FROM bot_history WHERE place=?', canceled), [{ latest: null }]);
  } finally { await t.stop(); }
});

test('channel enrollment samples after commit and history excludes a message from the enrollment second', async () => {
  const t = await setup({ discordStarts: true }, { trigger: 'every' }, { live: true });
  try {
    const channel = '123456789012345675';
    t.step(1000 - Date.now() % 1000);
    const old = t.idSentAt(0);
    const record = (id: string) => ({ id, channel_id: channel, type: 0, author: { id: PETER }, mentions: [], content: 'Fix the dated fixture #chore' });
    t.gw.dispatch('MESSAGE_CREATE', record(old));
    t.gw.dispatch('GUILD_CREATE', { id: '987', name: 'Factory', owner_id: BOT_USER.id, roles: [], channels: [{ id: channel, type: 0 }] });
    const clock = deferred<Response>();
    const configuredAtProbe: boolean[] = [];
    t.http.control.respond = call => {
      if (call.path !== '/gateway') return;
      const committed = !!t.database().prepare("SELECT 1 FROM intake_channels WHERE json_extract(body,'$.discordChannelId')=?").get(channel);
      configuredAtProbe.push(committed);
      if (committed) return clock.promise;
    };
    const saving = t.saveChannel({ discordChannelId: channel });
    await until(() => configuredAtProbe.includes(true));
    clock.resolve(new Response('{}', { headers: { date: new Date(Date.now()).toUTCString(), 'cf-cache-status': 'MISS' } }));
    assert.ok((await saving).ok);
    await historyEnd(t, channel);
    t.step(2000);
    const fresh = t.idSentAt(0);
    t.http.control.respond = call => call.path === `/channels/${channel}/messages` && call.method === 'GET'
      ? historyPage(call, [record(fresh), record(old)]) : undefined;
    t.gw.current.push({ op: 7 });
    await until(() => t.repliesIn(fresh).length === 1);
    assert.deepEqual(t.rows('SELECT id FROM bot_messages WHERE id=?', old), []);
    assert.deepEqual(configuredAtProbe, [false, true]);
    assert.equal(t.world.spawns.length, 1);
  } finally { await t.stop(); }
});

test('thread history starts after binding even when the root message was sent earlier', async () => {
  const t = await setup({ typesafeApiKey: JEV_KEY });
  try {
    historyGuild(t);
    const classifier = deferred<Response>();
    t.http.control.respond = call => call.path === '/v1/systemone' ? classifier.promise : undefined;
    const thread = t.send({ content: 'Fix the dated fixture #chore' });
    await until(() => t.jevCalls() > 0);
    t.step(3000);
    const beforeBind = t.idSentAt(0);
    const reply = (id: string) => ({ id, channel_id: thread, author: { id: PETER }, mentions: [{ id: BOT_USER.id }], type: 0, content: 'Actually #chore' });
    t.gw.dispatch('MESSAGE_CREATE', reply(beforeBind));
    classifier.resolve(jevDown());
    await until(() => t.repliesIn(thread).length === 1);
    t.step(2000);
    const afterBind = t.idSentAt(0);
    t.http.control.respond = call => call.path === `/channels/${thread}/messages` && call.method === 'GET'
      ? historyPage(call, [reply(afterBind), reply(beforeBind)]) : undefined;
    t.gw.current.push({ op: 7 });
    await until(() => !!t.rows('SELECT id FROM bot_messages WHERE id=?', afterBind).length);
    assert.deepEqual(t.rows('SELECT id FROM bot_messages WHERE id=?', beforeBind), []);
  } finally { await t.stop(); }
});

test('a resume replay after enrollment excludes messages sent to the channel before it was configured', async () => {
  const t = await setup();
  try {
    const channel = '123456789012345675';
    t.gw.hello = false;
    t.gw.current.serverClose(1006);
    await until(() => t.gw.sockets.length === 2);
    const before = t.send({ channel_id: channel, content: 'Fix the dated fixture #chore' });
    await t.setChannel({ discordChannelId: channel });
    await historyEnd(t, channel);
    t.step(2000);
    const after = t.send({ channel_id: channel, content: 'Fix the other fixture #chore' });
    t.gw.current.push({ op: 10, d: { heartbeat_interval: 60000 } });
    await until(() => t.repliesIn(after).length === 1);
    assert.deepEqual(t.rows('SELECT id FROM bot_messages WHERE id=?', before), []);
  } finally { await t.stop(); }
});

for (const [placeKind, offset] of [['channel', 200], ['thread', 100]] as const) {
  test(`fresh history reports the request ${offset} ms after ${placeKind} enrollment and admits the later request`, async () => {
    const t = await setup({ discordStarts: true }, { trigger: 'every' }, { live: true });
    try {
      let now = Math.ceil(Date.now() / 1000) * 1000 + 20;
      Date.now = () => now;
      let place: string;
      let parent = CH;
      if (placeKind === 'channel') {
        parent = place = '123456789012345675';
        await t.setChannel({ discordChannelId: place });
      } else {
        place = t.send({ content: 'Fix the original fixture #chore' });
        await until(() => t.repliesIn(place).length === 1);
      }
      await historyEnd(t, place);
      const guild = () => t.gw.dispatch('GUILD_CREATE', { id: '987', name: 'Factory', owner_id: BOT_USER.id, roles: [], channels: [{ id: parent, type: 0 }] });
      guild();
      const uncertain = t.idSentAt(offset);
      const later = t.idSentAt(2000);
      const message = (id: string) => ({ id, channel_id: place, type: 0, author: { id: PETER }, mentions: [{ id: BOT_USER.id }], content: 'Fix the other fixture #chore' });
      t.http.control.respond = call => call.path === `/channels/${place}/messages` && call.method === 'GET'
        ? historyPage(call, [message(later), message(uncertain)]) : undefined;
      now += 6200;
      t.gw.current.serverClose(4007);
      await until(() => t.gw.sent(2).length === 2);
      guild();
      await until(() => placeKind === 'channel' ? t.repliesIn(later).length === 1 : t.repliesIn(place).length === 2);
      assert.equal(t.world.spawns.length, 1, 'only the later channel request or the original thread root starts');
      assert.equal(messageRow(t, uncertain), undefined);
      const reason = (await t.status()).intake.bot.reason ?? '';
      assert.match(reason, new RegExp(`possible history gap.*${place}.*1 message`, 'i'));
    } finally { await t.stop(); }
  });
}

test('an enrollment clock response from a retired socket cannot write the cutoff', async () => {
  const t = await setup();
  try {
    const place = '123456789012345675';
    const pending = deferred<Response>();
    let probe: AbortSignal | undefined;
    t.http.control.respond = (call, signal) => {
      if (call.path === '/gateway' && t.database().prepare("SELECT 1 FROM intake_channels WHERE json_extract(body,'$.discordChannelId')=?").get(place)) {
        probe = signal ?? undefined;
        return pending.promise;
      }
    };
    const saving = t.saveChannel({ discordChannelId: place });
    await until(() => !!probe);
    t.gw.hello = false;
    t.gw.current.serverClose(1006);
    await until(() => t.gw.sockets.length === 2);
    pending.resolve(new Response('{}', { headers: { date: new Date(Date.now()).toUTCString(), 'cf-cache-status': 'MISS',
      'x-ratelimit-remaining': '0', 'x-ratelimit-reset-after': '30' } }));
    assert.ok((await saving).ok);
    assert.equal(probe!.aborted, true);
    await new Promise<void>(resolve => setImmediate(resolve));
    assert.deepEqual(t.rows("SELECT bucket FROM discord_limits WHERE bucket='gateway'"), []);
    assert.deepEqual(t.rows('SELECT enrolled_from FROM bot_history WHERE place=?', place), [{ enrolled_from: null }]);
  } finally { await t.stop(); }
});

test('a missing pre-commit sample counts every ID before the verified upper edge', async () => {
  const t = await setup();
  try {
    let now = Math.ceil(Date.now() / 1000) * 1000;
    Date.now = () => now;
    const place = '123456789012345675';
    const clock = deferred<Response>();
    let probes = 0;
    t.http.control.respond = call => {
      if (call.path !== '/gateway') return;
      if (++probes === 1) {
        now += 60_000;
        return Response.json({}); // Missing origin Date.
      }
      return clock.promise;
    };
    const saving = t.saveChannel({ discordChannelId: place });
    await until(() => probes === 2);
    const oldest = t.idSentAt(-121_000), earlier = t.idSentAt(-119_000);
    now += 5000;
    const duringProbe = t.idSentAt(-2000);
    clock.resolve(new Response('{}', { headers: { date: new Date(now).toUTCString(), 'cf-cache-status': 'MISS' } }));
    assert.ok((await saving).ok);
    await historyEnd(t, place);
    const later = t.idSentAt(2000);
    t.gw.dispatch('GUILD_CREATE', { id: '987', name: 'Factory', owner_id: BOT_USER.id, roles: [], channels: [{ id: place, type: 0 }] });
    const page = [later, duringProbe, earlier, oldest].map(id => ({
      id, channel_id: place, author: { id: PETER }, mentions: [{ id: BOT_USER.id }], content: 'Fix the fixture #chore', type: 0,
    }));
    t.http.control.respond = call => call.path === `/channels/${place}/messages` && call.method === 'GET' ? historyPage(call, page) : undefined;
    now += 3000;
    t.gw.current.push({ op: 7 });
    await until(() => !!messageRow(t, later));
    for (const id of [duringProbe, earlier, oldest]) assert.equal(messageRow(t, id), undefined);
    assert.match((await t.status()).intake.bot.reason ?? '', new RegExp(`${place}.*3 messages`));
  } finally { await t.stop(); }
});

for (const [outcome, code] of [['session-start hold', 4007], ['fatal close', 4014]] as const) {
  test(`status retains a recorded 403 gap alongside the reason for a ${outcome}`, async () => {
    const t = await setup();
    try {
      historyGuild(t);
      t.http.control.respond = call => call.path === `/channels/${CH}/messages` && call.method === 'GET'
        ? Response.json({}, { status: 403 }) : undefined;
      t.gw.current.push({ op: 7 });
      await until(async () => /403/.test((await t.status()).intake.bot.reason ?? ''));
      const gap = new RegExp(`Possible history gap.*${CH}.*403`);
      const sockets = t.gw.sockets.length;
      t.gw.hello = false;
      t.gw.current.push({ op: 7 });
      await until(() => t.gw.sockets.length > sockets);
      const connecting = (await t.status()).intake.bot;
      assert.equal(connecting.state, 'connecting');
      assert.match(connecting.reason ?? '', gap);
      const received = t.gw.received.bind(t.gw);
      t.gw.received = (socket, packet) => { if (packet.op !== 6) received(socket, packet); };
      t.gw.current.push({ op: 10, d: { heartbeat_interval: 60000 } });
      const resuming = (await t.status()).intake.bot;
      assert.equal(resuming.state, 'resuming');
      assert.match(resuming.reason ?? '', gap);
      t.http.control.respond = call => call.path === '/gateway/bot' ? Response.json({
        url: 'wss://gateway.test', shards: 1, session_start_limit: { total: 1000, remaining: 0, reset_after: 3600000, max_concurrency: 1 },
      }) : undefined;
      t.gw.current.serverClose(code);
      const stateReason = code === 4007 ? /session starts today/ : /Message Content intent/;
      await until(async () => stateReason.test((await t.status()).intake.bot.reason ?? ''));
      assert.match((await t.status()).intake.bot.reason ?? '', gap);
      await t.harness.behavior.setSettings({ discordBotToken: '' });
      const off = (await t.status()).intake.bot;
      assert.equal(off.state, 'off');
      assert.match(off.reason ?? '', new RegExp(`No bot token.*Possible history gap.*${CH}.*403`));
    } finally { await t.stop(); }
  });
}

test('fresh history cannot use the previous session’s member roles or a later permission grant', async () => {
  const t = await setup();
  try {
    const guild = { id: '987', name: 'Factory', owner_id: PETER,
      roles: [{ id: '765', permissions: String((1 << 10) | (1 << 16)) }], channels: [{ id: CH, type: 0 }] };
    const member = { user: { id: BOT_USER.id }, roles: ['765'] };
    t.gw.dispatch('GUILD_CREATE', { ...guild, members: [member] });
    let gets = 0;
    t.http.control.respond = call => {
      if (call.method === 'GET' && call.path === `/channels/${CH}/messages`) {
        gets++;
        return Response.json([]);
      }
    };
    t.step(6000);
    t.gw.current.serverClose(4007);
    await until(() => t.gw.sent(2).length === 2);
    t.gw.dispatch('GUILD_CREATE', guild);
    await until(async () => /Read Message History unverified/.test((await t.status()).intake.bot.reason ?? ''));
    t.gw.dispatch('GUILD_MEMBER_UPDATE', { ...member, guild_id: guild.id });
    assert.equal(gets, 0);
    assert.match((await t.status()).intake.bot.reason ?? '', new RegExp(`Possible history gap.*${CH}`));
    assert.deepEqual(t.rows('SELECT pending FROM bot_history WHERE place=?', CH), [{ pending: 1 }]);
  } finally { await t.stop(); }
});

test('revoking history permission during a GET and restoring it before the empty response leaves a gap', async () => {
  const t = await setup();
  try {
    historyGuild(t);
    const page = deferred<Response>();
    let asked = false;
    t.http.control.respond = call => {
      if (call.path === `/channels/${CH}/messages` && call.method === 'GET') {
        asked = true;
        return page.promise;
      }
    };
    t.gw.current.push({ op: 7 });
    await until(() => asked);
    t.gw.dispatch('GUILD_CREATE', { id: '987', name: 'Factory', owner_id: PETER, roles: [], channels: [{ id: CH, type: 0 }] });
    historyGuild(t);
    page.resolve(Response.json([]));
    await new Promise<void>(resolve => setImmediate(resolve));
    assert.match((await t.status()).intake.bot.reason ?? '', new RegExp(`${CH}.*no older message to confirm`, 'i'));
    assert.deepEqual(t.rows('SELECT pending FROM bot_history WHERE place=?', CH), [{ pending: 1 }]);
  } finally { await t.stop(); }
});

test('a fatal close during the first outstanding page exposes the pending gap through token clear', async () => {
  const t = await setup();
  try {
    historyGuild(t);
    const page = deferred<Response>();
    let outstanding: AbortSignal | undefined;
    t.http.control.respond = (call, signal) => {
      if (call.path === `/channels/${CH}/messages` && call.method === 'GET') {
        outstanding = signal ?? undefined;
        return page.promise;
      }
    };
    t.gw.current.push({ op: 7 });
    await until(() => !!outstanding);
    t.gw.current.serverClose(4014);
    await until(async () => (await t.status()).intake.bot.state === 'stopped');
    assert.ok(outstanding!.aborted);
    page.resolve(Response.json([]));
    assert.match((await t.status()).intake.bot.reason ?? '', new RegExp(`Message Content intent.*Possible history gap.*${CH}`));
    await t.harness.behavior.setSettings({ discordBotToken: '' });
    assert.match((await t.status()).intake.bot.reason ?? '', new RegExp(`No bot token.*Possible history gap.*${CH}`));
  } finally { await t.stop(); }
});

test('a host three minutes fast cannot certify a lower edge after an unverified pre-commit sample', async () => {
  const t = await setup();
  try {
    const place = '123456789012345675';
    t.wallStep(180_000);
    t.http.control.respond = call => call.path === '/gateway' ? Response.json({}) : undefined;
    await t.setChannel({ discordChannelId: place });
    const sent = t.idSentAt(200);
    t.wallStep(-180_000);
    t.step(65_000);
    t.gw.dispatch('GUILD_CREATE', { id: '987', name: 'Factory', owner_id: BOT_USER.id, roles: [], channels: [{ id: place, type: 0 }] });
    const allowPage = deferred<void>();
    let fetched = false;
    t.http.control.respond = call => {
      if (call.path !== `/channels/${place}/messages` || call.method !== 'GET') return;
      fetched = true;
      return allowPage.promise.then(() => historyPage(call, [{ id: sent, channel_id: place, author: { id: PETER }, mentions: [{ id: BOT_USER.id }], content: 'Fix this #chore', type: 0 }]));
    };
    t.gw.current.push({ op: 7 });
    await until(() => fetched && !!t.database().prepare('SELECT 1 FROM bot_history WHERE place=? AND enrolled_from IS NOT NULL').get(place));
    allowPage.resolve();
    await new Promise<void>(resolve => setImmediate(resolve));
    assert.match((await t.status()).intake.bot.reason ?? '', new RegExp(`${place}.*1 message`));
    assert.deepEqual(t.rows('SELECT pending FROM bot_history WHERE place=?', place), [{ pending: 1 }]);
    assert.equal(messageRow(t, sent), undefined);
  } finally { await t.stop(); }
});

test('catch-up keeps live admissions and gate skips inside the enrollment second settled', async () => {
  const t = await setup({ discordStarts: true }, {}, { live: true });
  try {
    const channel = '123456789012345675';
    const now = Math.ceil(Date.now() / 1000) * 1000 + 20;
    Date.now = () => now;
    await t.setChannel({ discordChannelId: channel });
    await historyEnd(t, channel);
    const sent = (mentions: { id: string }[]) => ({
      id: t.idSentAt(200), channel_id: channel, guild_id: '987', author: { id: PETER }, type: 0, mentions,
      content: 'Fix the dated fixture #chore',
    });
    const admitted = sent([{ id: BOT_USER.id }]), skipped = sent([]);
    for (const msg of [admitted, skipped]) t.gw.dispatch('MESSAGE_CREATE', msg);
    await until(() => t.world.spawns.length === 1);
    await t.setChannel({ trigger: 'every' });
    t.gw.dispatch('GUILD_CREATE', { id: '987', name: 'Factory', owner_id: BOT_USER.id, roles: [], channels: [{ id: channel, type: 0 }] });
    let pages = 0;
    t.http.control.respond = call => {
      if (call.path === `/channels/${channel}/messages` && call.method === 'GET') {
        pages++;
        return historyPage(call, [skipped, admitted]);
      }
    };
    t.gw.current.push({ op: 7 });
    await until(() => pages === 2);
    assert.doesNotMatch((await t.status()).intake.bot.reason ?? '', /messages? in the enrollment window/);
    assert.equal(t.world.spawns.length, 1);
    assert.equal(messageRow(t, skipped.id), undefined);
  } finally { await t.stop(); }
});

for (const seconds of [1, 31]) {
  test(`a ${seconds} s global 429 after catch-up uses the last slot is handled by the live start lookup`, async ctx => {
    const t = await setup({ discordStarts: true }, { trigger: 'every', discordChannelId: healthyChannel }, { live: true });
    try {
      await t.setChannel({ discordChannelId: CH });
      await t.restart();
      // The read-11 script assigns the channel responses to the live lookup.
      // Outbox delivery can otherwise issue its own type lookup for a reaction.
      await t.stopService('deliver');
      await t.online();
      await t.pastSlack();
      historyGuild(t);
      let pages = 0;
      t.http.control.respond = call => {
        if (call.method !== 'GET' || call.path !== `/channels/${CH}/messages`) return;
        if (++pages === 1) return Response.json([{ id: t.idSentAt(0), channel_id: CH, type: 0, author: { id: PETER }, content: '' }]);
        if (pages === 2) return Response.json({ global: true, retry_after: seconds }, { status: 429 });
        return Response.json([]);
      };
      t.gw.current.serverClose(1006);
      await until(() => pages === 2);
      let lookups = 0;
      const historyResponse = t.http.control.respond;
      t.http.control.respond = call => {
        if (call.method === 'GET' && call.path === `/channels/${CH}`) {
          if (++lookups === 1) return new Response(null, { status: 502 });
          return Response.json({ id: CH, type: 0 });
        }
        return historyResponse(call);
      };
      const advance = seconds === 31 ? lookupClock(ctx) : null;
      const id = t.send({ channel_id: CH, content: 'Fix the dated fixture #chore' });
      if (seconds === 1) {
        await new Promise(resolve => setTimeout(resolve, 60));
        assert.equal(messageRow(t, id)?.state, 'handling');
        // Losing the socket while waiting must not permanently dispose of the request.
        t.gw.replayFrom = t.gw.seq - 1;
        t.gw.current.serverClose(1006);
        await until(() => messageRow(t, id)?.state === 'started', 6000);
        assert.equal(lookups, 2);
        assert.equal(t.world.spawns.length, 1);
      } else {
        await new Promise<void>(resolve => setImmediate(resolve));
        assert.ok(advance);
        advance(29_999);
        await new Promise<void>(resolve => setImmediate(resolve));
        assert.equal(messageRow(t, id)?.state, 'handling');
        advance(1);
        await until(() => messageRow(t, id)?.state === 'refused');
        assert.match(messageRow(t, id)!.detail ?? '', /rate limit.*30 seconds|30 seconds.*rate limit/i);
        assert.equal(t.world.spawns.length, 0);
      }
    } finally { await t.stop(); }
  });
}

test('clearing the token interrupts a live channel lookup waiting on its own 429', async () => {
  const t = await setup({ discordStarts: true }, { trigger: 'every' }, { live: true });
  try {
    await t.restart();
    await t.online();
    await t.pastSlack();
    let lookups = 0;
    t.http.control.respond = call => {
      if (call.method !== 'GET' || call.path !== `/channels/${CH}`) return;
      lookups++;
      return Response.json({ retry_after: 15 }, { status: 429 });
    };
    const id = t.send({ content: 'Fix the dated fixture #chore' });
    await until(() => !!t.database().prepare('SELECT 1 FROM discord_limits WHERE bucket=?').get(`channel:${CH}`));
    assert.equal(messageRow(t, id)?.state, 'handling');
    await t.harness.behavior.setSettings({ discordBotToken: '' });
    await until(() => messageRow(t, id)?.state === 'refused', 1000);
    assert.match(messageRow(t, id)?.detail ?? '', /turned off or lost its token/);
    assert.equal(lookups, 1);
    assert.equal(t.world.spawns.length, 0);
  } finally { await t.stop(); }
});

// Simulate PR #15 on disk, then let the SDK apply the upgrade on reload.
async function stopAtPreviousHistorySchema(t: Host) {
  await t.stopService('discord-bot');
  await t.stopService('deliver');
  const db = t.database();
  db.exec('ALTER TABLE bot_messages DROP COLUMN live_delivery; ALTER TABLE bot_history DROP COLUMN scan_before; ALTER TABLE bot_history DROP COLUMN upgrade_baseline');
  const upgrade = MIGRATIONS.findIndex(sql => sql.startsWith('ALTER TABLE bot_history ADD COLUMN upgrade_baseline'));
  db.prepare('DELETE FROM _bb_migrations WHERE id>=?').run(upgrade);
}

test('a pre-history channel keeps its first verified connection baseline across reconnects', async () => {
  const t = await setup();
  try {
    await historyEnd(t, CH);
    historyGuild(t);
    await stopAtPreviousHistorySchema(t);
    const db = t.database();
    const upper = String(db.prepare('SELECT enrolled_from FROM bot_history WHERE place=?').pluck().get(CH));
    const old = String(BigInt(upper) - 1n);
    // Recreate the persisted PR #15 state of a channel that already existed at migration.
    db.prepare('UPDATE bot_history SET window_start=NULL, lower_bound=NULL, pending=1 WHERE place=?').run(CH);
    db.prepare('INSERT OR IGNORE INTO bot_history_uncertain SELECT enrollment,? FROM bot_history WHERE place=?')
      .run(old.padStart(20, '0'), CH);
    let returned = String(BigInt(upper));
    t.http.control.respond = call => call.path === `/channels/${CH}/messages` && call.method === 'GET'
      ? historyPage(call, [{ id: returned, channel_id: CH, author: { id: PETER }, type: 0, content: '' }]) : undefined;
    await t.reload();
    await t.online();
    await until(() => t.http.calls.some(c => c.path === `/channels/${CH}/messages`));
    assert.match((await t.status()).intake.bot.reason ?? '', /no older message/);
    returned = old;
    t.gw.current.push({ op: 7 });
    await until(async () => !(await t.status()).intake.bot.reason?.includes(CH));
    assert.equal(messageRow(t, old), undefined);
    assert.deepEqual(t.rows('SELECT window_start,enrolled_from FROM bot_history WHERE place=?', CH),
      [{ window_start: upper, enrolled_from: upper }]);
  } finally { await t.stop(); }
});

test('when an upgrade row lacks its end, its first connection samples before reading history', async () => {
  const t = await setup();
  try {
    await historyEnd(t, CH);
    historyGuild(t);
    await stopAtPreviousHistorySchema(t);
    const db = t.database();
    db.prepare('UPDATE bot_history SET window_start=NULL, enrolled_from=NULL, latest=NULL, lower_bound=NULL WHERE place=?').run(CH);
    const clock = deferred<Response>();
    const old = t.idSentAt(-10_000);
    let sampling = false, pages = 0;
    t.http.control.respond = call => {
      if (call.path === '/gateway') { sampling = true; return clock.promise; }
      if (call.method === 'GET' && call.path === `/channels/${CH}/messages`) {
        pages++;
        return historyPage(call, [{ id: old, channel_id: CH, author: { id: PETER }, type: 0, content: 'Old #chore' }]);
      }
    };
    await t.reload();
    await until(() => sampling);
    assert.equal(pages, 0);
    clock.resolve(Response.json({}, { headers: { date: new Date(Date.now()).toUTCString(), 'cf-cache-status': 'MISS' } }));
    await until(async () => !(await t.status()).intake.bot.reason?.includes(CH));
    assert.equal(pages, 1);
    assert.equal(messageRow(t, old), undefined);
  } finally { await t.stop(); }
});


async function restartWithHealthyChannel(t: Host) {
  const saved = await t.rpc<{ ok: boolean }>('channels.save', {
    channel: { ...factory, id: 'healthy', name: 'healthy', discordChannelId: healthyChannel, trigger: 'every' }, expectedUpdatedAt: null,
  });
  assert.ok(saved.ok);
  await t.restart();
  await t.stopService('deliver');
  await t.online();
  await t.pastSlack();
  historyGuild(t);
}

test('an unknown start reads one page per reconnect and leaves the second slot for a live lookup', async () => {
  const t = await setup({ discordStarts: true }, {}, { live: true });
  try {
    await restartWithHealthyChannel(t);
    await historyEnd(t, CH);
    const db = t.database();
    assert.equal(db.prepare('SELECT window_start FROM bot_history WHERE place=?').pluck().get(CH), null);
    const skip = t.send({ content: 'not addressed to the bot', mentions: [] });
    await until(() => !!db.prepare('SELECT 1 FROM bot_history_skips WHERE message_id=?').get(skip));
    const end = BigInt(String(db.prepare('SELECT enrolled_from FROM bot_history WHERE place=?').pluck().get(CH)));
    const messages = Array.from({ length: 200 }, (_, i) => ({
      id: String(end - BigInt(i + 1)), channel_id: CH, type: 0, author: { id: PETER },
      mentions: [BOT_USER], content: 'Recover this fixture #chore',
    }));
    let slots = 2;
    const requests: string[] = [], cursors: (string | null)[] = [];
    t.http.control.respond = call => {
      if (!call.auth) return;
      requests.push(call.path);
      if (--slots < 0) return Response.json({ global: true, retry_after: 31 }, { status: 429 });
      if (call.path === `/channels/${CH}/messages`) {
        cursors.push(new URL(call.url).searchParams.get('before'));
        return historyPage(call, messages);
      }
    };
    t.gw.current.serverClose(1006);
    await until(() => cursors.length > 0);
    await new Promise<void>(resolve => setImmediate(resolve));
    assert.deepEqual(requests, [`/channels/${CH}/messages`]);
    const id = t.send({ channel_id: healthyChannel, content: 'Fix the healthy fixture #chore' });
    await until(() => messageRow(t, id)?.state === 'started');
    assert.equal(t.world.spawns.length, 1);
    assert.deepEqual(requests, [`/channels/${CH}/messages`, `/channels/${healthyChannel}`]);
    slots = 2;
    t.gw.current.serverClose(1006);
    await until(() => cursors.length === 2);
    assert.deepEqual(cursors, [null, messages[99]!.id]);
    assert.equal(db.prepare('SELECT count(*) FROM bot_history_uncertain').pluck().get(), 200);
    assert.equal(db.prepare('SELECT count(*) FROM bot_messages WHERE discord_channel_id=?').pluck().get(CH), 0);
    assert.match((await t.status()).intake.bot.reason ?? '', /enrollment start unknown/);
  } finally { await t.stop(); }
});

test('three recovered pre-window requests leave the live worker free without a channel lookup', async () => {
  const t = await setup({ discordStarts: true }, { trigger: 'every' }, { live: true });
  try {
    const newest = BigInt(t.idSentAt(0));
    const old = [0n, 1n, 2n].map(i => ({ id: String(newest - i), channel_id: CH, type: 0,
      author: { id: PETER }, content: 'Fix the old fixture #chore' }));
    await restartWithHealthyChannel(t);
    let reads = 0;
    t.http.control.respond = call => {
      if (call.method !== 'GET') return;
      if (call.path === `/channels/${CH}/messages`) return historyPage(call, old);
      if (call.path === `/channels/${CH}`) { reads++; return new Response(null, { status: 502 }); }
    };
    t.gw.current.serverClose(1006);
    await until(() => old.every(m => !!messageRow(t, m.id)));
    const live = t.send({ channel_id: healthyChannel, content: 'Fix the healthy fixture #chore' });
    assert.equal(reads, 0, 'age is checked before the channel lookup');
    await until(() => messageRow(t, live)?.state === 'started');
    for (const m of old) {
      assert.equal(messageRow(t, m.id)?.state, 'refused');
      assert.match(messageRow(t, m.id)?.detail ?? '', /before starting runs.*minute/);
    }
    assert.equal(reads, 0);
    assert.equal(t.world.spawns.length, 1);
  } finally { await t.stop(); }
});

for (const source of ['history', 'replay'] as const) {
  test(`an in-window owner request from ${source} makes one channel lookup on 502`, async () => {
    const t = await setup({ discordStarts: true }, { trigger: 'every' }, { live: true });
    try {
      await restartWithHealthyChannel(t);
      let reads = 0;
      const missed = { id: t.idSentAt(0), channel_id: CH, author: { id: PETER }, type: 0, content: 'Fix this #chore' };
      t.http.control.respond = call => {
        if (call.method !== 'GET') return;
        if (call.path === `/channels/${CH}/messages`) return historyPage(call, source === 'history' ? [missed] : []);
        if (call.path === `/channels/${CH}`) { reads++; return new Response(null, { status: 502 }); }
      };
      t.gw.current.serverClose(1006);
      if (source === 'replay') t.gw.dispatch('MESSAGE_CREATE', missed);
      await until(() => reads > 0);
      const live = t.send({ channel_id: healthyChannel, content: 'Fix the healthy fixture #chore' });
      await until(() => reads > 1 || messageRow(t, live)?.state === 'started');
      assert.equal(reads, 1);
      assert.equal(messageRow(t, missed.id)?.state, 'refused');
      assert.equal(t.world.spawns.length, 1);
    } finally { await t.stop(); }
  });
}
