import assert from 'node:assert/strict';
import { test } from 'node:test';
import Database from 'better-sqlite3';
import { migrateLocal } from '../src/db.ts';
import { createHistory } from '../src/bot/history.ts';
import { freshLimiter } from './fakes/limiter.ts';

function fixture(count = 1) {
  const db = new Database(':memory:');
  migrateLocal(db);
  const history = createHistory(db, 'bot');
  const places = Array.from({ length: count }, (_, i) => ({ id: String(i + 1), parent: String(i + 1) }));
  for (const p of places) history.enroll(p.id, '4194304');
  history.freeze(places);
  const admitted: string[] = [];
  const run = (fetch: typeof globalThis.fetch, signal = new AbortController().signal) =>
    history.scan(places, { token: 'test', limiter: freshLimiter(), fetch }, signal,
      () => ({ readable: true, guild: '10' }), m => admitted.push(m.id));
  return { db, history, places, run, admitted };
}

test('the fiftieth page ends the pass, including when empty places consumed it', async () => {
  const f = fixture(52);
  let requests = 0;
  await f.run(async () => { requests++; return Response.json([]); });
  assert.equal(requests, 50);
  assert.deepEqual(f.history.problems().map(p => p.place), ['51', '52']);
  f.db.close();
});

test('a response at the two-minute deadline leaves that place and every unvisited place incomplete', async t => {
  const f = fixture(2);
  let elapsed = 0;
  t.mock.method(performance, 'now', () => elapsed);
  let requests = 0;
  await f.run(async () => { requests++; elapsed = 120_000; return Response.json([]); });
  assert.equal(requests, 1);
  assert.deepEqual(f.history.problems().map(p => p.place), ['1', '2']);
  f.db.close();
});

test('a restart during the second page keeps the frozen boundary despite a newer live message', async () => {
  const f = fixture();
  const stop = new AbortController();
  const message = (id: number) => ({ id: String(id), channel_id: '1', author: { id: '2' }, type: 0, content: '' });
  const newest = 12_000_000;
  const page = Array.from({ length: 100 }, (_, i) => message(newest - i));
  await f.run(async url => {
    if (!new URL(String(url)).searchParams.has('before')) return Response.json(page);
    f.history.observe('1', '16000000');
    stop.abort();
    return Response.json([]);
  }, stop.signal);
  assert.deepEqual(f.admitted, []);
  const reloaded = createHistory(f.db, 'bot');
  reloaded.freeze(f.places);
  const fetch: typeof globalThis.fetch = async url => {
    const before = new URL(String(url)).searchParams.get('before');
    if (!before) return Response.json(page);
    assert.equal(before, String(newest - 99));
    return Response.json([message(8_000_000), message(4_194_304), message(1)]);
  };
  await reloaded.scan(f.places, { token: 'test', limiter: freshLimiter(), fetch }, new AbortController().signal,
    () => ({ readable: true, guild: '10' }), m => f.admitted.push(m.id));
  assert.deepEqual(f.admitted, ['4194304', '8000000', ...page.map(m => m.id).reverse()]);
  assert.deepEqual(reloaded.problems(), []);
  f.db.close();
});

test('a channel re-enrolled during an outstanding history read uses its new boundary', async () => {
  const f = fixture();
  await f.run(async () => {
    f.history.resetEnrollment('1', '16000000');
    return Response.json([{ id: '8000000', channel_id: '1', author: { id: '2' }, type: 0, content: '' }]);
  });
  assert.deepEqual(f.admitted, []);
  assert.deepEqual(f.history.problems(), []);
  f.db.close();
});

test('an unknown enrollment boundary cannot admit pre-enrollment messages', async () => {
  const f = fixture();
  f.history.resetEnrollment('1', null);
  f.history.freeze(f.places);
  await f.run(async () => Response.json([{ id: '8000000', channel_id: '1', author: { id: '2' }, type: 0, content: 'old' }]));
  assert.deepEqual(f.admitted, []);
  assert.match(f.history.problems()[0]?.problem ?? '', /unknown/i);
  f.db.close();
});
