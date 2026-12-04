/**
 * The twelve findings of review read 1 of PR #5 (NM-3472, at 06f0f7a), as scenarios on the fake host,
 * fake Discord and fake BB. Each test named "(PR 5 read 1, finding N)" fails on 06f0f7a: `proof/read1.sh`
 * runs this file there. Finding 12 (the end-to-end script) is in `e2e-script.test.ts`.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createFakePluginHost } from '@get-bb/plugin-sdk/testing';
import { AK, CH, hostSetup, PETER, until, type Host } from './fakes/host.ts';

const setup = hostSetup(createFakePluginHost as never);
const live = (settings: Record<string, string | number | boolean> = {}, channel: Record<string, unknown> = {}, extra: { spawnMs?: number; freshMs?: number } = {}) =>
  setup({ discordStarts: true, ...settings }, { startWork: ['chore', 'ui-small'], ...channel }, { live: true, ...extra });

const spawned = (t: Host) => t.world.spawns as { input: { type: string; text?: string }[] }[];
const stateOf = (t: Host, id: string) => t.rows<{ state: string; detail: string }>('SELECT state, detail FROM bot_messages WHERE id=?', id)[0];
const startOf = (t: Host, id: string) => t.rows<{ state: string }>('SELECT state FROM bot_starts WHERE request_id=?', id)[0];
const release = () => { let open!: () => void; const p = new Promise<void>(r => { open = r; }); return { p, open }; };
const settled = (t: Host, id: string) => until(() => !['queued', 'handling'].includes(stateOf(t, id)?.state ?? 'queued'));
const pause = (ms: number) => new Promise(r => setTimeout(r, ms));
/**
 * Moves the clock two minutes on, so the plugin's short caches of BB's lists are stale and the next
 * message reads BB. Unlike `ageCaches`, time keeps running: these findings are about what changes while a read waits.
 */
const age = () => { const real = Date.now; Date.now = () => real() + 120_000; };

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
    for (const id of [first, second]) assert.match(t.repliesIn(id)[0]!, /off at some point after this was sent/i);
    // Sent once starts are on again, a request starts.
    await pause(5);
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
  const t = await live({ startsAtOnce: 5 }, { runsAtOnce: 5, otherProjectIds: [] }, { freshMs: 40 });
  try {
    // 1. The login expires while the machine list is held. The dry reply's machine note reads its own
    // cached list and the login first; the start's own reads come second.
    const gate = release();
    t.world.bb.hostsHold = gate.p;
    const m = t.send({ content: 'Fix the dated marketing test #chore' });
    await until(() => t.world.bb.loginReads.length >= 2);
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
    const gate2 = release();
    t.world.bb.hostsHold = gate2.p;
    const n = t.send({ content: 'Fix the test task:NM-8 #chore' });
    await until(() => stateOf(t, n)?.state === 'handling');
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
