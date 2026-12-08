import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createFakePluginHost } from '@get-bb/plugin-sdk/testing';
import { workingAmong } from '../src/bot/starts.ts';
import { hostSetup, until, type Host } from './fakes/host.ts';

const setup = hostSetup(createFakePluginHost as never);
const live = () => setup({ discordStarts: true }, {}, { live: true, sweepMs: 15 });
const day = 86_400_000;
const waitTicks = () => new Promise(resolve => setTimeout(resolve, 80));

async function start(t: Host) {
  const id = t.send({ content: 'Fix the marketing test #chore' });
  await until(() => t.repliesIn(id).length > 0);
  assert.match(t.repliesIn(id)[0]!, /Started/);
  return id;
}

test('new thread creation asks Discord for the three-day backstop', async () => {
  const t = await live();
  try {
    await start(t);
    assert.equal(t.http.threads()[0]?.body?.auto_archive_duration, 4320);
  } finally { await t.stop(); }
});

test('sweep waits for a readable resting run and three quiet days, then records the archive across reload', async () => {
  const t = await live();
  try {
    const id = await start(t);
    const run = t.world.bb.threads[0]!;
    const path = '/channels/' + id;
    let last = new Date().toISOString();
    let reads = 0;
    let historyReads = 0;
    let writes = 0;
    t.http.control.respond = c => {
      if (c.path === path && c.method === 'GET') {
        reads++;
        return Response.json({ id, type: 11, thread_metadata: { archived: false } });
      }
      if (c.path === path + '/messages' && c.method === 'GET') {
        assert.equal(new URL(c.url).searchParams.get('limit'), '1');
        historyReads++;
        return Response.json([{ channel_id: id, timestamp: last }]);
      }
      if (c.path === path && c.method === 'PATCH') {
        assert.deepEqual(c.body, { archived: true });
        writes++;
        return Response.json({ id, type: 11, thread_metadata: { archived: true } });
      }
    };
    t.step(4 * day);
    await waitTicks();
    assert.equal(writes, 0, 'working run');
    run.status = 'idle';
    t.world.bb.getDown.add(run.id);
    await waitTicks();
    assert.equal(writes, 0, 'unreadable BB run');
    last = new Date(Date.now() - 3 * day + 60_000).toISOString();
    t.world.bb.getDown.clear();
    await until(() => reads > 0);
    await waitTicks();
    assert.equal(writes, 0, 'recent Discord message');
    last = 'unreadable';
    const before = historyReads;
    await until(() => historyReads > before);
    assert.equal(writes, 0, 'unreadable Discord timestamp');
    last = new Date(Date.now() - 3 * day + 60_000).toISOString();
    t.database().prepare('DELETE FROM bot_starts WHERE run_thread_id=?').run(run.id);
    t.step(60_000);
    await until(() => writes === 1);
    const settled = reads;
    await t.restart();
    await waitTicks();
    assert.deepEqual([reads, writes], [settled, 1]);
  } finally { await t.stop(); }
});

for (const outcome of ['archived', '404', 'already exists'] as const) {
  test('sweep settles or skips a thread when Discord says ' + outcome, async () => {
    const t = await live();
    try {
      if (outcome === 'already exists') t.http.control.respond = c => c.path.endsWith('/threads')
        ? Response.json({ code: 160004 }, { status: 400 }) : undefined;
      const id = await start(t);
      t.world.bb.threads[0]!.status = 'error';
      let reads = 0;
      t.http.control.respond = c => {
        if (c.path !== '/channels/' + id) return;
        reads++;
        return outcome === '404' ? new Response(null, { status: 404 })
          : Response.json({ id, type: 11, thread_metadata: { archived: true } });
      };
      if (outcome !== 'already exists') await until(() => reads > 0);
      await waitTicks();
      assert.equal(reads, outcome === 'already exists' ? 0 : 1);
    } finally { await t.stop(); }
  });
}

test('a held sweep stays single-flight and clearing the token cancels its pending archive', async () => {
  const t = await live();
  let release: (() => void) | undefined;
  try {
    const id = await start(t);
    let reads = 0;
    const path = '/channels/' + id;
    t.http.control.respond = c => {
      if (c.method !== 'GET') return;
      if (c.path === path) {
        reads++;
        return Response.json({ id, type: 11, thread_metadata: { archived: false } });
      }
      if (c.path === path + '/messages') return new Promise(resolve => {
        release = () => resolve(Response.json([{ channel_id: id, timestamp: new Date(Date.now() - 4 * day).toISOString() }]));
      });
    };
    t.world.bb.threads[0]!.status = 'idle';
    await until(() => !!release);
    await waitTicks();
    assert.equal(reads, 1);
    await t.harness.behavior.setSettings({ discordBotToken: '' });
    release!();
    await waitTicks();
    assert.equal(t.http.calls.filter(c => c.method === 'PATCH' && c.path === path).length, 0);
  } finally { release?.(); await t.stop(); }
});

test('a global 429 on the channel lookup holds subsequent sweep calls', async () => {
  const t = await live();
  try {
    const id = await start(t);
    const path = '/channels/' + id;
    let lookups = 0;
    t.http.control.respond = c => {
      if (c.method !== 'GET' || c.path !== path) return;
      lookups++;
      return Response.json({ global: true, retry_after: 60 }, { status: 429 });
    };
    t.world.bb.threads[0]!.status = 'idle';
    await until(() => lookups > 0);
    await waitTicks();
    assert.equal(lookups, 1);
    t.step(61_000);
    await until(() => lookups === 2);
    assert.ok(!t.http.calls.some(c => c.method === 'PATCH' && c.path === path));
  } finally { await t.stop(); }
});

test('a BB read returning another run cannot establish that the requested run is resting', async () => {
  const threads = { get: async () => ({ id: 'thr_other', status: 'idle' }) };
  assert.equal(await workingAmong(threads, ['thr_requested'], undefined), null);
});
