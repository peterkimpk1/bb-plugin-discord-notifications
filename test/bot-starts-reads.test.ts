/**
 * What three review reads of PR #5 (NM-3472) found, for the part of it that is left after the cut
 * to the start itself (NM-3565, decision A): scenarios on the fake host, fake Discord and fake BB.
 * A finding about a run's results, status card, screenshots, stops or sweep has no test here: that
 * code moved to NM-3459.
 *
 * Each test named "(read 3, finding N)" fails on 5de503e, the commit read 3 reviewed: `proof/cut.sh`
 * runs this file there. Every limit is the production one: where a test needs time to pass it
 * moves a clock, except the one that proves the five seconds are real time, which waits them out.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createFakePluginHost } from '@get-bb/plugin-sdk/testing';
import { AK, CH, hostSetup, PETER, until, type Host } from './fakes/host.ts';

const setup = hostSetup(createFakePluginHost as never);
const live = (settings: Record<string, string | number | boolean> = {}, channel: Record<string, unknown> = {}, extra: { spawnMs?: number } = {}) =>
  setup({ discordStarts: true, ...settings }, { ...channel }, { live: true, ...extra });

const spawned = (t: Host) => t.world.spawns as { title: string; input: { type: string; text?: string }[] }[];
const stateOf = (t: Host, id: string) => t.rows<{ state: string; detail: string }>('SELECT state, detail FROM bot_messages WHERE id=?', id)[0];
const startOf = (t: Host, id: string) => t.rows<{ state: string; run_thread_id: string | null; task: string | null }>('SELECT state, run_thread_id, task FROM bot_starts WHERE request_id=?', id)[0];
const release = () => { let open!: () => void; const p = new Promise<void>(r => { open = r; }); return { p, open }; };
const pause = (ms: number) => new Promise(r => setTimeout(r, ms));
/** Moves the wall clock by `ms`, forward or back, whether it is running or standing still. */
const step = (ms: number) => { const base = Date.now; Date.now = () => base() + ms; };
const settled = (t: Host, id: string) => until(() => !['queued', 'handling'].includes(stateOf(t, id)?.state ?? 'queued'));
const started = async (t: Host, content: string) => {
  const m = t.send({ content });
  await until(() => t.repliesIn(m).length >= 1);
  assert.match(t.repliesIn(m)[0]!, /^\*\*Started\.\*\*/, content);
  return m;
};
const refused = async (t: Host, content: string, why: RegExp, id?: string, within?: number) => {
  const m = id ?? t.send({ content });
  if (id) t.gw.message({ id, author: { id: PETER }, content });
  await until(() => t.repliesIn(m).length >= 1, within);
  assert.match(t.repliesIn(m)[0]!, /^\*\*Not started\.\*\*/, content);
  assert.match(t.repliesIn(m)[0]!, why, content);
  return m;
};
/** A thread BB has that this plugin did not start. */
const other = (t: Host, id: string, title: string, status = 'active') => {
  t.world.bb.threads.push({ id, projectId: 'proj_npi', title, createdAt: 1, updatedAt: 1, environmentId: `env_${id}`, originPluginId: null, visibility: 'visible', metadata: {}, status });
};
const task = (t: Host, key: string, tracker: string, holder?: string) => {
  if (holder && !t.world.bb.threads.some(x => x.id === 'thr_other')) other(t, 'thr_other', holder);
  t.world.bb.tasks[key] = { id: `tsk_${key}`, tracker, threads: holder ? [{ threadId: 'thr_other', title: holder, liveStatus: 'working' }] : [] };
};
/** Everything the plugin sent to Discord, as one text. */
const toDiscord = (t: Host) => JSON.stringify(t.http.calls.filter(c => /discord/.test(c.host ?? '')).map(c => [c.path, c.body]));

test('a channel record moved to another Discord channel while a request waits never lends it its work types (read 1, finding 1)', async () => {
  const t = await live();
  try {
    t.ageCaches();
    const gate = release();
    t.world.bb.hostsHold = gate.p;
    const m = t.send({ content: 'Fix the dated marketing test #chore' });
    await until(() => stateOf(t, m)?.state === 'handling');
    await pause(20);
    // Record A moves to another Discord channel; record B takes the original and allows the owner.
    const a = (await t.rpc<{ channels: Record<string, unknown>[] }>('channels.list')).channels.find(c => c.id === 'factory')!;
    await t.setChannel({ discordChannelId: '1500000000000000099' });
    const { isDefault: _d, updatedAt: _u, webhookSet: _w, stats: _s, ...input } = a;
    const saved = await t.rpc<{ ok: boolean; problems?: string[] }>('channels.save', { channel: { ...input, id: 'second', name: 'second' }, expectedUpdatedAt: null });
    assert.equal(saved.ok, true, saved.problems?.join('; '));
    gate.open();
    t.world.bb.hostsHold = null;
    await settled(t, m);
    assert.deepEqual(t.world.spawns, [], 'nothing started under the record that moved away');
    assert.match(stateOf(t, m)!.detail, /channel settings for this Discord channel changed while this waited/);
  } finally { await t.stop(); }
});

test('a request waiting while starts go off and on again, or sent while they were off, starts nothing (read 1, finding 2)', async () => {
  const t = await live({ startsAtOnce: 5 }, { runsAtOnce: 5 });
  try {
    t.ageCaches();
    const gate = release();
    t.world.bb.hostsHold = gate.p;
    const first = t.send({ content: 'Fix the dated marketing test #chore' });
    await until(() => stateOf(t, first)?.state === 'handling');
    await t.harness.behavior.setSettings({ discordStarts: false });
    await pause(5);
    const second = t.send({ content: 'Tidy the old fixtures #chore' });
    await until(() => stateOf(t, second)?.state === 'queued');
    await pause(5);
    await t.harness.behavior.setSettings({ discordStarts: true });
    gate.open();
    t.world.bb.hostsHold = null;
    await until(() => t.repliesIn(first).length >= 1 && t.repliesIn(second).length >= 1);
    assert.deepEqual(t.world.spawns, []);
    for (const id of [first, second]) assert.match(t.repliesIn(id)[0]!, /has not been on without a break since this arrived/);
    // Sent clearly after starts came on again, a request starts.
    await t.pastSlack();
    await started(t, 'Rename the stale fixture #chore');
  } finally { await t.stop(); }
});

test('a message sent while starts were off starts nothing, even one sent in the millisecond they came on, and one sent a few seconds after starts: there is no minute to wait (read 2, finding 1)', async () => {
  const t = await live({ discordStarts: false, startsAtOnce: 5 }, { runsAtOnce: 5 });
  try {
    // The clock stands still: the message is created, and starts come on, in one millisecond.
    t.ageCaches();
    const sameMs = t.idSentAt(0);
    await t.harness.behavior.setSettings({ discordStarts: true });
    await refused(t, 'Fix the dated marketing test #chore', /sent before starting runs from Discord came on/, sameMs);
    assert.deepEqual(t.world.spawns, [], 'nothing started at the boundary');
    // A few seconds on: a message Discord delivers late, sent before the switch, is still refused by its own time.
    step(5_000);
    await refused(t, 'Rename the stale fixture #chore', /sent before starting runs from Discord came on/, t.idSentAt(-10_000));
    assert.deepEqual(t.world.spawns, []);
    // One sent now starts, with no minute to wait (Peter, 2026-12-14).
    await started(t, 'Tidy the old fixtures #chore');
    // A pause ends the stretch as the switch does: a message sent as intake comes back is too close to order.
    await t.harness.behavior.setSettings({ intakePaused: true });
    await t.harness.behavior.setSettings({ intakePaused: false });
    await refused(t, 'Drop the unused helper #chore', /sent before starting runs from Discord came on/);
    assert.equal(spawned(t).length, 1);
    step(5_000);
    await started(t, 'Drop the unused helper #chore');
    assert.equal(spawned(t).length, 2);
  } finally { await t.stop(); }
});

test('the machine, its logins, the tagged task and the runs going are read twice and the start is decided on the second reading: one that changes while BB is read refuses, at the production limit (read 2, finding 3)', async () => {
  const t = await live({ startsAtOnce: 5 }, { runsAtOnce: 5, otherProjectIds: [] });
  try {
    // A first message fills the plugin's short cache of the machine list, so only the start's own reads are held.
    await t.drain();
    // 1. The login expires while the first reading's machine list is held for 100 ms. Claude Code is
    // signed out too, so no other model can take the start (FV-42 fallbacks).
    let reads = t.world.bb.loginReads.length;
    let gate = release();
    t.world.bb.hostsHold = gate.p;
    const m = t.send({ content: 'Fix the dated marketing test #chore' });
    await until(() => t.world.bb.loginReads.length >= reads + 2);
    t.world.bb.logins.host_peter = { codex: 'expired', 'claude-code': 'expired' };
    await pause(100);
    gate.open();
    t.world.bb.hostsHold = null;
    await until(() => t.repliesIn(m).length >= 1);
    assert.match(t.repliesIn(m)[0]!, /Codex login on your BB machine has expired/);
    assert.deepEqual(t.world.spawns, []);
    // 2. Another BB thread takes the task while the machine list is held.
    t.world.bb.logins.host_peter = {};
    task(t, 'NM-8', 'trk_nm');
    reads = t.world.bb.loginReads.length;
    gate = release();
    t.world.bb.hostsHold = gate.p;
    const n = t.send({ content: 'Fix the test task:NM-8 #chore' });
    await until(() => t.world.bb.loginReads.length >= reads + 2);
    await pause(100);
    other(t, 'thr_other', 'Rework the inventory list');
    t.world.bb.tasks['NM-8']!.threads.push({ threadId: 'thr_other', title: 'Rework the inventory list', liveStatus: 'working' });
    gate.open();
    t.world.bb.hostsHold = null;
    await until(() => t.repliesIn(n).length >= 1);
    assert.match(t.repliesIn(n)[0]!, /NM-8 is held by BB thread `thr_other`, which BB shows working/);
    assert.deepEqual(t.world.spawns, []);
    t.world.bb.tasks['NM-8']!.threads.length = 0;
    // 3. The two readings differ, and the second alone would pass: still nothing starts.
    let call = t.world.bb.hostsCalls;
    t.world.bb.hostsGate = at => { if (at === call + 2) t.world.bb.logins.host_peter = {}; };
    t.world.bb.logins.host_peter = { 'claude-code': 'expired' };
    await refused(t, 'Fix the dated marketing test #chore', /The machine, its logins, the task or the runs going changed while BB was being read/);
    // 4. A second reading that takes longer than five seconds is too old to decide on; one just under is not.
    call = t.world.bb.hostsCalls;
    t.world.bb.hostsGate = at => { if (at === call + 2) t.monoOn(5_001); };
    await refused(t, 'Fix the dated marketing test #chore', /BB answered too slowly to be sure/);
    assert.deepEqual(t.world.spawns, []);
    call = t.world.bb.hostsCalls;
    // Half a second under, which leaves the reading's own real time room: it also reads BB's provider list now (FV-42).
    t.world.bb.hostsGate = at => { if (at === call + 2) t.monoOn(4_500); };
    const first = await started(t, 'Fix the dated marketing test #chore');
    // 5. The runs going are among what is read twice: a run that rests between the two readings refuses too.
    call = t.world.bb.hostsCalls;
    t.world.bb.hostsGate = at => { if (at === call + 2) t.world.bb.threads.find(x => x.metadata.discordRequest === first)!.status = 'idle'; };
    await refused(t, 'Tidy the old fixtures #chore', /the task or the runs going changed while BB was being read/);
    assert.equal(spawned(t).length, 1);
  } finally { await t.stop(); }
});

test('the five seconds are measured on a clock that only goes forward: a wall clock set back during the second reading hides nothing (read 3, finding 2)', async () => {
  const t = await live();
  try {
    await t.drain();
    const call = t.world.bb.hostsCalls;
    const began = performance.now();
    // The second machine list takes five and a quarter real seconds, and the wall clock is set back two seconds before it answers.
    t.world.bb.hostsGate = async at => {
      if (at !== call + 2) return;
      await pause(5_250);
      step(-2_000);
    };
    await refused(t, 'Fix the dated marketing test #chore', /BB answered too slowly to be sure of the machine, its logins, the task and the runs going/, undefined, 15_000);
    assert.ok(performance.now() - began >= 5_250, 'the reading really took longer than the limit');
    assert.deepEqual(t.world.spawns, [], 'BB was asked for nothing');
  } finally { await t.stop(); }
});

test('declared limit: a fact that changes while the second reading is itself on its way is not seen, and that reading is at most five seconds long (read 2, finding 3)', async () => {
  const t = await live();
  try {
    await t.drain();
    const call = t.world.bb.hostsCalls;
    // The second reading's login answer is back; its machine list is not. The login expires in between.
    t.world.bb.hostsGate = async at => {
      if (at !== call + 2) return;
      await pause(30);
      t.world.bb.logins.host_peter = { codex: 'expired' };
      await pause(30);
    };
    // No read of BB is one step with the spawn, so this is started. `SKILL.md` says so.
    await started(t, 'Fix the dated marketing test #chore');
  } finally { await t.stop(); }
});

test('a task is named by the task: tag alone, and the tag gets every check for any key BB Tasks can write; a key in the words names no task (read 3, finding 3)', async () => {
  const t = await live({ startsAtOnce: 9, startsPerDay: 9 }, { runsAtOnce: 9, perUserDailyCap: 9, channelDailyCap: 9, otherProjectIds: [] });
  try {
    task(t, 'X-7', 'trk_x', 'Rework the inventory list');
    task(t, 'NM-7', 'trk_nm', 'Rework the inventory list');
    task(t, 'NM-8', 'trk_nm');
    task(t, 'OT-5', 'trk_ot');
    // The tag: a one-letter tracker, any case, and each check in turn.
    await refused(t, 'Fix the button task:X-7 #chore', /X-7 is held by BB thread `thr_other`, which BB shows working/);
    await refused(t, 'Fix the button task:x-7 #chore', /X-7 is held by BB thread `thr_other`/);
    await refused(t, 'Fix the button task:nm-7 #chore', /NM-7 is held by BB thread `thr_other`/);
    // A task's project is the request's, so one the channel does not use is refused where the request is routed.
    {
      const m = t.send({ content: 'Fix the button task:OT-5 #chore' });
      await until(() => t.repliesIn(m).length >= 1);
      assert.match(t.repliesIn(m)[0]!, /^\*\*No route\.\*\* Nothing was started\.\n\n- task: names a task in project proj_other, which #factory does not use(\n +Mention @factory-bot in your answer or any new message; here I read only messages that mention me\.)?$/);
    }
    await refused(t, 'Fix the button task:X-404 #chore', /The task: tag names no task in BB Tasks\./);
    // Anything that is not a key as BB Tasks writes one is no tag value, so nothing starts under a guess.
    for (const value of ['NM%2D7', 'NM_7', 'NM7', 'NM–7', 'https://issues.example.test/browse/NM-7']) {
      const m = t.send({ content: `Fix the button task:${value} #chore` });
      await until(() => t.repliesIn(m).length >= 1);
      assert.doesNotMatch(t.repliesIn(m)[0]!, /^\*\*Started\.\*\*/, value);
    }
    assert.deepEqual(t.world.spawns, []);
    // Words are the owner's request and nothing else: a key in them, in any spelling, names no task and
    // takes none. The run is started for the tagged task, or for none, and its name and brief say so.
    const tagged = await started(t, 'Do for the list what X-7, nm 7 and https://issues.example.test/browse/NM%2D7 did for the card task:NM-8 #chore');
    assert.equal(startOf(t, tagged)!.task, 'NM-8');
    assert.equal(spawned(t)[0]!.title, 'Do for the list what X-7, nm 7 (NM-8)', 'the tagged task alone is named as the task');
    const untagged = await started(t, 'Do for the grid what X-7 and NM-7 did for the card #chore');
    assert.equal(startOf(t, untagged)!.task, null);
    assert.equal(spawned(t)[1]!.title, 'Do for the grid what X-7 and NM-7', 'a key in the words is only a word: no task is named');
    assert.match(spawned(t)[1]!.input[0]!.text!, /^Goal: act on the Discord request quoted at the end\./, 'the brief names no task the owner did not tag');
    assert.match(t.repliesIn(untagged)[0]!, /^(?![\s\S]*Task:)/, 'and neither does the reply');
  } finally { await t.stop(); }
});

test('a request has a word of the owner\'s own: mentions, tags, task keys, code and links of any form are not, so nothing starts on them (read 3, finding 4)', async () => {
  const t = await live({ startsAtOnce: 5 }, { runsAtOnce: 5 });
  try {
    for (const key of ['NM-9', 'NM-10']) task(t, key, 'trk_nm');
    const nothing = [
      // Read 3's three: a link with no scheme, a Markdown link whose label is the only text, and a BB link.
      'example.test/issues/47 #chore', '[Build log](https://example.test/logs/47) #chore',
      // The same class: every way of pointing at something without saying what to do with it.
      'https://example.test/fix-the-button #chore', '<https://example.test/logs/47> #chore', 'www.example.test/a/b?c=d #chore', '[NM-9](https://example.test/t/9) [#47] #chore',
      'issue #47 #chore', 'PR 12 #chore', 'example.test #chore', 'src/app/page.tsx:12 #chore', 'v2.3.1 #chore', '`#47` #chore',
      // Reads 1 and 2: mentions, tags and task keys in every spelling.
      `<@${PETER}> #chore`, `<@${AK}> #chore task:NM-9`, `<@&123456789012345678> <#${CH}> #chore`, 'NM-9 #chore', 'nm 9 #chore', 'nm9 #chore', 'NM−9 #chore', 'task:NM-9 #chore',
      '`NM-9` #chore', 'NM-9, NM-10 #chore', 'NM-9 https://example.com/fix-the-button #chore', 'ABC-12 #chore', 'NM-9 :wrench: #chore', 'NM-9 a #chore', 'X-7 #chore', '\u{1F527} #chore',
    ];
    for (const content of nothing) {
      const m = t.send({ content });
      await until(() => t.repliesIn(m).length >= 1);
      assert.match(t.repliesIn(m)[0]!, /It has no word of your own/, content);
    }
    assert.deepEqual(t.world.spawns, []);
    // One word of its own beside the reference is a request.
    await started(t, `<@${PETER}> fix https://example.test/logs/47 #chore`);
  } finally { await t.stop(); }
});

test('a start BB never confirmed keeps its place and its task however long ago it was, is found the next time a start is decided, and is freed only by the owner (read 1, finding 8; read 2, finding 6; read 3, finding 6)', async () => {
  // BB answers with an error, and shows the thread only later.
  const t = await live({ startsAtOnce: 1, startsPerDay: 9 }, { runsAtOnce: 5, perUserDailyCap: 9, channelDailyCap: 9 });
  try {
    task(t, 'NM-8', 'trk_nm');
    t.world.bb.spawn = 'error';
    const m = t.send({ content: 'Fix the dated marketing test task:NM-8 #chore' });
    await until(() => t.repliesIn(m).length >= 1);
    assert.match(t.repliesIn(m)[0]!, /^\*\*Not confirmed\.\*\*/);
    assert.match(t.repliesIn(m)[0]!, new RegExp(`counts as a run going, and holds NM-8, until BB shows its thread or you clear it; waiting does not free it\\.[\\s\\S]*bb discord-notifications clear-start ${m}`));
    assert.deepEqual([startOf(t, m)!.state, stateOf(t, m)!.state], ['unknown', 'unconfirmed'], 'the message is not recorded as started');
    t.world.bb.spawn = 'ok';
    // More than a month on, through a reload, it still counts: time frees nothing.
    step(32 * 24 * 3_600_000);
    await t.restart();
    await t.online();
    await t.pastSlack();
    assert.equal(startOf(t, m)!.state, 'unknown', 'a month and a reload later it is still there');
    await refused(t, 'Tidy the old fixtures #chore', /1 run is already going from Discord, the most at once/);
    await t.harness.behavior.setSettings({ startsAtOnce: 5 });
    await refused(t, 'Tidy the old fixtures task:NM-8 #chore', /NM-8 is held by a start BB has not confirmed, request `\d+`; it holds the task until BB shows its thread or you clear it/);
    await t.harness.behavior.setSettings({ startsAtOnce: 1 });
    // BB shows the thread, at rest by now, with no event: the next start's read finds it, and its place is free.
    t.world.bb.threads.push({ id: 'thr_late', projectId: 'proj_npi', title: 'late', createdAt: Date.now(), updatedAt: Date.now(), environmentId: 'env_late', originPluginId: 'discord-notifications', visibility: 'visible', metadata: { discordRequest: m, channel: 'factory' }, status: 'idle' });
    await started(t, 'Tidy the old fixtures task:NM-8 #chore');
    assert.deepEqual(t.rows("SELECT request_id FROM bot_starts WHERE state IN ('sent','unknown')"), [], 'BB showed it, so it is no longer a start BB has not shown');
    assert.equal(t.repliesIn(m).length, 1, 'the bot said what it knew once, and nothing after');
  } finally { await t.stop(); }

  // No answer and no thread. The owner clears it: its place and its task are free. If BB shows its
  // thread after all, the thread counts while BB shows it working, for its channel and its task. Nothing is stopped.
  const u = await live({ startsAtOnce: 5, startsPerDay: 9 }, { runsAtOnce: 1, perUserDailyCap: 9, channelDailyCap: 9 }, { spawnMs: 50 });
  try {
    task(u, 'NM-8', 'trk_nm');
    const gate = release();
    u.world.bb.hold = gate.p;
    const m = u.send({ content: 'Fix the dated marketing test task:NM-8 #chore' });
    await until(() => u.repliesIn(m).length >= 1);
    assert.match(u.repliesIn(m)[0]!, /^\*\*Not confirmed\.\*\*/);
    u.world.bb.hold = null;
    await refused(u, 'Tidy the old fixtures #chore', /#factory already has 1 run going, its most at once/);
    const cleared = await u.harness.behavior.runCli(['clear-start', m, '--json']);
    assert.deepEqual(JSON.parse(cleared.stdout), { requestId: m, state: 'cleared' });
    // The held spawn call goes through after all: BB shows a working thread for the cleared start.
    gate.open();
    await until(() => u.world.bb.threads.some(x => x.metadata.discordRequest === m));
    await refused(u, 'Tidy the old fixtures #chore', /#factory already has 1 run going, its most at once/);
    await u.setChannel({ runsAtOnce: 5 });
    await refused(u, 'Tidy the old fixtures task:NM-8 #chore', /NM-8 is held by a run this bot started, BB thread `thr_run\d+`, which BB shows working/);
    assert.equal(startOf(u, m)!.state, 'cleared', 'clearing is the owner\'s word about the reservation, and stays');
    // It rests: its place and its task are free.
    u.world.bb.threads.find(x => x.metadata.discordRequest === m)!.status = 'idle';
    const n = await started(u, 'Tidy the old fixtures task:NM-8 #chore');
    const again = await u.harness.behavior.runCli(['clear-start', n, '--json']);
    assert.equal(again.exitCode, 1);
    assert.match(again.stdout, /BB shows that run; there is nothing to clear/);
    assert.equal(startOf(u, n)!.state, 'confirmed');
  } finally { await u.stop(); }
});

test('a run has its place only while BB lists its thread working: one that rests, fails, is archived or is deleted frees it, with no event and no timer (read 2, findings 6 and 7; read 3, finding 10)', async () => {
  const t = await live({ startsAtOnce: 1, startsPerDay: 9 }, { runsAtOnce: 5, perUserDailyCap: 9, channelDailyCap: 9 });
  try {
    const thread = (m: string) => t.world.bb.threads.find(x => x.metadata.discordRequest === m)!;
    const ends: [string, (m: string) => void][] = [
      ['rests', m => { thread(m).status = 'idle'; }],
      ['fails', m => { thread(m).status = 'error'; }],
      ['is archived', m => { thread(m).archived = true; }],
      ['is deleted', m => { t.world.bb.threads.splice(t.world.bb.threads.indexOf(thread(m)), 1); }],
    ];
    for (const [name, end] of ends) {
      const m = await started(t, 'Fix the dated marketing test #chore');
      // Hours later it is still one run going, as long as BB shows it working in any state but at rest.
      step(6 * 3_600_000);
      for (const status of ['active', 'pending', 'starting', 'stopping', 'a state added later']) {
        thread(m).status = status;
        await refused(t, 'Tidy the old fixtures #chore', /1 run is already going from Discord, the most at once/);
      }
      end(m);
      assert.equal(startOf(t, m)!.state, 'confirmed', `${name}: the record itself says nothing about the run`);
    }
    await started(t, 'Tidy the old fixtures #chore');
    assert.equal(spawned(t).length, 5);
    // BB cannot be read: the runs going cannot be counted, so nothing starts.
    t.world.dead.threads = true;
    await refused(t, 'Rename the helper #chore', /BB's thread list could not be read, so the runs going could not be counted/);
  } finally { t.world.dead.threads = false; await t.stop(); }
});

test('no link in a request and nothing a run writes is ever sent to Discord: replies are fixed words over the route, and a thread is named by the request\'s words without its links (read 3, finding 1)', async () => {
  const t = await live({ startsAtOnce: 5 }, { runsAtOnce: 5, unknownSenders: 'dry-run' });
  try {
    // Read 3's link: one `hdnts` parameter holding an expiry, a wildcard path and the signature.
    const signature = '0f1e2d3c4b5a69788796a5b4c3d2e1f00f1e2d3c4b5a69788796a5b4c3d2e1f0';
    const link = `https://media.example.test/v/clip.mp4?hdnts=exp=1767225600~acl=/v/*~hmac=${signature}`;
    task(t, 'NM-7', 'trk_nm', 'Rework the inventory list');
    // One request for each kind of reply: started, not started, dry run, the question, another sender's dry run.
    const m = await started(t, `Fix the layout shown in ${link} zebra-marker #chore`);
    await refused(t, `Fix the layout shown in ${link} zebra-marker task:NM-7 #chore`, /NM-7 is held/);
    for (const content of [`Fix the layout shown in ${link} zebra-marker #chore #dry`, `Fix the css cleanup on the dashboard shown in ${link} zebra-marker`, `${link} #chore`]) {
      const id = t.send({ content });
      await until(() => t.repliesIn(id).length >= 1);
    }
    const other = t.send({ content: `Fix the layout shown in ${link} zebra-marker #chore`, author: { id: AK } });
    await until(() => t.repliesIn(other).length >= 1);
    // The run writes the link back, asks a question with it and fails with it.
    const run = t.world.bb.threads.find(x => x.originPluginId)!.id;
    t.world.bb.interactions[run] = [{ id: 'int_1', status: 'pending' }];
    await t.emit('interaction.pending', run, { interaction: { id: 'int_1', status: 'pending', payload: { kind: 'user_question', questions: [{ prompt: `Keep ${link} zebra-marker?` }] } } });
    t.world.bb.interactions[run] = [];
    await t.emit('thread.idle', run, { lastAssistantText: `Fixed it. Before: ${link} zebra-marker` });
    await t.emit('thread.failed', run, { error: `could not read ${link} zebra-marker` });
    await t.drain();
    // FV-40: the failed run's thread gets its fixed line; it is in what is checked below.
    await until(() => t.repliesIn(m).length === 2);
    const out = toDiscord(t);
    assert.ok(out.includes('Started.'), 'the Discord calls were read');
    for (const part of [signature, 'hdnts', 'media.example.test']) assert.ok(!out.includes(part), `Discord was sent "${part}"`);
    // The request's own words name its thread and its run (Peter, 2026-12-13); its link never does.
    assert.ok(t.http.threads().some(c => String(c.body?.name).startsWith('Fix the layout shown')), 'the thread is named by the request');
    // FV-40: the started reply, then the fixed line for the failed run, never its text.
    assert.match(t.repliesIn(m)[1]!, /^\*\*Failed\.\*\* The run stopped with an error\. What happened is in BB\.$/);
    // The owner's own run has the request as typed.
    assert.ok(spawned(t)[0]!.input[0]!.text!.includes(`> Fix the layout shown in ${link} zebra-marker #chore\n`));
    assert.equal(spawned(t).length, 1);
  } finally { await t.stop(); }
});
