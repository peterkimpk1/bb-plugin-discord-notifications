/**
 * NM-3936: questions and unclear requests on a bb harness seat.
 *
 * A question, and a request the classifier scores below its threshold, go to a BB thread on
 * `bb-harness` (no worktree, no machine) while the setting is on and BB lists the harness with its
 * model. The harness thread's answer is posted in the request's Discord thread; replies there go on
 * with the same harness thread. A scoped request starts through the start gate on the requester's
 * `start`, exactly once, with the scoped text as its brief. Otherwise routing is as before. Driven
 * through the fake gateway, the fake Discord HTTP side and the fake BB: nothing reaches Discord or BB.
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createFakePluginHost } from '@get-bb/plugin-sdk/testing';
import { AK, ceiling, hostSetup, JEV_KEY, nextId, PETER, until, type Host } from './fakes/host.ts';
import { BOT_USER } from './fakes/discord.ts';
import { DEFAULT_HARNESS_MODEL, HARNESS_PROVIDER, proposalOf } from '../src/bot/harness.ts';
import { createSealer } from '../src/egress.ts';

const setup = hostSetup(createFakePluginHost as never);
/** Starting on, the harness seat on, and BB taking sends into a thread (the follow-ups). */
const live = (settings: Record<string, string | number | boolean> = {}) =>
  setup({ discordStarts: true, typesafeApiKey: JEV_KEY, discordHarness: true, ...settings }, {}, { live: true, steer: true });
/** Questions route to triage, on the light seat: the channel and Peter's record allow it. */
async function questions(t: Host) {
  await t.setChannel({ ceiling: { seats: ['ui-author', 'chores-reviews', 'light'], permissionMode: 'accept-edits', pullRequest: 'ready' } });
  await t.setPerson(PETER, { ceiling: { ...ceiling, seats: [...ceiling.seats, 'light'] } });
}

const harnessModel = { id: DEFAULT_HARNESS_MODEL, model: DEFAULT_HARNESS_MODEL, displayName: 'Haiku 5.5 (pool)', description: 'Haiku 5.5', isDefault: true, defaultReasoningEffort: 'medium', supportedReasoningEfforts: [] };
/** BB has the harness provider, signed in (a model list) or not (an error). */
function harness(t: Host, signedIn = true) {
  const providers = t.world.bb.providers as unknown as { catalog: Record<string, unknown>; infos: Record<string, unknown> };
  providers.infos[HARNESS_PROVIDER] = { displayName: 'bb harness' };
  providers.catalog[HARNESS_PROVIDER] = signedIn ? [harnessModel] : new Error('bb-harness is not signed in');
}

const answers = (intent: Record<string, number>, work: Record<string, number>) => Response.json({ model: 'jev-1.14.0', answers: {
  work: { type: 'choice', choice: Object.keys(work)[0], confidence: Object.values(work)[0], probabilities: work },
  intent: { type: 'choice', choice: Object.keys(intent)[0], confidence: Object.values(intent)[0], probabilities: intent },
  needs_decision: { type: 'noul', noul: 0.02 }, production: { type: 'noul', noul: 0.01 },
}, usage: { input_tokens: 40, output_tokens: 0 } });
/** Jev reads a question. */
const question = (t: Host) => { t.http.control.respond = call => (call.path === '/v1/systemone' ? answers({ question: 0.93, request: 0.05, chatter: 0.02 }, { triage: 0.6, chore: 0.3 }) : undefined); };
/** Jev reads a request and cannot tell a chore from a small UI change: below the threshold. */
const unsure = (t: Host) => { t.http.control.respond = call => (call.path === '/v1/systemone' ? answers({ request: 0.97, question: 0.02, chatter: 0.01 }, { chore: 0.52, 'ui-small': 0.46 }) : undefined); };

const stateOf = (t: Host, id: string) => t.rows<{ state: string; detail: string }>('SELECT state, detail FROM bot_messages WHERE id=?', id)[0];
const settled = (t: Host, id: string) => until(() => !['queued', 'handling', undefined].includes(stateOf(t, id)?.state), 8000);
const ticks = (ms = 150) => new Promise(resolve => setTimeout(resolve, ms));
const starts = (t: Host) => t.rows<{ request_id: string; state: string; work: string }>('SELECT request_id, state, work FROM bot_starts');
interface Spawned { providerId: string; model: string; projectId: string; title: string; environment: { type: string; hostId?: string }; input: { text: string }[]; pluginMetadata: Record<string, string> }
const spawned = (t: Host) => t.world.spawns as Spawned[];
const sends = (t: Host) => t.world.sends as { threadId: string; input: { text: string }[]; mode: string }[];
/** The harness thread's answer: its last reply, as BB has it when the thread comes to rest. */
async function answer(t: Host, threadId: string, output: string) {
  const thread = t.world.bb.threads.find(x => x.id === threadId)!;
  thread.turns = (thread.turns ?? 0) + 1;
  thread.output = output;
  await t.emit('thread.idle', threadId);
}

test('a question is answered in its thread on the harness, and no thread is started on any machine', async () => {
  const t = await live();
  try {
    await questions(t);
    harness(t);
    question(t);
    const q = t.send({ content: 'Which machine runs the nightly backup check?' });
    await settled(t, q);
    assert.equal(stateOf(t, q)!.state, 'replied', stateOf(t, q)!.detail);
    assert.match(stateOf(t, q)!.detail, /harness seat: answering on bb-harness/);
    // One thread, on the harness, with no machine and no worktree, attributed to the request but never as a run.
    assert.equal(spawned(t).length, 1);
    const seat = spawned(t)[0]!;
    assert.equal(seat.providerId, HARNESS_PROVIDER);
    assert.equal(seat.model, DEFAULT_HARNESS_MODEL);
    assert.deepEqual(seat.environment, { type: 'project-default' });
    assert.equal(seat.projectId, 'proj_npi');
    assert.equal(seat.pluginMetadata.discordHarness, q);
    assert.equal(seat.pluginMetadata.discordRequest, undefined);
    // The brief is read-only and quotes the request as data.
    assert.match(seat.input[0]!.text, /Never start, message or stop a thread, never merge, push or deploy/);
    assert.match(seat.input[0]!.text, /> Which machine runs the nightly backup check\?/);
    assert.deepEqual(starts(t), []);
    await until(() => t.repliesIn(q).length === 1);
    assert.match(t.repliesIn(q)[0]!, /^\*\*Looking into it\.\*\* I will answer here\. Nothing was started\./);

    // The harness thread comes to rest with its answer: it is posted once, in the request's thread.
    const harnessId = t.world.bb.threads[0]!.id;
    await answer(t, harnessId, 'The backup check runs on the Mac mini at 02:00.');
    await until(() => t.repliesIn(q).length === 2);
    assert.match(t.repliesIn(q)[1]!, /^\*\*Answer\.\*\*\nThe backup check runs on the Mac mini at 02:00\./);
    await t.emit('thread.idle', harnessId);
    await ticks();
    assert.equal(t.repliesIn(q).length, 2, 'the same answer is posted once');

    // A reply in the thread goes on with the same harness thread, quoted, and its answer follows.
    const more = t.send({ content: 'And when did it last fail?', channel_id: q });
    await settled(t, more);
    assert.equal(stateOf(t, more)!.state, 'replied', stateOf(t, more)!.detail);
    assert.equal(sends(t).length, 1);
    assert.equal(sends(t)[0]!.threadId, harnessId);
    assert.match(sends(t)[0]!.input[0]!.text, /^The requester replied in Discord:\n> And when did it last fail\?/);
    // Still at rest with its earlier answer: nothing new is posted for the reply yet.
    await t.emit('thread.idle', harnessId);
    await ticks();
    assert.equal(t.repliesIn(q).length, 2);
    await answer(t, harnessId, 'It last failed on Tuesday.');
    await until(() => t.repliesIn(q).length === 3);
    assert.match(t.repliesIn(q)[2]!, /It last failed on Tuesday\./);
    // Nothing ran on a machine.
    assert.ok(spawned(t).every(s => s.providerId === HARNESS_PROVIDER && s.environment.type === 'project-default'));
    assert.deepEqual(starts(t), []);
  } finally { await t.stop(); }
});

/** An unclear request, scoped on the harness: the scoping questions, then the scoped request with how to start it. */
async function scoped(t: Host, scope = 'Tidy the spacing in the login page header #ui-small') {
  harness(t);
  unsure(t);
  const q = t.send({ content: 'The login page looks off' });
  await settled(t, q);
  assert.match(stateOf(t, q)!.detail, /harness seat: scoping on bb-harness/);
  await until(() => t.repliesIn(q).length === 1);
  assert.match(t.repliesIn(q)[0]!, /^\*\*A few questions first\.\*\*/);
  const harnessId = t.world.bb.threads[0]!.id;
  assert.match(spawned(t)[0]!.input[0]!.text, /SCOPED REQUEST/);
  await answer(t, harnessId, 'Which part looks off: the header or the form?');
  await until(() => t.repliesIn(q).length === 2);
  assert.doesNotMatch(t.repliesIn(q)[1]!, /Reply `start`/);
  // Nothing is scoped yet, so start starts nothing.
  const early = t.send({ content: 'start', channel_id: q });
  await settled(t, early);
  await until(() => t.repliesIn(q).length === 3);
  assert.match(t.repliesIn(q)[2]!, /There is no scoped request to start yet/);
  const reply = t.send({ content: 'The header spacing', channel_id: q });
  await settled(t, reply);
  await answer(t, harnessId, `Got it.\n\nSCOPED REQUEST\n${scope}`);
  await until(() => t.repliesIn(q).length === 4);
  assert.match(t.repliesIn(q)[3]!, /^\*\*Scoped\.\*\*\nGot it\.\n\n\*\*Scoped request:\*\*\n\n?> Tidy the spacing in the login page header #ui-small\n\nReply `start` here/);
  return { q, harnessId };
}

test('a scoped request starts exactly one run, through the start gate, with the scoped text as its brief', async () => {
  const t = await live();
  try {
    const { q } = await scoped(t);
    assert.equal(spawned(t).length, 1, 'only the harness thread so far');
    const go = t.send({ content: 'start', channel_id: q });
    await settled(t, go);
    assert.equal(stateOf(t, go)!.state, 'started', stateOf(t, go)!.detail);
    assert.equal(spawned(t).length, 2);
    const run = spawned(t)[1]!;
    assert.notEqual(run.providerId, HARNESS_PROVIDER);
    assert.equal(run.environment.hostId, 'host_peter');
    // The run is the request's own: keyed by it, with the scoped text as the request in its brief.
    assert.equal(run.pluginMetadata.discordRequest, q);
    assert.match(run.input[0]!.text, /Tidy the spacing in the login page header #ui-small/);
    assert.doesNotMatch(run.input[0]!.text, /The login page looks off/);
    assert.deepEqual(starts(t).map(s => [s.request_id, s.state, s.work]), [[q, 'confirmed', 'ui-small']]);
    await until(() => t.repliesIn(q).length === 5);
    assert.match(t.repliesIn(q)[4]!, /^\*\*Started\.\*\* ui-small → /);

    // start again starts nothing more: the thread is the run's now.
    const again = t.send({ content: 'start', channel_id: q });
    await settled(t, again);
    await ticks();
    assert.equal(spawned(t).length, 2);
    assert.equal(starts(t).length, 1);
  } finally { await t.stop(); }
});

test('a request the gate would refuse is refused after scoping too', async () => {
  const t = await live();
  try {
    const { q } = await scoped(t);
    // The requester's machine went offline while the request was scoped.
    t.world.bb.offline.add('host_peter');
    const go = t.send({ content: 'start', channel_id: q });
    await settled(t, go);
    assert.equal(stateOf(t, go)!.state, 'refused', stateOf(t, go)!.detail);
    await until(() => t.repliesIn(q).length === 5);
    assert.match(t.repliesIn(q)[4]!, /^\*\*Not started\.\*\*/);
    assert.equal(spawned(t).length, 1, 'no run was spawned');
    assert.deepEqual(starts(t), []);
  } finally { await t.stop(); }
});

test('someone else\'s start in the thread starts nothing', async () => {
  const t = await live({ discordCollaboratorStarts: false });
  try {
    const { q } = await scoped(t);
    const go = t.send({ content: 'start', channel_id: q, author: { id: '400000000000000009' } });
    await ticks(300);
    assert.ok(!stateOf(t, go) || stateOf(t, go)!.state !== 'started');
    assert.equal(spawned(t).length, 1);
    assert.deepEqual(starts(t), []);
  } finally { await t.stop(); }
});

test('with the harness off or signed out, routing falls back to today\'s behaviour', async () => {
  for (const [name, settings, signedIn] of [['off', { discordHarness: false }, true], ['signed out', {}, false]] as const) {
    const t = await live(settings);
    try {
      harness(t, signedIn);
      unsure(t);
      const q = t.send({ content: 'Tidy the login page spacing' });
      await settled(t, q);
      // The question it always got: which kind of work, with numbers that start it.
      assert.equal(stateOf(t, q)!.state, 'asked', `${name}: ${stateOf(t, q)!.detail}`);
      await until(() => t.repliesIn(q).length === 1);
      assert.match(t.repliesIn(q)[0]!, /^\*\*Which kind of work is this\?\*\*/, name);
      assert.equal(spawned(t).length, 0, name);
      assert.equal(t.rows('SELECT 1 FROM bot_harness').length, 0, name);
    } finally { await t.stop(); }
  }
});

test('when BB does not take the harness spawn, the request routes as before', async () => {
  const t = await live();
  try {
    harness(t);
    unsure(t);
    t.world.bb.spawn = 'error';
    const q = t.send({ content: 'Tidy the login page spacing' });
    await settled(t, q);
    assert.equal(stateOf(t, q)!.state, 'asked', stateOf(t, q)!.detail);
    assert.equal(t.rows('SELECT 1 FROM bot_harness').length, 0);
  } finally { await t.stop(); }
});

test('only the owner\'s own words reach the harness: a collaborator\'s unclear request routes as before', async () => {
  const t = await live({ discordCollaboratorStarts: true });
  try {
    harness(t);
    unsure(t);
    const q = t.send({ content: 'The login page looks off', author: { id: AK } });
    await settled(t, q);
    assert.doesNotMatch(stateOf(t, q)!.detail, /harness seat/);
    assert.ok(spawned(t).every(s => s.providerId !== HARNESS_PROVIDER));
    assert.equal(t.rows('SELECT 1 FROM bot_harness').length, 0);
  } finally { await t.stop(); }
});

test('a request with any tag but a work tag routes as before', async () => {
  const t = await live();
  try {
    harness(t);
    unsure(t);
    const q = t.send({ content: 'The login page looks off task:NM-1' });
    await settled(t, q);
    assert.doesNotMatch(stateOf(t, q)!.detail, /harness seat/);
    assert.ok(spawned(t).every(s => s.providerId !== HARNESS_PROVIDER));
  } finally { await t.stop(); }
});

test('a reply while an answer is still due is refused, and is not sent to the harness', async () => {
  const t = await live();
  try {
    harness(t);
    unsure(t);
    const q = t.send({ content: 'The login page looks off' });
    await settled(t, q);
    await until(() => t.repliesIn(q).length === 1);
    const early = t.send({ content: 'It is the header', channel_id: q });
    await settled(t, early);
    assert.equal(stateOf(t, early)!.state, 'refused', stateOf(t, early)!.detail);
    await until(() => t.repliesIn(q).length === 2);
    assert.match(t.repliesIn(q)[1]!, /^I am still answering your last message/);
    assert.equal(sends(t).length, 0);
  } finally { await t.stop(); }
});

test('turned off, the seat lets go of its threads: a reply there routes as before', async () => {
  const t = await live();
  try {
    const { q } = await scoped(t);
    await t.harness.behavior.setSettings({ discordHarness: false });
    const before = sends(t).length;
    const go = t.send({ content: 'start', channel_id: q });
    await settled(t, go);
    assert.doesNotMatch(stateOf(t, go)!.detail, /harness seat|started/);
    assert.equal(sends(t).length, before);
    assert.equal(spawned(t).length, 1);
    assert.deepEqual(starts(t), []);
  } finally { await t.stop(); }
});

test('in a channel that shows summaries, the scoped request was never shown, so start starts nothing', async () => {
  const t = await live();
  try {
    harness(t);
    unsure(t);
    await t.setChannel({ level: 'summary' });
    const q = t.send({ content: 'The login page looks off' });
    await settled(t, q);
    await until(() => t.repliesIn(q).length === 1);
    await answer(t, t.world.bb.threads[0]!.id, 'Got it.\n\nSCOPED REQUEST\nTidy the spacing in the login page header #ui-small');
    await until(() => t.repliesIn(q).length === 2);
    assert.match(t.repliesIn(q)[1]!, /so `start` here starts nothing/);
    const go = t.send({ content: 'start', channel_id: q });
    await settled(t, go);
    assert.equal(stateOf(t, go)!.state, 'refused', stateOf(t, go)!.detail);
    assert.equal(spawned(t).length, 1);
    assert.deepEqual(starts(t), []);
  } finally { await t.stop(); }
});

test('a crash after the start\'s spawn call starts nothing again: start handled again reads BB', async () => {
  const t = await live();
  let dead: (() => Promise<void>) | undefined;
  try {
    const { q } = await scoped(t);
    // BB creates the run's thread and never answers.
    t.world.bb.spawn = 'hang';
    const go = t.send({ content: 'start', channel_id: q });
    await until(() => spawned(t).length === 2);
    assert.deepEqual(starts(t).map(s => [s.request_id, s.state]), [[q, 'sent']]);
    t.world.bb.spawn = 'ok';
    dead = await t.crash();
    await settled(t, go);
    assert.equal(stateOf(t, go)!.state, 'started', stateOf(t, go)!.detail);
    assert.equal(spawned(t).length, 2, 'no second spawn call');
    assert.deepEqual(starts(t).map(s => [s.request_id, s.state]), [[q, 'confirmed']]);
  } finally { await dead?.(); await t.stop(); }
});

test('an answer that never comes does not hold the thread: a failed first turn, and the time limit', async () => {
  const t = await live();
  try {
    harness(t);
    unsure(t);
    // The harness thread fails before its first turn: the failure line is posted.
    const q = t.send({ content: 'The login page looks off' });
    await settled(t, q);
    await until(() => t.repliesIn(q).length === 1);
    const first = t.world.bb.threads[0]!;
    first.turns = 0;
    await t.emit('thread.failed', first.id);
    await until(() => t.repliesIn(q).length === 2);
    assert.match(t.repliesIn(q)[1]!, /^\*\*Failed\.\*\* I could not answer/);

    // A second request whose harness thread never answers: past the limit, the failure line, and the thread takes messages again.
    const r = t.send({ content: 'The signup page looks off' });
    await settled(t, r);
    await until(() => t.repliesIn(r).length === 1);
    const second = t.world.bb.threads[1]!;
    second.turns = 0;
    t.step(31 * 60_000);
    await t.emit('thread.idle', second.id);
    await until(() => t.repliesIn(r).length === 2);
    assert.match(t.repliesIn(r)[1]!, /^\*\*Failed\.\*\* I could not answer/);
    const more = t.send({ content: 'It is the header', channel_id: r });
    await settled(t, more);
    assert.equal(stateOf(t, more)!.state, 'replied', stateOf(t, more)!.detail);
    assert.equal(sends(t).length, 1);
  } finally { await t.stop(); }
});

test('a reply is not sent into a harness thread that is working', async () => {
  const t = await live();
  try {
    const { q, harnessId } = await scoped(t);
    // Someone continued the harness thread in BB.
    t.world.bb.threads.find(x => x.id === harnessId)!.status = 'active';
    const before = sends(t).length;
    const more = t.send({ content: 'Also the footer', channel_id: q });
    await settled(t, more);
    assert.equal(stateOf(t, more)!.state, 'refused', stateOf(t, more)!.detail);
    assert.equal(sends(t).length, before);
  } finally { await t.stop(); }
});

// The merge train (NM-3934 under NM-3936): a Discord reply carries context the harness thread would not see.
const discordReply = (content: string, over: Record<string, unknown> = {}) => ({
  content, type: 19, message_reference: { message_id: nextId() }, referenced_message: { id: nextId(), author: { id: AK }, content: 'The other page' }, ...over,
});

test('a Discord reply that mentions the bot is not taken by the harness: it routes as before, with its context', async () => {
  const t = await live();
  try {
    harness(t);
    unsure(t);
    const q = t.send(discordReply(`<@${BOT_USER.id}> The login page looks off`));
    await settled(t, q);
    // Today's route for an unclear request: the question, with numbers that start it.
    assert.equal(stateOf(t, q)!.state, 'asked', stateOf(t, q)!.detail);
    await until(() => t.repliesIn(q).length === 1);
    assert.match(t.repliesIn(q)[0]!, /^\*\*Which kind of work is this\?\*\*/);
    assert.doesNotMatch(stateOf(t, q)!.detail, /harness seat/);
    assert.equal(t.rows('SELECT 1 FROM bot_harness').length, 0);
    assert.ok(spawned(t).every(s => s.providerId !== HARNESS_PROVIDER));
  } finally { await t.stop(); }
});

test('a Discord reply in a harness thread is not sent on, but start still starts', async () => {
  const t = await live();
  try {
    const { q } = await scoped(t);
    const before = sends(t).length;
    const more = t.send({ ...discordReply('Also the footer'), channel_id: q });
    await settled(t, more);
    assert.equal(stateOf(t, more)!.state, 'refused', stateOf(t, more)!.detail);
    await until(() => t.repliesIn(q).some(r => /would not reach the harness/.test(r)));
    assert.equal(sends(t).length, before);
    const go = t.send({ ...discordReply('start'), channel_id: q });
    await settled(t, go);
    assert.equal(stateOf(t, go)!.state, 'started', stateOf(t, go)!.detail);
    assert.equal(starts(t).length, 1);
  } finally { await t.stop(); }
});

test('a scoped request is kept only when it ends in one work tag and fits one message', () => {
  const seal = createSealer(() => ({ secrets: [], bbHosts: [] }));
  const works = ['chore', 'ui-small'];
  assert.deepEqual(proposalOf('Sure.\n\n**SCOPED REQUEST**\n> Fix the footer link #chore', works, seal), { body: 'Sure.', proposal: 'Fix the footer link #chore' });
  assert.equal(proposalOf('SCOPED REQUEST\nFix the footer link', works, seal).proposal, null, 'no tag');
  assert.equal(proposalOf('SCOPED REQUEST\nFix the footer link #deploy', works, seal).proposal, null, 'not a work tag');
  assert.equal(proposalOf('SCOPED REQUEST\n#chore', works, seal).proposal, null, 'no words');
  assert.equal(proposalOf(`SCOPED REQUEST\n${'word '.repeat(300)}#chore`, works, seal).proposal, null, 'too long');
  assert.equal(proposalOf('Which part?', works, seal).proposal, null, 'no block');
  assert.equal(proposalOf('SCOPED REQUEST\nFix the footer link task:NM-1 #chore', works, seal).proposal, null, 'a task tag');
  assert.equal(proposalOf('SCOPED REQUEST\nFix the footer link #dry #chore', works, seal).proposal, null, '#dry');
  assert.equal(proposalOf('SCOPED REQUEST\nFix the footer link #ui-small #chore', works, seal).proposal, null, 'two tags');
  assert.equal(proposalOf('SCOPED REQUEST\nAsk <@&123> to fix the footer #chore', works, seal).proposal, null, 'a mention');
});
