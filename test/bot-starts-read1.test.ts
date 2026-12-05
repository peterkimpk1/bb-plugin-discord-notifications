/**
 * The twelve findings of review read 1 of PR #5 (NM-3472, at 06f0f7a), as scenarios on the fake host,
 * fake Discord and fake BB. Each test named "(PR 5 read 1, finding N)" fails on 06f0f7a: `proof/read1.sh`
 * runs this file there. Finding 12 (the end-to-end script) is in `e2e-script.test.ts`.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createFakePluginHost } from '@get-bb/plugin-sdk/testing';
import { bbTaskImageSource } from '../src/discord/screenshots.ts';
import { AK, CH, hostSetup, PETER, until, type Host } from './fakes/host.ts';

const setup = hostSetup(createFakePluginHost as never);
const live = (settings: Record<string, string | number | boolean> = {}, channel: Record<string, unknown> = {}, extra: { spawnMs?: number } = {}) =>
  setup({ discordStarts: true, ...settings }, { startWork: ['chore', 'ui-small'], ...channel }, { live: true, ...extra });

const spawned = (t: Host) => t.world.spawns as { input: { type: string; text?: string }[] }[];
const stateOf = (t: Host, id: string) => t.rows<{ state: string; detail: string }>('SELECT state, detail FROM bot_messages WHERE id=?', id)[0];
const startOf = (t: Host, id: string) => t.rows<{ state: string }>('SELECT state FROM bot_starts WHERE request_id=?', id)[0];
const release = () => { let open!: () => void; const p = new Promise<void>(r => { open = r; }); return { p, open }; };
const settled = (t: Host, id: string) => until(() => !['queued', 'handling'].includes(stateOf(t, id)?.state ?? 'queued'));
const pause = (ms: number) => new Promise(r => setTimeout(r, ms));
const png = (n: number) => new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, n]);
const later = () => new Date(Date.now() + 1000).toISOString();
type Start = { requestId: string; result: { delivery: string | null; error: string | null } | null };
const recent = async (t: Host, id: string) => (await t.rpc<{ starts: Start[] }>('starts.recent', { limit: 10 })).starts.find(s => s.requestId === id);
/**
 * Moves the clock two minutes on, so the plugin's short caches of BB's lists are stale and the next
 * message reads BB. Unlike `ageCaches`, time keeps running: these findings are about what changes while a read waits.
 */
const age = () => { const real = Date.now; Date.now = () => real() + 120_000; };
/** Runs the half-minute sweep once. */
const sweep = async (t: Host) => {
  const svc = t.harness.behavior.runService('discord-runs');
  await pause(30);
  svc.controller.abort();
  await svc.done;
};

test('a channel record moved to another Discord channel while a request waits never lends it its work types (PR 5 read 1, finding 1)', async () => {
  const t = await live();
  try {
    age();
    const gate = release();
    t.world.bb.hostsHold = gate.p;
    const m = t.send({ content: 'Fix the dated marketing test #chore' });
    await until(() => stateOf(t, m)?.state === 'handling');
    await pause(20);
    // Record A moves to another Discord channel; record B takes the original, allows the owner and starts nothing.
    const a = (await t.rpc<{ channels: Record<string, unknown>[] }>('channels.list')).channels.find(c => c.id === 'factory')!;
    await t.setChannel({ discordChannelId: '1500000000000000099' });
    const { isDefault: _d, updatedAt: _u, webhookSet: _w, stats: _s, ...input } = a;
    const saved = await t.rpc<{ ok: boolean; problems?: string[] }>('channels.save', { channel: { ...input, id: 'second', name: 'second', startWork: [] }, expectedUpdatedAt: null });
    assert.equal(saved.ok, true, saved.problems?.join('; '));
    gate.open();
    t.world.bb.hostsHold = null;
    await settled(t, m);
    assert.deepEqual(t.world.spawns, [], 'nothing started under the record that moved away');
    assert.match(stateOf(t, m)!.detail, /channel settings for this Discord channel changed while this waited/);
  } finally { await t.stop(); }
});

test('a request waiting while starts go off and on again, or sent while they were off, starts nothing (PR 5 read 1, finding 2)', async () => {
  const t = await live({ startsAtOnce: 5 }, { runsAtOnce: 5 });
  try {
    age();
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
    await until(() => t.repliesIn(first).length === 1 && t.repliesIn(second).length === 1);
    assert.deepEqual(t.world.spawns, []);
    for (const id of [first, second]) assert.match(t.repliesIn(id)[0]!, /has not been on without a break since this arrived/);
    // Sent clearly after starts came on again, a request starts.
    t.pastSlack();
    const third = t.send({ content: 'Rename the stale fixture #chore' });
    await until(() => t.repliesIn(third).length === 1);
    assert.match(t.repliesIn(third)[0]!, /^\*\*Started\.\*\*/);
  } finally { await t.stop(); }
});

test('a signed Discord attachment link loses its signature before the spawn, in every reply and in the run\'s result (PR 5 read 1, finding 3)', async () => {
  const t = await live();
  try {
    const hm = '0f1e2d3c4b5a69788796a5b4c3d2e1f00f1e2d3c4b5a69788796a5b4c3d2e1f0';
    const link = (origin: string) => `${origin}/attachments/1/2/shot.png?ex=6750a1b2&is=674f5032&hm=${hm}&`;
    const m = t.send({ content: `Fix the layout in ${link('https://cdn.discordapp.com:443')} #chore` });
    await until(() => t.repliesIn(m).length === 1);
    assert.match(t.repliesIn(m)[0]!, /^\*\*Started\.\*\*/);
    const brief = spawned(t)[0]!.input[0]!.text!;
    assert.ok(!brief.includes(hm), 'the spawn carries no signature');
    assert.match(brief, /shot\.png\?\[redacted\]/, 'the link keeps its path');
    await t.emit('thread.idle', 'thr_run1', { lastAssistantText: `Fixed it. Before: ${link('https://media.discordapp.net')}` });
    await until(() => t.repliesIn(m).length === 2);
    for (const c of t.http.calls) assert.ok(!JSON.stringify(c.body ?? {}).includes(hm), `${c.method} ${c.path} carries no signature`);
    assert.ok(!t.logs.some(l => l.includes(hm)), 'no log line carries it');
  } finally { await t.stop(); }
});

test('a result posts only screenshots its own thread attached, never another thread\'s on the same task (PR 5 read 1, finding 4)', async () => {
  const t = await live();
  try {
    t.world.bb.tasks['NM-9'] = { id: 'tsk_nm9', tracker: 'trk_nm', threads: [], attachments: [] };
    const m = t.send({ content: 'Fix the save button task:NM-9 #ui-small' });
    await until(() => t.repliesIn(m).length === 1);
    const task = t.world.bb.tasks['NM-9']!;
    task.threads.push({ threadId: 'thr_run1', title: 'run', liveStatus: 'idle' }, { threadId: 'thr_other', title: 'Another run', liveStatus: 'working' });
    task.attachments.push(
      { id: 'att0000000011', fileName: 'other-thread.png', mime: 'image/png', sizeBytes: 9, createdAt: later(), bytes: png(1), threadId: 'thr_other' },
      { id: 'att0000000012', fileName: 'no-comment.png', mime: 'image/png', sizeBytes: 9, createdAt: later(), bytes: png(2), threadId: null },
      { id: 'att0000000013', fileName: 'own-shot.png', mime: 'image/png', sizeBytes: 9, createdAt: later(), bytes: png(3), threadId: 'thr_run1' },
    );
    await t.emit('thread.idle', 'thr_run1', { lastAssistantText: 'Moved the button.' });
    await until(() => t.repliesIn(m).length === 2);
    assert.deepEqual(t.http.replies().filter(r => r.thread === m).flatMap(r => r.files ?? []), ['own-shot.png']);
  } finally { await t.stop(); }
});

test('the task image source names the thread whose comment added each file (PR 5 read 1, finding 4)', async () => {
  const calls: string[] = [];
  const answers: Record<string, unknown> = {
    getTaskByKey: { task: { id: 'tsk_1' } },
    listAttachments: { attachments: [
      { id: 'att1', fileName: 'a.png', mime: 'image/png', sizeBytes: 9, isImage: true, createdAt: '2026-12-04T00:00:00Z', commentId: 'cmt_run' },
      { id: 'att2', fileName: 'b.png', mime: 'image/png', sizeBytes: 9, isImage: true, createdAt: '2026-12-04T00:00:00Z', commentId: 'cmt_other' },
      { id: 'att3', fileName: 'c.png', mime: 'image/png', sizeBytes: 9, isImage: true, createdAt: '2026-12-04T00:00:00Z', commentId: null },
    ] },
    listComments: { comments: [{ id: 'cmt_run', threadId: 'thr_run1', kind: 'agent' }, { id: 'cmt_other', threadId: 'thr_other', kind: 'agent' }] },
  };
  const sdk = { plugins: { callRpc: async ({ method, outputSchema }: { method: string; outputSchema: { parse(v: unknown): unknown } }) => { calls.push(method); return outputSchema.parse(answers[method]); } } };
  const listed = await bbTaskImageSource({ sdk } as never).list('NM-1', new AbortController().signal);
  assert.deepEqual(listed.map(a => [a.id, a.threadId ?? null]), [['att1', 'thr_run1'], ['att2', 'thr_other'], ['att3', null]]);
  assert.ok(calls.includes('listComments'));
});

test('a mention or a tag alone asks for nothing and starts nothing, however surely it routes (PR 5 read 1, finding 5)', async () => {
  const t = await live({ startsAtOnce: 5 }, { runsAtOnce: 5 });
  try {
    for (const content of [`<@${PETER}> #chore`, `<@${AK}> #chore task:NM-8`, `<@&123456789012345678> <#${CH}> #chore`]) {
      const m = t.send({ content });
      await until(() => t.repliesIn(m).length === 1);
      assert.match(t.repliesIn(m)[0]!, /asks for nothing in words/, content);
    }
    assert.deepEqual(t.world.spawns, []);
    // Words of its own start, mention or not.
    const m = t.send({ content: `<@${PETER}> fix the dated marketing test #chore` });
    await until(() => t.repliesIn(m).length === 1);
    assert.match(t.repliesIn(m)[0]!, /^\*\*Started\.\*\*/);
  } finally { await t.stop(); }
});

test('the machine, its logins and the tasks are read as one fresh batch, so a login, a holder or a tracker link that changed meanwhile refuses (PR 5 read 1, finding 6)', async () => {
  const t = await live({ startsAtOnce: 5 }, { runsAtOnce: 5, otherProjectIds: [] });
  try {
    // 1. The login expires while the machine list is held. The dry reply's machine note reads its own
    // cached list and the login first; the start's own reads come second.
    // A first message fills the plugin's short cache of the machine list, so only the start's own reads are held.
    await t.drain();
    const reads = t.world.bb.loginReads.length;
    const gate = release();
    t.world.bb.hostsHold = gate.p;
    const m = t.send({ content: 'Fix the dated marketing test #chore' });
    await until(() => t.world.bb.loginReads.length >= reads + 2);
    t.world.bb.logins.host_peter = { codex: 'expired' };
    await pause(60);
    gate.open();
    t.world.bb.hostsHold = null;
    await until(() => t.repliesIn(m).length === 1);
    assert.match(t.repliesIn(m)[0]!, /Codex login on your BB \(Peter's mini\) has expired/);
    assert.deepEqual(t.world.spawns, []);
    // 2. A BB thread takes the task while the machine list is held.
    t.world.bb.logins.host_peter = {};
    t.world.bb.tasks['NM-8'] = { id: 'tsk_nm8', tracker: 'trk_nm', threads: [], attachments: [] };
    const before = t.world.bb.loginReads.length;
    const gate2 = release();
    t.world.bb.hostsHold = gate2.p;
    const n = t.send({ content: 'Fix the test task:NM-8 #chore' });
    await until(() => t.world.bb.loginReads.length >= before + 2);
    await pause(30);
    t.world.bb.tasks['NM-8']!.threads.push({ threadId: 'thr_other', title: 'Rework the inventory list', liveStatus: 'working' });
    gate2.open();
    t.world.bb.hostsHold = null;
    await until(() => t.repliesIn(n).length === 1);
    assert.match(t.repliesIn(n)[0]!, /NM-8 is held by the run "Rework the inventory list"/);
    assert.deepEqual(t.world.spawns, []);
    // 3. The tracker is linked to another project within the minute an earlier read could have cached it.
    t.world.bb.tasks['NM-8']!.threads.length = 0;
    t.world.bb.trackers[0]!.linkedBbProjectId = 'proj_other';
    const o = t.send({ content: 'Fix the test task:NM-8 #chore' });
    await until(() => t.repliesIn(o).length === 1);
    assert.match(t.repliesIn(o)[0]!, /NM-8 is in a project #factory does not use/);
    assert.deepEqual(t.world.spawns, []);
  } finally { await t.stop(); }
});

test('every task the request names is checked, not only the one its task tag picks (PR 5 read 1, finding 7)', async () => {
  const t = await live({ startsAtOnce: 5 }, { runsAtOnce: 5, otherProjectIds: [] });
  try {
    t.world.bb.tasks['OT-5'] = { id: 'tsk_ot5', tracker: 'trk_ot', threads: [], attachments: [] };
    t.world.bb.tasks['NM-7'] = { id: 'tsk_nm7', tracker: 'trk_nm', threads: [{ threadId: 'thr_other', title: 'Rework the inventory list', liveStatus: 'working' }], attachments: [] };
    t.world.bb.tasks['NM-8'] = { id: 'tsk_nm8', tracker: 'trk_nm', threads: [], attachments: [] };
    t.world.bb.tasks['NM-11'] = { id: 'tsk_nm11', tracker: 'trk_nm', threads: [], attachments: [] };
    const cases: [string, RegExp][] = [
      ['Fix OT-5 and NM-7 under task:NM-8 #chore', /OT-5 is in a project #factory does not use/],
      ['Fix NM-7 under task:NM-8 #chore', /NM-7 is held by the run "Rework the inventory list", which is still working/],
      ['Fix NM-404 under task:NM-8 #chore', /There is no task NM-404/],
    ];
    for (const [text, why] of cases) {
      const m = t.send({ content: text });
      await until(() => t.repliesIn(m).length === 1);
      assert.match(t.repliesIn(m)[0]!, why, text);
    }
    assert.deepEqual(t.world.spawns, []);
    const ok = t.send({ content: 'Fix NM-11 under task:NM-8 #chore' });
    await until(() => t.repliesIn(ok).length === 1);
    assert.match(t.repliesIn(ok)[0]!, /^\*\*Started\.\*\*/);
  } finally { await t.stop(); }
});

test('a start BB did not confirm keeps its place in every cap, and its message is not recorded as started (PR 5 read 1, finding 8)', async () => {
  // BB answers with an error; the thread appears only after the plugin looked.
  const t = await live({}, { perUserDailyCap: 1, channelDailyCap: 1 });
  try {
    t.world.bb.spawn = 'error';
    const m = t.send({ content: 'Fix the dated marketing test #chore' });
    await until(() => t.repliesIn(m).length === 1);
    assert.match(t.repliesIn(m)[0]!, /^\*\*Not confirmed\.\*\*/);
    assert.equal(startOf(t, m)!.state, 'unknown');
    assert.equal(stateOf(t, m)!.state, 'unconfirmed');
    t.world.bb.threads.push({ id: 'thr_late', projectId: 'proj_npi', title: 'late', createdAt: Date.now(), updatedAt: Date.now(), environmentId: 'env_late', originPluginId: 'discord-notifications', visibility: 'visible', metadata: { discordRequest: m } } as never);
    await t.emit('thread.created', 'thr_late');
    await until(() => t.repliesIn(m).length === 2);
    assert.match(t.repliesIn(m)[1]!, /^\*\*Started after all\.\*\*/);
    t.world.bb.spawn = 'ok';
    const n = t.send({ content: 'Tidy the old fixtures #chore' });
    await until(() => t.repliesIn(n).length === 1);
    assert.match(t.repliesIn(n)[0]!, /today's 1 runs/);
    assert.equal(spawned(t).length, 1);
  } finally { await t.stop(); }
  // No answer and no thread: past its longest run time it still holds the at-once cap.
  const u = await live({}, { runsAtOnce: 1, maxRunMinutes: 5 }, { spawnMs: 50 });
  try {
    const gate = release();
    u.world.bb.hold = gate.p;
    const m = u.send({ content: 'Fix the dated marketing test #chore' });
    await until(() => u.repliesIn(m).length === 1);
    assert.match(u.repliesIn(m)[0]!, /^\*\*Not confirmed\.\*\*/);
    assert.equal(stateOf(u, m)!.state, 'unconfirmed');
    u.world.bb.hold = null;
    const realNow = Date.now;
    Date.now = () => realNow() + 6 * 60_000;
    const n = u.send({ content: 'Tidy the old fixtures #chore' });
    await until(() => u.repliesIn(n).length === 1);
    assert.match(u.repliesIn(n)[0]!, /already has 1 run going, its most at once/);
    gate.open();
  } finally { await u.stop(); }
});

test('a run past its longest run time, counted from when it was sent, is asked to stop until its turn is over (PR 5 read 1, finding 9)', async () => {
  const t = await live({}, { maxRunMinutes: 5 });
  try {
    const m = t.send({ content: 'Fix the dated marketing test #chore' });
    await until(() => t.repliesIn(m).length === 1);
    // A crash right after the stop was marked: BB was never asked.
    t.database().prepare('UPDATE bot_starts SET stop_requested_at=? WHERE request_id=?').run(Date.now(), m);
    const realNow = Date.now;
    Date.now = () => realNow() + 6 * 60_000;
    await sweep(t);
    assert.deepEqual(t.world.bb.stops, ['thr_run1'], 'the stop is asked once its retry is due');
    // BB refuses the stop: it is asked again a minute later, and not before.
    t.world.bb.stopFails = 1;
    Date.now = () => realNow() + 7 * 60_000 + 1000;
    await sweep(t);
    assert.equal(t.world.bb.stops.length, 2);
    await sweep(t);
    assert.equal(t.world.bb.stops.length, 2, 'not again within the minute');
    Date.now = () => realNow() + 8 * 60_000 + 2000;
    await sweep(t);
    assert.equal(t.world.bb.stops.length, 3, 'asked again after BB refused');
    // Its turn is over: no more stops.
    t.world.bb.turns.thr_run1 = { seq: 9, type: 'system/thread/interrupted' };
    await t.emit('thread.idle', 'thr_run1', { lastAssistantText: 'Stopped partway.' });
    Date.now = () => realNow() + 10 * 60_000;
    await sweep(t);
    assert.equal(t.world.bb.stops.length, 3);
  } finally { await t.stop(); }
  // A start confirmed late gets only what is left of its time, counted from when it was sent.
  const u = await live({}, { maxRunMinutes: 5 }, { spawnMs: 50 });
  try {
    const gate = release();
    u.world.bb.hold = gate.p;
    const m = u.send({ content: 'Fix the dated marketing test #chore' });
    await until(() => u.repliesIn(m).length === 1);
    u.world.bb.hold = null;
    const realNow = Date.now;
    Date.now = () => realNow() + 4 * 60_000;
    gate.open();
    await until(() => u.world.bb.threads.length === 1);
    await u.emit('thread.created', u.world.bb.threads[0]!.id);
    await until(() => u.repliesIn(m).length === 2);
    Date.now = () => realNow() + 5 * 60_000 + 1000;
    await sweep(u);
    assert.deepEqual(u.world.bb.stops, [u.world.bb.threads[0]!.id], 'stopped five minutes after it was sent, not after it was confirmed');
  } finally { await u.stop(); }
});

test('a run\'s result waits for its request\'s reply, survives a reload, and counts as posted only once Discord took it (PR 5 read 1, finding 10)', async () => {
  // 1. The run ends while its spawn answer is still pending.
  const t = await live({}, {}, { spawnMs: 400 });
  try {
    t.world.bb.spawn = 'hang';
    const m = t.send({ content: 'Fix the dated marketing test #chore' });
    await until(() => t.world.bb.threads.length === 1);
    await t.emit('thread.created', 'thr_run1');
    await t.emit('thread.idle', 'thr_run1', { lastAssistantText: 'Replied pong.' });
    await until(() => t.repliesIn(m).length === 2, 5000);
    assert.match(t.repliesIn(m)[0]!, /^\*\*Started\.\*\*/);
    assert.match(t.repliesIn(m)[1]!, /^\*\*Done\.\*\*[\s\S]*Replied pong\./);
    await until(async () => (await recent(t, m))?.result?.delivery === 'sent');
    // 2. Discord refuses the next result: it is not counted as posted.
    t.http.control.respond = c => c.method === 'POST' && /Second turn/.test(String(c.body?.content ?? ''))
      ? new Response(JSON.stringify({ message: 'Missing Access', code: 50001 }), { status: 403, headers: { 'content-type': 'application/json' } }) : undefined;
    t.world.bb.turns.thr_run1 = { seq: 20, type: 'turn/started' };
    await t.emit('thread.idle', 'thr_run1', { lastAssistantText: 'Second turn done.' });
    await until(async () => (await recent(t, m))?.result?.delivery === 'failed');
    assert.match((await recent(t, m))!.result!.error ?? '', /403|Missing Access/);
  } finally { await t.stop(); }
  // 3. A reload after the turn was recorded and before its result was queued.
  const u = await live();
  try {
    const m = u.send({ content: 'Fix the dated marketing test #chore' });
    await until(() => u.repliesIn(m).length === 1);
    u.world.bb.prs.env_run1 = { outcome: 'available', pullRequest: { number: 12, url: 'https://github.com/peterkimpk1/NPI-manager/pull/12', state: 'draft', title: 'Fix', checks: { state: 'passing' } } };
    const gate = release();
    u.world.bb.prsHold = gate.p;
    void u.emit('thread.idle', 'thr_run1', { lastAssistantText: 'Replied pong.' });
    await until(() => u.rows<{ last_turn: string | null }>('SELECT last_turn FROM bot_starts WHERE request_id=?', m)[0]?.last_turn != null);
    await u.restart();
    gate.open();
    u.world.bb.prsHold = null;
    await sweep(u);
    await until(() => u.repliesIn(m).length === 2);
    assert.match(u.repliesIn(m)[1]!, /^\*\*Done\.\*\*[\s\S]*Replied pong\./);
  } finally { await u.stop(); }
});

test('a run has one status card in its thread, edited in place, and a file its visual-render check attested is shown or named as unavailable (PR 5 read 1, finding 11)', async () => {
  const t = await live();
  try {
    const shot = png(7);
    const sha = createHash('sha256').update(shot).digest('hex');
    const missing = 'a'.repeat(64);
    t.world.bb.tasks['NM-9'] = { id: 'tsk_nm9', tracker: 'trk_nm', threads: [], attachments: [] };
    const m = t.send({ content: 'Fix the save button task:NM-9 #ui-small' });
    await until(() => t.repliesIn(m).length === 1 && t.http.cards(m).length === 1);
    const created = t.http.cards(m)[0]!;
    assert.equal(created.method, 'POST');
    assert.match(created.status, /Started/);
    const task = t.world.bb.tasks['NM-9']!;
    task.threads.push({ threadId: 'thr_run1', title: 'run', liveStatus: 'idle' });
    task.attachments.push({ id: 'att0000000021', fileName: 'render.png', mime: 'image/png', sizeBytes: shot.length, createdAt: later(), bytes: shot, threadId: 'thr_run1' });
    await t.emit('thread.idle', 'thr_run1', { lastAssistantText: `Moved it.\nvisual-render sha256: ${sha}\nvisual-render sha256: ${missing}` });
    await until(() => t.repliesIn(m).length === 2 && t.http.cards(m).length === 2);
    const edited = t.http.cards(m)[1]!;
    const index = t.http.calls.findIndex(c => c.body === created.body);
    assert.equal(edited.method, 'PATCH');
    assert.equal(edited.message, String(800000000000000000n + BigInt(index + 1)), 'the card is edited, not posted again');
    assert.match(edited.status, /Done/);
    const result = t.http.replies().filter(r => r.thread === m).slice(1);
    assert.ok(result.some(r => (r.files ?? []).includes('render.png')), 'the attested file is attached');
    assert.match(JSON.stringify(result.map(r => r.body)), /visual-render check/);
    assert.match(result.map(r => r.content).join('\n'), /Skipped visual-render-a{12}\.png: the image could not be read\./);
  } finally { await t.stop(); }
});
