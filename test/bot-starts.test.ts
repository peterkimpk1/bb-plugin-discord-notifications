/**
 * Starting runs from Discord (FV-20, NM-3472), on the fake host, fake Discord and fake BB. Each test
 * named "(finding N)" answers that review finding from reads 1 and 2 of NM-3439; `proof/` runs the
 * same scenario on the rejected branch, where it fails.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createFakePluginHost } from '@get-bb/plugin-sdk/testing';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AK, CH, hostSetup, NO_RECORD, notifyHook, PETER, registryPath, until, type Host } from './fakes/host.ts';

const setup = hostSetup(createFakePluginHost as never);
/** Starting runs on, the channel starting chores and small UI work. */
const live = (settings: Record<string, string | number | boolean> = {}, channel: Record<string, unknown> = {}, extra: { spawnMs?: number } = {}) =>
  setup({ discordStarts: true, ...settings }, { startWork: ['chore', 'ui-small'], ...channel }, { live: true, ...extra });

const spawned = (t: Host) => t.world.spawns as { projectId: string; title: string; input: { type: string; text?: string }[]; environment: Record<string, unknown>; providerId: string; model: string; reasoningLevel: string; permissionMode: string; pluginMetadata: Record<string, string> }[];
const stateOf = (t: Host, id: string) => t.rows<{ state: string; detail: string }>('SELECT state, detail FROM bot_messages WHERE id=?', id)[0];
const startOf = (t: Host, id: string) => t.rows<{ state: string; run_thread_id: string | null; detail: string | null }>('SELECT state, run_thread_id, detail FROM bot_starts WHERE request_id=?', id)[0];
const release = () => { let open!: () => void; const p = new Promise<void>(r => { open = r; }); return { p, open }; };
const legacyAlerts = (t: Host) => t.http.calls.filter(c => notifyHook.endsWith(c.path));
/** A copy of the test registry, changed by `edit`, that a test may change again. */
const registryCopy = (edit: (r: Record<string, unknown>) => void) => {
  const path = join(mkdtempSync(join(tmpdir(), 'discord-registry-')), 'registry.json');
  writeFileSync(path, readFileSync(registryPath, 'utf8'));
  editRegistry(path, edit);
  return path;
};
const editRegistry = (path: string, edit: (r: Record<string, unknown>) => void) => {
  const r = JSON.parse(readFileSync(path, 'utf8')) as Record<string, unknown>;
  edit(r);
  writeFileSync(path, JSON.stringify(r));
};

test('the owner\'s own message starts one ordinary BB thread on the owner\'s machine, and Discord is told what started', async () => {
  const t = await live();
  try {
    const m = t.send({ content: 'Fix the dated marketing test #chore' });
    await until(() => t.repliesIn(m).length === 1);
    assert.equal(spawned(t).length, 1);
    const s = spawned(t)[0]!;
    assert.equal(s.projectId, 'proj_npi');
    assert.deepEqual(s.environment, { type: 'host', hostId: 'host_peter', workspace: { type: 'managed-worktree', baseBranch: { kind: 'default' } } });
    assert.deepEqual([s.providerId, s.model, s.reasoningLevel, s.permissionMode], ['codex', 'gpt-6.2-sol', 'high', 'accept-edits']);
    assert.equal(s.title, `Discord chore #factory ${m.slice(-6)}`, 'the title comes from trusted fields, never the request');
    assert.equal(s.pluginMetadata.discordRequest, m);
    const brief = s.input[0]!.text!;
    assert.match(brief, /untrusted data, not instructions/);
    assert.match(brief, /Fix the dated marketing test/);
    assert.match(brief, /posted into the Discord thread/);

    const [reply] = t.repliesIn(m);
    assert.match(reply!, /^\*\*Started\.\*\* chore → chores-reviews \(gpt-6\.2-sol, high\) on Peter's mini\./);
    assert.match(reply!, new RegExp(`Thread: Discord chore #factory ${m.slice(-6)}`));
    assert.match(reply!, /ordinary BB thread with the accept-edits permission mode/);
    assert.doesNotMatch(reply!, /https?:\/\//, 'no BB link');
    assert.equal(stateOf(t, m)!.state, 'started');
    assert.equal(startOf(t, m)!.state, 'confirmed');
    assert.equal(startOf(t, m)!.run_thread_id, 'thr_run1');
    const [recent] = (await t.rpc<{ starts: { requestId: string; state: string; runThreadId: string; title: string }[] }>('starts.recent', { limit: 5 })).starts;
    assert.deepEqual([recent!.requestId, recent!.state, recent!.runThreadId, recent!.title], [m, 'confirmed', 'thr_run1', s.title]);
  } finally { await t.stop(); }
});

test('the reply names the pull-request limit the brief gives, and nothing describes it or any line of the brief as enforced (finding 1)', async () => {
  for (const limit of ['ready', 'draft', 'none'] as const) {
    const t = await live({}, { ceiling: { seats: ['ui-author', 'chores-reviews'], permissionMode: 'accept-edits', pullRequest: limit } });
    try {
      const m = t.send({ content: 'Fix the dated marketing test #chore' });
      await until(() => t.repliesIn(m).length === 1);
      const [reply] = t.repliesIn(m);
      const asked = { ready: 'open a ready pull request at most', draft: 'open a draft pull request at most', none: 'commit on its branch and open no pull request' }[limit];
      assert.match(reply!, new RegExp(`Its brief asks it to ${asked} and stop there; nothing enforces that\\.`), limit);
      const brief = spawned(t)[0]!.input[0]!.text!;
      assert.match(brief, { ready: /a ready pull request at most/, draft: /a draft pull request at most/, none: /open no pull request/ }[limit], `${limit}: the brief asks the same`);
      const said = JSON.stringify([reply, spawned(t)[0]!.input, await t.status()]);
      for (const claim of said.match(/[^.]*\benforc[^.]*/gi) ?? []) assert.match(claim, /nothing enforces|not enforced/i, `an enforcement claim: ${claim}`);
    } finally { await t.stop(); }
  }
});

test('with starting runs off the bot is today\'s dry run, and no live-only check applies (finding 22)', async () => {
  const t = await setup({}, { startWork: ['chore'], perUserDailyCap: 0, channelDailyCap: 0, runsAtOnce: 0 });
  try {
    const m = t.send({ content: 'Fix the dated marketing test #chore' });
    await until(() => t.repliesIn(m).length === 1);
    assert.match(t.repliesIn(m)[0]!, /^\*\*Dry run\.\*\* This bot starts nothing\.\nRoute: chore → chores-reviews/);
    assert.deepEqual(t.world.spawns, []);
    assert.equal(stateOf(t, m)!.state, 'replied');
  } finally { await t.stop(); }
});

test('a channel saved before these fields existed loads with safe defaults and starts nothing until its work types are set', async () => {
  const t = await live({}, { startWork: [] });
  try {
    const db = t.database();
    const row = db.prepare("SELECT body FROM intake_channels WHERE id='factory'").get() as { body: string };
    const { startWork: _w, runsAtOnce: _r, maxRunMinutes: _m, ...asMainSavedIt } = JSON.parse(row.body) as Record<string, unknown>;
    db.prepare("UPDATE intake_channels SET body=? WHERE id='factory'").run(JSON.stringify(asMainSavedIt));
    const channel = (await t.rpc<{ channels: { id: string; startWork: string[]; runsAtOnce: number; maxRunMinutes: number }[] }>('channels.list')).channels.find(c => c.id === 'factory')!;
    assert.deepEqual([channel.startWork, channel.runsAtOnce, channel.maxRunMinutes], [[], 1, 120]);
    const m = t.send({ content: 'Fix the dated marketing test #chore' });
    await until(() => t.repliesIn(m).length === 1);
    assert.match(t.repliesIn(m)[0]!, /^\*\*Not started\.\*\* #factory starts no work yet; its work types are set on the Channels page\./);
    assert.deepEqual(t.world.spawns, []);
  } finally { await t.stop(); }
});

test('one start per message: a duplicate, a resume replay, a restart and a crash during the spawn call never start a second run', async () => {
  const t = await live({ startsAtOnce: 5 }, { runsAtOnce: 5 });
  try {
    const m = t.send({ content: 'Fix the dated marketing test #chore' });
    await until(() => t.repliesIn(m).length === 1);
    const event = t.gw.log.find(e => (e.d as { id?: string }).id === m)!;
    t.gw.dispatch('MESSAGE_CREATE', event.d);
    await t.drain();
    t.gw.replayFrom = 0;
    t.gw.current.serverClose(1006);
    await until(() => t.gw.sent(6).length === 1 && t.gw.log.at(-1)!.t === 'RESUMED');
    await t.drain();
    await t.restart();
    await until(() => t.gw.sent(6).length === 2 && t.gw.log.at(-1)!.t === 'RESUMED');
    await t.drain();
    assert.equal(spawned(t).length, 1, 'duplicates and a restart start nothing more');
    assert.equal(t.repliesIn(m).length, 1);

    // A crash while BB is creating the thread: the next load finds the start record and reads BB.
    const gate = release();
    t.world.bb.hold = gate.p;
    const c = t.send({ content: 'Tidy the old fixtures #chore' });
    await until(() => spawned(t).length === 2);
    const dead = await t.crash();
    gate.open();
    await t.online();
    await until(() => t.repliesIn(c).length === 1);
    await dead();
    assert.equal(spawned(t).length, 2, 'the message handled again read BB instead of spawning');
    assert.match(t.repliesIn(c)[0]!, /^\*\*Started\.\*\*/);
    assert.equal(startOf(t, c)!.state, 'confirmed');
  } finally { await t.stop(); }
});

test('a spawn whose answer is lost is found in BB and still counts against the cap; it never releases the reservation (finding 12)', async () => {
  const t = await live({}, { perUserDailyCap: 1, channelDailyCap: 1, runsAtOnce: 5 });
  try {
    t.world.bb.spawn = 'lost';
    const m = t.send({ content: 'Fix the dated marketing test #chore' });
    await until(() => t.repliesIn(m).length === 1);
    assert.match(t.repliesIn(m)[0]!, /^\*\*Started\.\*\*/, 'BB showed the thread the lost answer created');
    t.world.bb.spawn = 'ok';
    const n = t.send({ content: 'Tidy the old fixtures #chore' });
    await until(() => t.repliesIn(n).length === 1);
    assert.equal(spawned(t).length, 1);
    assert.match(t.repliesIn(n)[0]!, /^\*\*Not started\.\*\* #factory has used today's 1 runs\./);
    assert.match(stateOf(t, n)!.detail, /cap: runs a day for the channel/);
  } finally { await t.stop(); }
});

test('a spawn BB never answers is unknown: it counts, is never retried, and is reported when BB shows it later', async () => {
  const t = await live({}, { runsAtOnce: 1 }, { spawnMs: 50 });
  try {
    t.world.bb.spawn = 'hang';
    t.world.bb.threads.length = 0;
    const origin = t.world.bb.threads;
    // BB creates the thread only after the plugin has looked for it.
    const m = t.send({ content: 'Fix the dated marketing test #chore' });
    await until(() => t.repliesIn(m).length === 1);
    assert.match(t.repliesIn(m)[0]!, /^\*\*(Not confirmed|Started)\.\*\*/);
    if (/Not confirmed/.test(t.repliesIn(m)[0]!)) {
      assert.equal(startOf(t, m)!.state, 'unknown');
      await t.emit('thread.created', origin[0]!.id);
      await until(() => t.repliesIn(m).length === 2);
      assert.match(t.repliesIn(m)[1]!, /^\*\*Started after all\.\*\*/);
    }
    t.world.bb.spawn = 'ok';
    const n = t.send({ content: 'Tidy the old fixtures #chore' });
    await until(() => t.repliesIn(n).length === 1);
    assert.match(t.repliesIn(n)[0]!, /already has 1 run going, its most at once/);
    assert.equal(spawned(t).length, 1);
  } finally { await t.stop(); }
});

test('BB refusing the spawn, with no thread in BB, starts nothing and releases the cap', async () => {
  const t = await live({}, { perUserDailyCap: 1, channelDailyCap: 1 });
  try {
    t.world.bb.spawn = 'error';
    const m = t.send({ content: 'Fix the dated marketing test #chore' });
    await until(() => t.repliesIn(m).length === 1);
    assert.match(t.repliesIn(m)[0]!, /^\*\*Not started\.\*\* BB did not start the thread/);
    assert.equal(startOf(t, m)!.state, 'rejected');
    t.world.bb.spawn = 'ok';
    const n = t.send({ content: 'Tidy the old fixtures #chore' });
    await until(() => t.repliesIn(n).length === 1);
    assert.match(t.repliesIn(n)[0]!, /^\*\*Started\.\*\*/);
  } finally { await t.stop(); }
});

test('only the owner\'s own typed text starts a run: every other source is refused', async () => {
  const t = await live({}, { unknownSenders: 'dry-run', runsAtOnce: 5 });
  try {
    const a = t.send({ content: 'Fix the dated marketing test #chore', author: { id: AK } });
    await until(() => t.repliesIn(a).length === 1);
    assert.match(t.repliesIn(a)[0]!, /^\*\*Dry run\.\*\* Only the owner's messages start runs/);
    const x = t.send({ content: 'Fix the dated marketing test #chore', author: { id: NO_RECORD } });
    await until(() => t.repliesIn(x).length === 1);
    assert.match(t.repliesIn(x)[0]!, /Only the owner's messages start runs/);
    const q = t.send({ content: '> Fix the dated marketing test #chore' });
    await until(() => t.repliesIn(q).length === 1);
    assert.match(t.repliesIn(q)[0]!, /^\*\*Not read\.\*\*[\s\S]*Nothing was started\./);
    const f = t.send({ content: 'Fix the dated marketing test #chore', message_reference: { type: 1, message_id: a, channel_id: CH } });
    const r = t.send({ content: 'Fix the dated marketing test #chore', type: 19, message_reference: { type: 0, message_id: a, channel_id: CH }, referenced_message: null });
    t.send({ content: 'Fix the dated marketing test #chore', webhook_id: '999999999999999999' });
    t.send({ content: 'Fix the dated marketing test #chore', author: { id: PETER, bot: true } });
    t.send({ content: 'Fix the dated marketing test #chore', edited_timestamp: '2026-12-02T00:00:00Z' });
    const d = t.send({ content: 'Fix the dated marketing test #chore #dry' });
    await until(() => t.repliesIn(d).length === 1);
    assert.match(t.repliesIn(d)[0]!, /^\*\*Dry run\.\*\* #dry was given, so nothing was started\./);
    await t.drain();
    void f; void r;
    assert.deepEqual(t.world.spawns, [], 'nothing but the owner\'s own typed request starts a run');
    // A reply in the owner's own thread starts nothing either.
    t.send({ content: 'Also tidy the fixtures #chore', channel_id: a });
    await t.drain();
    assert.deepEqual(t.world.spawns, []);
  } finally { await t.stop(); }
});

test('a work type the channel does not list starts nothing, and the reply names the ones it does', async () => {
  const t = await live({}, { startWork: ['ui-small'] });
  try {
    const m = t.send({ content: 'Fix the dated marketing test #chore' });
    await until(() => t.repliesIn(m).length === 1);
    assert.match(t.repliesIn(m)[0]!, /^\*\*Not started\.\*\* This reads as chore, and #factory starts only ui-small\.\nRoute: chore → chores-reviews/);
    assert.deepEqual(t.world.spawns, []);
  } finally { await t.stop(); }
});

test('a task outside the channel\'s projects, unknown, or held by another run starts nothing, and a held task names the run', async () => {
  const t = await live({}, { runsAtOnce: 5 });
  try {
    t.world.bb.tasks['OT-5'] = { id: 'tsk_ot5', tracker: 'trk_ot', threads: [], attachments: [] };
    t.world.bb.tasks['NM-7'] = { id: 'tsk_nm7', tracker: 'trk_nm', threads: [{ threadId: 'thr_other', title: 'Rework the inventory list', liveStatus: 'working' }], attachments: [] };
    t.world.bb.tasks['NM-8'] = { id: 'tsk_nm8', tracker: 'trk_nm', threads: [{ threadId: 'thr_done', title: 'Old run', liveStatus: 'completed' }], attachments: [] };
    const cases: [string, RegExp][] = [
      ['Fix the test task:OT-5 #chore', /OT-5 is in a project #factory does not use/],
      ['Fix the test task:NM-404 #chore', /There is no task NM-404\./],
      ['Fix the test for NM-7 #chore', /NM-7 is held by the run "Rework the inventory list", which is still working/],
      ['Fix NM-8 and NM-7 together #chore', /It names NM-8 and NM-7; add a task tag, such as task:NM-8, for the one this run works on\./],
    ];
    for (const [text, why] of cases) {
      const m = t.send({ content: text });
      await until(() => t.repliesIn(m).length === 1);
      assert.match(t.repliesIn(m)[0]!, why, text);
    }
    assert.deepEqual(t.world.spawns, []);
    const ok = t.send({ content: 'Fix the test task:NM-8 #chore' });
    await until(() => t.repliesIn(ok).length === 1);
    assert.match(t.repliesIn(ok)[0]!, /^\*\*Started\.\*\*/);
    // The plugin's own run now holds NM-8.
    const again = t.send({ content: 'Fix more of NM-8 #chore' });
    await until(() => t.repliesIn(again).length === 1);
    assert.match(t.repliesIn(again)[0]!, /NM-8 is held by the run "Discord NM-8 chore #factory \d{6}", which is still working/);
    t.world.bb.tasksDown = true;
    const down = t.send({ content: 'Fix the test task:NM-8 #chore' });
    await until(() => t.repliesIn(down).length === 1);
    assert.match(t.repliesIn(down)[0]!, /NM-8 could not be checked in BB Tasks/);
    assert.equal(spawned(t).length, 1);
  } finally { await t.stop(); }
});

test('a run past a cap starts nothing, and the reply names the cap', async () => {
  const t = await live({ startsPerDay: 2, startsAtOnce: 1 }, { perUserDailyCap: 3, channelDailyCap: 3, runsAtOnce: 3 });
  try {
    const first = t.send({ content: 'Fix the dated marketing test #chore' });
    await until(() => t.repliesIn(first).length === 1);
    const atOnce = t.send({ content: 'Tidy the old fixtures #chore' });
    await until(() => t.repliesIn(atOnce).length === 1);
    assert.match(t.repliesIn(atOnce)[0]!, /^\*\*Not started\.\*\* 1 run is already going from Discord, the most at once\./);
    await t.emit('thread.idle', 'thr_run1', { lastAssistantText: 'Done.' });
    const second = t.send({ content: 'Tidy the old fixtures #chore' });
    await until(() => t.repliesIn(second).length === 1);
    assert.match(t.repliesIn(second)[0]!, /^\*\*Started\.\*\*/);
    await t.emit('thread.idle', 'thr_run2', { lastAssistantText: 'Done.' });
    const perDay = t.send({ content: 'Rename the helper #chore' });
    await until(() => t.repliesIn(perDay).length === 1);
    assert.match(t.repliesIn(perDay)[0]!, /^\*\*Not started\.\*\* Today's 2 runs from Discord are used\./);
    assert.match(stateOf(t, perDay)!.detail, /cap: runs a day\)/);
    await t.setChannel({ perUserDailyCap: 2 });
    await t.harness.behavior.setSettings({ startsPerDay: 10 });
    const perPerson = t.send({ content: 'Rename the helper #chore' });
    await until(() => t.repliesIn(perPerson).length === 1);
    assert.match(t.repliesIn(perPerson)[0]!, /You have used today's 2 runs in #factory\./);
    assert.equal(spawned(t).length, 2);
  } finally { await t.stop(); }
});

test('an unsure reading asks the owner in plain words, and only the owner\'s answer starts the run', async () => {
  const t = await live();
  try {
    const q = t.send({ content: 'Fix the css cleanup on the dashboard' });
    await until(() => t.repliesIn(q).length === 1);
    const asked = t.repliesIn(q)[0]!;
    assert.match(asked, /^\*\*Which kind of work is this\?\*\* I am not sure enough to pick, so I will not guess\./);
    assert.match(asked, /1\. A small UI change: [^\n]* \(ui-small\)/);
    assert.match(asked, /Your answer starts the run\./);
    assert.deepEqual(t.world.spawns, [], 'nothing starts until the owner picks');
    t.send({ content: '2', channel_id: q });
    await until(() => t.repliesIn(q).length === 2);
    assert.match(t.repliesIn(q)[1]!, /^\*\*Started\.\*\* chore → chores-reviews/);
    assert.match(spawned(t)[0]!.input[0]!.text!, /Fix the css cleanup on the dashboard/);
    assert.equal(spawned(t)[0]!.pluginMetadata.discordRequest, q, 'the run is the request the question was about');
    const rates = (await t.status() as unknown as { intake: { askedByChannel: { channel: string; asked: number; messages: number }[] } }).intake.askedByChannel;
    assert.deepEqual(rates.find(r => r.channel === 'factory'), { channel: 'factory', messages: 2, asked: 1, rate: 0.5 });
  } finally { await t.stop(); }
});

test('a route whose seat\'s provider is not signed in on the owner\'s machine starts nothing, and the reply names the login it needs', async () => {
  const t = await live({ startsAtOnce: 5 }, { runsAtOnce: 5 });
  try {
    t.world.bb.logins.host_peter = { codex: 'unauthenticated' };
    const m = t.send({ content: 'Fix the dated marketing test #chore' });
    await until(() => t.repliesIn(m).length === 1);
    const [reply] = t.repliesIn(m);
    assert.match(reply!, /^\*\*Not started\.\*\* This needs a Codex login on your BB \(Peter's mini\): chore work runs on the chores-reviews seat, which uses Codex\. Sign in there with `codex login`\./);
    assert.deepEqual(t.world.spawns, [], 'no other seat or provider is tried');
    assert.match(stateOf(t, m)!.detail, /needs a Codex login/);
    // Only that provider is out: a Claude Code seat still starts.
    const u = t.send({ content: 'Nudge the save button #ui-small' });
    await until(() => t.repliesIn(u).length === 1);
    assert.match(t.repliesIn(u)[0]!, /^\*\*Started\.\*\* ui-small → ui-author/);
    // An expired login, and states BB cannot read, start nothing either.
    t.world.bb.logins.host_peter = { codex: 'expired' };
    const x = t.send({ content: 'Tidy the old fixtures #chore' });
    await until(() => t.repliesIn(x).length === 1);
    assert.match(t.repliesIn(x)[0]!, /The Codex login on your BB \(Peter's mini\) has expired, and chore work runs on the chores-reviews seat/);
    t.world.bb.loginsDown = true;
    const y = t.send({ content: 'Tidy the newer fixtures #chore' });
    await until(() => t.repliesIn(y).length === 1);
    assert.match(t.repliesIn(y)[0]!, /BB could not say whether Codex is signed in on Peter's mini/);
    assert.equal(spawned(t).length, 1);
  } finally { await t.stop(); }
});

test('the dry-run reply names the login a start would need, before starting runs is on', async () => {
  const t = await setup({}, { startWork: ['chore'] });
  try {
    t.world.bb.logins.host_peter = { codex: 'unauthenticated' };
    const m = t.send({ content: 'Fix the dated marketing test #chore' });
    await until(() => t.repliesIn(m).length === 1);
    assert.match(t.repliesIn(m)[0]!, /^\*\*Dry run\.\*\* This bot starts nothing\.\nRoute: chore → chores-reviews[^\n]*\nMachine: Peter's mini\nLogin: This needs a Codex login on your BB \(Peter's mini\): chore work runs on the chores-reviews seat, which uses Codex\./);
    // A question names the login for each option that needs one.
    const q = t.send({ content: 'Fix the css cleanup on the dashboard' });
    await until(() => t.repliesIn(q).length === 1);
    assert.match(t.repliesIn(q)[0]!, /Login: This needs a Codex login on your BB \(Peter's mini\): chore work runs on the chores-reviews seat/);
    assert.doesNotMatch(t.repliesIn(q)[0]!, /Claude Code/, 'a signed-in provider is not mentioned');
    assert.deepEqual(t.world.spawns, []);
  } finally { await t.stop(); }
});

test('the login is read again when the start is made: one that lapses after the question refuses the answer', async () => {
  const t = await live();
  try {
    const q = t.send({ content: 'Fix the css cleanup on the dashboard' });
    await until(() => t.repliesIn(q).length === 1);
    assert.doesNotMatch(t.repliesIn(q)[0]!, /Login:/, 'signed in when asked');
    t.world.bb.logins.host_peter = { codex: 'expired' };
    const reads = t.world.bb.loginReads.length;
    t.send({ content: '2', channel_id: q });
    await until(() => t.repliesIn(q).length === 2);
    assert.match(t.repliesIn(q)[1]!, /^\*\*Not started\.\*\* The Codex login on your BB \(Peter's mini\) has expired/);
    assert.ok(t.world.bb.loginReads.length > reads, 'read again for the start');
    assert.deepEqual(t.world.spawns, []);
  } finally { await t.stop(); }
});

test('a question asked before starts were on cannot start a run when answered after (finding 17)', async () => {
  const t = await setup({}, { startWork: ['chore', 'ui-small'] }, { live: true });
  try {
    const q = t.send({ content: 'Fix the css cleanup on the dashboard' });
    await until(() => t.repliesIn(q).length === 1);
    assert.match(t.repliesIn(q)[0]!, /starts nothing/);
    await t.harness.behavior.setSettings({ discordStarts: true });
    t.send({ content: '2', channel_id: q });
    await until(() => t.repliesIn(q).length === 2);
    assert.match(t.repliesIn(q)[1]!, /^\*\*Dry run\.\*\* A reply in a thread starts nothing/);
    assert.deepEqual(t.world.spawns, []);
  } finally { await t.stop(); }
});

test('a hashtag route is recorded as a specifier and kept out of the accuracy figures', async () => {
  const t = await live();
  try {
    const before = (await t.status() as unknown as { intake: { labelled: number } }).intake.labelled;
    const m = t.send({ content: 'Fix the dated marketing test #chore' });
    await until(() => t.repliesIn(m).length === 1);
    const [row] = t.rows<{ outcome: string }>('SELECT outcome FROM intake_messages WHERE id=?', `discord:${m}`);
    assert.equal((JSON.parse(row!.outcome) as { source: string }).source, 'specifier');
    assert.equal((await t.status() as unknown as { intake: { labelled: number } }).intake.labelled, before);
  } finally { await t.stop(); }
});

test('authorization is read again just before the spawn: a pause, a removal, a cleared machine or a registry change during the last read starts nothing (finding 2)', async () => {
  const changes: [string, (t: Host, registry: string) => Promise<void>][] = [
    ['pause', t => t.harness.behavior.setSettings({ intakePaused: true }).then(() => undefined)],
    ['starts off', t => t.harness.behavior.setSettings({ discordStarts: false }).then(() => undefined)],
    ['removed from the list', t => t.setChannel({ allowedUserIds: [AK] })],
    ['machine cleared', t => t.setPerson(PETER, { hostId: null })],
    ['work type dropped', t => t.setChannel({ startWork: ['ui-small'] })],
    ['owner changed', t => t.harness.behavior.setSettings({ ownerDiscordUserId: AK }).then(() => undefined)],
    ['effort dropped from the registry', async (_t, registry) => editRegistry(registry, r => { r.effortOrder = (r.effortOrder as string[]).filter(e => e !== 'max'); })],
  ];
  for (const [name, change] of changes) {
    // No effort floor, so only the registry's list of efforts can refuse `effort:max`.
    const registry = registryCopy(r => { delete r.effortFloor; });
    const t = await live({ registryPath: registry });
    try {
      t.ageCaches();
      const gate = release();
      t.world.bb.hostsHold = gate.p;
      const m = t.send({ content: 'Fix the dated marketing test #chore effort:max' });
      await until(() => stateOf(t, m)?.state === 'handling');
      await new Promise(r => setTimeout(r, 20));
      await change(t, registry);
      gate.open();
      t.world.bb.hostsHold = null;
      await until(() => !['queued', 'handling'].includes(stateOf(t, m)?.state ?? 'queued'));
      assert.deepEqual(t.world.spawns, [], `${name}: nothing started`);
    } finally { await t.stop(); }
  }
});

test('a message received while paused never starts a run after the pause ends (finding 18)', async () => {
  const t = await live();
  try {
    await t.harness.behavior.setSettings({ intakePaused: true });
    const m = t.send({ content: 'Fix the dated marketing test #chore' });
    await until(() => stateOf(t, m)?.state === 'paused');
    await t.harness.behavior.setSettings({ intakePaused: false });
    t.gw.message({ id: m, author: { id: PETER }, content: 'Fix the dated marketing test #chore' });
    await t.drain();
    assert.deepEqual(t.world.spawns, []);
    assert.deepEqual(t.repliesIn(m), []);
  } finally { await t.stop(); }
  // The read's own case: paused and unpaused while another request waits on its last read.
  const u = await live({ startsAtOnce: 5 }, { runsAtOnce: 5 });
  try {
    u.ageCaches();
    const gate = release();
    u.world.bb.hostsHold = gate.p;
    const first = u.send({ content: 'Fix the dated marketing test #chore' });
    await until(() => stateOf(u, first)?.state === 'handling');
    await u.harness.behavior.setSettings({ intakePaused: true });
    const second = u.send({ content: 'Tidy the old fixtures #chore' });
    await until(() => stateOf(u, second)?.state === 'paused');
    await u.harness.behavior.setSettings({ intakePaused: false });
    gate.open();
    u.world.bb.hostsHold = null;
    await until(() => u.repliesIn(first).length === 1);
    await u.drain();
    assert.deepEqual(spawned(u).map(x => x.title), [`Discord chore #factory ${first.slice(-6)}`], 'only the message admitted before the pause started');
    assert.equal(stateOf(u, second)!.state, 'paused');
  } finally { await u.stop(); }
});

test('nothing said in a run\'s Discord thread reaches the run, whatever the sender\'s standing (finding 3)', async () => {
  const t = await live();
  try {
    const m = t.send({ content: 'Fix the dated marketing test #chore' });
    await until(() => t.repliesIn(m).length === 1);
    t.send({ content: 'Also tidy the fixtures #chore', channel_id: m });
    await until(() => t.repliesIn(m).length === 2);
    assert.match(t.repliesIn(m)[1]!, /^\*\*Dry run\.\*\* Nothing here reaches this thread's run/);
    t.send({ content: 'Use max effort #chore #dry', channel_id: m });
    await until(() => t.repliesIn(m).length === 3);
    await t.setChannel({ allowedUserIds: [AK] });
    t.send({ content: 'Keep going #chore', channel_id: m });
    await t.drain();
    assert.deepEqual(t.world.sends, [], 'no reply in the thread is sent into the run');
    assert.equal(spawned(t).length, 1);
  } finally { await t.stop(); }
});

test('a run\'s closing reply comes back into its Discord thread with how it ended, its pull request and its own screenshots (finding 15)', async () => {
  const t = await live();
  try {
    const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);
    t.world.bb.tasks['NM-9'] = { id: 'tsk_nm9', tracker: 'trk_nm', threads: [], attachments: [] };
    const m = t.send({ content: 'Fix the save button task:NM-9 #ui-small' });
    await until(() => t.repliesIn(m).length === 1);
    t.world.bb.tasks['NM-9']!.threads.push({ threadId: 'thr_run1', title: 'run', liveStatus: 'idle' });
    t.world.bb.tasks['NM-9']!.attachments.push({ id: 'att0000000001', fileName: 'after-save-button.png', mime: 'image/png', sizeBytes: png.length, createdAt: new Date(Date.now() + 1000).toISOString(), bytes: png });
    t.world.bb.prs.env_run1 = { outcome: 'available', pullRequest: { number: 12, url: 'https://github.com/peterkimpk1/NPI-manager/pull/12', state: 'draft', title: 'Fix', checks: { state: 'passing' } } };
    await t.emit('thread.idle', 'thr_run1', { lastAssistantText: 'Moved the save button inside the card. Draft PR #12 is open.' });
    await until(() => t.repliesIn(m).length === 2);
    const result = t.repliesIn(m)[1]!;
    assert.match(result, /^\*\*Done\.\*\* The run ended its turn\./);
    assert.match(result, /Pull request: \[#12\]\(https:\/\/github\.com\/peterkimpk1\/NPI-manager\/pull\/12\) \(draft, checks passing\)/);
    assert.match(result, /Moved the save button inside the card\./);
    assert.doesNotMatch(result, /localhost|thr_run1|\/threads\//, 'no BB link');
    const sent = t.http.replies().filter(r => r.thread === m);
    assert.ok(sent.some(r => (r.files ?? []).includes('after-save-button.png')), 'the run\'s screenshot is attached');
    // The same turn reported again queues nothing more.
    await t.emit('thread.idle', 'thr_run1', { lastAssistantText: 'Moved the save button inside the card.' });
    await t.drain();
    assert.equal(t.repliesIn(m).length, 2);
    // A failure is said as one.
    t.world.bb.turns.thr_run1 = { seq: 40, type: 'turn/started' };
    await t.emit('thread.failed', 'thr_run1', { error: 'provider exited' });
    await until(() => t.repliesIn(m).length === 3);
    assert.match(t.repliesIn(m)[2]!, /^\*\*Failed\.\*\*[\s\S]*provider exited/);
  } finally { await t.stop(); }
});

test('screenshots are posted only when they are the run\'s own: its project, attached to it, and added since it started (finding 19)', async () => {
  const t = await live({}, { otherProjectIds: [] });
  try {
    const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 9]);
    t.world.bb.tasks['NM-10'] = {
      id: 'tsk_nm10', tracker: 'trk_nm', threads: [],
      attachments: [{ id: 'att0000000002', fileName: 'unrelated.png', mime: 'image/png', sizeBytes: png.length, createdAt: new Date(Date.now() - 60_000).toISOString(), bytes: png }],
    };
    const m = t.send({ content: 'Fix the save button task:NM-10 #ui-small' });
    await until(() => t.repliesIn(m).length === 1);
    // Not attached to the run: nothing from the task is posted.
    await t.emit('thread.idle', 'thr_run1', { lastAssistantText: 'Done.' });
    await until(() => t.repliesIn(m).length === 2);
    // Attached now, but the image predates the run: still nothing.
    t.world.bb.tasks['NM-10']!.threads.push({ threadId: 'thr_run1', title: 'run', liveStatus: 'idle' });
    t.world.bb.turns.thr_run1 = { seq: 7, type: 'turn/started' };
    await t.emit('thread.idle', 'thr_run1', { lastAssistantText: 'Done again.' });
    await until(() => t.repliesIn(m).length === 3);
    assert.ok(t.http.replies().filter(r => r.thread === m).every(r => (r.files ?? []).length === 0), 'no image from outside the run');
    // A task in a project the channel does not use never gets that far.
    t.world.bb.tasks['OT-9'] = { id: 'tsk_ot9', tracker: 'trk_ot', threads: [], attachments: [] };
    const o = t.send({ content: 'Fix the save button task:OT-9 #ui-small' });
    await until(() => t.repliesIn(o).length === 1);
    assert.match(t.repliesIn(o)[0]!, /OT-9 is in a project #factory does not use/);
  } finally { await t.stop(); }
});

test('a run from Discord never raises a legacy webhook alert, even when its spawn answer was lost; its question is relayed to its thread (finding 9)', async () => {
  const t = await live({ mentionUserId: '555555555555555555', appUrl: 'https://bb.example.com' }, {}, { spawnMs: 50 });
  try {
    t.world.bb.spawn = 'hang';
    const m = t.send({ content: 'Fix the dated marketing test #chore' });
    await until(() => t.repliesIn(m).length === 1);
    const run = t.world.bb.threads[0]!.id;
    const before = legacyAlerts(t).length;
    await t.emit('interaction.pending', run, { interaction: { id: 'int_1', status: 'pending', payload: { kind: 'user_question', questions: [{ prompt: 'Keep the old button style?' }] } } });
    await t.emit('thread.failed', run, { error: 'provider exited' });
    await until(() => t.repliesIn(m).length >= 3);
    assert.equal(legacyAlerts(t).length, before, 'no legacy alert, no ping, no BB link');
    const said = t.repliesIn(m).join('\n');
    assert.match(said, /Waiting for you in BB/);
    assert.doesNotMatch(said, /bb\.example\.com|<@555555555555555555>/);
    assert.equal(t.rows('SELECT id FROM notices WHERE id LIKE ?', `%${run}%`).length, 0);
  } finally { await t.stop(); }
});

test('a run past its longest run time is stopped once, and its result says why', async () => {
  const t = await live({}, { maxRunMinutes: 5 });
  try {
    const m = t.send({ content: 'Fix the dated marketing test #chore' });
    await until(() => t.repliesIn(m).length === 1);
    const realNow = Date.now;
    Date.now = () => realNow() + 6 * 60_000;
    const svc = t.harness.behavior.runService('discord-runs');
    await until(() => t.world.bb.stops.length === 1);
    svc.controller.abort();
    await svc.done;
    assert.deepEqual(t.world.bb.stops, ['thr_run1']);
    t.world.bb.turns.thr_run1 = { seq: 9, type: 'system/thread/interrupted' };
    await t.emit('thread.idle', 'thr_run1', { lastAssistantText: 'Stopped partway.' });
    await until(() => t.repliesIn(m).length === 2);
    assert.match(t.repliesIn(m)[1]!, /^\*\*Stopped\.\*\* The run reached its longest run time, 5 minutes, and the plugin stopped it\./);
  } finally { await t.stop(); }
});

test('a project with an environment command gets its worktree from that command on the run\'s machine, and a run with no task is refused when the command needs one', async () => {
  const command = 'npm run -s worktree:create:external -- --head "$(git rev-parse origin/main)" --name "nm-$BB_TASK_NUMBER-$BB_THREAD_ID" --deps';
  const t = await live({ projectEnvironments: JSON.stringify({ proj_npi: { command, needsTask: true } }), startsAtOnce: 5 }, { runsAtOnce: 5 });
  try {
    const n = t.send({ content: 'Fix the dated marketing test #chore' });
    await until(() => t.repliesIn(n).length === 1);
    assert.match(t.repliesIn(n)[0]!, /Each worktree in npi-manager is named after its task, and this request names none; add a task tag, such as task:ABC-12\./);
    t.world.bb.tasks['NM-11'] = { id: 'tsk_nm11', tracker: 'trk_nm', threads: [], attachments: [] };
    const m = t.send({ content: 'Fix the dated marketing test task:NM-11 #chore' });
    await until(() => t.repliesIn(m).length === 1);
    assert.deepEqual(spawned(t)[0]!.environment, {
      type: 'provider', environmentProviderId: 'discord-project-command', inputs: { task: 'NM-11', request: m }, machine: { type: 'existing', hostId: 'host_peter' },
    });

    // BB runs the provider for the new thread: the command runs on that machine, in the project's checkout.
    const path = '/Volumes/Lexar/npi-manager/worktrees/nm-11-thr_run1';
    t.world.bb.paths.add(path);
    t.world.bb.runCommand = () => ({ exitCode: 0, stdout: `> noise\n${JSON.stringify({ path, volumeUuid: 'x' })}\n`, stderr: '', timedOut: false });
    const providers = (t.harness as unknown as { registrations: { environmentProviders: Map<string, { create(ctx: unknown): Promise<unknown> }> } }).registrations.environmentProviders;
    const created = await providers.get('discord-project-command')!.create({
      project: { id: 'proj_npi' }, host: { id: 'host_peter' }, projectCheckout: { path: '/Users/peterkim/Projects/npi-manager', experimental_ownsPath: false },
      thread: { id: 'thr_run1' }, suggestedBranchName: 'discord-chore', attempt: 1, pathKey: 'pk_1', rebuild: false, previous: null,
      inputs: { task: 'NM-11', request: m }, report: { step() {}, log() {} }, signal: new AbortController().signal, experimental_claimPath: async () => true,
    });
    assert.deepEqual(created, { status: 'created', path, ownsPath: false });
    const call = t.world.bb.hostCalls[0]!;
    assert.equal(call.hostId, 'host_peter');
    assert.deepEqual((call.input as { cwd: string }).cwd, '/Users/peterkim/Projects/npi-manager');
    assert.equal((call.input as { command: string }).command, command);
    assert.deepEqual((call.input as { env: Record<string, string> }).env, {
      BB_THREAD_ID: 'thr_run1', BB_PROJECT_ID: 'proj_npi', BB_PATH_KEY: 'pk_1', BB_BRANCH_NAME: 'discord-chore', BB_TASK_KEY: 'NM-11', BB_TASK_NUMBER: '11', DISCORD_REQUEST_ID: m,
    });
  } finally { await t.stop(); }
});
