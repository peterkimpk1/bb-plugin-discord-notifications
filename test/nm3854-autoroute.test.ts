/**
 * NM-3854 (FV-47), from Peter's and akbar1633's reports of 2026-12-13:
 *
 * 1. A run no longer needs a work tag. A request addressed to the bot (a mention, or a work tag) starts
 *    on the route routing gives it, tags first, then a learned rule, then Jev. Every other check
 *    still applies: the owner rule, the channel and person ceilings, caps and runs at once.
 * 2. Discord turns a typed `#general` into a channel mention `<#id>`. A channel mention in the run of
 *    tags at the end of a message is read as the `#<name>` that was typed. One in the prose is a link.
 * 3. A review, an audit or a question reads and reports. It never stops at a decision task.
 * 4. A Discord brief says where results go when there is no task, and that a BB Tasks project the
 *    machine does not have (`project not found: NM`) is skipped, not a blocker.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createFakePluginHost } from '@get-bb/plugin-sdk/testing';
import { messageSchema } from '../src/bot/discord.ts';
import { gate, type GateView } from '../src/bot/gate.ts';
import { buildBrief } from '../src/intake/brief.ts';
import { blankChannel, type Channel } from '../src/intake/channels.ts';
import { buildQuestions, type JevAnswers, BASE_CRITERIA } from '../src/intake/jev.ts';
import { parseMessage } from '../src/intake/parse.ts';
import type { Person } from '../src/intake/people.ts';
import { parseRegistry } from '../src/intake/registry.ts';
import { route, type RouteInput } from '../src/intake/route.ts';
import { GUILD_ID, BOT_USER } from './fakes/discord.ts';
import { AK, CH, hostSetup, JEV_KEY, until, type Host } from './fakes/host.ts';

const setup = hostSetup(createFakePluginHost as never);
const live = (channel: Record<string, unknown> = {}) => setup(
  { discordStarts: true, startsAtOnce: 20, startsPerDay: 100, typesafeApiKey: JEV_KEY },
  { runsAtOnce: 20, perUserDailyCap: 100, channelDailyCap: 100, ...channel },
  { live: true },
);
const stateOf = (t: Host, id: string) => t.rows<{ state: string; detail: string }>('SELECT state, detail FROM bot_messages WHERE id=?', id)[0];
const reply = async (t: Host, m: string) => {
  await until(() => !['queued', 'handling', undefined].includes(stateOf(t, m)?.state), 8000).catch(() => undefined);
  await until(() => t.repliesIn(m).length >= 1).catch(() => assert.fail(`no reply: ${stateOf(t, m)?.state} ${stateOf(t, m)?.detail}`));
  return t.repliesIn(m)[0]!;
};
/** Jev is sure: a chore request that needs no decision. */
const jevSure = (extra: Record<string, unknown> = {}) => Response.json({ model: 'jev-1.14.0', answers: {
  work: { type: 'choice', choice: 'chore', confidence: 0.99, probabilities: { chore: 0.99, 'ui-small': 0.01 } },
  intent: { type: 'choice', choice: 'request', confidence: 0.97, probabilities: { request: 0.97, question: 0.02, chatter: 0.01 } },
  needs_decision: { type: 'noul', noul: 0.02 }, production: { type: 'noul', noul: 0.01 }, ...extra,
}, usage: { input_tokens: 40, output_tokens: 0 } });
const sure = (t: Host, extra: Record<string, unknown> = {}) => { t.http.control.respond = call => (call.path === '/v1/systemone' ? jevSure(extra) : undefined); };
const STARTED = /^\*\*Started\.\*\* chore → /;
const ASKED = 'Review whether everything is set up for us to make changes through the correct workflow for the SaaS software';

// 1. No mandatory work tag.

test('a natural-language request that mentions the bot starts on Jev\'s route, with no work tag (NM-3854, 1)', async () => {
  const t = await live();
  try {
    sure(t);
    const m = t.send({ content: 'Tidy the dated fixture records' });
    assert.match(await reply(t, m), STARTED);
    assert.equal(t.world.spawns.length, 1);
    assert.match(t.rows<{ work: string }>('SELECT work FROM bot_starts WHERE request_id=?', m)[0]!.work, /^chore$/);
  } finally { await t.stop(); }
});

test('a tag still outranks Jev: the tagged work runs, whatever Jev reads (NM-3854, 1)', async () => {
  const t = await live();
  try {
    sure(t);
    const m = t.send({ content: 'Tidy the dated fixture records #ui-small' });
    assert.match(await reply(t, m), /^\*\*Started\.\*\* ui-small → /);
  } finally { await t.stop(); }
});

test('with no tag every other check still holds: the owner rule, #dry and ceiling keys (NM-3854, 1)', async () => {
  const t = await live();
  try {
    sure(t);
    // A collaborator on main stays dry run.
    assert.match(await reply(t, t.send({ content: 'Tidy the fixture records', author: { id: AK } })), /^\*\*Dry run\.\*\* You are not set up to start runs\. Ask the owner\./);
    // A ceiling key anywhere is refused.
    assert.match(await reply(t, t.send({ content: 'Tidy the fixture records mode:full' })), /^\*\*No route\.\*\*/);
    // `#dry` anywhere.
    assert.match(await reply(t, t.send({ content: 'Tidy the fixture records #dry' })), /^\*\*Dry run\.\*\* You added `#dry`\./);
    // The channel's ceiling: a seat it does not allow is refused.
    await t.setChannel({ ceiling: { seats: ['ui-author'], permissionMode: 'accept-edits', pullRequest: 'ready' } });
    assert.match(await reply(t, t.send({ content: 'Tidy the fixture records' })), /cannot start chores-reviews work/);
    assert.equal(t.world.spawns.length, 0);
  } finally { await t.stop(); }
});

test('in a channel that reads every message, a pasted request starts with no mention and no tag; chatter gets nothing (Peter, 2026-12-14)', async () => {
  const t = await live({ trigger: 'every' });
  try {
    sure(t);
    assert.match(await reply(t, t.send({ content: 'Tidy the dated fixture records', mentions: [] })), STARTED);
    assert.equal(t.world.spawns.length, 1);
    sure(t, { intent: { type: 'choice', choice: 'chatter', confidence: 0.97, probabilities: { request: 0.02, question: 0.01, chatter: 0.97 } } });
    const chat = t.send({ content: 'Nice work on the fixtures today', mentions: [] });
    await until(() => !['queued', 'handling', undefined].includes(stateOf(t, chat)?.state), 8000);
    await t.drain();
    assert.equal(stateOf(t, chat)?.state, 'ignored');
    assert.deepEqual(t.repliesIn(chat), [], 'chatter gets no reply');
    assert.equal(t.world.spawns.length, 1);
  } finally { await t.stop(); }
});

test('in a channel that answers only a mention, an unmentioned request is not read, and a mention still starts it (NM-3854, 1)', async () => {
  const t = await live();
  try {
    sure(t);
    const plain = t.send({ content: 'Tidy the dated fixture records', mentions: [] });
    const m = t.send({ content: 'Tidy the dated fixture records' });
    assert.match(await reply(t, m), STARTED);
    await t.drain();
    assert.deepEqual(t.repliesIn(plain), []);
    assert.equal(t.world.spawns.length, 1);
  } finally { await t.stop(); }
});

// 2. A channel mention is the hashtag that was typed.

const view = (names: Record<string, string>): GateView => {
  const channel: Channel = { ...blankChannel('factory', 'factory'), discordChannelId: CH, allowedUserIds: ['111111111111111111'], trigger: 'mention', isDefault: false, updatedAt: 0 };
  return {
    self: BOT_USER.id, paused: false, pausedSince: () => false, owner: '111111111111111111',
    channelByDiscordId: id => (id === CH ? channel : null), channel: id => (id === 'factory' ? channel : null), thread: () => null,
    person: id => ({ discordUserId: id, name: 'Peter' }) as unknown as Person,
    channelName: (guildId, id) => (guildId === GUILD_ID ? names[id] ?? null : null),
  };
};
const admitted = (content: string, names: Record<string, string>) => {
  const a = gate(messageSchema.parse({ id: '900000000000000001', channel_id: CH, guild_id: GUILD_ID, author: { id: '111111111111111111' }, type: 0, content: `<@${BOT_USER.id}> ${content}`, mentions: [{ id: BOT_USER.id }], edited_timestamp: null }), view(names));
  assert.equal(a.kind, 'admit');
  return (a as Extract<typeof a, { kind: 'admit' }>).envelope.text;
};

test('a channel mention in the run of tags at the end is the #<name> that was typed; one in the prose stays a link (NM-3854, 2)', () => {
  const names = { '700000000000000001': 'general', '700000000000000002': 'dry', '700000000000000003': 'random' };
  assert.equal(admitted('Review the workflow <#700000000000000001>', names), 'Review the workflow #general');
  assert.equal(admitted('Review the workflow model:opus <#700000000000000001> effort:high', names), 'Review the workflow model:opus #general effort:high');
  // In the prose: a link to a channel, left as it is, and so not a tag before the end.
  assert.equal(admitted('As said in <#700000000000000001>, review the workflow', names), 'As said in <#700000000000000001>, review the workflow');
  // A channel named like #dry is the #dry that was typed, wherever it stands.
  assert.equal(admitted('Review <#700000000000000002> the workflow', names), 'Review #dry the workflow');
  // A channel the directory does not know, or in another server, stays as it is.
  assert.equal(admitted('Review the workflow <#700000000000000009>', names), 'Review the workflow <#700000000000000009>');
  const keys = { workKeys: ['general', 'chore'], keywords: [] };
  const read = parseMessage(admitted('Review the workflow <#700000000000000001>', names), keys);
  assert.equal(read.spec.work, 'general');
  assert.equal(read.tagged, true);
  assert.deepEqual(read.misplaced, []);
  assert.equal(parseMessage(admitted('As said in <#700000000000000001>, review it', names), keys).misplaced.length, 0);
  assert.equal(parseMessage(admitted('Review <#700000000000000002> the workflow', names), keys).spec.dry, true);
  // A channel name never sets a ceiling key: it has no colon.
  assert.deepEqual(parseMessage(admitted('Review the workflow <#700000000000000003>', names), keys).problems, []);
});

test('live: #chore typed and sent by Discord as a channel mention starts chore work (NM-3854, 2)', async () => {
  const t = await live();
  try {
    t.http.control.respond = call => (call.path === '/v1/systemone' ? jevSure({ work: { type: 'choice', choice: 'ui-small', confidence: 0.99, probabilities: { 'ui-small': 0.99, chore: 0.01 } } }) : undefined);
    t.gw.dispatch('GUILD_CREATE', {
      id: GUILD_ID, name: 'Factory', owner_id: BOT_USER.id, roles: [],
      channels: [{ id: CH, type: 0, name: 'factory' }, { id: '700000000000000001', type: 0, name: 'chore' }],
    });
    await until(() => t.rows('SELECT 1 FROM bot_directory WHERE key=?', `guild:${GUILD_ID}`).length === 1);
    const m = t.send({ content: 'Tidy the dated fixture records <#700000000000000001>', guild_id: GUILD_ID });
    assert.match(await reply(t, m), STARTED);
  } finally { await t.stop(); }
});

// 3. A review is not a decision.

const REG = parseRegistry(JSON.parse(readFileSync(new URL('./fixtures/registry.json', import.meta.url).pathname, 'utf8')));
const PETER = '111111111111111111';
const person: Person = { discordUserId: PETER, name: 'Peter', hostId: 'host_peter', projectIds: ['proj_npi'], ceiling: { seats: ['ui-author', 'hard-backend', 'chores-reviews', 'light'], permissionMode: 'full', pullRequest: 'ready' }, githubLogin: null, updatedAt: 1 };
const channel: Channel = {
  ...blankChannel('astra', 'astra'), projectId: 'proj_npi', allowedUserIds: [PETER],
  ceiling: { seats: ['ui-author', 'hard-backend', 'chores-reviews', 'light'], permissionMode: 'accept-edits', pullRequest: 'draft' }, isDefault: false, updatedAt: 1,
};
const jev = (needsDecision: number, intent: Record<string, number> = { request: 0.97, question: 0.02, chatter: 0.01 }): JevAnswers => ({
  model: 'jev-1.14.0', inputTokens: 1, needsDecision, production: 0.01,
  work: { type: 'choice', choice: 'chore', confidence: 0.99, probabilities: { chore: 0.99 } },
  intent: { type: 'choice', choice: Object.entries(intent).sort((a, b) => b[1] - a[1])[0]![0], confidence: 0.97, probabilities: intent },
});
const routed = (text: string, j: JevAnswers) => {
  const input: RouteInput = {
    registry: REG, channel, parsed: parseMessage(text, { workKeys: Object.keys(REG.work), keywords: [] }), author: PETER, owner: PETER, person, jev: j, rules: [], threshold: 0.7, questionWork: 'triage', projects: [{ id: 'proj_npi', name: 'npi-manager' }],
  };
  const o = route(input);
  assert.equal(o.kind, 'route', JSON.stringify(o));
  return o as Extract<typeof o, { kind: 'route' }>;
};

test('a review, audit, check or question reads and reports: it never stops at a decision task, whatever Jev reads (NM-3854, 3)', () => {
  for (const text of [ASKED, 'Audit the RLS grants on the orders table', 'Check whether the nightly sync ran', 'Can you verify the changelog is current?', 'please review PR 47', 'Investigate why the build is slow']) {
    const o = routed(text, jev(0.99));
    assert.equal(o.needsDecision, false, text);
    assert.ok(!o.why.some(w => /decision/.test(w)), text);
  }
  // A question is read only, too.
  assert.equal(routed('Is the orders page on the new layout', jev(0.99, { question: 0.9, request: 0.05, chatter: 0.05 })).needsDecision, false);
  // A request that leaves a choice open still stops at one.
  assert.equal(routed('Should we move the cache to Redis or keep SQLite', jev(0.9)).needsDecision, true);
  assert.equal(routed('Pick a layout for the new suppliers page and build it', jev(0.8)).needsDecision, true);
});

test('Jev is told that a review or a question that asks whether something holds needs no decision (NM-3854, 3)', () => {
  const q = buildQuestions(['chore'], BASE_CRITERIA) as { needs_decision: { instructions: string } };
  assert.match(q.needs_decision.instructions, /review/i);
  assert.match(q.needs_decision.instructions, /whether something is true|whether something holds/i);
});

// 4. BB Tasks access in a Discord brief.

const seat = { seat: 'chores-reviews', provider: 'codex', model: 'gpt-6.2-sol', effort: 'high', shape: 'solo' } as never;
const brief = (over: Partial<Parameters<typeof buildBrief>[0]> = {}) => buildBrief({
  channel, seat, work: 'chore', why: ['Jev reads chore (99%)'], task: null, needsDecision: false, author: PETER, collaborator: false,
  request: ASKED, startedFromDiscord: true, whole: true, ...over,
});

test('a Discord brief with no task says results go in the final reply, and that a BB Tasks project this machine lacks is skipped (NM-3854, 4)', () => {
  const b = brief();
  assert.doesNotMatch(b, /Results go on the task/);
  assert.match(b, /final reply/);
  assert.match(b, /project not found/);
  assert.match(b, /not a blocker/);
  // With a task, results go on that task.
  assert.match(brief({ task: 'NM-3163' }), /Results go on NM-3163/);
});

test('a collaborator\'s Discord brief tells the run to write no BB Tasks record and hand over in its final reply (NM-3854, 4)', () => {
  const b = brief({ collaborator: true, author: AK });
  assert.match(b, /collaborator/);
  assert.match(b, /Do not create, update or comment on BB Tasks/);
  assert.match(b, /final reply/);
  assert.doesNotMatch(brief(), /Do not create, update or comment on BB Tasks/);
});

// No daily cap (Peter, 2026-12-13: "Remove the run cap on discord").

test('there is no daily cap and no limit on runs at once: a channel\'s stored numbers stop nothing (Peter, 2026-12-14)', async () => {
  const t = await live({ perUserDailyCap: 0, channelDailyCap: 0 });
  try {
    sure(t);
    for (const content of ['Tidy the dated fixture records', 'Tidy the other fixture records #chore', 'Tidy the third fixture records']) {
      assert.match(await reply(t, t.send({ content })), STARTED, content);
    }
    assert.equal(t.world.spawns.length, 3);
    await t.setChannel({ runsAtOnce: 0 });
    assert.match(await reply(t, t.send({ content: 'Tidy the fourth fixture records' })), STARTED);
    assert.equal(t.world.spawns.length, 4);
  } finally { await t.stop(); }
});
