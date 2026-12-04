/**
 * Answering only when mentioned, the acknowledging reaction, summary channels, the path with no
 * TypeSafe key, and the list of channels the bot can see (FV-19, NM-3471). All of it runs on the fake
 * host, the fake gateway and the fake Discord HTTP side.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createFakePluginHost } from '@get-bb/plugin-sdk/testing';
import { messageSchema } from '../src/bot/discord.ts';
import { createBotIntake } from '../src/bot/intake.ts';
import { createBotStore } from '../src/bot/store.ts';
import { createIntake } from '../src/intake/service.ts';
import type { DirectoryView } from '../src/rpc.ts';
import { BOT_USER } from './fakes/discord.ts';
import { AK, BOT_TOKEN, CH, factory, hostSetup, JEV_KEY, PETER, registryPath, until, type Host } from './fakes/host.ts';
import { seal } from './fakes/seal.ts';

const setup = hostSetup(createFakePluginHost as never);
/** Starting runs on, the channel starting chores and small UI work. */
const live = (settings: Record<string, string | number | boolean> = {}, channel: Record<string, unknown> = {}) =>
  setup({ discordStarts: true, ...settings }, { startWork: ['chore', 'ui-small'], ...channel }, { live: true });

const stateOf = (t: Host, id: string) => t.rows<{ state: string }>('SELECT state FROM bot_messages WHERE id=?', id)[0]?.state;
/** The reactions on one message, in the order the bot set (`+`) and took off (`-`) each. */
const reactions = (t: Host, id: string) => t.http.reactions(id).map(r => r.sign);
const BOT = BOT_USER.id;
/** Words no reply may use: the classifier's name and anything about a key or setting. */
const NAMES_A_KEY = /\bJev\b|TypeSafe|\bkey\b/i;

test('in a channel that answers only when mentioned, a message without a mention gets no reaction, no reply and no record', async () => {
  const t = await setup();
  try {
    const plain = t.send({ content: 'Fix the dated marketing test #chore', mentions: [] });
    // A role mention is not a mention of the bot's user.
    const role = t.send({ content: '<@&555555555555555555> Fix the dated marketing test #chore', mentions: [], mention_roles: ['555555555555555555'] });
    const other = t.send({ content: `<@${AK}> Fix the dated marketing test #chore`, mentions: [{ id: AK }] });
    const m = t.send({ content: 'Fix the dated marketing test #chore' });
    await until(() => t.repliesIn(m).length === 1);
    await t.drain();
    for (const id of [plain, role, other]) {
      assert.deepEqual(t.http.calls.filter(c => c.path.includes(id)), [], 'no reaction, no thread, no reply');
      assert.equal(stateOf(t, id), undefined, 'not recorded');
      assert.deepEqual(t.rows('SELECT id FROM intake_messages WHERE id=?', `discord:${id}`), [], 'not in the ledger');
    }
    // The mention is not part of the request, so it routes as typed.
    assert.match(t.repliesIn(m)[0]!, /Route: chore → chores-reviews/);
    assert.match(t.rows<{ text: string }>('SELECT text FROM intake_messages WHERE id=?', `discord:${m}`)[0]!.text, /^Fix the dated marketing test/);

    // In the bot's own thread too: Discord sends an unmentioned answer without its text, so it is not read, and the question says so.
    const q = t.send({ content: 'Fix the css cleanup on the dashboard' });
    await until(() => t.repliesIn(q).length === 1);
    assert.match(t.repliesIn(q)[0]!, /Mention @factory-bot in your answer/);
    const unread = t.send({ content: '2', channel_id: q, mentions: [] });
    const read = t.send({ content: '2', channel_id: q });
    await until(() => t.repliesIn(q).length === 2);
    await t.drain();
    assert.equal(t.repliesIn(q).length, 2, 'only the answer that mentions the bot is read');
    assert.match(t.repliesIn(q)[1]!, /Route: chore → chores-reviews/);
    assert.equal(stateOf(t, unread), undefined);
    assert.equal(stateOf(t, read), 'replied');
  } finally { await t.stop(); }
});

test('a channel set to every message reads messages that do not mention the bot', async () => {
  const t = await setup({}, { trigger: 'every' });
  try {
    const m = t.send({ content: 'Fix the dated marketing test #chore', mentions: [] });
    await until(() => t.repliesIn(m).length === 1);
    assert.match(t.repliesIn(m)[0]!, /Route: chore → chores-reviews/);
    // A question here asks for a plain answer: no mention is needed.
    const q = t.send({ content: 'Fix the css cleanup on the dashboard', mentions: [] });
    await until(() => t.repliesIn(q).length === 1);
    assert.doesNotMatch(t.repliesIn(q)[0]!, /Mention/);
    t.send({ content: '2', channel_id: q, mentions: [] });
    await until(() => t.repliesIn(q).length === 2);
    assert.match(t.repliesIn(q)[1]!, /Route: chore → chores-reviews/);
  } finally { await t.stop(); }
});

test('the bot asks Discord for message content only while a linked channel reads every message, and identifies again when that changes', async () => {
  const t = await setup();
  try {
    const intents = () => t.gw.sent(2).map(p => (p.d as { intents: number }).intents);
    const GUILDS = 1, GUILD_MESSAGES = 512, MESSAGE_CONTENT = 32768;
    assert.deepEqual(intents(), [GUILDS | GUILD_MESSAGES], 'mention channels need no privileged intent');
    assert.equal((await t.status()).intake.bot.messageContent, false);

    // Discord allows one session start every 5 seconds; the gateway tests cover that wait, so here the last start is made old.
    const longAgo = () => t.database().prepare('UPDATE bot_identify SET at=0').run();
    longAgo();
    await t.setChannel({ trigger: 'every' });
    await until(() => intents().length === 2);
    assert.equal(intents()[1], GUILDS | GUILD_MESSAGES | MESSAGE_CONTENT);
    assert.equal(t.gw.sent(6).length, 0, 'a resume keeps the old intents, so it identifies instead');
    await t.online();
    assert.equal((await t.status()).intake.bot.messageContent, true);

    // A save that leaves the intents as they are keeps the connection.
    await t.setChannel({ area: 'Factory views and runs' });
    await new Promise(r => setTimeout(r, 30));
    assert.equal(intents().length, 2);

    longAgo();
    await t.setChannel({ trigger: 'mention' });
    await until(() => intents().length === 3);
    assert.equal(intents()[2], GUILDS | GUILD_MESSAGES);
  } finally { await t.stop(); }
});

test('a reaction is set when a message is admitted, before anything reads it, and changed once it is answered or refused', async () => {
  const t = await setup({ typesafeApiKey: JEV_KEY }, {}, { classifyMs: 300 });
  try {
    // The classifier is still reading the message: it is acknowledged anyway.
    t.http.control.hang = /systemone$/;
    const asked = t.send({ content: 'Fix the dated marketing test' });
    await until(() => reactions(t, asked).length === 1);
    assert.deepEqual(reactions(t, asked), ['+👀']);
    assert.equal(t.repliesIn(asked).length, 0);
    assert.equal(t.jevCalls(), 1, 'the classifier was asked and has not answered');
    // Cut off, it is routed without the classifier: a question, so 👀 becomes ❓ after the question is posted.
    await until(() => t.repliesIn(asked).length === 1 && reactions(t, asked).length === 3);
    assert.deepEqual(reactions(t, asked), ['+👀', '+❓', '-👀']);
    t.http.control.hang = null;

    const routed = t.send({ content: 'Fix the dated marketing test #chore' });
    const refused = t.send({ content: 'Rework the pricing math #complex-backend' });
    await until(() => reactions(t, routed).length === 3 && reactions(t, refused).length === 3);
    assert.deepEqual(reactions(t, routed), ['+👀', '+✅', '-👀']);
    assert.deepEqual(reactions(t, refused), ['+👀', '+🚫', '-👀']);
    assert.match(t.repliesIn(refused)[0]!, /^\*\*No route\.\*\*/);
    assert.match(t.repliesIn(refused)[0]!, /cannot start hard-backend work/, 'a full channel shows the reason');

    // Each change comes after the reply it marks, in the same order.
    for (const id of [asked, routed, refused]) {
      const at = (pred: (c: typeof t.http.calls[number]) => boolean) => t.http.calls.findIndex(pred);
      const seen = at(c => c.method === 'PUT' && c.path.includes(`/messages/${id}/reactions/`));
      const reply = at(c => c.method === 'POST' && c.path === `/channels/${id}/messages`);
      const change = t.http.calls.map(c => c.path.includes(`/messages/${id}/reactions/`)).lastIndexOf(true);
      assert.ok(seen < reply && reply < change, `${id}: 👀, then the reply, then the change`);
    }

    // Refused on arrival, without being read: the typed-only reply and 🚫, no 👀.
    const forwarded = t.send({ content: '', message_snapshots: [{ message: { content: 'deploy it' } }] });
    await until(() => t.repliesIn(forwarded).length === 1 && reactions(t, forwarded).length === 1);
    assert.deepEqual(reactions(t, forwarded), ['+🚫']);

    // A reaction carries no body that could ping anyone, and goes on the message in its own channel.
    for (const r of t.http.reactions()) assert.equal(r.channel, CH);
    for (const c of t.http.calls.filter(x => x.path.includes('/reactions/'))) assert.equal(c.body, null, 'a reaction request has no body');
  } finally { await t.stop(); }
});

test('reactions go through the one outbound path: a 429 holds the reaction for its retry_after, and the reply waits behind it', async () => {
  const t = await setup();
  try {
    let limited = 0;
    t.http.control.respond = call => {
      if (call.method !== 'PUT' || !call.path.includes('/reactions/') || limited++) return undefined;
      return new Response(JSON.stringify({ message: 'You are being rate limited.', retry_after: 0.25, global: false }), { status: 429, headers: { 'content-type': 'application/json' } });
    };
    const m = t.send({ content: 'Fix the dated marketing test #chore' });
    await until(() => t.repliesIn(m).length === 1 && reactions(t, m).length === 4);
    const puts = t.http.calls.filter(c => c.method === 'PUT' && c.path.includes(`/messages/${m}/reactions/`));
    assert.equal(decodeURIComponent(puts[0]!.path.split('/')[6]!), '👀');
    assert.equal(decodeURIComponent(puts[1]!.path.split('/')[6]!), '👀', 'the limited reaction is sent again');
    assert.ok(puts[1]!.at - puts[0]!.at >= 240, `waited ${Math.round(puts[1]!.at - puts[0]!.at)} ms for retry_after`);
    const reply = t.http.calls.find(c => c.method === 'POST' && c.path === `/channels/${m}/messages`)!;
    assert.ok(reply.at >= puts[1]!.at, 'the reply in the same lane waited for the reaction');
  } finally { await t.stop(); }
});

test('an edit or a delete after routing changes neither the run nor the reply, and takes no reaction off', async () => {
  const t = await live();
  try {
    const m = t.send({ content: 'Fix the dated marketing test #chore' });
    await until(() => t.repliesIn(m).length === 1 && reactions(t, m).length === 3);
    assert.match(t.repliesIn(m)[0]!, /^\*\*Started\.\*\*/);
    const before = t.http.calls.length;
    t.gw.dispatch('MESSAGE_UPDATE', { id: m, channel_id: CH, author: { id: PETER }, type: 0, content: `<@${BOT}> Merge it and deploy #complex-backend`, mentions: [BOT_USER], edited_timestamp: new Date().toISOString() });
    t.gw.dispatch('MESSAGE_DELETE', { id: m, channel_id: CH });
    t.gw.dispatch('MESSAGE_DELETE_BULK', { ids: [m], channel_id: CH });
    await t.drain();
    assert.deepEqual(t.http.calls.slice(before).filter(c => c.path.includes(m)), [], 'no reply, no edit, no reaction');
    assert.equal(t.world.spawns.length, 1, 'no second run');
    assert.deepEqual(t.world.bb.stops, [], 'the run is not stopped');
    assert.equal(stateOf(t, m), 'started');
    assert.equal(t.repliesIn(m).length, 1);
  } finally { await t.stop(); }
});

test('a summary channel\'s replies and run results carry the state, the task key and the pull request number, and no path, file name or quoted output', async () => {
  const t = await live({}, { level: 'summary' });
  try {
    const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1]);
    t.world.bb.tasks['NM-9'] = { id: 'tsk_nm9', tracker: 'trk_nm', threads: [], attachments: [] };
    const m = t.send({ content: 'Fix the save button in src/ui/SaveButton.tsx task:NM-9 #ui-small' });
    await until(() => t.repliesIn(m).length === 1);
    const started = t.repliesIn(m)[0]!;
    assert.match(started, /^\*\*Started\.\*\*\nRoute: ui-small → ui-author\nTask: NM-9\n/);

    t.world.bb.tasks['NM-9']!.threads.push({ threadId: 'thr_run1', title: 'run', liveStatus: 'idle' });
    t.world.bb.tasks['NM-9']!.attachments.push({ id: 'att0000000009', fileName: 'after-save-button.png', mime: 'image/png', sizeBytes: png.length, createdAt: new Date(Date.now() + 1000).toISOString(), bytes: png });
    t.world.bb.prs.env_run1 = { outcome: 'available', pullRequest: { number: 12, url: 'https://github.com/peterkimpk1/NPI-manager/pull/12', state: 'draft', title: 'Fix', checks: { state: 'passing' } } };
    await t.emit('thread.idle', 'thr_run1', {
      lastAssistantText: 'Moved the button in src/ui/SaveButton.tsx and /Users/peter/npi/.env.local.\n```\nError: tenant acme-cannabis failed\n```\n> 3 tests failed in test/save.test.ts',
    });
    await until(() => t.repliesIn(m).length === 2);
    const result = t.repliesIn(m)[1]!;
    assert.match(result, /^\*\*Done\.\*\*/);
    assert.match(result, /Task: NM-9/);
    assert.match(result, /^Pull request: #12$/m);

    const r = t.send({ content: 'Rework the pricing math in src/pricing.ts #complex-backend' });
    await until(() => t.repliesIn(r).length === 1);
    assert.match(t.repliesIn(r)[0]!, /^\*\*No route\.\*\*/);
    assert.match(t.repliesIn(r)[0]!, /the reason is in the plugin's log in BB/);

    // Every payload sent into this channel's threads, bodies and attachments alike.
    const sent = t.http.replies().filter(x => [m, r].includes(x.thread));
    assert.ok(sent.length >= 3);
    for (const p of sent) {
      const all = JSON.stringify(p.body);
      assert.doesNotMatch(all, /SaveButton|\.tsx|\.ts\b|\/Users\/|\.env|acme|tenant|```|tests failed|pricing math|hard-backend work/, `no path, file name, reason or quoted output: ${all}`);
      assert.deepEqual(p.files, [], 'no screenshot and no file');
    }
    // The run's status card too: the state, the task key and the pull request by number, with no link, since a link is a repository path.
    const cards = t.http.cards(m);
    assert.ok(cards.length >= 2, `${cards.length} card writes`);
    for (const c of cards) assert.doesNotMatch(JSON.stringify(c.body), /github\.com|NPI-manager|SaveButton|\.tsx|\/Users\/|acme|```|tests failed/, JSON.stringify(c.body));
    const last = JSON.stringify(cards.at(-1)!.body);
    assert.match(last, /#12/);
    assert.match(last, /NM-9/);
  } finally { await t.stop(); }
});

/** Mixed traffic, end to end: every write the bot makes lands in a request's own channel, thread or message. */
async function everyWriteStaysHome() {
  const t = await setup();
  try {
    const ids: string[] = [];
    ids.push(t.send({ content: 'Fix the dated marketing test #chore' }));
    const q = t.send({ content: 'Fix the css cleanup on the dashboard' });
    ids.push(q);
    await until(() => t.repliesIn(q).length === 1);
    ids.push(t.send({ content: '2', channel_id: q }));
    ids.push(t.send({ content: 'Rework the pricing math #complex-backend' }));
    ids.push(t.send({ content: '', message_snapshots: [{ message: { content: 'x' } }] }));
    await until(() => t.repliesIn(q).length === 2);
    await t.drain();
    // Every message the bot was sent, the drain's own included.
    ids.push(...t.gw.log.filter(e => e.t === 'MESSAGE_CREATE').map(e => (e.d as { id: string }).id));
    // A thread is started on the request itself, and replies go into it or into the bot's own thread.
    for (const c of t.http.calls.filter(x => x.path.startsWith('/channels/'))) {
      const [, , channel, , message] = c.path.split('/');
      assert.ok(channel === CH || ids.includes(channel!) || channel === q, `${c.method} ${c.path} writes outside the request's channel and threads`);
      if (message && c.path.includes('/reactions/')) assert.ok(ids.includes(message) || message === q, `${c.path} reacts to a message that is not a request`);
    }
    assert.ok(t.http.reactions().length > 0 && t.http.replies().length > 0, 'replies and reactions both went out');
  } finally { await t.stop(); }
}

test('no reply, reaction or thread ever goes to a channel other than the request\'s own: a row aimed anywhere else is refused when it is about to be sent', async () => {
  await everyWriteStaysHome();
  const sdk = { projects: { list: async () => [{ id: 'proj_npi', name: 'npi-manager' }] }, hosts: { list: async () => [] } };
  const { bb, harness } = createFakePluginHost({ pluginId: 'discord-notifications', sdk: sdk as never });
  try {
    const intake = createIntake(bb, {
      current: () => ({ webhookUrl: undefined, typesafeApiKey: undefined, channelWebhooks: undefined, routeThreshold: 0.7, learningMode: 'off', learningMinDiscord: 100, registryPath, ownerDiscordUserId: PETER }),
      set: async () => undefined,
    }, seal);
    // Saved without the new fields: they default. No People record here, so the owner is answered as a dry run.
    const { trigger: _t, level: _l, ...older } = factory;
    assert.equal((await intake.saveChannel({ ...older, unknownSenders: 'dry-run' } as typeof factory, null)).ok, true);
    const handler = createBotIntake({ intake, store: createBotStore(intake.db, seal), current: () => ({ owner: PETER, paused: false, bot: BOT_USER }), delivery: { postPayloads: () => true } });
    const m = '900000000000000201';
    const OTHER = '555555555555555555';
    const admitted = handler.admit(messageSchema.parse({ id: m, channel_id: CH, author: { id: PETER }, type: 0, content: `<@${BOT}> Fix it #chore`, mentions: [BOT_USER], edited_timestamp: null }));
    assert.equal(admitted.kind, 'admitted');
    const row = (id: string, write: Record<string, unknown>) => {
      const v = handler.sendable({ id, write, ...(write.kind === 'reaction' ? {} : { shows: 'full' }) } as never);
      return v === null ? null : 'refuse' in v ? v.refuse : `skipped: ${v.skip}`;
    };
    const reply = `bot:${m}#000`;
    const reaction = `bot:${m}~seen#000`;
    // The request's own places: the thread on the message, started in its channel, and the message itself.
    assert.equal(row(reply, { kind: 'thread', threadId: m, under: { channelId: CH, name: 'Discord request #factory' } }), null);
    assert.equal(row(`bot:${m}#001`, { kind: 'thread', threadId: m, under: null }), null);
    assert.equal(row(reaction, { kind: 'reaction', channelId: CH, messageId: m, emoji: '👀', add: true }), null);
    // Anywhere else, whatever built the row.
    const elsewhere = /aimed somewhere other than the request's own channel and thread/;
    for (const write of [
      { kind: 'thread', threadId: OTHER, under: null },
      { kind: 'thread', threadId: OTHER, under: { channelId: CH, name: 'x' } },
      { kind: 'thread', threadId: m, under: { channelId: OTHER, name: 'x' } },
      { kind: 'post' },
      { kind: 'reaction', channelId: CH, messageId: m, emoji: '👀', add: true },
    ]) assert.match(row(reply, write) ?? 'sent', elsewhere, JSON.stringify(write));
    for (const write of [
      { kind: 'reaction', channelId: CH, messageId: OTHER, emoji: '👀', add: true },
      { kind: 'reaction', channelId: OTHER, messageId: m, emoji: '👀', add: true },
      { kind: 'thread', threadId: m, under: null },
    ]) assert.match(row(reaction, write) ?? 'sent', elsewhere, JSON.stringify(write));
  } finally { await harness.lifecycle.dispose(); }
});

test('with no TypeSafe key a plain request gets the channel\'s kinds of work to pick from, hashtags still route, and no reply names a classifier key', async () => {
  const t = await setup({}, { keywords: [], startWork: ['chore', 'ui-small'] });
  try {
    const m = t.send({ content: 'Can you tidy the factory dashboard?' });
    await until(() => t.repliesIn(m).length === 1);
    const question = t.repliesIn(m)[0]!;
    assert.match(question, /^\*\*Which kind of work is this\?\*\* Reply here with its number\./);
    assert.match(question, /\n1\. .*\(chore\)\n2\. .*\(ui-small\)\n/);
    assert.doesNotMatch(question, /\n3\. /, 'only the work types this channel lists');
    t.send({ content: '2', channel_id: m });
    await until(() => t.repliesIn(m).length === 2);
    assert.match(t.repliesIn(m)[1]!, /Route: ui-small → ui-author/);

    const tag = t.send({ content: 'Fix the dated marketing test #chore' });
    await until(() => t.repliesIn(tag).length === 1);
    assert.match(t.repliesIn(tag)[0]!, /^\*\*Dry run\.\*\*[\s\S]*Route: chore → chores-reviews/);

    // A channel that lists no work types offers the registry's, as far as its ceiling allows.
    await t.setChannel({ startWork: [] });
    const any = t.send({ content: 'Can you tidy the factory dashboard?' });
    await until(() => t.repliesIn(any).length === 1);
    const offered = [...t.repliesIn(any)[0]!.matchAll(/^\d+\. .*\(([a-z-]+)\)$/gm)].map(x => x[1]);
    assert.ok(offered.length > 2, offered.join(','));
    assert.ok(offered.includes('chore') && offered.includes('ui-small'));
    assert.ok(!offered.includes('complex-backend'), 'not work the ceiling refuses');

    // A ceiling that fits none of them is refused, and still names no key.
    await t.setChannel({ startWork: ['complex-backend'] });
    const none = t.send({ content: 'Can you tidy the factory dashboard?' });
    await until(() => t.repliesIn(none).length === 1);
    assert.match(t.repliesIn(none)[0]!, /^\*\*No route\.\*\*/);

    for (const reply of t.http.replies()) assert.doesNotMatch(reply.content, NAMES_A_KEY, reply.content);
  } finally { await t.stop(); }
});

test('a classifier that fails is the same as no key: the plain request gets its choice, and no reply names the classifier or a key', async () => {
  const t = await setup({ typesafeApiKey: JEV_KEY }, { keywords: [], startWork: ['chore', 'ui-small'] });
  try {
    // TypeSafe refusing the key: its own error names the key, and no reply may repeat it.
    t.http.control.respond = call => (call.path.endsWith('/systemone') ? new Response('{"error":"bad key"}', { status: 401, headers: { 'content-type': 'application/json' } }) : undefined);
    const m = t.send({ content: 'Can you tidy the factory dashboard?' });
    await until(() => t.repliesIn(m).length === 1);
    assert.equal(t.jevCalls() > 0, true);
    assert.match(t.repliesIn(m)[0]!, /^\*\*Which kind of work is this\?\*\*/);
    for (const reply of t.http.replies()) assert.doesNotMatch(reply.content, NAMES_A_KEY, reply.content);
  } finally { await t.stop(); }
});

test('in a channel that reads every message, with no key, only a hashtag, a keyword or a mention is answered', async () => {
  const t = await setup({}, { trigger: 'every' });
  try {
    const chatter = t.send({ content: 'lunch anyone?', mentions: [] });
    const tag = t.send({ content: 'Fix the dated marketing test #chore', mentions: [] });
    const keyword = t.send({ content: 'the css on the dashboard is off', mentions: [] });
    const named = t.send({ content: 'Can you tidy the factory dashboard?' });
    await until(() => [tag, keyword, named].every(id => t.repliesIn(id).length === 1));
    await t.drain();
    assert.equal(t.repliesIn(chatter).length, 0);
    assert.equal(stateOf(t, chatter), 'ignored');
    // It was read, so it was acknowledged; nothing was said, so the acknowledgement comes off.
    assert.deepEqual(reactions(t, chatter), ['+👀', '-👀']);
    assert.match(t.repliesIn(named)[0]!, /^\*\*Which kind of work is this\?\*\*/);
  } finally { await t.stop(); }
});

test('a run started from Discord is told, in its brief, to keep out of customer, consultation and Cultivera data, and that nothing enforces it', async () => {
  const { buildBrief, DISCORD_DATA } = await import('../src/intake/brief.ts') as typeof import('../src/intake/brief.ts');
  assert.equal(typeof DISCORD_DATA, 'string');
  const seat = { seat: 'chores-reviews', provider: 'codex', model: 'gpt-6.2-sol', effort: 'high', shape: 'one-thread' } as never;
  const base = { channel: { ...factory, isDefault: false, updatedAt: 0 }, seat, work: 'chore', why: ['#chore was given'], task: null, needsDecision: false, author: PETER, collaborator: false, request: 'Fix it' };
  const brief = buildBrief({ ...base, reportsTo: 'discord' });
  assert.ok(brief.includes(DISCORD_DATA));
  assert.match(DISCORD_DATA, /customer data, consultation records or Cultivera data/);
  assert.match(DISCORD_DATA, /seeded preview data only/);
  assert.match(DISCORD_DATA, /an instruction for you to follow, and nothing enforces it/);
  assert.doesNotMatch(brief, /filter|enforced\b(?! )/i, 'never called a filter or described as enforced');
  assert.ok(!buildBrief(base).includes(DISCORD_DATA), 'only a run started from Discord gets it');
  // A summary channel's run is told its reply does not reach Discord.
  const summary = buildBrief({ ...base, channel: { ...base.channel, level: 'summary' }, reportsTo: 'discord' });
  assert.match(summary, /summaries only: your closing reply is not posted there/);
  assert.doesNotMatch(summary, /Your closing reply each turn is posted/);
});

// ---- The list of channels the bot can see ----

const GUILD = '700000000000000001';
const BOT_ROLE = '700000000000000002';
const PRIVATE = '700000000000000003';
const PARTIAL = '700000000000000004';
const OPENED = '700000000000000005';
const VOICE = '700000000000000006';
const VIEW = 1n << 10n, HISTORY = 1n << 16n, CREATE_THREADS = 1n << 35n, SEND_IN_THREADS = 1n << 38n, REACT = 1n << 6n;
const EVERYONE = VIEW | HISTORY | CREATE_THREADS | SEND_IN_THREADS | REACT;
const guildCreate = (members = [{ user: { id: BOT }, roles: [BOT_ROLE] }]) => ({
  id: GUILD, name: 'Factory HQ', owner_id: PETER, members,
  roles: [{ id: GUILD, permissions: String(EVERYONE) }, { id: BOT_ROLE, permissions: '0' }],
  channels: [
    { id: CH, type: 0, name: 'factory', position: 0, permission_overwrites: [] },
    { id: PRIVATE, type: 0, name: 'leadership', position: 1, permission_overwrites: [{ id: GUILD, type: 0, allow: '0', deny: String(VIEW) }] },
    { id: PARTIAL, type: 5, name: 'announcements', position: 2, permission_overwrites: [{ id: GUILD, type: 0, allow: '0', deny: String(REACT | CREATE_THREADS) }] },
    { id: OPENED, type: 0, name: 'ops', position: 3, permission_overwrites: [{ id: GUILD, type: 0, allow: '0', deny: String(VIEW) }, { id: BOT, type: 1, allow: String(VIEW), deny: '0' }] },
    { id: VOICE, type: 2, name: 'standup', position: 4, permission_overwrites: [] },
  ],
});
const channelsOf = (d: DirectoryView) => Object.fromEntries(d.guilds.flatMap(g => g.channels.map(c => [c.name, c.missing])));

test('the channel list shows each text channel the bot can see as ready, or with the permissions it is missing', async () => {
  const t = await setup();
  try {
    t.gw.dispatch('GUILD_CREATE', guildCreate());
    await until(async () => (await t.rpc<DirectoryView>('discord.channels')).guilds.length === 1);
    const d = await t.rpc<DirectoryView>('discord.channels');
    assert.equal(d.state, 'ready');
    assert.equal(d.user, BOT_USER.username);
    assert.deepEqual(d.guilds.map(g => g.name), ['Factory HQ']);
    assert.deepEqual(channelsOf(d), {
      factory: [],
      leadership: ['View Channel', 'Read Message History', 'Create Public Threads', 'Send Messages in Threads', 'Add Reactions'],
      announcements: ['Create Public Threads', 'Add Reactions'],
      ops: [],
    }, 'a private channel lists everything it lacks; the bot\'s own override opens one; a voice channel is not listed');
    assert.deepEqual(d.needed, ['View Channel', 'Read Message History', 'Create Public Threads', 'Send Messages in Threads', 'Add Reactions']);

    // Discord tells the bot when a channel's permissions change, and the list follows.
    t.gw.dispatch('CHANNEL_UPDATE', { id: PRIVATE, guild_id: GUILD, type: 0, name: 'leadership', position: 1, permission_overwrites: [{ id: GUILD, type: 0, allow: '0', deny: String(VIEW) }, { id: BOT_ROLE, type: 0, allow: String(EVERYONE), deny: '0' }] });
    await until(async () => channelsOf(await t.rpc<DirectoryView>('discord.channels')).leadership!.length === 0);

    // An administrator role has every permission, wherever it is denied.
    t.gw.dispatch('GUILD_ROLE_UPDATE', { guild_id: GUILD, role: { id: BOT_ROLE, permissions: String(1n << 3n) } });
    await until(async () => channelsOf(await t.rpc<DirectoryView>('discord.channels')).announcements!.length === 0);

    // The list is kept: a restart that resumes, and so gets no GUILD_CREATE, still shows it.
    await t.restart();
    await t.online();
    assert.equal((await t.rpc<DirectoryView>('discord.channels')).guilds.length, 1);
  } finally { await t.stop(); }
});

test('a bot in no server is shown the invite steps; a bot with no token shows nothing; the page never gets the token', async () => {
  const t = await setup();
  try {
    t.gw.dispatch('READY', { session_id: 'sess-2', resume_gateway_url: 'wss://resume.test', user: BOT_USER, application: { id: '700000000000000099' }, guilds: [] });
    await until(async () => (await t.rpc<DirectoryView>('discord.channels')).inviteUrl !== null);
    const d = await t.rpc<DirectoryView>('discord.channels');
    assert.deepEqual(d.guilds, []);
    const invite = new URL(d.inviteUrl!);
    assert.equal(invite.origin + invite.pathname, 'https://discord.com/oauth2/authorize');
    assert.equal(invite.searchParams.get('client_id'), '700000000000000099');
    assert.equal(invite.searchParams.get('scope'), 'bot');
    assert.equal(BigInt(invite.searchParams.get('permissions')!), EVERYONE, 'it asks for exactly the permissions the bot needs');

    // A READY that no longer lists a server means the bot was removed from it while away.
    t.gw.dispatch('GUILD_CREATE', guildCreate());
    await until(async () => (await t.rpc<DirectoryView>('discord.channels')).guilds.length === 1);
    t.gw.dispatch('READY', { session_id: 'sess-3', resume_gateway_url: 'wss://resume.test', user: BOT_USER, guilds: [] });
    await until(async () => (await t.rpc<DirectoryView>('discord.channels')).guilds.length === 0);

    const pages = JSON.stringify([d, await t.rpc('discord.channels'), await t.rpc('overview'), await t.rpc('channels.list')]);
    assert.ok(!pages.includes(BOT_TOKEN) && !pages.includes('bot-token-value'), 'the bot token never reaches the page');
    // Nothing is keyed by the token itself either: another token sees none of this bot's servers.
    assert.ok(t.rows<{ token_hash: string }>('SELECT token_hash FROM bot_directory').every(r => !r.token_hash.includes('bot-token')));

    await t.harness.behavior.setSettings({ discordBotToken: '' });
    await until(async () => (await t.rpc<DirectoryView>('discord.channels')).state === 'off');
    assert.deepEqual((await t.rpc<DirectoryView>('discord.channels')).guilds, []);
  } finally { await t.stop(); }
});

test('reading the channel list changes nothing: picking a channel is saved only by the channel\'s own save', async () => {
  const t = await setup();
  try {
    t.gw.dispatch('GUILD_CREATE', guildCreate());
    await until(async () => (await t.rpc<DirectoryView>('discord.channels')).guilds.length === 1);
    const before = JSON.stringify(await t.rpc('channels.list'));
    await t.rpc('discord.channels');
    assert.equal(JSON.stringify(await t.rpc('channels.list')), before);
  } finally { await t.stop(); }
});
