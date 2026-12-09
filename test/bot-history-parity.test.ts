/**
 * Catch-up and live intake under tight Discord quotas, as main e7981c2 behaves. Each case is a
 * review read 1–4 repro of PR #16 that was worse than main. `scripts/parity.sh` runs this file
 * against main, so every assertion here is main's own outcome under the same fake Discord and BB.
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createFakePluginHost } from '@get-bb/plugin-sdk/testing';
import { botScope } from '../src/discord/webhook.ts';
import { BOT_USER, historyPage, type DiscordCall } from './fakes/discord.ts';
import { BOT_TOKEN, CH, PETER, STRANGER, factory, hostSetup, until, type Host } from './fakes/host.ts';

const setup = hostSetup(createFakePluginHost as never);
const HEALTHY = '123456789012345675';
const HISTORY = `/channels/${CH}/messages`;

const state = (t: Host, id: string) => t.database().prepare('SELECT state FROM bot_messages WHERE id=?').pluck().get(id) as string | undefined;
const enrolledFrom = (t: Host) => BigInt(String(t.database().prepare('SELECT enrolled_from FROM bot_history WHERE place=?').pluck().get(CH)));
const tick = () => new Promise<void>(resolve => setImmediate(resolve));

function historyGuild(t: Host) {
  t.gw.dispatch('GUILD_CREATE', {
    id: '987', name: 'Factory', owner_id: BOT_USER.id, roles: [],
    channels: [{ id: CH, type: 0, name: 'factory' }, { id: HEALTHY, type: 0, name: 'healthy' }],
  });
}

/** A second channel whose type no lookup has cached since the restart, and no outbox traffic. */
async function withHealthyChannel(t: Host) {
  assert.ok((await t.rpc<{ ok: boolean }>('channels.save', {
    channel: { ...factory, id: 'healthy', name: 'healthy', discordChannelId: HEALTHY, trigger: 'every' }, expectedUpdatedAt: null,
  })).ok);
  await t.restart();
  await t.stopService('deliver');
  await t.online();
  await t.pastSlack();
  historyGuild(t);
  await until(() => !!t.database().prepare('SELECT enrolled_from FROM bot_history WHERE place=?').pluck().get(CH));
}

/**
 * Serves CH's history from `history` and the healthy channel's as empty. With `slots`, Discord
 * answers that many channel reads (history pages and type lookups) and then a 31-second global 429:
 * one second more than a live lookup's budget. Returns the channel paths served, in order.
 */
function serve(t: Host, history: (call: DiscordCall) => Response | undefined, slots = Infinity) {
  const spent: string[] = [];
  t.http.control.respond = call => {
    const metered = call.auth !== null && call.path.startsWith('/channels/');
    if (metered && --slots < 0) return Response.json({ global: true, retry_after: 31 }, { status: 429 });
    if (metered) spent.push(call.path);
    if (call.method !== 'GET') return;
    if (call.path === HISTORY) return history(call);
    if (call.path === `/channels/${HEALTHY}/messages`) return Response.json([]);
  };
  return spent;
}
const pagesOf = (spent: string[]) => spent.filter(p => p.endsWith('/messages'));

/** Messages before the enrollment end: never admitted, on main or here. */
const beforeEnd = (t: Host, count: number) => Array.from({ length: count }, (_, i) => ({
  id: String(enrolledFrom(t) - BigInt(i + 1)), channel_id: CH, type: 0, author: { id: STRANGER }, mentions: [], content: 'chatter',
}));

/** Other people's chatter between the enrollment end and `skip`, newest first: only main's bound stops on it. */
function between(t: Host, skip: string, count: number) {
  const messages = Array.from({ length: count }, (_, i) => ({
    id: String(BigInt(skip) - BigInt(i + 1)), channel_id: CH, type: 0, author: { id: STRANGER }, mentions: [], content: 'chatter',
  }));
  assert.ok(BigInt(messages.at(-1)!.id) > enrolledFrom(t));
  return messages;
}

async function liveSkip(t: Host) {
  const skip = t.send({ content: 'not addressed to the bot', mentions: [] });
  await until(() => !!t.database().prepare('SELECT 1 FROM bot_history_skips WHERE message_id=?').get(skip));
  return skip;
}

test('read 3: an unknown start reads main\'s one page and leaves the second slot for a live lookup', async () => {
  const t = await setup({ discordStarts: true }, {}, { live: true });
  try {
    await withHealthyChannel(t);
    assert.equal(t.database().prepare('SELECT window_start FROM bot_history WHERE place=?').pluck().get(CH), null);
    const pages = between(t, await liveSkip(t), 200);
    // Main reads one page here and one for the quiet healthy channel; the third slot is the lookup's.
    const spent = serve(t, call => historyPage(call, pages), 3);
    t.gw.current.serverClose(1006);
    await until(() => pagesOf(spent).length === 2);
    await tick();
    const id = t.send({ channel_id: HEALTHY, content: 'Fix the healthy fixture #chore' });
    await until(() => state(t, id) === 'started');
    assert.deepEqual(pagesOf(spent).sort(), [HISTORY, `/channels/${HEALTHY}/messages`].sort());
    assert.equal(spent.at(-1), `/channels/${HEALTHY}`);
    assert.equal(t.world.spawns.length, 1);
  } finally { await t.stop(); }
});

test('read 4: every reconnect reads the newest page first, so a newer missed request starts', async () => {
  const t = await setup({ discordStarts: true }, {}, { live: true });
  try {
    await withHealthyChannel(t);
    const skip = await liveSkip(t);
    const history: { id: string; channel_id: string; type: number; author: { id: string }; mentions: unknown[]; content: string }[] = beforeEnd(t, 100);
    const cursors: (string | null)[] = [];
    serve(t, call => {
      cursors.push(new URL(call.url).searchParams.get('before'));
      return historyPage(call, history);
    });
    t.gw.current.serverClose(1006);
    await until(() => cursors.length === 1);
    await t.online();
    await tick();
    // During the next disconnect the owner's request reaches REST history only.
    const socket = t.gw.current;
    socket.serverClose(1006);
    const request = {
      id: t.idSentAt(0), channel_id: CH, type: 0, author: { id: PETER }, mentions: [BOT_USER],
      content: `<@${BOT_USER.id}> Fix the missed fixture #chore`,
    };
    assert.ok(BigInt(request.id) > BigInt(skip));
    history.unshift(request);
    await until(() => state(t, request.id) === 'started');
    assert.deepEqual(cursors.slice(0, 2), [null, null]);
    assert.equal(t.world.spawns.length, 1);
  } finally { await t.stop(); }
});

test('read 4: a Gateway replay waits through a 1.5 s hold on the channel lookup', async () => {
  const t = await setup({ discordStarts: true }, { trigger: 'every' }, { live: true });
  try {
    await withHealthyChannel(t);
    serve(t, () => Response.json([]));
    const before = t.http.calls.length;
    t.gw.current.serverClose(1006);
    t.database().prepare('INSERT OR REPLACE INTO discord_limits(scope,bucket,blocked_until) VALUES(?,?,?)')
      .run(botScope(BOT_TOKEN), `channel:${CH}`, Date.now() + 1500);
    const id = t.send({ content: 'Fix the replayed fixture #chore' });
    await until(() => state(t, id) === 'started', 6000);
    assert.equal(t.http.calls.slice(before).filter(c => c.method === 'GET' && c.path === `/channels/${CH}`).length, 1);
    assert.equal(t.world.spawns.length, 1);
  } finally { await t.stop(); }
});

test('read 3: recovered pre-window requests with 502 lookups do not hold a live request', async () => {
  const t = await setup({ discordStarts: true }, { trigger: 'every' }, { live: true });
  try {
    const newest = BigInt(t.idSentAt(0));
    const old = [0n, 1n, 2n].map(i => ({
      id: String(newest - i), channel_id: CH, type: 0, author: { id: PETER }, content: 'Fix the old fixture #chore',
    }));
    await withHealthyChannel(t);
    let reads = 0;
    serve(t, call => historyPage(call, old));
    const respond = t.http.control.respond!;
    t.http.control.respond = call => {
      if (call.method === 'GET' && call.path === `/channels/${CH}`) { reads++; return new Response(null, { status: 502 }); }
      return respond(call);
    };
    t.gw.current.serverClose(1006);
    await until(() => reads > 0);
    const live = t.send({ channel_id: HEALTHY, content: 'Fix the healthy fixture #chore' });
    await until(() => state(t, live) === 'started');
    for (const m of old) assert.equal(state(t, m.id), 'refused');
    assert.equal(reads, 3);
    assert.equal(t.world.spawns.length, 1);
  } finally { await t.stop(); }
});

/** Puts the database back to PR #15's schema, as deployed, so the next load applies any later upgrade. */
async function asDeployedByPr15(t: Host, row: Record<string, string | number | null>) {
  await t.stopService('discord-bot');
  const db = t.database();
  const pr15 = ['enrollment', 'token_hash', 'place', 'window_start', 'enrolled_from', 'latest', 'live_checkpoint', 'last_fetch', 'pending', 'lower_bound', 'problem'];
  // PR #15's People table had no GitHub login column (NM-3730); on main this drops nothing.
  for (const [table, keep] of [['bot_history', pr15], ['bot_messages', null], ['intake_people', ['id', 'body', 'updated_at'] as string[]]] as const) {
    for (const { name } of db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[]) {
      if (keep ? !keep.includes(name) : name === 'live_delivery') db.exec(`ALTER TABLE ${table} DROP COLUMN ${name}`);
    }
  }
  const migrations = (await import('../src/db.ts')).MIGRATIONS;
  db.prepare('DELETE FROM _bb_migrations WHERE id>?').run(migrations.findIndex(sql => sql.startsWith('CREATE TABLE bot_history (')));
  const set = Object.keys(row).map(k => `${k}=?`).join(',');
  db.prepare(`UPDATE bot_history SET ${set} WHERE place=?`).run(...Object.values(row), CH);
}

test('read 4: the first reconnect after the upgrade reads main\'s pages and leaves a slot for a live lookup', async () => {
  const t = await setup({ discordStarts: true }, {}, { live: true });
  try {
    await withHealthyChannel(t);
    const pages = between(t, await liveSkip(t), 200);
    await asDeployedByPr15(t, { window_start: null, lower_bound: null, pending: 1 });
    const spent = serve(t, call => historyPage(call, pages), 3);
    await t.reload();
    await t.stopService('deliver');
    await t.online();
    await t.pastSlack();
    historyGuild(t);
    await until(() => pagesOf(spent).length === 2);
    await tick();
    const id = t.send({ channel_id: HEALTHY, content: 'Fix the healthy fixture #chore' });
    await until(() => state(t, id) === 'started');
    assert.equal(spent.filter(p => p === HISTORY).length, 1);
    assert.equal(spent.at(-1), `/channels/${HEALTHY}`);
    assert.equal(t.world.spawns.length, 1);
  } finally { await t.stop(); }
});

// Review read 5: a live 502 is settled at once, as on main, so the next healthy request is never
// held behind a retry, a stalled retry response or a long hold that only a retry would meet.
for (const retry of ['stalled', '65 s global 429'] as const) {
  test(`read 5: a live 502 lookup is not retried, so a healthy request queued behind it starts (${retry})`, async () => {
    const t = await setup({ discordStarts: true }, { trigger: 'every' }, { live: true });
    try {
      await withHealthyChannel(t);
      let reads = 0;
      serve(t, () => Response.json([]));
      const respond = t.http.control.respond!;
      t.http.control.respond = (call, signal) => {
        if (call.method !== 'GET' || call.path !== `/channels/${CH}`) return respond(call, signal);
        if (++reads === 1) return new Response(null, { status: 502 });
        return retry === 'stalled' ? new Promise<Response>(() => undefined)
          : Response.json({ global: true, retry_after: 65 }, { status: 429 });
      };
      const first = t.send({ content: 'Fix the broken channel fixture #chore' });
      // Main settles on the 502. A retry would be in flight here, as in the read 5 repro.
      await until(() => reads > 1 || state(t, first) === 'refused');
      const second = t.send({ channel_id: HEALTHY, content: 'Fix the healthy fixture #chore' });
      await until(() => state(t, second) === 'started');
      assert.equal(state(t, first), 'refused');
      assert.equal(reads, 1);
      assert.ok(t.http.calls.some(c => c.method === 'GET' && c.path === `/channels/${HEALTHY}`));
      assert.equal(t.world.spawns.length, 1);
    } finally { await t.stop(); }
  });
}

// Review read 6. Catch-up's page count is main's in every enrollment state, because main's columns
// alone decide it: the probe answers at save decide those columns exactly as on main. Unknown and
// carried-over starts are the read 3 and upgrade cases above. Each case saves a mention-only channel,
// skips a live message in it, then reconnects with two full pages between that skip and the save.
// Discord answers main's pages plus one page for the live channel and one lookup, then a 31 s 429.
const probeStates = {
  'verified': { pages: 3, probe: null },
  'pre-save header only': { pages: 1, probe: 'stalled' },
  'delayed body': { pages: 1, probe: 'delayed' },
  'post-save only': { pages: 1, probe: 'pre-save 502' },
  'failed probe': { pages: 4, probe: '502' },
} as const;
for (const [name, { pages, probe }] of Object.entries(probeStates)) {
  test(`read 6: a channel saved with a ${name} enrollment probe reads main's ${pages} page${pages === 1 ? '' : 's'} and leaves a slot for a live lookup`, async () => {
    const t = await setup({ discordStarts: true }, { trigger: 'every' }, { live: true });
    const X = HEALTHY, X_HISTORY = `/channels/${X}/messages`;
    const bodies: ReadableStreamDefaultController<Uint8Array>[] = [];
    try {
      await t.restart();
      await t.stopService('deliver');
      await t.online();
      await t.pastSlack();
      historyGuild(t);
      let probes = 0;
      t.http.control.respond = call => {
        if (call.path !== '/gateway') return;
        const first = ++probes === 1;
        if (probe === '502' || (probe === 'pre-save 502' && first)) return new Response(null, { status: 502 });
        if ((probe === 'stalled' || probe === 'delayed') && first) {
          return new Response(new ReadableStream<Uint8Array>({ start: c => { bodies.push(c); } }), { headers: {
            'content-type': 'application/json', 'cf-cache-status': 'MISS', date: new Date(Date.now()).toUTCString(),
          } });
        }
      };
      assert.ok((await t.rpc<{ ok: boolean }>('channels.save', {
        channel: { ...factory, id: 'x', name: 'x', discordChannelId: X, trigger: 'mention' }, expectedUpdatedAt: null,
      })).ok);
      if (probe === 'delayed') for (const c of bodies) { c.enqueue(new TextEncoder().encode('{"url":"wss://gateway.test"}')); c.close(); }
      const anchored = () => !!t.database().prepare('SELECT enrolled_from FROM bot_history WHERE place=?').pluck().get(X);
      if (probe === '502') await new Promise(resolve => setTimeout(resolve, 50));
      else await until(anchored);
      t.http.control.respond = null;
      // The skip comes after the enrollment end, so main freezes it as a live checkpoint.
      t.step(2000);
      const skip = t.send({ channel_id: X, content: 'not addressed to the bot', mentions: [] });
      await until(() => !!t.database().prepare('SELECT 1 FROM bot_history_skips WHERE message_id=?').get(skip));
      const history = [
        ...Array.from({ length: 200 }, (_, i) => ({ id: String(BigInt(skip) - BigInt(i + 1)), channel_id: X, type: 0, author: { id: STRANGER }, mentions: [], content: 'chatter' })),
        ...Array.from({ length: 5 }, (_, i) => ({ id: t.idSentAt(-3_600_000 - i), channel_id: X, type: 0, author: { id: STRANGER }, mentions: [], content: 'older' })),
      ];
      let slots = pages + 2;
      const spent: string[] = [];
      t.http.control.respond = call => {
        const metered = call.auth !== null && call.path.startsWith('/channels/');
        if (metered && --slots < 0) return Response.json({ global: true, retry_after: 31 }, { status: 429 });
        if (metered) spent.push(call.path);
        if (call.method !== 'GET') return;
        if (call.path === X_HISTORY) return historyPage(call, history);
        if (call.path === HISTORY) return Response.json([]);
      };
      t.gw.current.serverClose(1006);
      await until(() => spent.filter(p => p === X_HISTORY).length === pages && spent.includes(HISTORY));
      await tick();
      const id = t.send({ content: 'Fix the live fixture #chore' });
      await until(() => state(t, id) === 'started');
      assert.equal(spent.filter(p => p === X_HISTORY).length, pages);
      assert.equal(spent.at(-1), `/channels/${CH}`);
      assert.equal(t.world.spawns.length, 1);
    } finally {
      for (const c of bodies) { try { c.close(); } catch { /* already closed */ } }
      await t.stop();
    }
  });
}
