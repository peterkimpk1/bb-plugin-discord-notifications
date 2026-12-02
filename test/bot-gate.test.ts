/**
 * The one gate in (`src/bot/gate.ts`) and the inbound state machine (`src/bot/store.ts`), without a
 * gateway: what is admitted, what is settled on arrival, and what a claim allows.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createFakePluginHost } from '@get-bb/plugin-sdk/testing';
import { messageSchema, type DiscordMessage } from '../src/bot/discord.ts';
import { allowed, gate, type GateView } from '../src/bot/gate.ts';
import { createBotStore, MAX_HANDLING_ATTEMPTS, type BoundThread } from '../src/bot/store.ts';
import { openDatabase } from '../src/db.ts';
import type { Channel } from '../src/intake/channels.ts';
import type { Person } from '../src/intake/people.ts';
import { sealer } from './fakes/seal.ts';

const OWNER = '111111111111111111';
const AK = '222222222222222222';
const STRANGER = '333333333333333333';
const NO_RECORD = '444444444444444444';
const CH = '123456789012345678';
const THREAD = '900000000000000050';

const channel: Channel = {
  id: 'factory', name: 'factory', area: '', projectId: 'proj', otherProjectIds: [], discordChannelId: CH, keywords: [],
  allowedUserIds: [OWNER, AK, NO_RECORD], ceiling: { seats: [], permissionMode: 'accept-edits', pullRequest: 'draft' },
  perUserDailyCap: 5, channelDailyCap: 10, unknownSenders: 'silent', isDefault: false, updatedAt: 0,
};
const bound: BoundThread = { discordThreadId: THREAD, originMessageId: THREAD, channel: 'factory', parentChannelId: CH, authorId: OWNER, request: 'x', choice: ['a', 'b'] };
const person = (id: string) => ({ discordUserId: id, name: 'p' }) as unknown as Person;

function view(over: Partial<{ paused: boolean; channel: Channel | null; thread: BoundThread | null; owner: string | null }> = {}): GateView {
  const c = over.channel === undefined ? channel : over.channel;
  const t = over.thread === undefined ? bound : over.thread;
  return {
    paused: over.paused ?? false, owner: over.owner === undefined ? OWNER : over.owner,
    channelByDiscordId: id => (c && c.discordChannelId === id ? c : null),
    channel: id => (c && c.id === id ? c : null),
    thread: id => (t && t.discordThreadId === id ? t : null),
    person: id => ([OWNER, AK].includes(id) ? person(id) : null),
  };
}
const message = (over: Record<string, unknown> = {}): DiscordMessage =>
  messageSchema.parse({ id: '900000000000000001', channel_id: CH, author: { id: OWNER }, type: 0, content: 'Fix it #chore', edited_timestamp: null, ...over });
const kind = (over: Record<string, unknown> = {}, v: GateView = view()) => {
  const a = gate(message(over), v);
  return a.kind === 'settle' ? `${a.state}${a.notice ? '+notice' : ''}` : a.kind;
};

test('the gate admits only a plain message a listed person typed, and keeps five fields of it', () => {
  const a = gate(message({ attachments: [{ url: 'https://x' }], embeds: [{}], mentions: [{ id: AK }], member: { nick: 'n' } }), view());
  assert.deepEqual(a, { kind: 'admit', envelope: { id: '900000000000000001', channelId: CH, authorId: OWNER, where: 'channel', text: 'Fix it #chore' } });
  assert.deepEqual(gate(message({ channel_id: THREAD, content: '2' }), view()), { kind: 'admit', envelope: { id: '900000000000000001', channelId: THREAD, authorId: OWNER, where: 'thread', text: '2' } });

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

test('pause wins over everything the bot would otherwise record, and is never a reply', () => {
  const paused = view({ paused: true });
  for (const over of [{}, { author: { id: STRANGER } }, { channel_id: THREAD }, { edited_timestamp: 'x' }, { type: 19, message_reference: { message_id: '1' } }, { content: '> q\n1' }]) {
    assert.deepEqual(gate(message(over), paused), { kind: 'settle', state: 'paused', why: 'intake is paused', notice: null });
  }
  assert.equal(kind({ channel_id: '555555555555555555' }, paused), 'skip', 'another channel is still none of the bot\'s business');
  assert.deepEqual(allowed({ channelId: CH, authorId: OWNER }, paused), { state: 'paused', why: 'intake is paused' });
  assert.equal(allowed({ channelId: CH, authorId: OWNER }, view()), null);
});

test('a reply, a forward and a quote are refused whoever they point at; a refusal never precedes the allow-list', () => {
  const reference = { message_reference: { message_id: '1' } };
  // A Discord reply: silent in the channel, told why in the bot's thread.
  for (const over of [{ type: 19, ...reference }, { type: 19 }, reference, { referenced_message: null }, { referenced_message: { author: { id: '999999999999999999' } } }]) {
    assert.equal(kind(over), 'refused', JSON.stringify(over));
    assert.equal(kind({ ...over, channel_id: THREAD }), 'refused+notice', JSON.stringify(over));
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
  assert.deepEqual(inChannel.kind === 'settle' && inChannel.notice, { threadId: '900000000000000001', under: { channelId: CH, channel: 'factory' } });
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
    assert.equal(store.dispose({ id: '1', channelId: CH, authorId: OWNER }, 'paused', 'x'), false, 'and cannot change what is recorded');
    assert.equal(store.dispose({ id: '2', channelId: CH, authorId: OWNER }, 'paused', `paused ${secret}`), true);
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
    assert.deepEqual(store.origin('3'), { channelId: CH, authorId: OWNER });
    // A stored body that no longer reads is settled, not retried forever.
    db.prepare("INSERT INTO bot_messages(id,discord_channel_id,author_id,state,body,created_at,updated_at) VALUES('4',?,?,'queued','{not json',0,0)").run(CH, OWNER);
    assert.deepEqual(store.queued(), []);
    assert.equal(store.stateOf('4'), 'failed');
  } finally { await harness.lifecycle.dispose(); }
});
