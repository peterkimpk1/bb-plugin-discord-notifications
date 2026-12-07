/**
 * The thread-to-channel read a sidebar uses to mark a run started from Discord (NM-3625): on the fake
 * host, fake Discord and fake BB. The answer names the channel record a run was started from and
 * nothing else, and only for threads this plugin started.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createFakePluginHost } from '@get-bb/plugin-sdk/testing';
import { hostSetup, PETER, until, type Host } from './fakes/host.ts';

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
    t.database().prepare('UPDATE bot_starts SET channel=? WHERE run_thread_id=?').run('Factory <@everyone>', 'thr_run1');
    t.world.bb.threads.find(x => x.id === 'thr_run1')!.metadata.channel = 'Factory <@everyone>';
    assert.deepEqual(await channels(t, ['thr_run1']), {});
  } finally { await t.stop(); }
});

test('a run whose start record is gone, or never named its thread, answers with the channel the plugin wrote on it; only threads this plugin started are read', async () => {
  const t = await live();
  try {
    await start(t, 'Fix the dated marketing test #chore');
    // The start is pruned a month after its request: the thread still carries the channel it was started from.
    t.database().prepare('DELETE FROM bot_starts WHERE run_thread_id=?').run('thr_run1');
    const thread = (id: string, originPluginId: string | null, metadata: Record<string, unknown>) => ({
      id, projectId: 'proj_npi', title: id, createdAt: Date.now(), updatedAt: Date.now(), environmentId: `env_${id}`,
      originPluginId, visibility: 'visible' as const, metadata, status: 'idle',
    });
    t.world.bb.threads.push(
      // BB created it after the spawn call timed out and the owner cleared the start: no start names it.
      thread('thr_late', 'discord-notifications', { discordRequest: '123', channel: 'factory' }),
      thread('thr_foreign', 'factory-views', { channel: 'factory' }),
      thread('thr_odd', 'discord-notifications', { channel: 'Factory <@everyone>' }),
    );
    assert.deepEqual(
      await channels(t, ['thr_run1', 'thr_late', 'thr_foreign', 'thr_odd', 'thr_missing']),
      { thr_run1: 'factory', thr_late: 'factory' },
    );
  } finally { await t.stop(); }
});
