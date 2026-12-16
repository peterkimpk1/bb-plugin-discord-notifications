/**
 * The one gate in (`src/bot/gate.ts`) and the inbound state machine (`src/bot/store.ts`), without a
 * gateway: what is admitted, what is settled on arrival, and what a claim allows.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createFakePluginHost } from '@get-bb/plugin-sdk/testing';
import { messageSchema, type DiscordMessage } from '../src/bot/discord.ts';
import { allowed, gate, sentAt, type GateView } from '../src/bot/gate.ts';
import { createBotStore, MAX_HANDLING_ATTEMPTS, type BoundThread } from '../src/bot/store.ts';
import { openDatabase } from '../src/db.ts';
import type { Channel } from '../src/intake/channels.ts';
import type { Person } from '../src/intake/people.ts';
import { createBotIntake } from '../src/bot/intake.ts';
import { createIntake } from '../src/intake/service.ts';
import { seal, sealer } from './fakes/seal.ts';

const OWNER = '111111111111111111';
const AK = '222222222222222222';
const STRANGER = '333333333333333333';
const NO_RECORD = '444444444444444444';
const CH = '123456789012345678';
const THREAD = '900000000000000050';
const BOT = '999999999999999999';

const channel: Channel = {
  id: 'factory', name: 'factory', area: '', projectId: 'proj', otherProjectIds: [], discordChannelId: CH, keywords: [],
  allowedUserIds: [OWNER, AK, NO_RECORD], ceiling: { seats: [], permissionMode: 'accept-edits', pullRequest: 'draft' },
  perUserDailyCap: 5, channelDailyCap: 10, unknownSenders: 'silent', runsAtOnce: 1, trigger: 'mention', level: 'full', isDefault: false, updatedAt: 0,
};
const bound: BoundThread = { discordThreadId: THREAD, originMessageId: THREAD, channel: 'factory', parentChannelId: CH, authorId: OWNER, request: 'x', choice: { options: ['a', 'b'], request: 'x', messageId: THREAD } };
const person = (id: string) => ({ discordUserId: id, name: 'p' }) as unknown as Person;

function view(over: Partial<{ paused: boolean; channel: Channel | null; thread: BoundThread | null; owner: string | null; pauses: [number, number][] }> = {}): GateView {
  const c = over.channel === undefined ? channel : over.channel;
  const t = over.thread === undefined ? bound : over.thread;
  return {
    self: BOT, paused: over.paused ?? false, pausedSince: ms => (over.pauses ?? []).some(([, to]) => to > ms), owner: over.owner === undefined ? OWNER : over.owner,
    channelByDiscordId: id => (c && c.discordChannelId === id ? c : null),
    channel: id => (c && c.id === id ? c : null),
    thread: id => (t && t.discordThreadId === id ? t : null),
    person: id => ([OWNER, AK].includes(id) ? person(id) : null),
  };
}
const message = (over: Record<string, unknown> = {}): DiscordMessage =>
  messageSchema.parse({ id: '900000000000000001', channel_id: CH, author: { id: OWNER }, type: 0, content: `<@${BOT}> Fix it #chore`, mentions: [{ id: BOT }], edited_timestamp: null, ...over });
const kind = (over: Record<string, unknown> = {}, v: GateView = view()) => {
  const a = gate(message(over), v);
  return a.kind === 'settle' ? `${a.state}${a.notice ? '+notice' : ''}` : a.kind;
};

test('the gate admits only a plain message a listed person typed, and keeps five fields of it', () => {
  const a = gate(message({ attachments: [{ url: 'https://x' }], embeds: [{}], mentions: [{ id: AK }, { id: BOT }], member: { nick: 'n' } }), view());
  // An attachment with no file name or size is still named, as unreadable, and never fetched.
  assert.deepEqual(a, {
    kind: 'admit', envelope: { id: '900000000000000001', channelId: CH, authorId: OWNER, where: 'channel', text: 'Fix it #chore', mentioned: true },
    files: [{ position: 0, name: '', state: 'skipped', reason: 'failed' }], links: new Map(),
  });
  assert.deepEqual(gate(message({ channel_id: THREAD, content: `<@${BOT}> 2` }), view()), { kind: 'admit', envelope: { id: '900000000000000001', channelId: THREAD, authorId: OWNER, where: 'thread', text: '2', mentioned: true }, files: [], links: new Map() });

  // Not the bot's to record at all.
  assert.equal(kind({ channel_id: '555555555555555555' }), 'skip');
  assert.equal(kind({ webhook_id: '555555555555555555' }), 'skip');
  assert.equal(kind({ author: { id: OWNER, bot: true } }), 'skip');
  assert.equal(kind({ author: { id: OWNER, system: true } }), 'skip');
  for (const type of [6, 7, 18, 20, 21, 23]) assert.equal(kind({ type }), 'skip', `type ${type}`);

  // Settled for good, silently.
  assert.equal(kind({ author: { id: STRANGER } }), 'ignored');
  assert.equal(kind({ author: { id: NO_RECORD } }), 'ignored');
  assert.equal(kind({ author: { id: NO_RECORD } }, view({ channel: { ...channel, unknownSenders: 'dry-run' } })), 'admit');
  assert.equal(kind({ edited_timestamp: '2026-12-01T00:00:00Z' }), 'ignored');
  assert.equal(kind({ content: '  \n ' }), 'ignored');
  assert.equal(kind({ channel_id: THREAD, author: { id: AK } }), 'ignored', 'only the owner is read in a thread');
  assert.equal(kind({ channel_id: THREAD }, view({ thread: { ...bound, authorId: AK } })), 'ignored', 'and only in the owner\'s own thread');
  assert.equal(kind({ channel_id: THREAD }, view({ thread: { ...bound, parentChannelId: '777777777777777777' } })), 'ignored', 'a moved channel ends its threads');
  assert.equal(kind({ channel_id: THREAD }, view({ owner: null })), 'ignored');
});

test('a channel that answers only when mentioned skips every other message before recording anything, and drops the mention from the text', () => {
  const plain = { mentions: [], content: 'Fix it #chore' };
  assert.equal(kind(plain), 'skip');
  assert.equal(kind({ ...plain, mentions: [{ id: AK }], content: `<@${AK}> Fix it #chore` }), 'skip', 'a mention of someone else');
  assert.equal(kind({ ...plain, mention_roles: ['555555555555555555'], content: '<@&555555555555555555> Fix it #chore' }), 'skip', 'a role mention is not the bot\'s user');
  // In a thread the bot opened, whoever it reads there needs no mention (NM-3885). Nobody else is recorded.
  assert.equal(kind({ ...plain, channel_id: THREAD }), 'admit', 'the owner in the owner\'s own thread');
  assert.equal(kind({ ...plain, channel_id: THREAD, author: { id: AK } }), 'skip', 'someone the thread is not read for');
  assert.equal(kind({ ...plain, channel_id: THREAD }, view({ thread: { ...bound, authorId: AK } })), 'skip', 'the owner in a thread that is not read for them');
  assert.equal(kind({ ...plain, channel_id: THREAD }, view({ owner: null })), 'skip');
  assert.equal(allowed({ id: THREAD, channelId: THREAD, authorId: OWNER, mentioned: false }, view()), null, 'and every later check agrees');
  assert.equal(allowed({ id: CH, channelId: CH, authorId: OWNER, mentioned: false }, view())?.state, 'ignored', 'the channel itself still needs the mention');
  assert.equal(kind({}, { ...view(), self: null }), 'skip', 'before the bot knows its own user id');
  // Skipped, not settled: nothing is recorded, so no refusal notice, no ignored row and no pause row either.
  assert.equal(kind({ ...plain, author: { id: STRANGER } }), 'skip');
  assert.equal(kind({ ...plain, message_snapshots: [{}] }), 'skip');
  assert.equal(kind(plain, view({ paused: true })), 'skip');

  const text = (over: Record<string, unknown>) => { const a = gate(message(over), view()); return a.kind === 'admit' ? a.envelope.text : a.kind; };
  assert.equal(text({ content: `<@!${BOT}>   Fix it #chore` }), 'Fix it #chore', 'the nickname form too');
  // Only the mention that addresses the bot is taken out: one at the very start. Any other is what the sender wrote.
  assert.equal(text({ content: `Fix it <@${BOT}> #chore` }), `Fix it <@${BOT}> #chore`);
  assert.equal(text({ content: `<@${BOT}> Replace the literal \`<@${BOT}>\` in the fixture #chore` }), `Replace the literal \`<@${BOT}>\` in the fixture #chore`);
  assert.equal(text({ content: `<@${BOT}> <@${BOT}> twice` }), `<@${BOT}> twice`, 'one mention addresses the bot');
  assert.equal(kind({ content: `<@${BOT}>` }), 'ignored', 'a bare mention has no text');

  // A channel that reads every message admits an unmentioned one, and says whether it was mentioned.
  const every = view({ channel: { ...channel, trigger: 'every' } });
  assert.deepEqual(gate(message(plain), every), { kind: 'admit', envelope: { id: '900000000000000001', channelId: CH, authorId: OWNER, where: 'channel', text: 'Fix it #chore' }, files: [], links: new Map() });
  assert.deepEqual(gate(message({}), every), { kind: 'admit', envelope: { id: '900000000000000001', channelId: CH, authorId: OWNER, where: 'channel', text: 'Fix it #chore', mentioned: true }, files: [], links: new Map() });
});

test('pause wins over everything the bot would otherwise record, and is never a reply', () => {
  const paused = view({ paused: true });
  for (const over of [{}, { author: { id: STRANGER } }, { channel_id: THREAD }, { edited_timestamp: 'x' }, { type: 19, message_reference: { message_id: '1' } }, { content: '> q\n1' }]) {
    assert.deepEqual(gate(message(over), paused), { kind: 'settle', state: 'paused', why: 'intake is paused', mentioned: true, notice: null });
  }
  assert.equal(kind({ channel_id: '555555555555555555' }, paused), 'skip', 'another channel is still none of the bot\'s business');
  assert.deepEqual(allowed({ id: '1', channelId: CH, authorId: OWNER, mentioned: true }, paused), { state: 'paused', why: 'intake is paused' });
  assert.equal(allowed({ id: '1', channelId: CH, authorId: OWNER, mentioned: true }, view()), null);

  // A pause is not undone by ending it: a message is judged by when Discord says it was sent, which is
  // in its id and nowhere in its text.
  const at = Date.UTC(2026, 11, 1, 12, 0, 0);
  const id = (ms: number) => String(BigInt(ms - 1_420_070_400_000) << 22n);
  assert.equal(sentAt(id(at)), at);
  assert.equal(sentAt('175928847299117063'), 1_462_015_105_796, 'the example in Discord\'s reference');
  const was = view({ pauses: [[at - 60_000, at + 60_000]] });
  const settled = { kind: 'settle', state: 'paused', why: 'intake was paused after it was sent', mentioned: true, notice: null };
  assert.deepEqual(gate(message({ id: id(at) }), was), settled, 'sent during the pause, delivered after it');
  assert.deepEqual(gate(message({ id: id(at - 120_000) }), was), settled, 'sent before it, still waiting when it came and went');
  assert.equal(kind({ id: id(at + 60_000) }, was), 'admit', 'sent once the pause had ended');
  assert.deepEqual(allowed({ id: id(at), channelId: CH, authorId: OWNER, mentioned: true }, was), { state: 'paused', why: 'intake was paused after it was sent' });
});

test('a reply, a forward and a quote are refused whoever they point at; a refusal never precedes the allow-list', () => {
  const reference = { message_reference: { message_id: '1' } };
  // A Discord reply with no mention typed in it: silent in the channel, told why in the bot's thread.
  // Discord's reply ping puts the bot in `mentions` when the reply is to the bot's own message; that is no mention (NM-3934).
  const pinged = { content: 'Fix it #chore', mentions: [{ id: BOT }] };
  for (const over of [{ type: 19, ...reference }, { type: 19 }, reference, { referenced_message: null }, { referenced_message: { author: { id: '999999999999999999' } } }]) {
    assert.equal(kind({ ...over, ...pinged }), 'refused', JSON.stringify(over));
    assert.equal(kind({ ...over, ...pinged, channel_id: THREAD }), 'refused+notice', JSON.stringify(over));
    // One that mentions the bot is read (NM-3934).
    assert.equal(kind(over), 'admit', JSON.stringify(over));
  }
  // A forward and a quote: told why in both places.
  for (const over of [{ message_reference: { type: 1, message_id: '1' } }, { message_snapshots: [{}] }, { content: '> someone said\nrun it' }, { content: 'a\n   >>> block' }, { content: '>> two' }]) {
    assert.equal(kind(over), 'refused+notice', JSON.stringify(over));
    assert.equal(kind({ ...over, channel_id: THREAD }), 'refused+notice', JSON.stringify(over));
  }
  // Not quotes.
  for (const content of ['```\n> npm test\n```\nfix it', 'run `> out.txt` please', 'a>b and 2 > 1', '>no space is not a quote', '<@1> hi']) {
    assert.equal(kind({ content }), 'admit', content);
  }
  // A notice names where it goes: the thread under a channel message, or the bot's thread itself.
  const inChannel = gate(message({ message_snapshots: [{}] }), view());
  assert.deepEqual(inChannel.kind === 'settle' && inChannel.notice, { threadId: '900000000000000001', under: { channelId: CH } });
  const inThread = gate(message({ channel_id: THREAD, message_snapshots: [{}] }), view());
  assert.deepEqual(inThread.kind === 'settle' && inThread.notice, { threadId: THREAD, under: null });
  // Someone not allowed gets no notice for anything.
  for (const over of [{ message_snapshots: [{}] }, { content: '> q' }, { type: 19, ...reference }]) {
    assert.equal(kind({ ...over, author: { id: STRANGER } }), 'ignored');
    assert.equal(kind({ ...over, author: { id: AK }, channel_id: THREAD }), 'ignored');
  }
});

test('the inbound state machine: one record per id, one holder at a time, and a cut-off message is handled again a few times at most', async () => {
  const { bb, harness } = createFakePluginHost({ pluginId: 'discord-notifications' });
  try {
    const db = openDatabase(bb);
    const secret = 'configured-secret-value-0123456789';
    const store = createBotStore(db, sealer([], [secret]));
    const envelope = { id: '1', channelId: CH, authorId: OWNER, where: 'channel' as const, text: `Fix it with ${secret} and ghp_${'d'.repeat(36)}` };
    assert.equal(store.admit(envelope), true);
    assert.equal(store.admit(envelope), false, 'a duplicate adds nothing');
    assert.equal(store.dispose({ id: '1', channelId: CH, authorId: OWNER, mentioned: true }, 'paused', 'x'), false, 'and cannot change what is recorded');
    assert.equal(store.dispose({ id: '2', channelId: CH, authorId: OWNER, mentioned: true }, 'paused', `paused ${secret}`), true);
    assert.equal(store.admit({ ...envelope, id: '2' }), false, 'a settled message is never admitted later');
    const raw = JSON.stringify(db.prepare('SELECT * FROM bot_messages').all());
    assert.ok(!raw.includes(secret) && !raw.includes('ghp_'), 'stored sealed');
    assert.deepEqual(store.queued().map(e => e.id), ['1']);

    const first = store.begin('1');
    assert.ok(first && first !== 'gave-up');
    assert.equal(store.begin('1'), null, 'held by one pass at a time');
    assert.deepEqual(store.queued(), []);
    // A stop gives it back uncounted; a crash (found at the next load) counts.
    store.release('1', first.claim);
    assert.equal(store.stateOf('1'), 'queued');
    let last = first.claim;
    for (let crash = 1; crash <= MAX_HANDLING_ATTEMPTS; crash++) {
      const taken = store.begin('1');
      assert.ok(taken && taken !== 'gave-up', `attempt ${crash}`);
      assert.equal(store.recover(), 1);
      // The pass that held it before the crash can no longer settle or requeue it.
      assert.equal(store.settle('1', taken.claim, 'replied', 'late'), false);
      store.release('1', taken.claim);
      assert.equal(store.stateOf('1'), 'queued');
      last = taken.claim;
    }
    assert.equal(store.begin('1'), 'gave-up');
    assert.equal(store.stateOf('1'), 'failed');
    assert.equal(store.settle('1', last, 'replied', 'late'), false);
    assert.equal(db.prepare('SELECT body FROM bot_messages WHERE id=?').pluck().get('1'), null, 'a settled message keeps no content');

    // A normal pass: settled once, by its holder only.
    store.admit({ ...envelope, id: '3' });
    const pass = store.begin('3');
    assert.ok(pass && pass !== 'gave-up');
    assert.equal(store.settle('3', 'not-the-claim', 'replied', 'x'), false);
    assert.equal(store.settle('3', pass.claim, 'replied', `ok ${secret}`), true);
    assert.equal(store.settle('3', pass.claim, 'failed', 'again'), false);
    assert.deepEqual(db.prepare('SELECT state, detail, body FROM bot_messages WHERE id=?').get('3'), { state: 'replied', detail: 'ok [redacted]', body: null });
    assert.deepEqual(store.origin('3'), { id: '3', channelId: CH, authorId: OWNER, mentioned: false });

    // The pause record follows the setting. "Since" asks whether any pause was in effect from then until now.
    assert.equal(store.pauses.since(0), false);
    store.pauses.sync(true, 1000);
    store.pauses.sync(true, 1500);
    assert.deepEqual([0, 999, 5000, 1e15].map(t => store.pauses.since(t)), [true, true, true, true], 'a pause is on: nothing is answered');
    store.pauses.sync(false, 2000);
    store.pauses.sync(false, 2500);
    assert.deepEqual([999, 1999, 2000, 2001].map(t => store.pauses.since(t)), [true, true, false, false], 'ended at 2000: only what was sent before then');
    store.pauses.sync(true, 3000);
    assert.equal(store.pauses.since(1e15), true);
    assert.deepEqual(db.prepare('SELECT started_at, ended_at FROM bot_pauses ORDER BY started_at').all(), [{ started_at: 1000, ended_at: 2000 }, { started_at: 3000, ended_at: null }]);
    // A stored body that no longer reads is settled, not retried forever.
    db.prepare("INSERT INTO bot_messages(id,discord_channel_id,author_id,state,body,created_at,updated_at) VALUES('4',?,?,'queued','{not json',0,0)").run(CH, OWNER);
    store.admit({ ...envelope, id: '5' }, 10);
    assert.deepEqual(store.queued(Date.now(), 1).map(e => e.id), ['5'], 'and does not hide the message behind it');
    assert.equal(store.stateOf('4'), 'failed');
  } finally { await harness.lifecycle.dispose(); }
});

test('everything a message does is one transaction: when the last step fails, none of it happened', async () => {
  const sdk = { projects: { list: async () => [{ id: 'proj_npi', name: 'npi-manager' }] }, hosts: { list: async () => [] } };
  const { bb, harness } = createFakePluginHost({ pluginId: 'discord-notifications', sdk: sdk as never });
  try {
    const intake = createIntake(bb, {
      current: () => ({
        webhookUrl: undefined, typesafeApiKey: undefined, channelWebhooks: undefined, routeThreshold: 0.7, learningMode: 'off', learningMinDiscord: 100,
        registryPath: new URL('./fixtures/registry.json', import.meta.url).pathname, ownerDiscordUserId: OWNER,
      }),
      set: async () => undefined,
    }, seal);
    const saved = await intake.saveChannel({
      id: 'factory', name: 'factory', area: 'Factory', projectId: 'proj_npi', otherProjectIds: [], discordChannelId: CH,
      keywords: [{ word: 'css', work: 'ui-small' }, { word: 'cleanup', work: 'chore' }], allowedUserIds: [OWNER],
      ceiling: { seats: ['ui-author', 'chores-reviews'], permissionMode: 'accept-edits', pullRequest: 'ready' },
      perUserDailyCap: 5, channelDailyCap: 10, unknownSenders: 'dry-run', runsAtOnce: 1, trigger: 'mention', level: 'full',
    }, null);
    assert.equal(saved.ok, true, JSON.stringify(saved));
    const db = intake.db;
    const store = createBotStore(db, seal);
    // The outbox is the last thing a commit writes to. Here it can be made to fail.
    let broken = false;
    const queued: string[] = [];
    const handler = createBotIntake({
      intake, store, current: () => ({ owner: OWNER, paused: false, imageMaxBytes: 1024, running: true, bot: { id: BOT, username: 'factory-bot' } }),
      kinds: { known: () => 'channel', of: async () => 'channel' },
      download: () => { throw new Error('these messages carry no image'); },
      delivery: { postPayloads: (eventId: string) => { if (broken) throw new Error('disk full'); queued.push(eventId); return true; } },
    });
    const count = (table: string) => (db.prepare(`SELECT count(*) AS n FROM ${table}`).get() as { n: number }).n;
    const everything = () => ['bot_messages', 'bot_threads', 'intake_messages', 'intake_signals'].map(count);
    const signal = new AbortController().signal;
    /** Takes a queued message and starts handling it, as the worker does. */
    const take = (id: string) => {
      const envelope = store.queued().find(e => e.id === id);
      assert.ok(envelope, `${id} is queued`);
      const taken = store.begin(id);
      assert.ok(taken && taken !== 'gave-up');
      return { claim: taken.claim, done: handler.handle(envelope, taken.claim, signal) };
    };
    const admit = (id: string, over: Record<string, unknown> = {}) => assert.equal(handler.admit(message({ id, ...over })).kind, 'admitted');
    const handle = (id: string, over: Record<string, unknown> = {}) => { admit(id, over); return take(id); };
    /** The replies queued so far, without the reactions that acknowledge and answer each message. */
    const replies = () => queued.filter(id => !id.includes('~'));

    // A good pass, to have a thread and a question to work with.
    const asked = handle('900000000000000101', { content: 'Fix the css cleanup on the dashboard' });
    assert.equal((await asked.done).action, 'asked');
    assert.deepEqual(everything(), [1, 1, 1, 0]);
    assert.deepEqual(queued, ['bot:900000000000000101~seen', 'bot:900000000000000101', 'bot:900000000000000101~answered']);

    // Admitted, and acknowledged, while the outbox still works.
    const before = everything();
    admit('900000000000000102');
    admit('900000000000000103', { content: '2', channel_id: '900000000000000101' });
    broken = true;

    // 1. A new channel message: the ledger row, the binding and the settled state all roll back.
    const failing = take('900000000000000102');
    await assert.rejects(failing.done, /disk full/);
    assert.deepEqual(everything(), [before[0]! + 2, before[1], before[2], before[3]], 'only the admitted rows exist');
    assert.equal(store.stateOf('900000000000000102'), 'handling', 'still held, exactly as before the commit');
    assert.equal(store.thread('900000000000000102'), null);

    // 2. A pick: the learning signal, the closed question and the ledger row roll back too.
    const pick = take('900000000000000103');
    await assert.rejects(pick.done, /disk full/);
    assert.equal(count('intake_signals'), 0, 'no label was recorded for a reply that was never queued');
    assert.deepEqual(store.thread('900000000000000101')!.choice?.options, ['ui-small', 'chore'], 'the question is still open');
    assert.equal(count('intake_messages'), before[2]);

    // 3. On arrival: a refusal whose notice cannot be queued is not recorded either, so the gateway
    //    keeps its cursor and Discord delivers the message again.
    assert.throws(() => handler.admit(message({ id: '900000000000000104', message_snapshots: [{}] })), /disk full/);
    assert.equal(store.stateOf('900000000000000104'), null);
    //    Nor is an admission whose acknowledging reaction cannot be queued.
    assert.throws(() => handler.admit(message({ id: '900000000000000105' })), /disk full/);
    assert.equal(store.stateOf('900000000000000105'), null);

    // The same messages go through once the outbox works: nothing was half-done.
    broken = false;
    store.release('900000000000000102', failing.claim);
    store.release('900000000000000103', pick.claim);
    for (const id of ['900000000000000102', '900000000000000103']) await take(id).done;
    assert.equal(handler.admit(message({ id: '900000000000000104', message_snapshots: [{}] })).kind, 'settled');
    assert.deepEqual(replies(), ['bot:900000000000000101', 'bot:900000000000000102', 'bot:900000000000000103', 'bot:900000000000000104']);
    assert.equal(count('intake_signals'), 1);
    assert.equal(store.thread('900000000000000101')!.choice, null);
  } finally { await harness.lifecycle.dispose(); }
});
