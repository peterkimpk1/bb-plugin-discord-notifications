import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createFakePluginHost } from '@get-bb/plugin-sdk/testing';
import { workingAmong } from '../src/bot/starts.ts';
import { CH, hostSetup, until, type Host } from './fakes/host.ts';

const setup = hostSetup(createFakePluginHost as never);
const live = () => setup({ discordStarts: true }, {}, { live: true, sweepMs: 15 });
const day = 86_400_000;
const waitTicks = () => new Promise(resolve => setTimeout(resolve, 80));

const guild = '123456789012345679';
const thread = (id: string, archived = false) => ({ id, type: 11, parent_id: CH, guild_id: guild, thread_metadata: { archived } });
const parent = () => Response.json({ id: CH, type: 0, guild_id: guild });
const history = (t: Host, channelId: string, id: string, headers: Record<string, string> = {}) =>
  Response.json([{ channel_id: channelId, id, timestamp: new Date(Date.now() - 4 * day).toISOString() }], {
    headers: { date: new Date(t.http.control.clock()).toUTCString(), 'cf-cache-status': 'DYNAMIC', ...headers },
  });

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
    let last = t.idSentAt(0);
    let reads = 0;
    let historyReads = 0;
    let writes = 0;
    t.http.control.respond = c => {
      if (c.path === '/channels/' + CH) return parent();
      if (c.path === path && c.method === 'GET') {
        reads++;
        return Response.json(thread(id));
      }
      if (c.path === path + '/messages' && c.method === 'GET') {
        assert.equal(new URL(c.url).searchParams.get('limit'), '1');
        historyReads++;
        return history(t, id, last);
      }
      if (c.path === path && c.method === 'PATCH') {
        assert.deepEqual(c.body, { archived: true });
        writes++;
        return Response.json(thread(id, true));
      }
    };
    t.step(4 * day);
    await waitTicks();
    assert.equal(writes, 0, 'working run');
    run.status = 'idle';
    t.world.bb.getDown.add(run.id);
    await waitTicks();
    assert.equal(writes, 0, 'unreadable BB run');
    last = t.idSentAt(-3 * day + 60_000);
    t.world.bb.getDown.clear();
    await until(() => reads > 0);
    await waitTicks();
    assert.equal(writes, 0, 'recent Discord message');
    last = 'unreadable';
    const before = historyReads;
    await until(() => historyReads > before);
    assert.equal(writes, 0, 'unreadable message snowflake');
    last = t.idSentAt(-3 * day + 60_000);
    t.database().prepare('DELETE FROM bot_starts WHERE run_thread_id=?').run(run.id);
    t.step(61_000);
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
        if (c.path === '/channels/' + CH) return parent();
        if (c.path !== '/channels/' + id) return;
        reads++;
        return outcome === '404' ? new Response(null, { status: 404 })
          : Response.json(thread(id, true));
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
      if (c.path === '/channels/' + CH) return parent();
      if (c.path === path) {
        reads++;
        return Response.json(thread(id));
      }
      if (c.path === path + '/messages') return new Promise(resolve => {
        release = () => resolve(history(t, id, t.idSentAt(-4 * day)));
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

test('scope must still match the recorded parent, current intake channel and live Discord guild at the write', async () => {
  const t = await live();
  try {
    const id = await start(t);
    let parentId = CH;
    let guildId = guild;
    let moveDuringHistory = false;
    let writes = 0;
    let reads = 0;
    t.http.control.respond = async c => {
      if (c.method === 'GET' && c.path === '/channels/' + CH) return parent();
      if (c.path === '/channels/' + id && c.method === 'GET') {
        reads++;
        return Response.json({ ...thread(id), parent_id: parentId, guild_id: guildId });
      }
      if (c.path === '/channels/' + id + '/messages' && c.method === 'GET') {
        if (moveDuringHistory) await t.setChannel({ discordChannelId: '' });
        return history(t, id, t.idSentAt(-4 * day));
      }
      if (c.path === '/channels/' + id && c.method === 'PATCH') writes++;
      return Response.json(thread(id, true));
    };
    parentId = '111111111111111118';
    t.world.bb.threads[0]!.status = 'idle';
    await until(() => reads > 0);
    await waitTicks();
    assert.equal(writes, 0, 'Discord thread has another parent');
    parentId = CH;
    guildId = '111111111111111119';
    await waitTicks();
    assert.equal(writes, 0, 'Discord parent belongs to another guild');
    guildId = guild;
    moveDuringHistory = true;
    await until(() => t.rows<{ body: string }>('SELECT body FROM intake_channels WHERE id=?', 'factory')
      .some(row => JSON.parse(row.body).discordChannelId === ''));
    await waitTicks();
    assert.equal(writes, 0, 'binding moved during the final read');
  } finally { await t.stop(); }
});

test('the message snowflake must be old by a trustworthy origin Date on the history response', async () => {
  const t = await live();
  try {
    const id = await start(t);
    let last = t.idSentAt(-3 * day + 120_000);
    let headers: Record<string, string> = {};
    let reads = 0;
    let writes = 0;
    t.http.control.respond = c => {
      if (c.path === '/channels/' + CH) return parent();
      if (c.path === '/channels/' + id && c.method === 'GET') return Response.json(thread(id));
      if (c.path === '/channels/' + id + '/messages' && c.method === 'GET') {
        reads++;
        return history(t, id, last, headers);
      }
      if (c.path === '/channels/' + id && c.method === 'PATCH') { writes++; return Response.json(thread(id, true)); }
    };
    t.wallStep(300_000);
    t.world.bb.threads[0]!.status = 'idle';
    await until(() => reads > 0);
    await waitTicks();
    assert.equal(writes, 0, 'host five minutes fast');
    t.wallStep(-300_000);
    last = t.idSentAt(-4 * day);
    const untrusted: Record<string, string>[] = [{ 'cf-cache-status': 'HIT' }, { age: '0' }, { date: 'invalid' }];
    for (const bad of untrusted) {
      headers = bad;
      const before = reads;
      await until(() => reads > before);
      assert.equal(writes, 0);
    }
    headers = {};
    await until(() => writes === 1);
  } finally { await t.stop(); }
});

test('run status and history are the final reads, and a queued bot post reopens the archived thread using its surviving binding', async () => {
  const t = await live();
  try {
    const id = await start(t);
    await t.stopService('deliver');
    const followup = t.send({ channel_id: id, content: 'What is the status?' });
    await until(() => t.rows('SELECT 1 FROM notices WHERE id LIKE ?', 'bot:' + followup + '#%').length > 0);
    const last = t.idSentAt(0);
    t.step(4 * day);
    const events: string[] = [];
    let archived = false;
    let reopened = false;
    t.world.bb.getGate = () => { events.push('run'); };
    t.http.control.respond = c => {
      if (c.path === '/channels/' + CH) { events.push('parent'); return parent(); }
      if (c.path === '/channels/' + id && c.method === 'GET') { events.push('thread'); return Response.json(thread(id, archived)); }
      if (c.path === '/channels/' + id + '/messages' && c.method === 'GET') {
        events.push('history');
        return history(t, id, last);
      }
      if (c.path === '/channels/' + id && c.method === 'PATCH') {
        // The run wakes after its final status read but before Discord applies the archive.
        t.world.bb.threads[0]!.status = 'active';
        events.push('patch');
        archived = true;
        return Response.json(thread(id, true));
      }
      // Discord implicitly reopens an unlocked thread when the queued POST reaches it.
      if (archived && c.method === 'POST' && c.path === '/channels/' + id + '/messages') {
        archived = false;
        reopened = true;
      }
    };
    t.world.bb.threads[0]!.status = 'idle';
    await until(() => archived);
    assert.deepEqual(events.slice(-3), ['run', 'history', 'patch']);
    await t.restart();
    await until(() => reopened && t.repliesIn(id).length === 2);
    await until(() => t.rows("SELECT 1 FROM notices WHERE id LIKE ? AND status='sent'", 'bot:' + followup + '#%').length === 1);
    assert.equal(archived, false);
    assert.deepEqual(t.rows('SELECT outcome FROM bot_run_archives WHERE discord_id=?', id), [{ outcome: 'archived' }]);
    assert.equal(t.rows('SELECT 1 FROM bot_threads WHERE discord_thread_id=?', id).length, 1);
  } finally { await t.stop(); }
});
