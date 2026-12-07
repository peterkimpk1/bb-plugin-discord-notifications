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
    assert.deepEqual(await channels(t, ['thr_run1']), {});
  } finally { await t.stop(); }
});
