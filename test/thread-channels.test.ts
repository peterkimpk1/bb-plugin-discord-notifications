/**
 * The thread-to-channel read a sidebar uses to mark a run started from Discord (NM-3625): on the fake
 * host, fake Discord and fake BB. The answer names the channel record a run was started from and
 * nothing else, and only for threads this plugin started.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createFakePluginHost } from '@get-bb/plugin-sdk/testing';
import Database from 'better-sqlite3';
import { hostSetup, PETER, until, type Host } from './fakes/host.ts';
import { MIGRATIONS } from '../src/db.ts';
import { RUN_CHANNEL_MIGRATIONS } from '../src/bot/starts.ts';

const setup = hostSetup(createFakePluginHost as never);
const live = () => setup({ discordStarts: true }, { startWork: ['chore'] }, { live: true });
const channels = async (t: Host, threadIds: string[]) => (await t.rpc<{ channels: Record<string, string> }>('threads.channels', { threadIds })).channels;
const start = async (t: Host, content: string) => {
  const m = t.send({ content });
  await until(() => t.repliesIn(m).length >= 1);
  assert.match(t.repliesIn(m)[0]!, /^\*\*Started\.\*\*/, content);
  return m;
};

test('a thread started from Discord answers with its channel record, and a thread the plugin did not start is left out', async () => {
  const t = await live();
  try {
    assert.deepEqual(await channels(t, ['thr_run1', 'thr_elsewhere']), {}, 'before any start, no thread is marked');
    const m = await start(t, 'Fix the dated marketing test #chore');
    const answer = await channels(t, ['thr_run1', 'thr_elsewhere', 'thr_run1']);
    assert.deepEqual(answer, { thr_run1: 'factory' });
    const text = JSON.stringify(answer);
    for (const leak of ['marketing', 'Discord chore', m, PETER]) assert.ok(!text.includes(leak), `the answer carries no request text, title, message id or author (${leak})`);
  } finally { await t.stop(); }
});

test('a stored channel of any shape other than a record id is never shown', async () => {
  const t = await live();
  try {
    await start(t, 'Fix the dated marketing test #chore');
    t.database().prepare('UPDATE bot_run_channels SET channel=? WHERE thread_id=?').run('Factory <@everyone>', 'thr_run1');
    assert.deepEqual(await channels(t, ['thr_run1']), {});
  } finally { await t.stop(); }
});

test('a run keeps its channel after its start record is pruned, and the answer comes only from the plugin\'s own records', async () => {
  const t = await live();
  try {
    await start(t, 'Fix the dated marketing test #chore');
    // The start is pruned a month after its request.
    t.database().prepare('DELETE FROM bot_starts WHERE run_thread_id=?').run('thr_run1');
    // A thread that carries this plugin's metadata, but whose start never named it, is not marked:
    // nothing is read from BB to answer.
    t.world.bb.threads.push({
      id: 'thr_late', projectId: 'proj_npi', title: 'late', createdAt: Date.now(), updatedAt: Date.now(), environmentId: 'env_late',
      originPluginId: 'discord-notifications', visibility: 'visible', metadata: { discordRequest: '123', channel: 'factory' }, status: 'idle',
    });
    assert.deepEqual(await channels(t, ['thr_run1', 'thr_late']), { thr_run1: 'factory' });
  } finally { await t.stop(); }
});

test('installing this version copies in the channel of every run already confirmed', () => {
  const db = new Database(':memory:');
  const first = MIGRATIONS.indexOf(RUN_CHANNEL_MIGRATIONS[0]!);
  assert.ok(first > 0);
  for (const sql of MIGRATIONS.slice(0, first)) db.exec(sql);
  const row = db.prepare(`INSERT INTO bot_starts (request_id, channel, author_id, state, project_id, host_id, seat, work, provider, model, effort,
    permission_mode, pull_request, workspace, title, run_thread_id, sent_at) VALUES (?, ?, 'u', ?, 'p', 'h', 's', 'chore', 'codex', 'm', 'high', 'auto', 'none', 'worktree', 't', ?, 1)`);
  row.run('1', 'factory', 'confirmed', 'thr_old');
  row.run('2', 'factory', 'unknown', null);
  for (const sql of MIGRATIONS.slice(first)) db.exec(sql);
  assert.deepEqual(db.prepare('SELECT thread_id, channel FROM bot_run_channels').all(), [{ thread_id: 'thr_old', channel: 'factory' }]);
});
