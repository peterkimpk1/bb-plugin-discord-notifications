import assert from 'node:assert/strict';
import { test } from 'node:test';
import Database from 'better-sqlite3';
import { createArchiveSweep } from '../src/bot/archive.ts';
import { migrateLocal } from '../src/db.ts';
import { createLimiter } from '../src/discord/limiter.ts';
import { createChannelStore } from '../src/intake/channels.ts';
import { CH, factory } from './fakes/host.ts';

const day = 86_400_000;
const guild = '123456789012345679';
const ids = Array.from({ length: 6 }, (_, i) => String(200000000000000001n + BigInt(i)));
const quiet = ids[5]!;
const snowflake = (at: number) => String(BigInt(at - 1_420_070_400_000) << 22n);

function fixture(initialIds = ids) {
  const db = new Database(':memory:');
  migrateLocal(db);
  const channels = createChannelStore(db);
  channels.save(factory);
  function addCandidate(id: string) {
    db.prepare(`INSERT INTO bot_threads(discord_thread_id,origin_message_id,channel,parent_channel_id,author_id,request,created_at)
      VALUES(?,?,?,?,?,?,?)`).run(id, id, factory.id, CH, 'owner', 'test', Date.now());
    db.prepare('INSERT INTO bot_run_archives(discord_id,run_id) VALUES(?,?)').run(id, 'run_' + id);
  }
  for (const id of initialIds) addCandidate(id);
  const runReads: string[] = [];
  const threads = {
    async get({ threadId }: { threadId: string }) {
      runReads.push(threadId);
      return { id: threadId, status: threadId === control.workingRun ? 'active' : 'idle' };
    },
  };
  const parents: number[] = [];
  const lookups: string[] = [];
  const archived: string[] = [];
  const control = { globalHoldOn: '', denyParent: false, workingRun: '', requestsPerSweep: Infinity };
  let requests = 0;
  const fetcher: typeof fetch = async (url, init) => {
    if (++requests > control.requestsPerSweep) return Response.json({ global: true, retry_after: 60 }, { status: 429 });
    const [id, messages] = new URL(String(url)).pathname.split('/').slice(4);
    assert.ok(id);
    if (id === CH) {
      parents[parents.length - 1]!++;
      if (control.denyParent) return new Response(null, { status: 403 });
      const remaining = 5 - parents.at(-1)!;
      return Response.json({ id, type: 0, guild_id: guild }, {
        headers: { 'x-ratelimit-remaining': String(remaining), 'x-ratelimit-reset-after': '60' },
      });
    }
    if (messages) {
      if (id === control.globalHoldOn) return Response.json({ global: true, retry_after: 60 }, { status: 429 });
      const now = Date.now();
      return Response.json([{ id: snowflake(now - (id === quiet ? 4 * day : 0)), channel_id: id }], {
        headers: { date: new Date(now).toUTCString(), 'cf-cache-status': 'DYNAMIC' },
      });
    }
    const patch = init?.method === 'PATCH';
    if (patch) archived.push(id);
    else lookups.push(id);
    return Response.json({ id, type: 11, parent_id: CH, guild_id: guild, thread_metadata: { archived: patch } });
  };
  return {
    db, addCandidate, parents, runReads, lookups, archived, control,
    async sweep() {
      parents.push(0);
      requests = 0;
      // A fresh keeper each time: progress must survive service restarts.
      const check = createArchiveSweep(db, threads, channels);
      await check({ token: 'fixture', limiter: createLimiter(db), fetch: fetcher }, new AbortController().signal);
    },
  };
}

test('five recently active threads sharing a five-request parent bucket cannot starve their quiet sibling', async t => {
  const f = fixture();
  t.after(() => f.db.close());
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  await f.sweep();
  assert.deepEqual(f.archived, [quiet], 'the quiet sibling was reached in the first sweep');
  t.mock.timers.tick(3_600_000);
  await f.sweep();
  assert.deepEqual(f.archived, [quiet]);
  assert.deepEqual(f.parents, [1, 1], 'one parent read per pass');
  assert.equal(f.runReads.length, f.lookups.length, 'one fresh BB read per active thread');
});

test('after a global limit interrupts history, a new keeper starts at the oldest unfinished candidate', async t => {
  const f = fixture();
  t.after(() => f.db.close());
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  f.control.globalHoldOn = ids[2]!;
  await f.sweep();
  assert.deepEqual(f.lookups, ids.slice(0, 3));
  f.lookups.length = 0;
  f.control.globalHoldOn = '';
  t.mock.timers.tick(3_600_000);
  await f.sweep();
  assert.deepEqual(f.lookups, [...ids.slice(2), ...ids.slice(0, 2)]);
  assert.deepEqual(f.archived, [quiet]);
});

test('an unreadable shared parent is checked once and retried on the next sweep', async t => {
  const f = fixture();
  t.after(() => f.db.close());
  f.control.denyParent = true;
  await f.sweep();
  assert.deepEqual(f.archived, []);
  assert.deepEqual(f.parents, [1]);
  f.control.denyParent = false;
  await f.sweep();
  assert.deepEqual(f.parents, [1, 1]);
  assert.deepEqual(f.archived, [quiet]);
});

test('a candidate that exhausts the global bucket even when first cannot monopolize every sweep', async t => {
  const f = fixture();
  t.after(() => f.db.close());
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  f.control.globalHoldOn = ids[0]!;
  await f.sweep();
  t.mock.timers.tick(3_600_000);
  await f.sweep();
  assert.deepEqual(f.archived, [quiet]);
});

test('new arrivals join behind candidates already waiting for another check', async t => {
  const f = fixture();
  t.after(() => f.db.close());
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  await f.sweep();
  f.lookups.length = 0;
  t.mock.timers.tick(3_600_000);
  const newest = '200000000000000007';
  f.addCandidate(newest);
  f.control.globalHoldOn = newest;
  await f.sweep();
  assert.deepEqual(f.lookups, [...ids.slice(0, 5), newest]);
});

test('after a one-day clock rollback, hourly arrivals cannot starve a previously checked quiet thread', async t => {
  const now = Date.now();
  t.mock.timers.enable({ apis: ['Date'], now });
  const f = fixture([quiet]);
  t.after(() => f.db.close());
  f.control.workingRun = 'run_' + quiet;
  await f.sweep();
  assert.deepEqual(f.archived, []);

  t.mock.timers.setTime(now - day);
  f.control.workingRun = '';
  f.control.requestsPerSweep = 4;
  for (const arrival of ids.slice(0, 2)) {
    t.mock.timers.tick(3_600_000);
    f.addCandidate(arrival);
    await f.sweep();
  }
  assert.deepEqual(f.archived, [quiet]);
});
