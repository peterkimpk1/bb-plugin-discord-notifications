/**
 * A pasted "@<bot name>" from the owner (FV-41, NM-3741). Pasted, the name is plain text: Discord
 * sends no mention with it. Only at the start of the owner's own message does it count as the
 * mention it stands for; anyone else's, or the name later in the text, stays plain text, as before.
 * On the fake host, the fake gateway and the fake Discord HTTP side.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createFakePluginHost } from '@get-bb/plugin-sdk/testing';
import { messageSchema, type DiscordMessage } from '../src/bot/discord.ts';
import { gate, type GateView } from '../src/bot/gate.ts';
import type { Channel } from '../src/intake/channels.ts';
import type { Person } from '../src/intake/people.ts';
import { BOT_USER } from './fakes/discord.ts';
import { AK, hostSetup, until, type Host } from './fakes/host.ts';

const setup = hostSetup(createFakePluginHost as never);
const live = () => setup({ discordStarts: true }, {}, { live: true });
const NAME = BOT_USER.username;
const BOT = BOT_USER.id;
const stateOf = (t: Host, id: string) => t.rows<{ state: string }>('SELECT state FROM bot_messages WHERE id=?', id)[0]?.state;
const ledgerText = (t: Host, id: string) => t.rows<{ text: string }>('SELECT text FROM intake_messages WHERE id=?', `discord:${id}`)[0]?.text;
/** A pasted name: the text as typed, and no mention data, so the fake gateway adds no real mention. */
const pasted = (content: string, more: Record<string, unknown> = {}) => ({ content, mentions: [], ...more });
/** What a reply or a run says, with the message's own id taken out, so two messages' can be compared. */
const plainOf = (text: string, id: string) => text.replaceAll(id, '<id>').replaceAll(id.slice(-6), '<id6>');

test('the owner\'s pasted @name at the start routes exactly like a real mention, and the name is not part of the request', async () => {
  const t = await setup();
  try {
    const real = t.send({ content: 'Fix the dated marketing test #chore' });
    const plain = t.send(pasted(`@${NAME} Fix the dated marketing test #chore`));
    // Any case, after leading spaces, with a tab after it.
    const cased = t.send(pasted(`  @${NAME.toUpperCase()}\tFix the dated marketing test #chore`));
    await until(() => [real, plain, cased].every(id => t.repliesIn(id).length === 1));
    for (const id of [plain, cased]) {
      assert.equal(plainOf(t.repliesIn(id)[0]!, id), plainOf(t.repliesIn(real)[0]!, real), 'the same reply as the real mention');
      assert.match(t.repliesIn(id)[0]!, /Route: chore → chores-reviews/, 'the route tag at the end still counts');
      assert.equal(ledgerText(t, id), ledgerText(t, real), 'the name is stripped as a real mention is');
      assert.match(ledgerText(t, id)!, /^Fix the dated marketing test/);
      assert.equal(stateOf(t, id), stateOf(t, real));
    }
    assert.deepEqual(t.http.reactions(plain).map(r => r.sign), t.http.reactions(real).map(r => r.sign), 'the same reactions');
  } finally { await t.stop(); }
});

test('the owner\'s pasted @name starts a run exactly like a real mention', async () => {
  const runOf = async (content: Record<string, unknown>) => {
    const t = await live();
    try {
      const m = t.send(content as { content: string });
      await until(() => t.repliesIn(m).length === 1);
      const s = t.world.spawns as { title: string; input: { text?: string }[]; pluginMetadata: Record<string, string> }[];
      assert.equal(s.length, 1);
      return { reply: plainOf(t.repliesIn(m)[0]!, m), spawn: plainOf(JSON.stringify(s[0]), m), state: stateOf(t, m) };
    } finally { await t.stop(); }
  };
  const real = await runOf({ content: 'Fix the dated marketing test #chore' });
  const plain = await runOf(pasted(`@${NAME} Fix the dated marketing test #chore`));
  assert.match(real.reply, /^\*\*Started\.\*\* chore → chores-reviews/);
  assert.deepEqual(plain, real);
});

test('another person\'s pasted @name, and the owner\'s name later in the text, do nothing, as before', async () => {
  const t = await setup();
  try {
    const other = t.send(pasted(`@${NAME} Fix the dated marketing test #chore`, { author: { id: AK } }));
    const mid = t.send(pasted(`Please @${NAME} fix the dated marketing test #chore`));
    // A longer name that starts with the bot's is not the bot's.
    const longer = t.send(pasted(`@${NAME}s Fix the dated marketing test #chore`));
    const m = t.send({ content: 'Fix the dated marketing test #chore' });
    await until(() => t.repliesIn(m).length === 1);
    await t.drain();
    for (const id of [other, mid, longer]) {
      assert.deepEqual(t.http.calls.filter(c => c.path.includes(id)), [], 'no reaction, no thread, no reply');
      assert.equal(stateOf(t, id), undefined, 'not recorded');
      assert.equal(ledgerText(t, id), undefined, 'not in the ledger');
    }
  } finally { await t.stop(); }
});

const OWNER = '111111111111111111';
const CH = '123456789012345678';
const channel: Channel = {
  id: 'factory', name: 'factory', area: '', projectId: 'proj', otherProjectIds: [], discordChannelId: CH, keywords: [],
  allowedUserIds: [OWNER, AK], ceiling: { seats: [], permissionMode: 'accept-edits', pullRequest: 'draft' },
  perUserDailyCap: 5, channelDailyCap: 10, unknownSenders: 'silent', runsAtOnce: 1, trigger: 'mention', level: 'full', isDefault: false, updatedAt: 0,
};
const view = (over: { selfName?: string | null; channel?: Channel; paused?: boolean } = {}): GateView => {
  const c = over.channel ?? channel;
  return {
    self: BOT, selfName: over.selfName === undefined ? NAME : over.selfName, paused: over.paused ?? false, pausedSince: () => false, owner: OWNER,
    channelByDiscordId: id => (c.discordChannelId === id ? c : null), channel: id => (c.id === id ? c : null),
    thread: () => null, person: id => ({ discordUserId: id, name: 'p' }) as unknown as Person,
  };
};
const message = (content: string, over: Record<string, unknown> = {}): DiscordMessage =>
  messageSchema.parse({ id: '900000000000000001', channel_id: CH, author: { id: OWNER }, type: 0, content, mentions: [], edited_timestamp: null, ...over });

test('the gate reads a pasted @name only at the start of the owner\'s text, followed by a space or the end', () => {
  const admitted = (content: string, v = view()) => {
    const a = gate(message(content), v);
    return a.kind === 'admit' ? { text: a.envelope.text, mentioned: a.envelope.mentioned } : a.kind;
  };
  assert.deepEqual(admitted(`@${NAME} Fix it #chore`), { text: 'Fix it #chore', mentioned: true });
  assert.deepEqual(admitted(`\n @${NAME.toUpperCase()}   Fix it #chore`), { text: 'Fix it #chore', mentioned: true });
  assert.deepEqual(admitted(`@${NAME}\nFix it #chore`), { text: '\nFix it #chore', mentioned: true });
  // The name and nothing else is a mention with no request, as `<@id>` alone is.
  assert.deepEqual(gate(message(`@${NAME}`), view()), gate(message(`<@${BOT}>`, { mentions: [{ id: BOT }] }), view()));
  for (const content of [`@${NAME}s Fix it`, `@${NAME}, fix it`, `Fix it @${NAME}`, `${NAME} fix it`, `@ ${NAME} fix it`]) assert.equal(admitted(content), 'skip', content);
  // The name is read from what the bot knows of itself, never fixed: unknown, nothing counts.
  assert.equal(admitted(`@${NAME} Fix it`, view({ selfName: null })), 'skip');
  assert.deepEqual(admitted('@Claudia Fix it', view({ selfName: 'Claudia' })), { text: 'Fix it', mentioned: true });
  assert.equal(admitted('@Claudia Fix it'), 'skip');
  // A name with characters a pattern would read specially is matched as written.
  assert.deepEqual(admitted('@a.b+c Fix it', view({ selfName: 'a.b+c' })), { text: 'Fix it', mentioned: true });
  assert.equal(admitted('@aXbbc Fix it', view({ selfName: 'a.b+c' })), 'skip');

  // Someone else's is plain text: not a mention, so a mention-only channel does not read it.
  assert.equal(gate(message(`@${NAME} Fix it`, { author: { id: AK } }), view()).kind, 'skip');
  // In a channel that reads every message, someone else's is read as main reads it: as typed, not addressed.
  const every = { ...channel, trigger: 'every' as const };
  const a = gate(message(`@${NAME} Fix it`, { author: { id: AK } }), view({ channel: every }));
  assert.equal(a.kind, 'admit');
  assert.deepEqual(a.kind === 'admit' && [a.envelope.text, a.envelope.mentioned], [`@${NAME} Fix it`, undefined]);

  // Through the same gates as a real mention: a pause and an edit settle it the same way.
  const same = (over: Record<string, unknown>, v: GateView) =>
    assert.deepEqual(gate(message(`@${NAME} Fix it`, over), v), gate(message(`<@${BOT}> Fix it`, { ...over, mentions: [{ id: BOT }] }), v));
  same({}, view({ paused: true }));
  same({ edited_timestamp: '2026-12-09T00:00:00.000Z' }, view());
  same({ message_reference: { message_id: '900000000000000000' }, type: 19 }, view());
});
