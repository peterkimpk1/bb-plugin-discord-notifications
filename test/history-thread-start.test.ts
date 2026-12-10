/**
 * FV-35 (NM-3719): a bound run thread has no message older than its creation, and its ID is that
 * snowflake. Reaching the thread's first message proves coverage to its start, so "Possible history
 * gap ... (no older message to confirm)" clears. A channel keeps the strictly-older rule. Paging,
 * admission and request counts are main's.
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import Database from 'better-sqlite3';
import { migrateLocal } from '../src/db.ts';
import { createHistory, type HistoryPlace } from '../src/bot/history.ts';
import { freshLimiter } from './fakes/limiter.ts';

const MS = 4_194_304n;
const at = (ms: bigint) => String(ms * MS);
const CHANNEL = '555';
/** The run thread was created at 10 ms; its messages follow it. */
const THREAD = at(10n);

function fixture(place: HistoryPlace, opts: { enrolledAt: string; carried?: boolean }) {
  const db = new Database(':memory:');
  migrateLocal(db);
  const history = createHistory(db, 'bot');
  const enrollment = history.unanchored(place.id, opts.carried ? undefined : opts.enrolledAt)!;
  // A place carried over from before PR #16: its start unknown, admitted from its first verified end.
  if (opts.carried) db.prepare('UPDATE bot_history SET upgrade_baseline=1 WHERE enrollment=?').run(enrollment);
  history.anchor(enrollment, opts.enrolledAt);
  const admitted: string[] = [];
  const cursors: (string | null)[] = [];
  const run = async (pages: (cursor: string | null) => string[]) => {
    history.freeze([place]);
    await history.scan([place], { token: 'test', limiter: freshLimiter(), fetch: async url => {
      const cursor = new URL(String(url)).searchParams.get('before');
      cursors.push(cursor);
      return Response.json(pages(cursor).map(id => ({ id, channel_id: place.id, author: { id: '2' }, type: 0, content: '' })));
    } }, new AbortController().signal, () => ({ readable: true, guild: '10' }), m => admitted.push(m.id));
  };
  const pending = () => db.prepare('SELECT pending FROM bot_history').pluck().get();
  return { db, history, run, admitted, cursors, pending };
}
/** Newest first, then nothing older: the start of the place's history. */
const toStart = (ids: string[]) => (cursor: string | null) => (cursor === null ? ids : []);

test('a run thread enrolled at its creation clears the gap once catch-up reaches its first message; a channel in the same state does not', async () => {
  const messages = [at(30n), at(20n), at(11n)];
  const thread = fixture({ id: THREAD, parent: CHANNEL }, { enrolledAt: THREAD });
  await thread.run(toStart(messages));
  assert.deepEqual(thread.history.problems(), []);

  // The same pages for a channel enrolled at the same ID: nothing strictly older, so not proven, as on main.
  const channel = fixture({ id: THREAD, parent: THREAD }, { enrolledAt: THREAD });
  await channel.run(toStart(messages));
  assert.deepEqual(channel.history.problems(), [{ place: THREAD, problem: 'no older message to confirm' }]);

  // Paging, admission and the end of catch-up are the same for both.
  assert.deepEqual(thread.cursors, [null, at(11n)]);
  assert.deepEqual(thread.cursors, channel.cursors);
  assert.deepEqual(thread.admitted, [at(11n), at(20n), at(30n)]);
  assert.deepEqual(thread.admitted, channel.admitted);
  // Whether the next reconnect pages again is main's bound, not the proof: the same for both.
  assert.equal(thread.pending(), channel.pending());
  thread.db.close(); channel.db.close();
});

test('a thread\'s own first message, at its creation snowflake, proves its start', async () => {
  const thread = fixture({ id: THREAD, parent: CHANNEL }, { enrolledAt: THREAD });
  await thread.run(toStart([at(20n), THREAD]));
  assert.deepEqual(thread.history.problems(), []);
  assert.deepEqual(thread.cursors, [null, THREAD]);
  thread.db.close();
});

test('a run thread carried over from before PR #16 clears after one scan (the five threads of 2026-12-08)', async () => {
  // Carried over, its proof bound is its first verified end: the thread's first message, with nothing older in it.
  const first = at(12n);
  const thread = fixture({ id: THREAD, parent: CHANNEL }, { enrolledAt: first, carried: true });
  assert.equal(thread.history.problems()[0]!.problem, 'no older message to confirm');
  await thread.run(toStart([at(50n), at(30n), first]));
  assert.deepEqual(thread.history.problems(), []);
  assert.deepEqual(thread.admitted, [first, at(30n), at(50n)]);
  // A channel carried over the same way still needs a strictly older message, as on main.
  const channel = fixture({ id: CHANNEL, parent: CHANNEL }, { enrolledAt: first, carried: true });
  await channel.run(toStart([at(50n), at(30n), first]));
  assert.deepEqual(channel.history.problems(), [{ place: CHANNEL, problem: 'no older message to confirm' }]);
  assert.deepEqual(thread.cursors, channel.cursors);
  thread.db.close(); channel.db.close();
});

test('a thread whose catch-up stops before its start stays unproven: the five-page limit, and a failed read', async () => {
  const thread = fixture({ id: THREAD, parent: CHANNEL }, { enrolledAt: THREAD });
  // Every page is full and above the start: main's five requests, then the limit.
  let next = 1000n;
  await thread.run(() => Array.from({ length: 100 }, () => at(next--)));
  assert.equal(thread.cursors.length, 5);
  assert.match(thread.history.problems()[0]!.problem, /Five-page limit; no older message to confirm/);

  const failed = fixture({ id: THREAD, parent: CHANNEL }, { enrolledAt: THREAD });
  failed.history.freeze([{ id: THREAD, parent: CHANNEL }]);
  await failed.history.scan([{ id: THREAD, parent: CHANNEL }], { token: 'test', limiter: freshLimiter(), fetch: async () => Response.json({}, { status: 403 }) },
    new AbortController().signal, () => ({ readable: true, guild: '10' }), () => assert.fail());
  assert.match(failed.history.problems()[0]!.problem, /403.*no older message to confirm/);
  thread.db.close(); failed.db.close();
});
