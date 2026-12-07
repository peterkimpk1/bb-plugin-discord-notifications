/**
 * Review read 3 of the cut (NM-3472, at 4105979), and Peter's decision on it (NM-3573, A): one test
 * per finding, each at the production thresholds and each for the whole class the finding belongs
 * to. `proof/cut-read3.sh` runs this file against 4105979 with these fakes, where every one fails.
 * The finding about a command that succeeded and was reported as timed out is in
 * `test/host-command.test.ts`.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createFakePluginHost } from '@get-bb/plugin-sdk/testing';
import { openDatabase } from '../src/db.ts';
import { createDiscordDelivery } from '../src/discord/delivery.ts';
import { createLimiter } from '../src/discord/limiter.ts';
import { LIMITS } from '../src/discord/limits.ts';
import type { DiscordPayload } from '../src/discord/types.ts';
import { botTransport } from '../src/discord/webhook.ts';
import { createOutbox } from '../src/outbox.ts';
import { hasRequest } from '../src/intake/parse.ts';
import { seal } from './fakes/seal.ts';
import { CH, hostSetup, JEV_KEY, PETER, until, type Host } from './fakes/host.ts';

const setup = hostSetup(createFakePluginHost as never);
const ROOMY = { startsAtOnce: 20, startsPerDay: 60 };
const ROOMY_CHANNEL = { runsAtOnce: 20, perUserDailyCap: 60, channelDailyCap: 60 };
const live = (settings: Record<string, string | number | boolean> = {}, channel: Record<string, unknown> = {}) =>
  setup({ discordStarts: true, ...ROOMY, ...settings }, { startWork: ['chore', 'ui-small'], ...ROOMY_CHANNEL, ...channel }, { live: true });

const stateOf = (t: Host, id: string) => t.rows<{ state: string; detail: string }>('SELECT state, detail FROM bot_messages WHERE id=?', id)[0];
const settled = (t: Host, id: string) => until(() => !['queued', 'handling', undefined].includes(stateOf(t, id)?.state), 8000);
const reply = async (t: Host, content: string) => {
  const m = t.send({ content });
  await until(() => t.repliesIn(m).length >= 1);
  return { m, text: t.repliesIn(m)[0]! };
};
const spawned = (t: Host) => t.world.spawns as { projectId: string }[];
const started = async (t: Host, content: string) => {
  const r = await reply(t, content);
  assert.match(r.text, /^\*\*Started\.\*\*/, content);
  return r;
};
const task = (t: Host, key: string, tracker: string) => { t.world.bb.tasks[key] = { id: `tsk_${key}`, tracker, threads: [] }; };
/** The Discord channel id of the channel record, written straight to the database, as a save of the record would leave it. */
const pointChannelAt = (t: Host, discordChannelId: string) => {
  const row = t.rows<{ body: string }>("SELECT body FROM intake_channels WHERE id='factory'")[0]!;
  t.database().prepare("UPDATE intake_channels SET body=? WHERE id='factory'").run(JSON.stringify({ ...JSON.parse(row.body) as object, discordChannelId }));
};
/** Makes BB's machine list wait: `reached` resolves once a read of it is waiting, and `release` lets every read answer. */
function hold(t: Host) {
  let release!: () => void;
  let waiting = false;
  const wait = new Promise<void>(r => { release = r; });
  t.world.bb.hostsGate = () => { waiting = true; return wait; };
  return { reached: () => until(() => waiting), release: () => { t.world.bb.hostsGate = null; release(); } };
}
/** Holds a request at the start's first read of BB's machines, lets `change` happen, then lets the read answer. */
async function heldAcross(t: Host, content: string, change: (t: Host) => void | Promise<void>) {
  const held = hold(t);
  const m = t.send({ content });
  await held.reached().catch(() => assert.fail(`"${content}" never reached the start's read of BB: ${stateOf(t, m)?.state} ${stateOf(t, m)?.detail} ${t.repliesIn(m)[0] ?? ''}`));
  assert.equal(stateOf(t, m)?.state, 'handling', 'the request is held at the read, past admission and routing');
  await change(t);
  held.release();
  await settled(t, m);
  await until(() => t.repliesIn(m).length >= 1);
  return { m, text: t.repliesIn(m)[0]! };
}
const jevSure = () => Response.json({ model: 'jev-1.14.0', answers: {
  work: { type: 'choice', choice: 'chore', confidence: 0.97, probabilities: { chore: 0.97, 'ui-small': 0.03 } },
  intent: { type: 'choice', choice: 'request', confidence: 0.97, probabilities: { request: 0.97, question: 0.02, chatter: 0.01 } },
  needs_decision: { type: 'noul', noul: 0.02 }, production: { type: 'noul', noul: 0.01 },
}, usage: { input_tokens: 40, output_tokens: 0 } });

test('a start needs the owner\'s own message, an explicit work tag and one word of the owner\'s own, and nothing judges what the words mean: a title starts a run, a reference alone or a message with no tag does not (cut read 3, read 1 finding 7; NM-3573, A)', async () => {
  // No word of the owner's own: tags, mentions, links, code, reference tokens, and the labels that stand beside a reference.
  const nothing = [
    '', '<@111111111111111111>', '@someone', '\u{1F527} :wrench:', 'https://example.test/logs/47', '<https://example.test/logs/47>', 'example.test/issues/47', '[Build log](https://example.test/logs/47)',
    '`#47`', '#47', '47', 'NM-9', 'nm9', 'v2.3.1', 'src/app/page.tsx:12', 'example/widget#47', 'abc1234', 'deadbeefcafe', '#47–#49',
    'PR 47', 'PR #47', 'pull request #47', 'Pull Request #47.', 'pull-request #47', 'merge request 4 and 5', 'issue #47', 'commit abc1234', 'commit `abc1234`', 'the PR 47', 'PRs 47 to 49', 'PR #47 and PR #48',
    'pull request `#47`', 'GitHub PR example/widget#47', 'pull requests #47–#49', 'pull requests #47 – #49', '#47 on GitHub', 'issue: #47', 'task NM-9', '(PR 47)', '**PR 47**', 'a commit in the repo example/widget',
    // The one word straight before a number standing alone is the number's name, whatever the word.
    'nm 9', 'the nm 9', 'widget 47', 'fix 47', 'review #47', 'build 4471', 'release 2.3',
  ];
  for (const text of nothing) assert.equal(hasRequest(text), false, `"${text}" has no word of the owner's own`);
  // One word of the owner's own, whatever it says and wherever it stands.
  const words = [
    // Read 3's three: a title, a title after a reference, and a sentence that asks for nothing. Each is the owner's own text.
    'Login fix', 'Pull request #47: Login fix', 'I want nothing changed',
    'the login page is broken on mobile', 'please', 'thanks!', 'hi', 'x', 'open PR 47', 'PR 47 please', 'PR 47 fix', 'widget PR 47', 'see pull request #47', 'pull request #47 by alice', 'draft PR 47',
    'fix issue 47', 'review #47 today', 'merge PR 47', 'pull PR 47', 'set the limit to 30', 'Login fix 47', 'fix 47 files', '<@111111111111111111> fix https://example.test/logs/47',
    // A label that touches no reference is a word like any other.
    'PR', 'the issue', 'commit the fixtures', 'release', 'pull request', 'the latest commit', '"Login fix"', '“Login fix”',
  ];
  for (const text of words) assert.equal(hasRequest(text), true, `"${text}" has a word of the owner's own`);

  const t = await live({ typesafeApiKey: JEV_KEY });
  try {
    t.http.control.respond = call => (call.path === '/v1/systemone' ? jevSure() : undefined);
    // A title, typed with its tag, starts a run, as typing it in BB would.
    for (const content of ['Login fix #chore', 'Pull request #47: Login fix #chore', 'I want nothing changed #chore', 'the login page is broken #chore', 'open PR 47 #chore', 'Login fix work:chore']) {
      const r = await started(t, content);
      assert.match(r.text, /^\*\*Started\.\*\* chore → /, content);
    }
    assert.equal(t.world.spawns.length, 6);
    // A reference alone, a mention alone or a tag alone: the dry reply, in words that say nothing about an instruction.
    for (const content of ['pull request #47 #chore', 'pull request `#47` #chore', 'GitHub PR example/widget#47 #chore', 'pull requests #47–#49 #chore', `<@${PETER}> #chore`, '#chore', 'https://example.test/logs/47 #chore', 'nm 9 #chore', 'commit abc1234 #chore']) {
      const r = await reply(t, content);
      assert.match(r.text, /^\*\*Dry run\.\*\* It has no word of your own\. [^\n]* Nothing was started\. Send it again with at least one word of your own; a short title is enough\.\n/, content);
      assert.doesNotMatch(r.text, /instruction|verb/i, content);
    }
    // No tag: the classifier is sure it is a chore, and still nothing starts. The same words with the tag start.
    for (const content of ['Tidy the fixture records', 'Login fix']) {
      const r = await reply(t, content);
      assert.match(r.text, /^\*\*Dry run\.\*\* It carries no work tag, so nothing was started\. [^\n]*\nRoute: chore → /, content);
    }
    assert.equal(t.world.spawns.length, 6, 'nothing but the six tagged titles started');
    await started(t, 'Tidy the fixture records #chore');
  } finally { await t.stop(); }
});

test('the Started reply goes to the request\'s own thread and nowhere else: a channel record that moved while the start was in flight, and moved back before the reply was sent, sends nothing into the channel itself (cut read 3, P1)', async () => {
  const ELSEWHERE = '555555555555555555';
  const t = await live();
  try {
    let release!: () => void;
    t.world.bb.hold = new Promise<void>(r => { release = r; });
    const m = t.send({ content: 'Tidy the fixture records #chore' });
    await until(() => t.world.spawns.length === 1);
    // The reply is not sent until the record is back: the delivery service is stopped across the commit.
    t.abortService('deliver');
    pointChannelAt(t, ELSEWHERE);
    t.world.bb.hold = null;
    release();
    await settled(t, m);
    assert.equal(stateOf(t, m)!.state, 'started', stateOf(t, m)!.detail);
    // The reply as it was queued: bound for the thread under the request, with the thread still to be opened under it.
    const queued = t.rows<{ notice: string }>("SELECT notice FROM notices WHERE status='pending'").map(r => JSON.parse(r.notice) as { payload?: { write?: { kind: string; threadId: string; under: { channelId: string } | null } } });
    const writes = queued.map(n => n.payload?.write).filter(w => w?.kind === 'thread');
    // One reply, queued in both forms (full and summary): the form the channel shows is the one sent.
    assert.equal(writes.length, 2, 'one reply is queued, in its two forms');
    for (const w of writes) {
      assert.equal(w!.threadId, m, 'bound for the request\'s own thread');
      assert.equal(w!.under?.channelId, CH, 'which is opened under the request, in its channel');
    }
    pointChannelAt(t, CH);
    await t.restart();
    await until(() => t.http.replies().some(r => /^\*\*Started\.\*\*/.test(r.content)), 8000);
    const posts = t.http.replies().filter(r => /^\*\*Started\.\*\*/.test(r.content));
    assert.deepEqual(posts.map(r => r.thread), [m], 'one Started reply, in the request\'s thread');
    assert.deepEqual(t.http.replies().filter(r => r.thread === CH || r.thread === ELSEWHERE), [], 'nothing was posted in a channel itself');
    assert.deepEqual(t.http.threads().map(c => c.path), [`/channels/${CH}/messages/${m}/threads`], 'the thread was opened under the request');
  } finally { await t.stop(); }

  // The record moved and not moved back: the reply is not sent at all. It is never sent somewhere else instead.
  const u = await live();
  try {
    let release!: () => void;
    u.world.bb.hold = new Promise<void>(r => { release = r; });
    const m = u.send({ content: 'Tidy the fixture records #chore' });
    await until(() => u.world.spawns.length === 1);
    pointChannelAt(u, ELSEWHERE);
    u.world.bb.hold = null;
    release();
    await settled(u, m);
    await until(() => u.rows<{ n: number }>("SELECT count(*) AS n FROM notices WHERE status IN ('pending','sending')")[0]!.n === 0, 8000);
    assert.deepEqual(u.http.replies(), [], 'nothing was posted anywhere');
    assert.deepEqual(u.http.threads(), [], 'and no thread was asked for');
  } finally { await u.stop(); }
});

test('the bot posts in threads only: whatever queued it, a message bound for an id that is a channel is not sent, and one bound for a thread is (cut read 3, P1, the class)', async () => {
  const { bb, harness } = createFakePluginHost({ pluginId: 'discord-notifications' });
  try {
    const db = openDatabase(bb);
    const calls: string[] = [];
    const fetch = (async (url: string | URL, init?: RequestInit) => {
      calls.push(`${init?.method ?? 'GET'} ${new URL(String(url)).pathname.replace('/api/v10', '')}`);
      return Response.json({ id: '9001', channel_id: '600' });
    }) as typeof globalThis.fetch;
    const CHANNEL = '500000000000000000';
    const THREAD = '600000000000000000';
    const bot = botTransport({
      token: 'MTIzNDU2Nzg5MDEyMzQ1Njc4.GfAKE1.bot-token-value-for-tests-only-0123', limiter: createLimiter(db), fetch, isChannel: id => id === CHANNEL,
      capabilities: { runRoot: 'channel-message', threadFromMessage: true, reactions: false, maxFileBytes: LIMITS.fileBytes },
    });
    const delivery = createDiscordDelivery(bb, createOutbox(bb, seal), { resolve: () => bot, seal });
    const into = (threadId: string): DiscordPayload => ({ part: 0, write: { kind: 'thread', threadId, under: null }, body: { content: '**Started.**', allowed_mentions: { parse: [], users: [] } }, files: [], rootReaction: null });
    delivery.postPayloads('to-channel', 'event:to-channel', 'bot', [into(CHANNEL)], new Map());
    delivery.postPayloads('to-thread', 'event:to-thread', 'bot', [into(THREAD)], new Map());
    const signal = new AbortController().signal;
    for (let item = delivery.queue.next(Date.now()); item; item = delivery.queue.next(Date.now())) await delivery.queue.deliver(item, bot, signal, () => Date.now());
    assert.deepEqual(calls, [`POST /channels/${THREAD}/messages`], 'nothing was sent to the channel');
    assert.deepEqual(delivery.queue.status('to-channel').map(r => r.status), ['failed']);
    assert.deepEqual(delivery.queue.status('to-thread').map(r => r.status), ['sent']);
  } finally { await harness.lifecycle.dispose(); }
});

test('a project: name means the project that has the name when the start is made: a name given to another project while the request waited starts nothing, and BB\'s projects are read at the gate, not taken from a list kept earlier (cut read 3, P1)', async () => {
  const t = await live({}, { otherProjectIds: ['proj_other'] });
  try {
    await t.setPerson(PETER, { projectIds: ['proj_npi', 'proj_other'] });
    t.world.bb.projects = [{ id: 'proj_npi', name: 'fixture' }, { id: 'proj_other', name: 'other' }];
    t.ageCaches();
    // While it is the name of proj_npi, the request is routed to proj_npi. Then the name goes to proj_other.
    const readsBefore = t.world.bb.projectCalls;
    const waited = await heldAcross(t, 'Tidy the fixture records project:fixture #chore', () => {
      t.world.bb.projects = [{ id: 'proj_npi', name: 'fixture-old' }, { id: 'proj_other', name: 'fixture' }];
    });
    assert.deepEqual(t.world.spawns, [], 'nothing started in the project that had the name before');
    assert.match(waited.text, /^\*\*Not started\.\*\* [^\n]*the request no longer routes the same way; send it again/);
    // Once to classify it, and once in each of the two readings a start makes just before its gate.
    assert.equal(t.world.bb.projectCalls, readsBefore + 3, 'BB\'s projects were read again for the start, in both readings');
    // Sent again at once, with no wait for any kept list to age: it starts in the project that has the name now.
    await started(t, 'Tidy the fixture records project:fixture #chore');
    assert.deepEqual(spawned(t).map(s => s.projectId), ['proj_other']);

    // A project BB no longer lists, and a project list BB cannot give: nothing starts.
    const gone = await heldAcross(t, 'Tidy the other fixture records project:fixture #chore', () => { t.world.bb.projects = [{ id: 'proj_npi', name: 'fixture-old' }]; });
    assert.match(gone.text, /^\*\*Not started\.\*\*/);
    t.world.bb.projects = [{ id: 'proj_npi', name: 'fixture-old' }, { id: 'proj_other', name: 'fixture' }];
    t.ageCaches();
    const unread = await heldAcross(t, 'Tidy the last fixture records project:fixture #chore', () => { t.world.bb.projectsDown = true; });
    assert.match(unread.text, /^\*\*Not started\.\*\* BB's project list could not be read/);
    assert.equal(t.world.spawns.length, 1);
    // The control: nothing changes while it waits, and it starts.
    t.world.bb.projectsDown = false;
    const same = await heldAcross(t, 'Tidy the fixture notes project:fixture #chore', () => undefined);
    assert.match(same.text, /^\*\*Started\.\*\*/);
    assert.deepEqual(spawned(t).map(s => s.projectId), ['proj_other', 'proj_other']);
  } finally { await t.stop(); }
});

test('a task: tag decides the project before anything is checked against one: a free task in a project the channel lists second starts there with no project: tag, on the owner\'s access to that project (cut read 3, P1)', async () => {
  const t = await live({}, { otherProjectIds: ['proj_other'] });
  try {
    // The owner may work in the task's project, and not in the channel's own.
    await t.setPerson(PETER, { projectIds: ['proj_other'] });
    task(t, 'OT-9', 'trk_ot');
    task(t, 'OT-10', 'trk_ot');
    task(t, 'NM-7', 'trk_nm');
    await started(t, 'Tidy the fixture records task:OT-9 #chore');
    assert.deepEqual(spawned(t).map(s => s.projectId), ['proj_other']);
    // The same check, against the task's project, refuses a task in the project the owner may not work in.
    const own = await reply(t, 'Tidy the fixture records task:NM-7 #chore');
    assert.match(own.text, /^\*\*No route\.\*\* Nothing was started\.\n\n- [^\n]* may not start work in project proj_npi(\n +Mention @factory-bot in your answer or any new message; here I read only messages that mention me\.)?$/);
    // With no task the request is in the channel's own project, as before.
    const untagged = await reply(t, 'Tidy the fixture records #chore');
    assert.match(untagged.text, /may not start work in project proj_npi/);
    // A task that moved to another project while the request waited no longer routes the same way.
    await t.setPerson(PETER, { projectIds: ['proj_npi', 'proj_other'] });
    const moved = await heldAcross(t, 'Tidy the other fixture records task:OT-10 #chore', () => { t.world.bb.trackers.find(k => k.id === 'trk_ot')!.linkedBbProjectId = 'proj_npi'; });
    assert.match(moved.text, /^\*\*Not started\.\*\* [^\n]*send it again/);
    assert.equal(t.world.spawns.length, 1);
  } finally { await t.stop(); }

  // A task in a project the channel does not use at all: refused where the request is routed, by the task's project.
  const u = await live();
  try {
    task(u, 'OT-9', 'trk_ot');
    const r = await reply(u, 'Tidy the fixture records task:OT-9 #chore');
    assert.match(r.text, /^\*\*No route\.\*\* Nothing was started\.\n\n- task: names a task in project proj_other, which #factory does not use(\n +Mention @factory-bot in your answer or any new message; here I read only messages that mention me\.)?$/);
    assert.deepEqual(u.world.spawns, []);
  } finally { await u.stop(); }
});

test('the skill and the README say what the code does: the owner\'s text reaches the run as typed because a message the sealer changed starts none, and nowhere is the floor said to look for an instruction (cut read 3, P1; NM-3610, A)', async () => {
  const skill = readFileSync(new URL('../skills/discord-notifications/SKILL.md', import.meta.url), 'utf8').replace(/\s+/g, ' ');
  const readme = readFileSync(new URL('../README.md', import.meta.url), 'utf8').replace(/\s+/g, ' ');
  const replies = readFileSync(new URL('../src/bot/replies.ts', import.meta.url), 'utf8');
  // The promise read 3 found, and every other sentence that put a seal on the brief.
  for (const text of [skill, readme]) {
    assert.doesNotMatch(text, /same seal is on a run's brief/i);
    assert.doesNotMatch(text, /keeps its path and loses the rest, on any host/i);
    assert.doesNotMatch(text, /before it is classified, stored or quoted\./i);
  }
  // Since NM-3610 (A) there is one text, the stored one, and a brief holds it only when the sealer changed nothing.
  for (const text of [skill, readme]) {
    assert.match(text, /This message has a link or text the bot redacts, so it cannot start a run\. Send it again without that part\./);
    assert.match(text, /A refusal names the key and never the value/);
    assert.doesNotMatch(text, /the brief is not sealed|Nothing is redacted on the way to the run|The one text that is not sealed|held in memory from arrival|read from the message as it was typed/);
  }
  assert.match(skill, /A message reaches a brief only when the sealer changed nothing in it, so the stored text is the typed one\./);
  assert.match(skill, /The plugin holds no second copy of a message, in memory or on disk/);
  assert.match(readme, /A message the sealer changed never starts a run, whatever it changed/);
  // The floor is one word of the owner's own. Nothing says it looks for an instruction.
  for (const text of [skill, readme, replies]) assert.doesNotMatch(text, /used as an instruction|instruction position|read as an instruction|verb from the plugin's list|says what to do/i);
  assert.match(skill, /at least one word of the owner's own\. That is the whole floor\./);

  // And the code does what they say: a link the sealer leaves alone reaches the run's brief as typed, and no part of it reaches Discord.
  const t = await live();
  try {
    const link = 'https://media.example.test/fixtures/shot.png?hdnts=exp=1999999999~acl=/fixtures/*~hmac=0123456789abcdef0123456789abcdef';
    const r = await started(t, `Check the fixture at ${link} #chore`);
    const brief = JSON.stringify(t.world.spawns[0]);
    assert.ok(brief.includes(link), 'the brief quotes the link as typed, query and all');
    assert.doesNotMatch(t.http.replies().map(x => x.content).join('\n') + r.text, /hdnts|media\.example\.test/);
  } finally { await t.stop(); }
});
