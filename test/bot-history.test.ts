import assert from 'node:assert/strict';
import { test } from 'node:test';
import Database from 'better-sqlite3';
import { migrateLocal } from '../src/db.ts';
import { createHistory, forgetChannelHistory } from '../src/bot/history.ts';
import { freshLimiter } from './fakes/limiter.ts';
import { botScope } from '../src/discord/webhook.ts';

function fixture(count = 1) {
  const db = new Database(':memory:');
  migrateLocal(db);
  const history = createHistory(db, 'bot');
  const places = Array.from({ length: count }, (_, i) => ({ id: String(i + 1), parent: String(i + 1) }));
  for (const p of places) history.anchor(history.unanchored(p.id, '4194304')!, '4194304');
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
  const gaps = f.history.problems();
  assert.equal(gaps.length, 52);
  assert.deepEqual(gaps.filter(p => p.problem.includes('Fifty-page')).map(p => p.place), ['51', '52']);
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
    f.history.observe('1', '16000000', 'live');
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
    forgetChannelHistory(f.db, '1');
    f.history.anchor(f.history.unanchored('1', '16000000')!, '16000000');
    return Response.json([{ id: '8000000', channel_id: '1', author: { id: '2' }, type: 0, content: '' }]);
  });
  assert.deepEqual(f.admitted, []);
  assert.deepEqual(f.history.problems(), [{ place: '1', problem: 'no older message to confirm' }]);
  f.db.close();
});

test('an unknown enrollment boundary cannot admit pre-enrollment messages', async () => {
  const f = fixture();
  forgetChannelHistory(f.db, '1');
  f.history.freeze(f.places);
  await f.run(async url => Response.json(new URL(String(url)).searchParams.has('before') ? [] : [{ id: '8000000', channel_id: '1', author: { id: '2' }, type: 0, content: 'old' }]));
  assert.deepEqual(f.admitted, []);
  assert.match(f.history.problems()[0]?.problem ?? '', /unknown/i);
  f.db.close();
});

test('a short route hold between history pages retries the same cursor inside one scan', async () => {
  const f = fixture();
  const ids = Array.from({ length: 100 }, (_, i) => String(8_500_000 - i));
  const cursors: (string | null)[] = [];
  await f.run(async url => {
    const before = new URL(String(url)).searchParams.get('before');
    cursors.push(before);
    const messages = (before ? ['8000000', '1'] : ids).map(id => ({ id, channel_id: '1', type: 0, author: { id: '2' }, content: '' }));
    return Response.json(messages, { headers: { 'x-ratelimit-remaining': '0', 'x-ratelimit-reset-after': '0.25' } });
  });
  assert.deepEqual(cursors, [null, ids.at(-1)]);
  assert.equal(f.admitted[0], '8000000');
  assert.deepEqual(f.history.problems(), []);
  f.db.close();
});

test('a global history 429 retries inside budget and a longer hold reports the place', async () => {
  const f = fixture(2);
  let calls = 0;
  await f.run(async url => {
    calls++;
    if (calls === 1) return Response.json({ global: true, retry_after: 1 }, { status: 429 });
    if (String(url).includes('/channels/2/')) return Response.json({ retry_after: 121 }, { status: 429 });
    return Response.json([]);
  });
  assert.equal(calls, 3);
  assert.deepEqual(f.history.problems().map(p => p.place), ['1', '2']);
  assert.match(f.history.problems()[1]!.problem, /rate limit/i);
  f.db.close();
});

test('retiring the connection during a rate-limit wait leaves its checkpoint pending', { timeout: 3000 }, async () => {
  const f = fixture();
  const retired = new AbortController();
  let calls = 0;
  await f.run(async () => {
    calls++;
    setTimeout(() => retired.abort(), 30);
    return Response.json({ retry_after: 60 }, { status: 429 });
  }, retired.signal);
  assert.equal(calls, 1);
  assert.equal(retired.signal.aborted, true);
  assert.deepEqual(f.db.prepare('SELECT pending,problem FROM bot_history').get(), { pending: 1, problem: null });
  f.db.close();
});

test('a 429 on the fifth history request leaves the gap without issuing a sixth request', async () => {
  const f = fixture();
  let calls = 0;
  await f.run(async () => {
    if (++calls >= 5) return Response.json({ retry_after: 1 }, { status: 429 });
    const page = Array.from({ length: 100 }, (_, i) => ({
      id: String(8_500_000 - 100 * calls - i), channel_id: '1', type: 0, author: { id: '2' }, content: '',
    }));
    return Response.json(page);
  });
  assert.equal(calls, 5);
  assert.deepEqual(f.history.problems().map(p => p.place), ['1']);
  f.db.close();
});

test('a live checkpoint and a full page inside the enrollment window cannot prove its lower boundary', async () => {
  const f = fixture();
  forgetChannelHistory(f.db, '1');
  const enrollment = f.history.unanchored('1', '4194304')!;
  f.history.anchor(enrollment, '16777216');
  f.history.observe('1', '33554432', 'live');
  f.history.freeze(f.places);
  const ids = Array.from({ length: 100 }, (_, i) => String(10_000_000 - i));
  const seen: (string | null)[] = [];
  const pages: typeof globalThis.fetch = async url => {
    const cursor = new URL(String(url)).searchParams.get('before');
    seen.push(cursor);
    const page = cursor === null ? ids : ['4194304', '1'];
    return Response.json(page.map(id => ({ id, channel_id: '1', type: 0, author: { id: '2' }, content: '' })));
  };
  assert.equal(f.history.canReplay('1', ids[0]!), false);
  await f.run(pages);
  assert.deepEqual(seen, [null, ids.at(-1)]);
  assert.deepEqual(f.admitted, []);
  assert.match(f.history.problems()[0]!.problem, /101 messages/);
  assert.equal(f.db.prepare('SELECT pending FROM bot_history').pluck().get(), 0);
  f.history.freeze(f.places);
  await f.run(pages);
  assert.match(createHistory(f.db, 'bot').problems()[0]!.problem, /101 messages/);
  f.db.close();
});

test('window IDs seen on a validated page are counted even if directory verification then fails', async () => {
  const f = fixture();
  forgetChannelHistory(f.db, '1');
  f.history.anchor(f.history.unanchored('1', '4194304')!, '16777216');
  let readable = true;
  await f.history.scan(f.places, { token: 'test', limiter: freshLimiter(), fetch: async url => {
    readable = false;
    return Response.json(new URL(String(url)).searchParams.has('before') ? [] : [{ id: '8000000', channel_id: '1', type: 0, author: { id: '2' }, content: '' }]); } },
    new AbortController().signal, () => ({ readable, guild: '10' }), m => f.admitted.push(m.id));
  assert.match(f.history.problems()[0]!.problem, /1 message/);
  assert.deepEqual(f.admitted, []);
  f.db.close();
});

test('a short nonempty page above the lower edge still follows before to prove the start', async () => {
  const f = fixture();
  forgetChannelHistory(f.db, '1');
  f.history.anchor(f.history.unanchored('1', '4194304')!, '16777216');
  const cursors: (string | null)[] = [];
  await f.run(async url => {
    const cursor = new URL(String(url)).searchParams.get('before');
    cursors.push(cursor);
    const page = cursor === null ? ['8000000'] : cursor === '8000000' ? ['4194304'] : [];
    return Response.json(page.map(id => ({ id, channel_id: '1', type: 0, author: { id: '2' }, content: '' })));
  });
  assert.deepEqual(cursors, [null, '8000000', '4194304']);
  assert.match(f.history.problems()[0]!.problem, /2 messages/);
  assert.deepEqual(f.admitted, []);
  f.db.close();
});

test('a later channel permission grant cannot certify an empty history page', async () => {
  const f = fixture();
  let readable = false;
  let requests = 0;
  await f.history.scan(f.places, { token: 'test', limiter: freshLimiter(), fetch: async () => {
    requests++;
    readable = true;
    return Response.json([]);
  } }, new AbortController().signal, () => ({ readable, guild: '10' }), () => assert.fail());
  assert.equal(f.db.prepare('SELECT pending FROM bot_history').pluck().get(), 1);
  assert.match(f.history.problems()[0]!.problem, /Read Message History/);
  assert.equal(requests, 0);
  f.db.close();
});

for (const status of [403, 404]) {
  test(`a verified history GET returning ${status} leaves the checkpoint pending`, async () => {
    const f = fixture();
    await f.run(async () => Response.json({}, { status }));
    assert.equal(f.db.prepare('SELECT pending FROM bot_history').pluck().get(), 1);
    assert.match(f.history.problems()[0]!.problem, new RegExp(String(status)));
    f.db.close();
  });
}

test('26 places with unknown starts page to their live checkpoints as main does and give unfetched places the next reconnect', async () => {
  const f = fixture(26);
  const liveId = (place: string) => String(16_777_216 + Number(place) * 10);
  for (const { id } of f.places) {
    forgetChannelHistory(f.db, id);
    f.history.anchor(f.history.unanchored(id)!, '4194304');
    f.history.observe(id, liveId(id), 'live');
  }
  const missed = '40000000';
  for (const pass of [1, 2]) {
    const reader = createHistory(f.db, 'bot');
    reader.freeze(f.places);
    const requests: string[] = [];
    await reader.scan(f.places, { token: 'test', limiter: freshLimiter(), fetch: async url => {
      const route = new URL(String(url));
      const id = route.pathname.split('/').at(-2)!;
      requests.push(id);
      const older = String(Number(liveId(id)) - 1);
      const newer = String(33_554_432 + Number(id));
      let items = [older];
      if (!route.searchParams.has('before')) {
        if (pass === 1) items = [newer];
        else if (id === '26') items = [missed, older];
      }
      return Response.json(items.map(mid => ({ id: mid, channel_id: id, type: 0, author: { id: '2' }, content: '' })));
    } }, new AbortController().signal, () => ({ readable: true, guild: '10' }), m => f.admitted.push(m.id));
    if (pass === 1) {
      assert.equal(requests.length, 50);
      assert.equal(new Set(requests).size, 25);
    } else {
      assert.equal(requests[0], '26');
      assert.equal(requests.length, 26);
      assert.deepEqual(f.admitted.filter(id => id === missed), [missed]);
      // NM-3700: the checkpoint ends the pages, but proves nothing about an unknown start.
      assert.deepEqual(new Set(reader.problems().map(p => p.problem)), new Set(['no older message to confirm; enrollment start unknown']));
      assert.equal(reader.problems().length, 26);
    }
  }
  f.db.close();
});

test('waiting for one guild directory leaves time to fetch later places', async t => {
  const f = fixture(2);
  let elapsed = 0;
  t.mock.method(performance, 'now', () => elapsed);
  const requests: string[] = [];
  const socket = new AbortController();
  try {
    await f.history.scan(f.places, { token: 'test', limiter: freshLimiter(), fetch: async url => {
      requests.push(new URL(String(url)).pathname);
      return Response.json([]);
    } }, socket.signal, parent => {
      if (parent === '2') return { readable: true, guild: '10' };
      elapsed = 119_800;
    }, () => assert.fail(), {
      current: () => true,
      waitDirectory: (_parent, signal) => new Promise(resolve => {
        const done = () => { clearTimeout(timer); resolve(); };
        const timer = setTimeout(() => { elapsed = 120_000; done(); }, 250);
        signal.addEventListener('abort', done, { once: true });
      }),
    });
    assert.deepEqual(requests, ['/api/v10/channels/2/messages']);
  } finally { socket.abort(); f.db.close(); }
});

// NM-3700. Main pages to the live checkpoint, and so does this branch: the checkpoint only decides how
// far catch-up reads. Coverage needs a message strictly older than a verified boundary.
test('after a 403 a newer live skip cannot conceal a recoverable request or clear an unknown boundary', async () => {
  const f = fixture();
  forgetChannelHistory(f.db, '1');
  f.history.anchor(f.history.unanchored('1')!, '4194304');
  f.history.freeze(f.places);
  await f.run(async () => new Response(null, { status: 403 }));
  f.history.skip('33554432');
  f.history.observe('1', '33554432', 'live');
  f.history.freeze(f.places);
  const requests: (string | null)[] = [];
  await f.run(async url => {
    const before = new URL(String(url)).searchParams.get('before');
    requests.push(before);
    return Response.json(before ? [] : [{ id: '8388608', channel_id: '1', author: { id: '2' }, type: 0, content: 'Fix this #chore' }]);
  });
  assert.deepEqual(requests, [null], 'one page, as main reads');
  assert.deepEqual(f.admitted, ['8388608']);
  assert.match(f.history.problems()[0]?.problem ?? '', /no older message to confirm; enrollment start unknown/);
  f.db.close();
});

test('a reconnect before the first GET preserves an unknown start across a newer live skip', async () => {
  const f = fixture();
  forgetChannelHistory(f.db, '1');
  f.history.anchor(f.history.unanchored('1')!, '4194304');
  f.history.freeze(f.places);
  const stop = new AbortController();
  const limiter = freshLimiter();
  limiter.block(botScope('test'), 'messages:1', 1000);
  const held = f.history.scan(f.places, { token: 'test', limiter, fetch: async () => assert.fail('held GET') },
    stop.signal, () => ({ readable: true, guild: '10' }), () => assert.fail());
  f.history.skip('33554432');
  f.history.observe('1', '33554432', 'live');
  stop.abort();
  await held;
  f.history.freeze(f.places);
  await f.run(async url => Response.json(new URL(String(url)).searchParams.has('before') ? [] : [
    { id: '8388608', channel_id: '1', author: { id: '2' }, type: 0, content: 'Fix this #chore' },
  ]));
  assert.deepEqual(f.admitted, ['8388608']);
  assert.match(f.history.problems()[0]?.problem ?? '', /enrollment start unknown/);
  f.db.close();
});

test('a verified boundary is proven by a strictly older message on the pages main reads, and only then', async () => {
  const f = fixture();
  const page = (ids: string[]) => async () => Response.json(ids.map(id => ({ id, channel_id: '1', author: { id: '2' }, type: 0, content: '' })));
  // The fixture's boundary is 4194304. An equal ID proves nothing; an older one does.
  await f.run(page(['4194304']));
  assert.match(f.history.problems()[0]?.problem ?? '', /no older message to confirm/);
  f.history.freeze(f.places);
  await f.run(page(['4194304', '4194303']));
  assert.deepEqual(f.history.problems(), []);
  f.db.close();
});

test('an unknown start is proven by a message strictly older than its verified end, never by a live ID', async () => {
  const f = fixture();
  forgetChannelHistory(f.db, '1');
  f.history.anchor(f.history.unanchored('1')!, '8388608');
  f.history.observe('1', '33554432', 'live');
  const page = (ids: string[]) => async (url: RequestInfo | URL) => Response.json(new URL(String(url)).searchParams.has('before') ? []
    : ids.map(id => ({ id, channel_id: '1', author: { id: '2' }, type: 0, content: '' })));
  f.history.freeze(f.places);
  await f.run(page(['16777216', '8388608']));
  assert.match(f.history.problems()[0]?.problem ?? '', /no older message to confirm; enrollment start unknown/);
  f.history.freeze(f.places);
  await f.run(page(['16777216', '8388607']));
  assert.deepEqual(f.history.problems().map(p => p.problem), ['1 message in the enrollment window']);
  f.db.close();
});
