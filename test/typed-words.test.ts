/**
 * FV-60 (NM-3890) and FV-67 (NM-3935): `status`, `mine`, `help` and `workload` typed at Claudia.
 * Each word is answered from what is read now, for the sender: the owner sees every run and every
 * person, a collaborator only their own. A request that uses one of the words is a request like any
 * other and still starts a run. Driven through the fake BB, the fake gateway and the fake Discord
 * HTTP side, with Factory's `workload_get` faked where a test needs it.
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createFakePluginHost } from '@get-bb/plugin-sdk/testing';
import { render, renderSummary, wordReply, MAX_FIXED_REPLY } from '../src/bot/replies.ts';
import { createAnswers, type AnswerDeps } from '../src/bot/answers.ts';
import type { StartRecord } from '../src/bot/starts.ts';
import type { Person } from '../src/intake/people.ts';
import { MAX_LINE, renderCountLine, renderRunLine, renderWorkloadLine, wordOf, type Stand } from '../src/bot/words.ts';
import { BOT_USER } from './fakes/discord.ts';
import { AK, CH, NO_RECORD, PETER, hostSetup, until, type Host } from './fakes/host.ts';

const setup = hostSetup(createFakePluginHost as never);
const GUILD = '987000000000000001';
const live = (settings: Record<string, string | number | boolean> = {}) =>
  setup({ discordStarts: true, discordCollaboratorStarts: true, discordSteering: true, startsAtOnce: 6, startsPerDay: 20, ...settings },
    { runsAtOnce: 6, perUserDailyCap: 10, allowedUserIds: [PETER, AK, NO_RECORD] }, { live: true, steer: true, repliesMs: 15, cardsMs: 25, cardDebounceMs: 20 });

const say = (t: Host, content: string, author: string) => t.send({ content, author: { id: author }, channel_id: CH });
async function answer(t: Host, content: string, author: string): Promise<string> {
  const id = say(t, content, author);
  await until(() => t.repliesIn(id).length > 0);
  // The formatter sets a bold heading apart with a blank line; the lines are what count.
  return t.repliesIn(id).join('\n').split('\n').filter(line => line.trim() !== '').join('\n');
}
async function startAs(t: Host, author: string, content: string) {
  const id = say(t, content, author);
  await until(() => t.repliesIn(id).length > 0);
  assert.match(t.repliesIn(id)[0]!, /^\*\*Started\.\*\*/, content);
  await until(() => t.rows('SELECT 1 FROM bot_starts WHERE request_id=? AND run_thread_id IS NOT NULL', id).length === 1);
  return { id, run: t.world.bb.threads.at(-1)! };
}
async function withGuild(t: Host) {
  t.gw.dispatch('GUILD_CREATE', { id: GUILD, name: 'Factory', owner_id: BOT_USER.id, roles: [], channels: [{ id: CH, type: 0, name: 'factory' }] });
  await until(() => !!t.database().prepare('SELECT 1 FROM bot_directory WHERE key=?').get(`guild:${GUILD}`));
}

// ── The words ─────────────────────────────────────────────────────────────────────────────────────

test('a word is the word by itself, in any case, with at most one closing mark', () => {
  for (const [text, word] of [['status', 'status'], [' Status ', 'status'], ['MINE', 'mine'], ['help?', 'help'], ['workload.', 'workload']] as const) assert.equal(wordOf(text), word, text);
  for (const text of ['status page is broken, fix it', 'my status', 'mine field #chore', 'help me fix the login', 'workload chart #ui', 'status??', '', '#status']) assert.equal(wordOf(text), null, text);
});

test('reply lines pass the length test, whatever their values', () => {
  const longId = '1'.repeat(20);
  const stands: Stand[] = ['working', 'waiting', 'done', 'failed', 'stopped', 'unconfirmed', 'cleared', 'unknown'];
  const lines = [
    ...stands.map(stand => renderRunLine({ title: 'x'.repeat(500), stand, link: { guildId: longId, threadId: longId } })),
    ...stands.map(stand => renderRunLine({ title: 'Fix the login copy', stand, link: null })),
    renderWorkloadLine({ you: false, name: 'Bartholomew Featherstonehaugh-Smythe', runs: { seen: 'here', open: 999_999, waiting: 999_999 }, prs: { draft: 999_999, ready: 999_999, why: null }, movedAt: 0, now: 9e15 }),
    renderWorkloadLine({ you: false, name: 'n'.repeat(32), runs: { seen: 'not-visible', open: null, waiting: null }, prs: { draft: null, ready: null, why: 'no-login' }, movedAt: 1, now: 2 }),
    renderWorkloadLine({ you: true, name: '', runs: { seen: 'unknown', open: null, waiting: null }, prs: { draft: null, ready: null, why: 'unavailable' }, movedAt: null, now: 2 }),
    ...(['more-runs', 'elsewhere', 'unread', 'more-people'] as const).map(what => renderCountLine({ n: 999_999, what })!),
    ...wordReply([{ say: 'workload-all' }], ['GitHub (gh is not signed in on the machine that reads it)'.repeat(5)]).full,
  ];
  assert.equal(MAX_LINE, MAX_FIXED_REPLY);
  for (const line of lines) {
    assert.ok(line.length <= MAX_LINE, `${line.length}: ${line}`);
    assert.ok(!line.includes('\n'), line);
  }
});

test('a name not shaped like a name and a link not made of snowflakes are not shown', () => {
  const named = (name: string) => renderWorkloadLine({ you: false, name, runs: { seen: 'all', open: 1, waiting: 0 }, prs: { draft: 0, ready: 0, why: null }, movedAt: null, now: 1 });
  assert.equal(named('<@&123> everyone'), '- 123 everyone: 1 run, no open PRs');
  assert.equal(named('Ana (QA)'), '- Ana (QA): 1 run, no open PRs');
  assert.equal(named('<>@/'), '- (unnamed): 1 run, no open PRs');
  assert.match(named('A'.repeat(60)), /^- A{31}…: /);
  assert.equal(named('Ana __x__'), '- Ana x: 1 run, no open PRs');
  assert.equal(named('Jose\u0301'), '- Jos\u00e9: 1 run, no open PRs');
  assert.equal(renderRunLine({ title: 'Fix it', stand: 'working', link: { guildId: 'evil.example', threadId: '1'.repeat(18) } }), '- Working: Fix it');
  assert.equal(renderSummary([{ countLine: { n: 0, what: 'more-runs' } }]), '');
});

// ── status, mine and help ─────────────────────────────────────────────────────────────────────────

test('status and mine return the sender\'s runs, the owner\'s status returns everyone\'s, and nothing of someone else\'s reaches a collaborator', async () => {
  const t = await live();
  try {
    await withGuild(t);
    const ak = await startAs(t, AK, 'Fix the marketing test #chore');
    const peter = await startAs(t, PETER, 'Tidy the onboarding copy #chore');

    const akStatus = await answer(t, 'status', AK);
    assert.match(akStatus, /^\*\*Your open runs from Discord\.\*\*/);
    assert.match(akStatus, new RegExp(`- Working: Fix the marketing test · https://discord\\.com/channels/${GUILD}/${ak.id}`));
    assert.doesNotMatch(akStatus, /onboarding/);

    const ownerStatus = await answer(t, 'status', PETER);
    assert.match(ownerStatus, /^\*\*Open runs from Discord\.\*\*/);
    assert.match(ownerStatus, /Fix the marketing test/);
    assert.match(ownerStatus, new RegExp(`Tidy the onboarding copy · https://discord\\.com/channels/${GUILD}/${peter.id}`));

    assert.doesNotMatch(await answer(t, 'mine', PETER), /marketing/);
    // AK's run asks a question, then Peter's finishes and AK's fails: status and mine follow BB.
    t.world.bb.interactions[ak.run.id] = [{ id: 'int_1', status: 'pending', payload: { kind: 'other' } }] as never;
    assert.match(await answer(t, 'status', AK), /- Waiting: Fix the marketing test/);
    t.world.bb.interactions[ak.run.id] = [];
    await t.emit('thread.idle', peter.run.id);
    await t.emit('thread.failed', ak.run.id);
    assert.match(await answer(t, 'status', AK), /^\*\*Your open runs from Discord\.\*\* None right now\.$/);
    assert.match(await answer(t, 'status', PETER), /None right now/);
    const akMine = await answer(t, 'Mine', AK);
    assert.match(akMine, /^\*\*Your last runs from Discord\.\*\*\n- Failed: Fix the marketing test/);
    assert.doesNotMatch(akMine, /onboarding/);
    assert.match(await answer(t, 'mine', PETER), /- Done: Tidy the onboarding copy/);
    // A word's thread holds no request: it is not bound, so Factory lists no request for it.
    const asked = say(t, 'status', AK);
    await until(() => t.repliesIn(asked).length > 0);
    assert.equal(t.rows('SELECT 1 FROM bot_threads WHERE discord_thread_id=?', asked).length, 0);
  } finally {
    await t.stop();
  }
});

test('a message that only contains the word as part of a request still starts a run', async () => {
  const t = await live();
  try {
    const before = t.world.spawns.length;
    await startAs(t, AK, 'status page shows the wrong date #chore');
    await startAs(t, PETER, 'help text on the login form is wrong #chore');
    assert.equal(t.world.spawns.length, before + 2);
  } finally {
    await t.stop();
  }
});

test('help is three lines on how to ask, steer and stop, and a run\'s thread keeps a bare word for the run', async () => {
  const t = await live();
  try {
    const help = (await answer(t, 'help', AK)).split('\n');
    assert.equal(help.length, 3);
    assert.match(help[0]!, /^\*\*Ask:\*\*/);
    assert.match(help[1]!, /^\*\*Steer:\*\*/);
    assert.match(help[2]!, /^\*\*Stop:\*\*/);
    for (const line of help) assert.ok(line.length <= MAX_LINE);

    const ak = await startAs(t, AK, 'Fix the marketing test #chore');
    // In the run's thread a bare word is a reply to the run; mentioning the bot asks the bot.
    const before = t.world.sends.length;
    t.send({ content: 'status', author: { id: AK }, channel_id: ak.id, mentions: [] });
    await until(() => t.world.sends.length > before);
    const sent = t.world.sends.length;
    t.send({ content: 'status', author: { id: AK }, channel_id: ak.id });
    await until(() => t.repliesIn(ak.id).some(r => r.startsWith('**Your open runs from Discord.**')));
    assert.equal(t.world.sends.length, sent, 'the mention went to the bot, not the run');
  } finally {
    await t.stop();
  }
});

// ── workload ──────────────────────────────────────────────────────────────────────────────────────

type Asked = { people: { id: string; name: string; githubLogin: string | null; owner: boolean }[] };
const NOW = 1_800_000_000_000;
const person = (p: Asked['people'][number], extra: Record<string, unknown> = {}) => ({
  id: p.id, name: p.name, githubLogin: p.githubLogin, owner: p.owner,
  runs: { seen: p.owner ? 'all' : 'here', open: 2, waiting: 1, items: [] },
  prs: { draft: 1, ready: 3, why: null, items: [] },
  lastMovedAt: NOW - 2 * 60 * 60_000,
  ...extra,
});

test('workload gives the owner a line per person and a collaborator only their own, from Factory', async () => {
  const t = await live();
  const calls: Asked[] = [];
  // Factory answers for everyone it is asked about, and for someone it was not: only the asker's line may show.
  t.world.bb.factory = { workload_get: input => { const asked = input as unknown as Asked; calls.push(asked); return { now: NOW, unavailable: [], people: [...asked.people.map(p => person(p)), person({ id: PETER, name: 'Peter', githubLogin: null, owner: true })] }; } };
  try {
    const owner = (await answer(t, 'workload', PETER)).split('\n');
    assert.equal(owner[0], '**Workload.** Open runs and pull requests per person.');
    assert.deepEqual(calls[0]!.people.map(p => [p.id, p.owner]), [[PETER, true], [AK, false]]);
    assert.ok(owner.includes('- You: 2 runs (1 waiting), 3 PRs + 1 draft · moved 2h ago'), owner.join('\n'));
    assert.ok(owner.includes('- AK: 2 runs here (1 waiting), 3 PRs + 1 draft · moved 2h ago'), owner.join('\n'));

    const ak = (await answer(t, 'workload', AK)).split('\n');
    assert.deepEqual(calls[1]!.people.map(p => [p.id, p.owner]), [[AK, false]]);
    assert.deepEqual(ak, ['**Your workload.** Open runs and pull requests.', '- You: 2 runs here (1 waiting), 3 PRs + 1 draft · moved 2h ago']);
    for (const line of [...owner, ...ak]) assert.ok(line.length <= MAX_LINE, line);
  } finally {
    await t.stop();
  }
});

test('workload names an unavailable source and shows its count as unknown, and a person Factory cannot see as not visible', async () => {
  const t = await live();
  t.world.bb.factory = { workload_get: input => ({
    now: NOW,
    unavailable: ['GitHub (gh is not signed in)'],
    people: (input as unknown as Asked).people.map(p => person(p, p.owner ? { prs: { draft: null, ready: null, why: 'unavailable', items: [] } } : { runs: { seen: 'not-visible', open: null, waiting: null, items: [] }, prs: { draft: null, ready: null, why: 'unavailable', items: [] }, lastMovedAt: null })),
  }) };
  try {
    const lines = (await answer(t, 'workload', PETER)).split('\n');
    assert.ok(lines.includes('- You: 2 runs (1 waiting), PRs unknown · moved 2h ago'), lines.join('\n'));
    assert.ok(lines.includes('- AK: runs not visible here, PRs unknown'), lines.join('\n'));
    assert.ok(lines.some(l => /not visible here, which is not the same as idle/.test(l)));
    assert.ok(lines.includes('Some sources could not be read, so their counts show as unknown.'));
    assert.ok(lines.includes('Not read: GitHub (gh is not signed in)'));
    assert.ok(!lines.some(l => /\b0 (runs|PRs)\b/.test(l)), 'nothing unknown reads as zero');
  } finally {
    await t.stop();
  }
});

test('workload with no Factory says Factory did not answer, and a summary channel shows no source by name', async () => {
  const t = await live();
  try {
    assert.match(await answer(t, 'workload', AK), /^\*\*Workload\.\*\* Factory did not answer/);
    t.world.bb.factory = { workload_get: input => ({ now: NOW, unavailable: ['GitHub (a reason with words in it)'], people: (input as unknown as Asked).people.map(p => person(p)) }) };
    await t.setChannel({ level: 'summary' });
    const summary = await answer(t, 'workload', AK);
    assert.match(summary, /Some sources could not be read/);
    assert.doesNotMatch(summary, /a reason with words/);
  } finally {
    await t.stop();
  }
});

// ── The answers on their own, against small fakes ─────────────────────────────────────────────────

const OWNER = '100000000000000001';
const BEA = '100000000000000002';
const CAL = '100000000000000003';
const record = (n: number, over: Partial<StartRecord> = {}): StartRecord => ({
  requestId: String(1_400_000_000_000_000_000n + BigInt(n)), channel: 'factory', authorId: BEA, state: 'confirmed', runThreadId: `thr_run${n}`,
  title: `Request ${n}`, sentAt: 1_000_000 - n, ...over,
} as StartRecord);
function answersWith(records: StartRecord[], extra: Partial<AnswerDeps> = {}) {
  const reads: string[] = [];
  const answers = createAnswers({
    starts: { recent: limit => records.slice(0, limit) },
    store: { thread: () => null, childThread: () => null },
    stand: async runId => { reads.push(runId); return 'working'; },
    guildOf: () => null,
    people: {
      get: id => (id === BEA ? { discordUserId: BEA, name: 'Bea', githubLogin: 'bea' } as Person : null),
      list: () => [{ discordUserId: BEA, name: 'Bea', githubLogin: 'bea' }, { discordUserId: CAL, name: 'Cal', githubLogin: null }] as Person[],
    },
    ...extra,
  });
  const text = async (word: 'status' | 'mine' | 'workload', authorId: string, level: 'full' | 'summary' = 'full') =>
    render(await answers.answer(word, { authorId, owner: OWNER, channel: 'factory' }, new AbortController().signal), level).split('\n').filter(Boolean);
  return { text, reads };
}

test('status names runs from this channel, counts the others, lists a start BB has not confirmed, and says how many it did not check', async () => {
  const records = [
    record(1, { channel: 'elsewhere', title: 'Private thing' }),
    record(2, { state: 'unknown', runThreadId: null, title: 'Unconfirmed one' }),
    record(3, { state: 'cleared', runThreadId: null, title: 'Cleared one' }),
    ...Array.from({ length: 105 }, (_, i) => record(10 + i)),
    record(200, { authorId: CAL, title: 'Cal run' }),
  ];
  const { text, reads } = answersWith(records);
  const bea = await text('status', BEA);
  assert.ok(bea.includes('- Not confirmed: Unconfirmed one'), bea.join('\n'));
  assert.ok(!bea.some(l => /Private thing|Cleared one|Cal run/.test(l)));
  assert.ok(bea.includes('1 more run in other channels.'), bea.join('\n'));
  assert.ok(bea.includes('6 older runs not checked.'), bea.join('\n'));
  assert.equal(reads.length, 100, 'at most 100 reads of BB');
  assert.equal(bea.filter(l => l.startsWith('- ')).length, 10);
  const owner = await text('status', OWNER);
  assert.ok(owner[0]!.startsWith('**Open runs from Discord.**'));
  assert.ok(!owner.some(l => /Private thing/.test(l)), 'a title from another channel is never shown');
});

test('mine is the sender\'s last five, from every channel, and says so when there are none', async () => {
  const { text } = answersWith([record(1, { channel: 'elsewhere' }), ...Array.from({ length: 7 }, (_, i) => record(10 + i))]);
  const lines = await text('mine', BEA);
  assert.equal(lines.filter(l => l.startsWith('- ')).length + (lines.includes('1 more run in other channels.') ? 1 : 0), 5);
  assert.deepEqual(await text('mine', CAL), ['**Your last runs from Discord.** You have started none from Discord in the last 30 days.']);
});

test('workload shows a line for each person asked and no one else, unknown for someone Factory left out, and source names to the owner only', async () => {
  const asked: unknown[] = [];
  const workload: AnswerDeps['workload'] = async input => {
    asked.push(input);
    return { now: NOW, unavailable: ['GitHub pull requests past the first 100 in acme/secret-repo'], people: [
      person({ id: OWNER, name: 'x', githubLogin: null, owner: true }),
      person({ id: '100000000000000999', name: 'Stranger', githubLogin: null, owner: false }),
      { id: BEA, name: 'Bea', runs: 'broken' },
    ] };
  };
  const { text } = answersWith([], { workload });
  const owner = await text('workload', OWNER);
  assert.ok(owner.includes('- Bea: runs unknown, PRs unknown'), owner.join('\n'));
  assert.ok(owner.includes('- Cal: runs unknown, PRs unknown'), owner.join('\n'));
  assert.ok(!owner.some(l => /Stranger/.test(l)));
  assert.ok(owner.some(l => /secret-repo/.test(l)), 'the owner sees which source');
  const bea = await text('workload', BEA);
  assert.deepEqual((asked[1] as Asked).people.map(p => p.id), [BEA]);
  assert.ok(bea.includes('Some sources could not be read, so their counts show as unknown.'));
  assert.ok(!bea.some(l => /secret-repo/.test(l)), 'a collaborator is not told which source');
  const summary = await text('workload', OWNER, 'summary');
  assert.ok(!summary.some(l => /secret-repo/.test(l)));
});

test('a count too large for a line is shown as 9999+ and no line passes the cap', () => {
  const line = renderWorkloadLine({ you: false, name: 'n'.repeat(32), runs: { seen: 'here', open: Number.MAX_SAFE_INTEGER, waiting: Number.MAX_SAFE_INTEGER }, prs: { draft: Number.MAX_SAFE_INTEGER, ready: Number.MAX_SAFE_INTEGER, why: null }, movedAt: 0, now: Number.MAX_SAFE_INTEGER });
  assert.ok(line.length <= MAX_LINE, line);
  assert.match(line, /9999\+ runs here \(9999\+ waiting\), 9999\+ PRs \+ 9999\+ drafts/);
});

test('a word must mention the bot, and a word with a file is a request with a file', async () => {
  const t = await live();
  try {
    await t.setChannel({ trigger: 'every' });
    const bare = t.send({ content: 'help', author: { id: AK }, channel_id: CH, mentions: [] });
    const withFile = t.send({ content: 'help', author: { id: AK }, channel_id: CH, attachments: [{ id: '1400000000000000001', filename: 'shot.png', size: 10, content_type: 'image/png', width: 4, height: 3, url: `https://cdn.discordapp.com/attachments/${CH}/1400000000000000001/file?ex=1&is=1&hm=1&`, proxy_url: `https://media.discordapp.net/attachments/${CH}/1400000000000000001/file?ex=1&is=1&hm=1&` }] });
    const asked = say(t, 'help', AK);
    await until(() => t.repliesIn(asked).length > 0);
    for (const id of [bare, withFile]) {
      await until(() => !['queued', 'handling'].includes(t.rows<{ state: string }>('SELECT state FROM bot_messages WHERE id=?', id)[0]?.state ?? 'queued'));
      assert.ok(!t.repliesIn(id).some(r => r.includes('**Ask:**')), `${id} was answered as the word`);
    }
    // The bare word was said to someone: no reply, and no one-word request started.
    assert.equal(t.rows<{ state: string }>('SELECT state FROM bot_messages WHERE id=?', bare)[0]!.state, 'ignored');
    // The word with a file went to routing as a request with a file: it was not dropped.
    assert.notEqual(t.rows<{ state: string }>('SELECT state FROM bot_messages WHERE id=?', withFile)[0]!.state, 'ignored');
    assert.deepEqual(t.repliesIn(bare), []);
    assert.equal(t.world.spawns.length, 0);
  } finally {
    await t.stop();
  }
});

test('status gives BB one deadline for all its reads, and never says none while some went unread', async () => {
  const { text } = answersWith([record(1), record(2)], { wordMs: 30, stand: (_runId, signal) => new Promise((_resolve, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true })) });
  const began = Date.now();
  const lines = await text('status', BEA);
  assert.ok(Date.now() - began < 2_000, 'the deadline ended the reads');
  assert.equal(lines[0], '**Your open runs from Discord.**');
  assert.ok(lines.includes('2 runs BB could not read just now.'), lines.join('\n'));
  assert.ok(!lines.some(l => /None right now/.test(l)));
});

test('past the newest starts read, mine and status say older ones were not read rather than none', async () => {
  const records = Array.from({ length: 5_001 }, (_, i) => record(10 + i, { authorId: OWNER, state: 'cleared', runThreadId: null }));
  const { text } = answersWith(records);
  assert.deepEqual(await text('mine', CAL), ['**Your last runs from Discord.** None among the newest starts I read.']);
  const status = await text('status', CAL);
  assert.ok(status.includes('Only the newest starts from Discord were read; older ones are not counted.'), status.join('\n'));
  assert.ok(!status.some(l => /None right now/.test(l)));
});

test('exactly as many starts as the window holds is a full window, not a cut one', async () => {
  const { text } = answersWith(Array.from({ length: 5_000 }, (_, i) => record(10 + i, { authorId: OWNER, state: 'cleared', runThreadId: null })));
  assert.deepEqual(await text('mine', CAL), ['**Your last runs from Discord.** You have started none from Discord in the last 30 days.']);
});
