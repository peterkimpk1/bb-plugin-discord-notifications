/**
 * Review read 2 of the cut (NM-3472, at 8231bed): one test per finding, each at the production
 * thresholds and each for the whole class the finding belongs to. `proof/cut-read2.sh` runs this file
 * against 8231bed with these fakes, where every one of them fails.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createFakePluginHost } from '@get-bb/plugin-sdk/testing';
import { hasRequest } from '../src/intake/parse.ts';
import { AK, CH, hostSetup, PETER, until, type Host } from './fakes/host.ts';

const setup = hostSetup(createFakePluginHost as never);
const live = (settings: Record<string, string | number | boolean> = {}, channel: Record<string, unknown> = {}) =>
  setup({ discordStarts: true, ...settings }, { startWork: ['chore', 'ui-small'], ...channel }, { live: true });

const stateOf = (t: Host, id: string) => t.rows<{ state: string; detail: string }>('SELECT state, detail FROM bot_messages WHERE id=?', id)[0];
const startRows = (t: Host) => t.rows<{ request_id: string }>('SELECT request_id FROM bot_starts');
const settled = (t: Host, id: string) => until(() => !['queued', 'handling', undefined].includes(stateOf(t, id)?.state), 8000);
const reply = async (t: Host, content: string, id?: string, channel = CH) => {
  const m = id ?? t.send({ content, channel_id: channel });
  if (id) t.gw.message({ id, author: { id: PETER }, content, channel_id: channel });
  await until(() => t.repliesIn(m).length >= 1);
  return { m, text: t.repliesIn(m)[0]! };
};
const started = async (t: Host, content: string, id?: string) => {
  const r = await reply(t, content, id);
  assert.match(r.text, /^\*\*Started\.\*\*/, content);
  return r;
};
const refused = async (t: Host, content: string, why: RegExp, id?: string) => {
  const r = await reply(t, content, id);
  assert.match(r.text, /^\*\*Not started\.\*\*/, content);
  assert.match(r.text, why, content);
  return r;
};
const task = (t: Host, key: string, threads: { threadId: string; liveStatus: string }[] = []) => {
  t.world.bb.tasks[key] = { id: `tsk_${key}`, tracker: 'trk_nm', threads: threads.map(x => ({ ...x, title: 'as BB Tasks recorded it' })) };
};
/** The Discord channel id of the channel record, written straight to the database: a record saved before anything checked the id. */
const pointChannelAt = (t: Host, discordChannelId: string) => {
  const row = t.rows<{ body: string }>("SELECT body FROM intake_channels WHERE id='factory'")[0]!;
  t.database().prepare("UPDATE intake_channels SET body=?, updated_at=updated_at+1 WHERE id='factory'").run(JSON.stringify({ ...JSON.parse(row.body) as object, discordChannelId }));
};
/** Thread-start requests the outbox made, by the channel each was made in. */
const threadCalls = (t: Host) => t.http.threads().map(c => c.path.split('/')[2]!);

/** Makes BB's machine list wait: `reached` resolves once a read of it is waiting, and `release` lets every read answer. */
function hold(t: Host) {
  let release!: () => void;
  let waiting = false;
  const wait = new Promise<void>(r => { release = r; });
  t.world.bb.hostsGate = () => { waiting = true; return wait; };
  return { reached: () => until(() => waiting), release: () => { t.world.bb.hostsGate = null; release(); } };
}

/**
 * Holds a request at the start's first read of BB's machines (the reads a start makes just before
 * it is decided), lets `change` happen, then lets the read answer. Returns the message once it settled.
 */
async function heldAcross(t: Host, content: string, change: (t: Host) => Promise<void>) {
  const held = hold(t);
  const m = t.send({ content });
  await held.reached();
  assert.equal(stateOf(t, m)?.state, 'handling', 'the request is held at the read, past admission and routing');
  await change(t);
  held.release();
  await settled(t, m);
  return m;
}

const set = (patch: Record<string, string | number | boolean>) => async (t: Host) => { await t.harness.behavior.setSettings(patch); };
const OTHER_TOKEN = 'OTg3NjU0MzIxMDk4NzY1NDMy.GoTHER.bot-token-value-for-tests-only-9876';

test('a request that waited at the last read of BB starts nothing once any fact that allowed it has changed: the token, the switch, a pause, the window, the channel record, the owner, the work type, the project, the People record, the registry, a reload (cut read 2, P0 and the untagged-project P1)', async () => {
  const facts: [string, (t: Host) => Promise<void>][] = [
    // The bot is shut off, or is another bot now.
    ['the token is removed', async t => { await set({ discordBotToken: '' })(t); await until(async () => (await t.status()).intake.bot.state === 'off'); }],
    ['the token is replaced', set({ discordBotToken: OTHER_TOKEN })],
    ['the token is removed and put back', async t => { await set({ discordBotToken: '' })(t); await set({ discordBotToken: 'MTIzNDU2Nzg5MDEyMzQ1Njc4.GfAKE1.bot-token-value-for-tests-only-0123' })(t); }],
    // The switch, a pause, and the window either one ends.
    ['starting is turned off', set({ discordStarts: false })],
    ['starting is turned off and on again', async t => { await set({ discordStarts: false })(t); await set({ discordStarts: true })(t); }],
    ['intake is paused', set({ intakePaused: true })],
    ['intake is paused and resumed', async t => { await set({ intakePaused: true })(t); await set({ intakePaused: false })(t); }],
    // Who may start, and where.
    ['the owner is someone else', set({ ownerDiscordUserId: AK })],
    ['the sender leaves the channel\'s list', t => t.setChannel({ allowedUserIds: [AK] })],
    ['the work type leaves the channel\'s start list', t => t.setChannel({ startWork: ['ui-small'] })],
    // What routing took from the records.
    ['the channel\'s own project becomes another, with the old one still allowed', t => t.setChannel({ projectId: 'proj_other', otherProjectIds: ['proj_npi'] })],
    ['the channel record is saved again with another limit', t => t.setChannel({ runsAtOnce: 8 })],
    ['the sender\'s People record loses the project', t => t.setPerson(PETER, { projectIds: ['proj_other'] })],
    ['the sender\'s People record names another machine', t => t.setPerson(PETER, { hostId: 'host_ak' })],
    ['the registry can no longer be read', set({ registryPath: '/nonexistent/registry.yaml' })],
    // The plugin itself.
    ['the plugin is loaded again', t => t.restart()],
    ['the bot\'s service stops', async t => { await t.stopService('discord-bot'); }],
  ];
  for (const [name, change] of facts) {
    const t = await live({ startsAtOnce: 9 }, { runsAtOnce: 9, otherProjectIds: ['proj_other'] });
    try {
      await t.setPerson(PETER, { projectIds: ['proj_npi', 'proj_other'] });
      if (name === 'the bot\'s service stops') {
        // A stopped service settles nothing: the request goes back to the queue, and no spawn was made.
        const held = hold(t);
        const m = t.send({ content: 'Tidy the fixture records #chore' });
        await held.reached();
        await change(t);
        held.release();
        await new Promise(r => setTimeout(r, 50));
        assert.equal(stateOf(t, m)?.state, 'queued', name);
        assert.equal(t.rows<{ n: number }>('SELECT count(*) AS n FROM bot_start_windows WHERE closed_at IS NULL')[0]!.n, 0, 'stopping the service ended the start window');
      } else {
        const m = await heldAcross(t, 'Tidy the fixture records #chore', change);
        assert.notEqual(stateOf(t, m)?.state, 'started', name);
      }
      assert.deepEqual(t.world.spawns, [], `no spawn: ${name}`);
      assert.deepEqual(startRows(t), [], `no start recorded: ${name}`);
      assert.equal(t.http.replies().filter(r => /^\*\*Started\.\*\*/.test(r.content)).length, 0, `Discord was told of no start: ${name}`);
    } finally { await t.stop(); }
  }
  // The hold itself refuses nothing: with no fact changed the same request starts, in the channel's project.
  const t = await live({ startsAtOnce: 9 }, { runsAtOnce: 9, otherProjectIds: ['proj_other'] });
  try {
    await t.setPerson(PETER, { projectIds: ['proj_npi', 'proj_other'] });
    const m = await heldAcross(t, 'Tidy the fixture records #chore', async () => undefined);
    assert.equal(stateOf(t, m)?.state, 'started');
    assert.deepEqual((t.world.spawns as { projectId: string }[]).map(s => s.projectId), ['proj_npi']);
  } finally { await t.stop(); }
});

test('the token removed while a request waits: the bot shows off, the start window is closed, and the request starts nothing and is told nothing; with the token back, only a request sent after that starts (cut read 2, P0)', async () => {
  const t = await live({ startsAtOnce: 9 }, { runsAtOnce: 9 });
  try {
    const windows = () => t.rows<{ seq: number; closed_at: number | null }>('SELECT seq, closed_at FROM bot_start_windows ORDER BY seq');
    const open = windows().filter(w => w.closed_at === null).map(w => w.seq);
    assert.equal(open.length, 1);
    const m = await heldAcross(t, 'Tidy the fixture records #chore', async () => {
      await t.harness.behavior.setSettings({ discordBotToken: '' });
      await until(async () => (await t.status()).intake.bot.state === 'off');
      assert.deepEqual(windows().filter(w => w.closed_at === null), [], 'the window ended with the token');
    });
    assert.deepEqual(t.world.spawns, []);
    assert.deepEqual(startRows(t), []);
    assert.equal(stateOf(t, m)!.state, 'refused');
    assert.match(stateOf(t, m)!.detail, /not started/);
    assert.deepEqual(t.repliesIn(m), [], 'and nothing was posted without a token');
    // The token returns: a new window, which the request that waited is not in.
    await t.harness.behavior.setSettings({ discordBotToken: 'MTIzNDU2Nzg5MDEyMzQ1Njc4.GfAKE1.bot-token-value-for-tests-only-0123' });
    await t.online();
    assert.notDeepEqual(windows().filter(w => w.closed_at === null).map(w => w.seq), open);
    await t.pastSlack();
    await started(t, 'Tidy the fixture records #chore');
    assert.equal(t.world.spawns.length, 1);
  } finally { await t.stop(); }
});

test('a thread is not a channel: a channel record cannot be pointed at one, a message in one is never a new request, and no thread is started under a message in a thread (cut read 2, P1)', async () => {
  const t = await live({ startsAtOnce: 9 }, { runsAtOnce: 9 });
  try {
    const first = await started(t, 'Tidy the fixture records #chore');
    assert.deepEqual(threadCalls(t), [CH]);
    const save = async (discordChannelId: string) => {
      const current = (await t.rpc<{ channels: Record<string, unknown>[] }>('channels.list')).channels.find(c => c.id === 'factory')!;
      const { isDefault: _d, updatedAt, webhookSet: _w, stats: _s, ...input } = current;
      return t.rpc<{ ok: boolean; problems?: string[] }>('channels.save', { channel: { ...input, discordChannelId }, expectedUpdatedAt: updatedAt });
    };
    // Saving: the thread the bot opened under the first request, a thread Discord knows, and a channel that holds no threads.
    const own = await save(first.m);
    assert.equal(own.ok, false);
    assert.match(own.problems!.join(' '), new RegExp(`Discord id ${first.m} is a thread the bot opened under a message, not a channel`));
    const foreign = '700000000000000001';
    t.http.control.types.set(foreign, 11);
    const theirs = await save(foreign);
    assert.equal(theirs.ok, false);
    assert.match(theirs.problems!.join(' '), new RegExp(`Discord says ${foreign} is a thread, not a channel`));
    const voice = '700000000000000002';
    t.http.control.types.set(voice, 2);
    assert.match((await save(voice)).problems!.join(' '), /is not a text or announcement channel/);
    // A text channel and an announcement channel are saved.
    const news = '700000000000000003';
    t.http.control.types.set(news, 5);
    assert.equal((await save(news)).ok, true);
    assert.equal((await save(CH)).ok, true);

    // A record that points at the bot's own thread all the same: a follow-up there is a reply in a
    // thread, as it was before. It starts nothing, and no thread is asked for under it.
    pointChannelAt(t, first.m);
    const follow = t.send({ content: 'Tidy the follow-up fixture records #chore', channel_id: first.m });
    await settled(t, follow);
    assert.equal(t.world.spawns.length, 1, 'the follow-up started nothing');
    assert.notEqual(stateOf(t, follow)!.state, 'started');
    assert.deepEqual(threadCalls(t), [CH], 'no thread was asked for under a message in a thread');

    // A record that points at a thread the bot did not open: Discord says what it is, and a message there is not read as a request.
    pointChannelAt(t, foreign);
    const inThread = t.send({ content: 'Tidy the other fixture records #chore', channel_id: foreign });
    await settled(t, inThread);
    assert.equal(stateOf(t, inThread)!.state, 'ignored');
    assert.match(stateOf(t, inThread)!.detail, /points at a Discord thread/);
    assert.equal(t.world.spawns.length, 1);
    assert.deepEqual(threadCalls(t), [CH]);
    assert.deepEqual(t.repliesIn(inThread), []);
  } finally { await t.stop(); }
});

test('while Discord has not said what kind of channel an id is, nothing starts there and no thread is asked for; once it has, a request starts (cut read 2, P1)', async () => {
  const t = await live({ startsAtOnce: 9 }, { runsAtOnce: 9 });
  try {
    const fresh = '700000000000000004';
    pointChannelAt(t, fresh);
    // Discord does not answer for the channel.
    t.http.control.respond = call => (call.method === 'GET' && call.path === `/channels/${fresh}` ? new Response(JSON.stringify({ message: 'Internal Server Error', code: 0 }), { status: 500, headers: { 'content-type': 'application/json' } }) : undefined);
    const m = t.send({ content: 'Tidy the fixture records #chore', channel_id: fresh });
    await settled(t, m);
    assert.equal(stateOf(t, m)!.state, 'refused');
    assert.match(stateOf(t, m)!.detail, /Discord has not said what kind of channel this is/);
    assert.deepEqual(t.world.spawns, []);
    // The reply waits in the outbox: no thread was asked for under the message.
    await new Promise(r => setTimeout(r, 100));
    assert.deepEqual(threadCalls(t), []);
    assert.deepEqual(t.rows<{ status: string }>("SELECT status FROM notices WHERE error LIKE 'Discord has not said%'").map(r => r.status), ['pending'], 'it is tried again later, and counted as a try');
    // Discord answers that the bot may not see the channel: nothing starts, and the reply is not tried again.
    t.http.control.respond = call => (call.method === 'GET' && call.path === `/channels/${fresh}` ? new Response(JSON.stringify({ message: 'Missing Access', code: 50001 }), { status: 403, headers: { 'content-type': 'application/json' } }) : undefined);
    const hidden = t.send({ content: 'Tidy the hidden fixture records #chore', channel_id: fresh });
    await settled(t, hidden);
    assert.equal(stateOf(t, hidden)!.state, 'refused');
    await until(() => t.rows("SELECT 1 FROM notices WHERE id = ? AND status='failed' AND error LIKE '%Discord does not show the bot this channel%'", `bot:${hidden}#000`).length === 1);
    assert.deepEqual([t.world.spawns, threadCalls(t)], [[], []]);
    // A reaction is a write to the message too: none was put on either message.
    assert.deepEqual([t.http.reactions(m), t.http.reactions(hidden)], [[], []]);
    // Discord answers: the next request there starts, and gets its thread.
    t.http.control.respond = null;
    const ok = await reply(t, 'Tidy the other fixture records #chore', undefined, fresh);
    assert.match(ok.text, /^\*\*Started\.\*\*/);
    assert.deepEqual(threadCalls(t), [fresh]);
  } finally { await t.stop(); }
});

test('an untagged request starts in the channel\'s project as the record says when the start is decided, never the one it had while the request waited (cut read 2, P1)', async () => {
  const t = await live({ startsAtOnce: 9 }, { runsAtOnce: 9, otherProjectIds: ['proj_other'] });
  try {
    await t.setPerson(PETER, { projectIds: ['proj_npi', 'proj_other'] });
    const m = await heldAcross(t, 'Tidy the fixture records #chore', x => x.setChannel({ projectId: 'proj_other', otherProjectIds: ['proj_npi'] }));
    assert.deepEqual(t.world.spawns, [], 'nothing started in the old project');
    assert.equal(stateOf(t, m)!.state, 'refused');
    assert.match(t.repliesIn(m)[0] ?? '', /^\*\*Not started\.\*\* The channel settings for this Discord channel changed while this waited; send it again/);
    // Sent again, it is routed under the record as it is now.
    await started(t, 'Tidy the fixture records #chore');
    assert.deepEqual((t.world.spawns as { projectId: string }[]).map(s => s.projectId), ['proj_other']);
    // A `project:` tag is the owner's choice among the channel's projects, whichever is its own.
    await started(t, 'Tidy the fixture records project:proj_npi #chore');
    assert.deepEqual((t.world.spawns as { projectId: string }[]).map(s => s.projectId), ['proj_other', 'proj_npi']);
  } finally { await t.stop(); }
});

test('a thread BB says it does not have holds no task: a deleted attachment lets the task start, and a thread BB could not be read for still refuses (cut read 2, P1)', async () => {
  const t = await live({ startsAtOnce: 9 }, { runsAtOnce: 9 });
  try {
    // NM-42's attachment is of a thread BB has deleted: BB answers `thread_not_found` for it.
    task(t, 'NM-42', [{ threadId: 'thr_deleted', liveStatus: 'completed' }]);
    assert.equal(t.world.bb.threads.some(x => x.id === 'thr_deleted'), false);
    await started(t, 'Tidy the fixture records task:NM-42 #chore');
    assert.equal(t.world.spawns.length, 1);
    // NM-43 has one deleted attachment and one BB cannot answer for now: a read that failed says nothing, so nothing starts.
    t.world.bb.threads.push({ id: 'thr_silent', projectId: 'proj_npi', title: 'x', createdAt: 1, updatedAt: 1, environmentId: 'env_silent', originPluginId: null, visibility: 'visible', metadata: {}, status: 'idle' });
    t.world.bb.getDown.add('thr_silent');
    task(t, 'NM-43', [{ threadId: 'thr_deleted', liveStatus: 'completed' }, { threadId: 'thr_silent', liveStatus: 'completed' }]);
    await refused(t, 'Tidy the fixture records task:NM-43 #chore', /NM-43/);
    assert.equal(t.world.spawns.length, 1);
    // BB answers again and shows the thread at rest: the task starts.
    t.world.bb.getDown.clear();
    await started(t, 'Tidy the fixture records task:NM-43 #chore');
    // A thread BB has and shows working still holds its task, with a deleted one beside it.
    t.world.bb.threads.push({ id: 'thr_busy', projectId: 'proj_npi', title: 'x', createdAt: 1, updatedAt: 1, environmentId: 'env_busy', originPluginId: null, visibility: 'visible', metadata: {}, status: 'active' });
    task(t, 'NM-44', [{ threadId: 'thr_deleted', liveStatus: 'completed' }, { threadId: 'thr_busy', liveStatus: 'completed' }]);
    await refused(t, 'Tidy the fixture records task:NM-44 #chore', /`thr_busy`/);
    assert.equal(t.world.spawns.length, 2);
  } finally { await t.stop(); }
});

test('only BB\'s own answer that a thread does not exist reads as gone: its thread_not_found code or its 404 for the thread, and no other error (cut read 2, P1)', async () => {
  const { isGone } = await import('../src/bot/starts.ts');
  const http = (status: number, code: string, message: string) => Object.assign(new Error(`HTTP ${status}: ${message}`), { name: 'BbHttpError', status, code, body: { code, message } });
  assert.equal(isGone(http(404, 'thread_not_found', 'Thread not found')), true);
  assert.equal(isGone(new Error('wrapped', { cause: http(404, 'thread_not_found', 'Thread not found') })), true);
  assert.equal(isGone(Object.assign(new Error('rpc failed'), { body: { code: 'thread_not_found' } })), true);
  assert.equal(isGone(new Error('HTTP 404: Thread not found')), true);
  for (const other of [
    http(404, 'task_not_found', 'Task not found'), http(404, 'not_found', 'Not found'), http(500, 'internal', 'Thread not found in cache'), http(403, 'forbidden', 'Forbidden'),
    new Error('timed out'), new Error('BB is not answering for that thread'), new Error('HTTP 404: Not Found'), null, undefined, 'thread_not_found',
  ]) assert.equal(isGone(other), false, String(other));
});

test('a day\'s caps count that day\'s starts and no other day\'s: a start just after midnight uses nothing of the day before, for the plugin\'s cap, the channel\'s and the sender\'s (cut read 2, P1)', async () => {
  const caps: [string, Record<string, number>, Record<string, number>][] = [
    ['runs a day', { startsPerDay: 1 }, { perUserDailyCap: 9, channelDailyCap: 9 }],
    // A person's cap is never above the channel's, and the channel's is read first.
    ['runs a day for the channel', { startsPerDay: 9 }, { perUserDailyCap: 1, channelDailyCap: 1 }],
    ['runs a day per person', { startsPerDay: 9 }, { perUserDailyCap: 1, channelDailyCap: 9 }],
  ];
  for (const [cap, settings, channel] of caps) {
    const t = await live({ startsAtOnce: 9, ...settings }, { runsAtOnce: 9, ...channel });
    try {
      // The window stays open across midnight. It is ten seconds past it now.
      const now = Date.now();
      const next = new Date(now);
      next.setHours(24, 0, 10, 0);
      t.step(next.getTime() - now);
      const today = await started(t, 'Tidy the fixture records #chore');
      // A request sent ten seconds before midnight arrives now: its day has no start in it.
      const yesterday = await started(t, 'Tidy the other fixture records #chore', t.idSentAt(-20_000));
      assert.equal(t.world.spawns.length, 2, cap);
      // Each day's cap still holds for that day: one more request of either day starts nothing.
      const more = await refused(t, 'Tidy the third fixture records #chore', /today's 1 runs/i);
      assert.match(stateOf(t, more.m)!.detail, new RegExp(`\\(cap: ${cap}\\)`));
      const moreYesterday = await refused(t, 'Tidy the fourth fixture records #chore', /today's 1 runs/i, t.idSentAt(-15_000));
      assert.match(stateOf(t, moreYesterday.m)!.detail, new RegExp(`\\(cap: ${cap}\\)`));
      assert.equal(t.world.spawns.length, 2, cap);
      // What the status counts as today is today's one start, not both.
      const status = await t.status() as unknown as { intake: { bot: { starts: Record<string, number> } } };
      assert.equal(Object.values(status.intake.bot.starts).reduce((a, b) => a + b, 0), 1, 'the status counts one day');
      assert.notEqual(today.m, yesterday.m);
    } finally { await t.stop(); }
  }
});

test('a request has a word that says what to do, used as an instruction: a reference in any form, with the words that name, describe or accompany it, asks for nothing and starts nothing (cut read 2, read 1 finding 7 still open)', async () => {
  const nothing = [
    // The three forms read 2 started runs with.
    'pull request `#47`', 'GitHub PR example/widget#47', 'pull requests #47\u2013#49',
    // The same class. The reference written as code, a path, a range, a list, a link, a key or a quotation.
    'pull request `47`', 'PR `example/widget#47`', 'GitHub PR example/widget!47', 'pull requests #47-#49', 'pull requests #47 \u2013 #49', 'pull requests 47..49', 'PRs #47, #48 and #49',
    'the GitHub pull-request https://github.com/example/widget/pull/47', 'issue example/widget#12 and PR example/widget#47', 'GitLab MR example/widget!12', 'Jira ticket ABC-123', 'Linear issue ENG-42',
    'commit `abc1234`', 'commits abc1234..def5678', 'pull request "Fix login"', 'PR titled \u201cFix login\u201d', 'build log [here](https://example.test/l/1)',
    // Its name plural, hyphenated, possessive, spelled out, or with other names, describing words and courtesies around it.
    'the latest commit', 'this branch', 'the PR\'s branch', 'failing build 4471', 'the failing pipeline run', 'the widget pull request #47', 'PR for the widget repo #47', 'pull request number forty-seven',
    'pull request #47 by alice', 'pull request #47 urgent', 'flickering PR #47', 'pull request #47 please', 'please', 'thanks!', 'hi', 'PR', 'the issue', 'see pull request #47', 're: PR 47', 'PR #47 \u{1F64F}',
    'the related tickets NM-9, NM-10', 'the login page is broken on mobile',
    // A word that can be an instruction, used as part of a name.
    'pull request review #47', 'pull request #47 (draft)', 'PR 47 fix', 'PR 47 update', 'PR #47 for review', 'PR 47 awaiting review', 'open pull requests #47\u2013#49', 'draft PR 47', 'open issues',
    'check run 4471', 'test run 12', 'test failure #47', 'build 4471', 'run 12', 'issue: #47', 'change request 12', 'merge commit abc1234', 'release notes', 'release 2.3', 'tag v2.3.1', 'deploy log 12',
    'code review #12', 'design review #12', 'fix version 2.3.1', 'review comment 3', 'GET request 47', 'use case 12', 'audit log 12', 'order 1234', 'round 2', 'review #47', 'fix #47.', 'the fix', 'a review', 'bug fix 12',
  ];
  for (const text of nothing) assert.equal(hasRequest(text), false, `"${text}" asks for nothing`);
  const requests = [
    'review pull request `#47`', 'rebase GitHub PR example/widget#47', 'review pull requests #47\u2013#49 together', 'close issue 47', 'fix issue #47', 'fix the failing build', 'run the build again', 'revert commit `abc1234`',
    'PR 47: fix the tests', 'PR 47 needs a rebase', 'please review PR 47', 'can you check why CI is red', 'check the CI on PR 47', 'check PR 47', 'Nudge the save button', 'open a PR for the fix', 'build the importer', 'run tests', 'commit the fixtures',
    'Tidy the fixture records', 'set the limit to 30', 'Add 2 tests', 'bump 3 dependencies', 'please fix it', 'The card padding should be 12px', 'Re-run the flaky suite', 'update', 'ship',
  ];
  for (const text of requests) assert.equal(hasRequest(text), true, `"${text}" asks for something`);

  const t = await live({ startsAtOnce: 9 }, { runsAtOnce: 9 });
  try {
    for (const content of ['pull request `#47` #chore', 'GitHub PR example/widget#47 #chore', 'pull requests #47\u2013#49 #chore', 'the latest commit `abc1234` please #chore', 'failing build 4471 #chore', 'the widget pull request #47 #chore', 'pull request review #47 #chore']) {
      const r = await reply(t, content);
      assert.match(r.text, /^\*\*Dry run\.\*\* It does not read as an instruction\. [^\n]* Nothing was started\./, content);
    }
    assert.deepEqual(t.world.spawns, [], 'a reference started nothing');
    await started(t, 'Review pull request `#47` #chore');
  } finally { await t.stop(); }
});
