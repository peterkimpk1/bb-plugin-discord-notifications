/**
 * A pasted "@<bot name>" (FV-41, NM-3741; anyone's since Peter, 2026-12-14). Pasted, the name is plain
 * text: Discord sends no mention with it. At the start of anyone's message it counts as the mention it
 * stands for, and so does `<name>,` or `<name>:`. The name later in the text stays plain text. A
 * mention of the role Discord made for the bot, which `@Claudia` can pick, counts too.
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

test('the name later in the text, or a longer name, does nothing', async () => {
  const t = await setup();
  try {
    const mid = t.send(pasted(`Please @${NAME} fix the dated marketing test #chore`));
    // A longer name that starts with the bot's is not the bot's.
    const longer = t.send(pasted(`@${NAME}s Fix the dated marketing test #chore`));
    const m = t.send({ content: 'Fix the dated marketing test #chore' });
    await until(() => t.repliesIn(m).length === 1);
    await t.drain();
    for (const id of [mid, longer]) {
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

test('the gate reads a pasted name only at the start of the text: @name followed by a space, a comma, a colon or the end, or the bare name followed by a comma or a colon', () => {
  const admitted = (content: string, v = view()) => {
    const a = gate(message(content), v);
    return a.kind === 'admit' ? { text: a.envelope.text, mentioned: a.envelope.mentioned } : a.kind;
  };
  assert.deepEqual(admitted(`@${NAME} Fix it #chore`), { text: 'Fix it #chore', mentioned: true });
  assert.deepEqual(admitted(`\n @${NAME.toUpperCase()}   Fix it #chore`), { text: 'Fix it #chore', mentioned: true });
  assert.deepEqual(admitted(`@${NAME}\nFix it #chore`), { text: '\nFix it #chore', mentioned: true });
  // The name and nothing else is a mention with no request, as `<@id>` alone is.
  assert.deepEqual(gate(message(`@${NAME}`), view()), gate(message(`<@${BOT}>`, { mentions: [{ id: BOT }] }), view()));
  for (const [content, text] of [[`@${NAME}, fix it`, 'fix it'], [`${NAME}: fix it`, 'fix it'], [`${NAME.toLowerCase()}, fix it`, 'fix it'], [`@${NAME}:fix it`, 'fix it']]) {
    assert.deepEqual(admitted(content!), { text, mentioned: true }, content);
  }
  for (const content of [`@${NAME}s Fix it`, `Fix it @${NAME}`, `${NAME} fix it`, `${NAME}'s reply is wrong`, `@ ${NAME} fix it`]) assert.equal(admitted(content), 'skip', content);
  // The name is read from what the bot knows of itself, never fixed: unknown, nothing counts.
  assert.equal(admitted(`@${NAME} Fix it`, view({ selfName: null })), 'skip');
  assert.deepEqual(admitted('@Claudia Fix it', view({ selfName: 'Claudia' })), { text: 'Fix it', mentioned: true });
  assert.equal(admitted('@Claudia Fix it'), 'skip');
  // A name with characters a pattern would read specially is matched as written.
  assert.deepEqual(admitted('@a.b+c Fix it', view({ selfName: 'a.b+c' })), { text: 'Fix it', mentioned: true });
  assert.equal(admitted('@aXbbc Fix it', view({ selfName: 'a.b+c' })), 'skip');

  // Someone else's counts the same way: who is read is the channel's list's to say.
  const a = gate(message(`@${NAME} Fix it`, { author: { id: AK } }), view());
  assert.deepEqual(a.kind === 'admit' && [a.envelope.text, a.envelope.mentioned], ['Fix it', true]);
  const known = { ...view(), person: (id: string) => (id === AK ? ({ discordUserId: id, name: 'p' }) as unknown as Person : null) };
  assert.equal(gate(message(`@${NAME} Fix it`, { author: { id: '333333333333333333' } }), known).kind, 'settle', 'someone not in People, in a channel that stays silent for them, is not read');

  // Through the same gates as a real mention: a pause and an edit settle it the same way.
  const same = (over: Record<string, unknown>, v: GateView) =>
    assert.deepEqual(gate(message(`@${NAME} Fix it`, over), v), gate(message(`<@${BOT}> Fix it`, { ...over, mentions: [{ id: BOT }] }), v));
  same({}, view({ paused: true }));
  same({ edited_timestamp: '2026-12-09T00:00:00.000Z' }, view());
  same({ message_reference: { message_id: '900000000000000000' }, type: 19 }, view());
});

test('a mention of the role Discord made for the bot counts as a mention of the bot; any other role does not', () => {
  const ROLE = '700000000000000001';
  const OTHER = '700000000000000002';
  const v = { ...view(), botRole: (guild: string, role: string) => guild === '600000000000000001' && role === ROLE };
  const sent = (content: string, roles: string[]) => gate(message(content, { guild_id: '600000000000000001', mention_roles: roles }), v);
  const a = sent(`<@&${ROLE}> Fix the save icon`, [ROLE]);
  assert.deepEqual(a.kind === 'admit' && [a.envelope.text, a.envelope.mentioned], ['Fix the save icon', true]);
  // Elsewhere in the text the role mention stays as typed, and still addresses the bot.
  const b = sent(`Fix the save icon <@&${ROLE}>`, [ROLE]);
  assert.deepEqual(b.kind === 'admit' && [b.envelope.text, b.envelope.mentioned], [`Fix the save icon <@&${ROLE}>`, true]);
  assert.equal(sent(`<@&${OTHER}> Fix the save icon`, [OTHER]).kind, 'skip', 'another role is not the bot');
  // Without the directory's answer no role addresses the bot.
  assert.equal(gate(message(`<@&${ROLE}> Fix it`, { guild_id: '600000000000000001', mention_roles: [ROLE] }), view()).kind, 'skip');
  // A reply to the bot's own message pings the bot's user with nothing typed: the role mention is
  // still read, and taken off the text (NM-3934).
  const replied = { id: '900000000000000009', author: { id: BOT }, content: 'Started.' };
  const c = gate(message(`<@&${ROLE}> Fix the save icon`, { guild_id: '600000000000000001', mention_roles: [ROLE], mentions: [{ id: BOT }], type: 19, message_reference: { message_id: replied.id }, referenced_message: replied }), v);
  assert.deepEqual(c.kind === 'admit' && [c.envelope.text, c.envelope.reply], ['Fix the save icon', { state: 'quoted', messageId: replied.id, authorId: BOT, text: 'Started.' }]);
});
