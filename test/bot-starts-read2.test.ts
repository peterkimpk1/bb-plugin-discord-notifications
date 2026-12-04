/**
 * The thirteen findings of review read 2 of PR #5 (NM-3472, at f9d9d6a), as scenarios on the fake
 * host, fake Discord and fake BB. Each test named "(PR 5 read 2, finding N)" fails on f9d9d6a:
 * `proof/read2.sh` runs this file there. Every limit is the production one: where a test needs time
 * to pass, it moves the clock. Findings 11 and 12 and the wrong-run half of 13 (the end-to-end
 * script) are in `e2e-script.test.ts`; the sealer's own cases are in `egress-urls.test.ts`.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createFakePluginHost } from '@get-bb/plugin-sdk/testing';
import { hostSetup, PETER, until, type Host } from './fakes/host.ts';

const setup = hostSetup(createFakePluginHost as never);
const live = (settings: Record<string, string | number | boolean> = {}, channel: Record<string, unknown> = {}, extra: { spawnMs?: number } = {}) =>
  setup({ discordStarts: true, ...settings }, { startWork: ['chore', 'ui-small'], ...channel }, { live: true, ...extra });

const spawned = (t: Host) => t.world.spawns as { input: { type: string; text?: string }[] }[];
const startOf = (t: Host, id: string) => t.rows<{ state: string; ended_at: number | null; max_run_ms: number; run_thread_id: string | null }>('SELECT state, ended_at, max_run_ms, run_thread_id FROM bot_starts WHERE request_id=?', id)[0];
const release = () => { let open!: () => void; const p = new Promise<void>(r => { open = r; }); return { p, open }; };
const pause = (ms: number) => new Promise(r => setTimeout(r, ms));
/** Moves the clock on by `ms`, whether it is running or standing still. */
const step = (ms: number) => { const base = Date.now; Date.now = () => base() + ms; };
type Sent = { delivery: string | null; error: string | null };
type Start = { requestId: string; started: Sent; result: (Sent & { end: string }) | null };
const recent = async (t: Host, id: string) => (await t.rpc<{ starts: Start[] }>('starts.recent', { limit: 10 })).starts.find(s => s.requestId === id);
/** Runs the half-minute sweep once. */
const sweep = async (t: Host) => {
  const svc = t.harness.behavior.runService('discord-runs');
  await pause(30);
  svc.controller.abort();
  await svc.done;
};
const started = async (t: Host, content: string) => {
  const m = t.send({ content });
  await until(() => t.repliesIn(m).length === 1);
  assert.match(t.repliesIn(m)[0]!, /^\*\*Started\.\*\*/, content);
  return m;
};
const refused = async (t: Host, content: string, why: RegExp, id?: string) => {
  const m = id ?? t.send({ content });
  if (id) t.gw.message({ id, author: { id: PETER }, content });
  await until(() => t.repliesIn(m).length === 1);
  assert.match(t.repliesIn(m)[0]!, /^\*\*Not started\.\*\*/, content);
  assert.match(t.repliesIn(m)[0]!, why, content);
  return m;
};

test('a message sent while starts were off starts nothing, even one sent in the millisecond they came on, and neither does one sent in the first minute after (PR 5 read 2, finding 1)', async () => {
  const t = await live({ discordStarts: false, startsAtOnce: 5 }, { runsAtOnce: 5 });
  try {
    // The clock stands still: the message is created, and starts come on, in one millisecond.
    t.ageCaches();
    const sameMs = t.idSentAt(0);
    await t.harness.behavior.setSettings({ discordStarts: true });
    await refused(t, 'Fix the dated marketing test #chore', /sent before starting runs from Discord had been on for a minute/, sameMs);
    assert.deepEqual(t.world.spawns, [], 'nothing started at the boundary');
    // Half a minute on, a message is still too close to the switch for two clocks to order them.
    step(30_000);
    await refused(t, 'Tidy the old fixtures #chore', /had been on for a minute/);
    // Past the minute, a message Discord delivers late, sent before the switch, is still refused by its own time.
    step(40_000);
    await refused(t, 'Rename the stale fixture #chore', /had been on for a minute/, t.idSentAt(-80_000));
    assert.deepEqual(t.world.spawns, []);
    await started(t, 'Rename the stale fixture #chore');
    // A pause ends the stretch as the switch does: the minute starts again when intake comes back.
    await t.harness.behavior.setSettings({ intakePaused: true });
    await t.harness.behavior.setSettings({ intakePaused: false });
    await refused(t, 'Drop the unused helper #chore', /had been on for a minute/);
    assert.equal(spawned(t).length, 1);
  } finally { await t.stop(); }
});

test('a signed download link of any storage service loses its signature before the spawn, in the run\'s result and in the logs (PR 5 read 2, finding 2)', async () => {
  const t = await live({ startsAtOnce: 5 }, { runsAtOnce: 5 });
  try {
    const sig = '9f8e7d6c5b4a39281706f5e4d3c2b1a09f8e7d6c5b4a39281706f5e4d3c2b1a0';
    const s3 = `https://fv-artifacts.s3.us-east-1.amazonaws.com/builds/report.zip?X-Amz-Algorithm=AWS4-HMAC-SHA256&X-Amz-Credential=FAKEKEYID0000000000%2F20261204%2Fus-east-1%2Fs3%2Faws4_request&X-Amz-Date=20261204T000000Z&X-Amz-Expires=3600&X-Amz-SignedHeaders=host&X-Amz-Signature=${sig}`;
    const gcs = `https://storage.googleapis.com/fv-artifacts/shot.png?X-Goog-Algorithm=GOOG4-RSA-SHA256&X-Goog-Expires=3600&X-Goog-Signature=${sig}`;
    const azure = 'https://fvartifacts.blob.core.windows.net/builds/log.txt?sv=2024-11-04&se=2026-12-05T00%3A00%3A00Z&sr=b&sp=r&sig=Zm9vYmFyYmF6cXV4MTIzNDU2Nzg5MGFiY2RlZmdoaWo%3D';
    const asked = `https://fv-artifacts.s3.us-east-1.amazonaws.com/builds/report.zip?X-Amz-Expires=3600&X-Amz-SignedHeaders=host&X-Amz-Signature=${sig}`;
    const m = await started(t, `Fix the layout shown in ${asked} #chore`);
    const brief = spawned(t)[0]!.input[0]!.text!;
    assert.ok(!brief.includes(sig), 'the spawn carries no signature');
    assert.match(brief, /report\.zip\?\[redacted\]/, 'the link keeps its path');
    await t.emit('thread.idle', 'thr_run1', { lastAssistantText: `Fixed it. Build: ${s3}\nBefore: ${gcs}\nLog: [log](${azure})` });
    await until(() => t.repliesIn(m).length === 2);
    assert.match(t.repliesIn(m)[1]!, /report\.zip\?\S{0,3}redacted[\s\S]*shot\.png\?\S{0,3}redacted[\s\S]*log\.txt\?\S{0,3}redacted/, 'each link keeps its path');
    for (const secret of [sig, 'FAKEKEYID0000000000', 'Zm9vYmFyYmF6cXV4']) {
      for (const c of t.http.calls) assert.ok(!JSON.stringify(c.body ?? {}).includes(secret), `${c.method} ${c.path} carries no signature`);
      assert.ok(!t.logs.some(l => l.includes(secret)), 'no log line carries it');
      assert.ok(!JSON.stringify(t.rows('SELECT body FROM bot_reports')).includes(secret), 'nor the stored report');
    }
  } finally { await t.stop(); }
});

test('the machine, its logins and the tasks are read twice and the start is decided on the second reading: a login that expires or a task that is taken while BB is read refuses, at the production limit (PR 5 read 2, finding 3)', async () => {
  const t = await live({ startsAtOnce: 5 }, { runsAtOnce: 5, otherProjectIds: [] });
  try {
    // A first message fills the plugin's short cache of the machine list, so only the start's own reads are held.
    await t.drain();
    // 1. The login expires while the first reading's machine list is held for 100 ms.
    let reads = t.world.bb.loginReads.length;
    let gate = release();
    t.world.bb.hostsHold = gate.p;
    const m = t.send({ content: 'Fix the dated marketing test #chore' });
    await until(() => t.world.bb.loginReads.length >= reads + 2);
    t.world.bb.logins.host_peter = { codex: 'expired' };
    await pause(100);
    gate.open();
    t.world.bb.hostsHold = null;
    await until(() => t.repliesIn(m).length === 1);
    assert.match(t.repliesIn(m)[0]!, /Codex login on your BB \(Peter's mini\) has expired/);
    assert.deepEqual(t.world.spawns, []);
    // 2. Another BB thread takes the task while the machine list is held.
    t.world.bb.logins.host_peter = {};
    t.world.bb.tasks['NM-8'] = { id: 'tsk_nm8', tracker: 'trk_nm', threads: [], attachments: [] };
    reads = t.world.bb.loginReads.length;
    gate = release();
    t.world.bb.hostsHold = gate.p;
    const n = t.send({ content: 'Fix the test task:NM-8 #chore' });
    await until(() => t.world.bb.loginReads.length >= reads + 2);
    await pause(100);
    t.world.bb.tasks['NM-8']!.threads.push({ threadId: 'thr_other', title: 'Rework the inventory list', liveStatus: 'working' });
    gate.open();
    t.world.bb.hostsHold = null;
    await until(() => t.repliesIn(n).length === 1);
    assert.match(t.repliesIn(n)[0]!, /NM-8 is held by the run "Rework the inventory list"/);
    assert.deepEqual(t.world.spawns, []);
    t.world.bb.tasks['NM-8']!.threads.length = 0;
    // 3. The two readings differ, and the second alone would pass: still nothing starts.
    let call = t.world.bb.hostsCalls;
    t.world.bb.hostsGate = at => { if (at === call + 2) t.world.bb.logins.host_peter = {}; };
    t.world.bb.logins.host_peter = { 'claude-code': 'expired' };
    await refused(t, 'Fix the dated marketing test #chore', /machine, its logins or the tasks changed while BB was being read/);
    // 4. A second reading that takes longer than five seconds is too old to decide on; one just under is not.
    call = t.world.bb.hostsCalls;
    t.world.bb.hostsGate = at => { if (at === call + 2) step(5_001); };
    await refused(t, 'Fix the dated marketing test #chore', /BB answered too slowly to be sure/);
    assert.deepEqual(t.world.spawns, []);
    call = t.world.bb.hostsCalls;
    t.world.bb.hostsGate = at => { if (at === call + 2) step(4_900); };
    await started(t, 'Fix the dated marketing test #chore');
  } finally { await t.stop(); }
});

test('declared limit: a fact that changes while the second reading is itself on its way is not seen, and that reading is at most five seconds long (PR 5 read 2, finding 3)', async () => {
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

test('a task named in any case, with any dash, a space or nothing between, or inside code, gets every check (PR 5 read 2, finding 4)', async () => {
  const t = await live({ startsAtOnce: 5 }, { runsAtOnce: 5, otherProjectIds: [] });
  try {
    t.world.bb.tasks['NM-7'] = { id: 'tsk_nm7', tracker: 'trk_nm', threads: [{ threadId: 'thr_other', title: 'Rework the inventory list', liveStatus: 'working' }], attachments: [] };
    t.world.bb.tasks['NM-8'] = { id: 'tsk_nm8', tracker: 'trk_nm', threads: [], attachments: [] };
    t.world.bb.tasks['OT-5'] = { id: 'tsk_ot5', tracker: 'trk_ot', threads: [], attachments: [] };
    for (const key of ['nm-7', 'Nm-7', 'nm_7', 'NM 7', 'nm7', 'NM–7', 'NM—7', 'NM−7', '`NM-7`', '```\nnm-7\n```', 'see https://tasks.example.com/t/nm-7 and']) {
      await refused(t, `Fix ${key} under task:NM-8 #chore`, /NM-7 is held by the run "Rework the inventory list", which is still working/);
    }
    await refused(t, 'Fix ot-5 under task:NM-8 #chore', /OT-5 is in a project #factory does not use/);
    await refused(t, 'Fix nm-404 under task:NM-8 #chore', /There is no task NM-404/i);
    await refused(t, 'Fix the button task:nm-7 #chore', /NM-7 is held by the run/);
    assert.deepEqual(t.world.spawns, []);
    // A word that only looks like a key of no tracker is prose.
    const ok = await started(t, 'Fix the utf-8 header and sha-256 note under task:nm-8 #chore');
    assert.equal(t.rows<{ task: string }>('SELECT task FROM bot_starts WHERE request_id=?', ok)[0]!.task, 'NM-8', 'the task is recorded as BB Tasks writes it');
  } finally { await t.stop(); }
});

test('task keys, links and tags are not a request: without words saying what to do, nothing starts (PR 5 read 2, finding 5)', async () => {
  const t = await live({ startsAtOnce: 5 }, { runsAtOnce: 5 });
  try {
    for (const key of ['NM-9', 'NM-10']) t.world.bb.tasks[key] = { id: `tsk_${key}`, tracker: 'trk_nm', threads: [], attachments: [] };
    for (const content of ['NM-9 #chore', 'nm 9 #chore', 'nm9 #chore', 'NM\u22129 #chore', 'task:NM-9 #chore', '`NM-9` #chore', 'NM-9, NM-10 #chore', 'NM-9 https://example.com/fix-the-button #chore', 'ABC-12 #chore', 'NM-9 :wrench: #chore', 'NM-9 a #chore']) {
      const m = t.send({ content });
      await until(() => t.repliesIn(m).length === 1);
      assert.match(t.repliesIn(m)[0]!, /asks for nothing in words/, content);
    }
    assert.deepEqual(t.world.spawns, []);
    await started(t, 'NM-9 fix the save button #chore');
  } finally { await t.stop(); }
});

test('a start BB never confirmed keeps its place however long ago it was, is found without a creation event, and is freed only by the owner (PR 5 read 2, finding 6)', async () => {
  const t = await live({ startsAtOnce: 5 }, { runsAtOnce: 1, maxRunMinutes: 5 }, { spawnMs: 50 });
  try {
    // The spawn answer never comes and BB shows no thread.
    const gate = release();
    t.world.bb.hold = gate.p;
    const m = t.send({ content: 'Fix the dated marketing test #chore' });
    await until(() => t.repliesIn(m).length === 1);
    assert.match(t.repliesIn(m)[0]!, /^\*\*Not confirmed\.\*\*/);
    t.world.bb.hold = null;
    // More than a day later it still holds the channel's one run at once.
    step(25 * 3_600_000);
    await sweep(t);
    assert.equal(startOf(t, m)!.state, 'unknown', 'a sweep a day later does not drop it');
    await refused(t, 'Tidy the old fixtures #chore', /already has 1 run going, its most at once/);
    // The thread appears in BB's list with no creation event, as after downtime: the sweep finds it, and stops it as past its time.
    gate.open();
    await until(() => t.world.bb.threads.length === 1);
    await sweep(t);
    await until(() => t.repliesIn(m).length === 2);
    assert.match(t.repliesIn(m)[1]!, /^\*\*Started after all\.\*\*/);
    assert.equal(startOf(t, m)!.state, 'confirmed');
    await sweep(t);
    assert.deepEqual(t.world.bb.stops, ['thr_run1'], 'found late, it is stopped: its longest run time is counted from when it was sent');
  } finally { await t.stop(); }

  // The owner clears one that never started: its place is free. If BB shows it after all, it is stopped at once.
  const u = await live({ startsAtOnce: 5 }, { runsAtOnce: 1 }, { spawnMs: 50 });
  try {
    const gate = release();
    u.world.bb.hold = gate.p;
    const m = u.send({ content: 'Fix the dated marketing test #chore' });
    await until(() => u.repliesIn(m).length === 1);
    assert.match(u.repliesIn(m)[0]!, new RegExp(`keeps its place[\\s\\S]*bb discord-notifications clear-start ${m}`), 'the reply says how to clear it');
    u.world.bb.hold = null;
    await refused(u, 'Tidy the old fixtures #chore', /already has 1 run going/);
    const cleared = await u.harness.behavior.runCli(['clear-start', m, '--json']);
    assert.deepEqual(JSON.parse(cleared.stdout), { requestId: m, state: 'cleared' });
    assert.equal(startOf(u, m)!.state, 'cleared');
    const n = await started(u, 'Tidy the old fixtures #chore');
    gate.open();
    await until(() => u.world.bb.threads.some(x => x.metadata.discordRequest === m));
    const late = u.world.bb.threads.find(x => x.metadata.discordRequest === m)!.id;
    step(31_000);
    await sweep(u);
    await until(() => startOf(u, m)!.state === 'confirmed');
    assert.equal(startOf(u, m)!.max_run_ms, 0);
    await sweep(u);
    assert.deepEqual(u.world.bb.stops, [late], 'the cleared start is stopped as soon as BB shows it, and the other run is left alone');
    assert.equal(startOf(u, n)!.state, 'confirmed');
    const again = await u.harness.behavior.runCli(['clear-start', n, '--json']);
    assert.equal(again.exitCode, 1);
    assert.match(again.stdout, /BB shows that run; it is not cleared/);
    assert.equal(startOf(u, n)!.state, 'confirmed');
  } finally { await u.stop(); }
});

test('a turn end whose handling a reload cut off is rebuilt from BB by the sweep: the result is posted and the run gives up its place (PR 5 read 2, finding 7)', async () => {
  const t = await live({}, { runsAtOnce: 1 });
  try {
    const m = await started(t, 'Fix the dated marketing test #chore');
    const gate = release();
    t.world.bb.interactionsHold = gate.p;
    void t.emit('thread.idle', 'thr_run1', { lastAssistantText: 'Replied pong.' });
    await pause(40);
    await t.restart();
    t.world.bb.interactionsHold = null;
    t.pastSlack();
    await sweep(t);
    await until(() => t.repliesIn(m).length === 2);
    assert.match(t.repliesIn(m)[1]!, /^\*\*Done\.\*\*[\s\S]*Replied pong\./);
    assert.notEqual(startOf(t, m)!.ended_at, null, 'the run is over for every cap');
    await until(async () => (await recent(t, m))?.result?.delivery === 'sent');
    await sweep(t);
    await pause(30);
    assert.equal(t.repliesIn(m).length, 2, 'a later sweep posts nothing more');
    await started(t, 'Tidy the old fixtures #chore');
    gate.open();
  } finally { await t.stop(); }

  // A thread BB shows at rest before its turn has begun is not a turn that ended.
  const u = await live();
  try {
    const m = await started(u, 'Fix the dated marketing test #chore');
    u.world.bb.threads[0]!.status = 'idle';
    u.world.bb.threads[0]!.updatedAt = Date.now() + 1;
    u.world.bb.turns.thr_run1 = { seq: 1, type: 'client/turn/requested' };
    await sweep(u);
    await pause(50);
    assert.equal(u.repliesIn(m).length, 1, 'no result on a guess');
    assert.equal(startOf(u, m)!.ended_at, null);
    // A thread that failed before any turn began, with no event reaching the plugin, has still failed.
    u.world.bb.threads[0]!.status = 'error';
    u.world.bb.threads[0]!.updatedAt = Date.now() + 2;
    u.world.bb.turns.thr_run1 = { seq: 0, type: 'none' };
    await sweep(u);
    await until(() => u.repliesIn(m).length === 2);
    assert.match(u.repliesIn(m)[1]!, /^\*\*Failed\.\*\*/);
    assert.notEqual(startOf(u, m)!.ended_at, null);
  } finally { await u.stop(); }
});

test('a run gives up its place on what BB shows, never on time: an archived thread is still read, and a thread BB deleted ends its run (PR 5 read 2, findings 6 and 7)', async () => {
  // 1. The thread of a start BB never confirmed was archived before the plugin found it.
  const t = await live({ startsAtOnce: 5 }, { runsAtOnce: 1 }, { spawnMs: 50 });
  try {
    const gate = release();
    t.world.bb.hold = gate.p;
    const m = t.send({ content: 'Fix the dated marketing test #chore' });
    await until(() => t.repliesIn(m).length === 1);
    t.world.bb.hold = null;
    gate.open();
    await until(() => t.world.bb.threads.length === 1);
    Object.assign(t.world.bb.threads[0]!, { archived: true, status: 'idle', updatedAt: Date.now() + 1 });
    t.world.bb.completed.thr_run1 = 2;
    t.world.bb.outputs.thr_run1 = 'Replied pong.';
    step(31_000);
    await sweep(t);
    await until(() => startOf(t, m)!.state === 'confirmed');
    // Its turn ended while no event reached the plugin: the next sweep reads it from the archived thread.
    await sweep(t);
    await until(() => t.repliesIn(m).length === 3);
    assert.match(t.repliesIn(m)[1]!, /^\*\*Started after all\.\*\*/);
    assert.match(t.repliesIn(m)[2]!, /^\*\*Done\.\*\*[\s\S]*Replied pong\./);
    await started(t, 'Tidy the old fixtures #chore');
  } finally { await t.stop(); }

  // 2. The owner deletes a run's thread in BB while it is going. No event comes.
  const u = await live({ startsAtOnce: 5 }, { runsAtOnce: 1 });
  try {
    const m = await started(u, 'Fix the dated marketing test #chore');
    u.world.bb.threads.length = 0;
    await sweep(u);
    assert.equal(startOf(u, m)!.ended_at, null, 'one listing without it ends nothing');
    await refused(u, 'Tidy the old fixtures #chore', /already has 1 run going/);
    await sweep(u);
    await until(() => u.repliesIn(m).length === 2);
    assert.match(u.repliesIn(m)[1]!, /^\*\*Ended\.\*\* BB no longer has this run's thread/);
    assert.notEqual(startOf(u, m)!.ended_at, null);
    await started(u, 'Tidy the old fixtures #chore');
    // A listing BB could not give says nothing about a thread.
    const n = u.world.bb.threads[0]!;
    u.world.bb.threads.length = 0;
    u.world.dead.threads = true;
    await sweep(u);
    await sweep(u);
    u.world.dead.threads = false;
    u.world.bb.threads.push(n);
    await sweep(u);
    assert.equal(u.rows<{ n: number }>("SELECT count(*) AS n FROM bot_starts WHERE ended_at IS NULL AND state='confirmed'")[0]!.n, 1, 'the run BB could not be asked about is still going');
  } finally { await u.stop(); }
});

test('what a run says goes to Discord in the order it happened, after the reply that opens its thread, so the card ends on the newest event (PR 5 read 2, finding 8)', async () => {
  const question = (id: string, prompt: string) => ({ interaction: { id, status: 'pending', payload: { kind: 'user_question', questions: [{ prompt }] } } });
  // 1. The run asks a question while its spawn answer is still pending and no Discord thread exists.
  const t = await live({}, {}, { spawnMs: 400 });
  try {
    t.world.bb.spawn = 'hang';
    const m = t.send({ content: 'Fix the dated marketing test #chore' });
    await until(() => t.world.bb.threads.length === 1);
    await t.emit('interaction.pending', 'thr_run1', question('int_1', 'Keep the old button style?'));
    await pause(50);
    assert.deepEqual(t.http.calls.filter(c => c.path.includes(`/channels/${m}/`)), [], 'nothing is written into a thread that does not exist yet');
    await until(() => t.repliesIn(m).length === 2 && t.http.cards(m).length === 2, 5000);
    assert.match(t.repliesIn(m)[0]!, /^\*\*Started\.\*\*/);
    assert.match(t.repliesIn(m)[1]!, /Keep the old button style\?/);
    assert.deepEqual(t.http.cards(m).map(c => [c.method, /Needs input/.test(c.status)]), [['POST', false], ['PATCH', true]]);
    const opened = t.http.calls.findIndex(c => c.path.endsWith(`/messages/${m}/threads`));
    const first = t.http.calls.findIndex(c => c.path.startsWith(`/channels/${m}/`));
    assert.ok(opened >= 0 && opened < first, 'the thread is opened before anything is written into it');
  } finally { await t.stop(); }

  // 2. A turn's result waits on its pull request lookup while the next turn asks a question.
  const u = await live();
  try {
    const m = await started(u, 'Fix the dated marketing test #chore');
    await until(() => u.http.cards(m).length === 1);
    const gate = release();
    u.world.bb.prsHold = gate.p;
    await u.emit('thread.idle', 'thr_run1', { lastAssistantText: 'First turn done.' });
    u.world.bb.threads[0]!.status = 'active';
    u.world.bb.turns.thr_run1 = { seq: 20, type: 'turn/started' };
    u.world.bb.interactions.thr_run1 = [{ id: 'int_2', status: 'pending' }];
    await u.emit('interaction.pending', 'thr_run1', question('int_2', 'Ship it as is?'));
    await pause(50);
    assert.equal(u.repliesIn(m).length, 1, 'the question waits for the result that came before it');
    gate.open();
    u.world.bb.prsHold = null;
    await until(() => u.repliesIn(m).length === 3 && u.http.cards(m).length === 3);
    assert.match(u.repliesIn(m)[1]!, /^\*\*Done\.\*\*[\s\S]*First turn done\./);
    assert.match(u.repliesIn(m)[2]!, /Ship it as is\?/);
    assert.match(u.http.cards(m).at(-1)!.status, /Needs input/, 'the card shows the open question, not the older result');
    await sweep(u);
    await pause(50);
    assert.match(u.http.cards(m).at(-1)!.status, /Needs input/);
  } finally { await u.stop(); }
});

test('a result waiting on its screenshots holds up no other run: the sweep still stops a run past its time (PR 5 read 2, finding 9)', async () => {
  const t = await live({ startsAtOnce: 5 }, { runsAtOnce: 5, maxRunMinutes: 5 });
  try {
    t.world.bb.tasks['NM-9'] = { id: 'tsk_nm9', tracker: 'trk_nm', threads: [], attachments: [] };
    const first = await started(t, 'Fix the save button task:NM-9 #ui-small');
    t.world.bb.tasks['NM-9']!.threads.push({ threadId: 'thr_run1', title: 'run', liveStatus: 'idle' });
    await started(t, 'Tidy the old fixtures #chore');
    const gate = release();
    t.world.bb.imagesHold = gate.p;
    await t.emit('thread.idle', 'thr_run1', { lastAssistantText: 'Moved the button.' });
    await pause(30);
    step(6 * 60_000);
    await sweep(t);
    assert.deepEqual(t.world.bb.stops, ['thr_run2'], 'the second run is stopped while the first run\'s image listing is still out');
    assert.equal(t.repliesIn(first).length, 1);
    gate.open();
    t.world.bb.imagesHold = null;
    await until(() => t.repliesIn(first).length === 2);
    assert.match(t.repliesIn(first)[1]!, /^\*\*Done\.\*\*[\s\S]*Moved the button\./);
  } finally { await t.stop(); }
});

test('a file the run says its visual-render check attested is named as unavailable when the run has no task, is not on its task, or the listing fails (PR 5 read 2, finding 10)', async () => {
  const t = await live({ startsAtOnce: 5 }, { runsAtOnce: 5 });
  try {
    const sha = 'a'.repeat(64);
    const closing = `Moved it.\nvisual-render sha256: ${sha}`;
    const note = /Skipped visual-render-a{12}\.png: the image could not be read\./;
    const said = (m: string) => t.http.replies().filter(r => r.thread === m).slice(1).map(r => r.content).join('\n');
    // 1. No task.
    const none = await started(t, 'Fix the dated marketing test #chore');
    await t.emit('thread.idle', 'thr_run1', { lastAssistantText: closing });
    await until(() => t.repliesIn(none).length >= 2);
    assert.match(said(none), note, 'no task');
    // 2. A task its thread is not attached to.
    t.world.bb.tasks['NM-9'] = { id: 'tsk_nm9', tracker: 'trk_nm', threads: [], attachments: [] };
    const off = await started(t, 'Fix the save button task:NM-9 #ui-small');
    await t.emit('thread.idle', 'thr_run2', { lastAssistantText: closing });
    await until(() => t.repliesIn(off).length >= 2);
    assert.match(said(off), note, 'not on its task');
    // 3. The image listing fails.
    t.world.bb.tasks['NM-10'] = { id: 'tsk_nm10', tracker: 'trk_nm', threads: [], attachments: [] };
    const down = await started(t, 'Fix the cancel button task:NM-10 #ui-small');
    t.world.bb.tasks['NM-10']!.threads.push({ threadId: 'thr_run3', title: 'run', liveStatus: 'idle' });
    const broken = Promise.reject(new Error('the listing failed'));
    broken.catch(() => undefined);
    t.world.bb.imagesHold = broken;
    await t.emit('thread.idle', 'thr_run3', { lastAssistantText: closing });
    await until(() => t.repliesIn(down).length >= 2);
    assert.match(said(down), note, 'the listing failed');
  } finally { await t.stop(); }
});

test('a result counts as sent only when Discord took its status card edit too (PR 5 read 2, finding 13)', async () => {
  const t = await live();
  try {
    const m = await started(t, 'Fix the dated marketing test #chore');
    await until(() => t.http.cards(m).length === 1);
    t.http.control.respond = c => c.method === 'PATCH'
      ? new Response(JSON.stringify({ message: 'Missing Access', code: 50001 }), { status: 403, headers: { 'content-type': 'application/json' } }) : undefined;
    await t.emit('thread.idle', 'thr_run1', { lastAssistantText: 'Replied pong.' });
    await until(() => t.repliesIn(m).length === 2);
    await until(async () => ['failed', 'sent'].includes((await recent(t, m))?.result?.delivery ?? ''));
    const r = (await recent(t, m))!.result!;
    assert.equal(r.delivery, 'failed', 'the closing reply was posted, the card edit was refused');
    assert.match(r.error ?? '', /403|Missing Access/);
    assert.equal((await recent(t, m))!.started.delivery, 'sent', 'the start itself went out whole');
  } finally { await t.stop(); }
  // The first card refused: the start itself does not count as sent.
  const u = await live();
  try {
    u.http.control.respond = c => c.method === 'POST' && Array.isArray(c.body?.embeds) && (c.body.embeds as unknown[]).length > 0 && !c.body.content
      ? new Response(JSON.stringify({ message: 'Missing Access', code: 50001 }), { status: 403, headers: { 'content-type': 'application/json' } }) : undefined;
    const m = await started(u, 'Fix the dated marketing test #chore');
    await until(async () => (await recent(u, m))?.started?.delivery === 'failed');
  } finally { await u.stop(); }
});
