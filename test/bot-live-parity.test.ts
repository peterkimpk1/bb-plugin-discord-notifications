import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createFakePluginHost } from '@get-bb/plugin-sdk/testing';
import { bounded } from '../src/lifecycle.ts';
import { CH, PETER, factory, hostSetup, until } from './fakes/host.ts';

const setup = hostSetup(createFakePluginHost as never);

// This suite also runs against main (64d18b6) with its original fake host and schema.
for (const fault of ['limiter hold', 'delayed response', 'HTTP 502', 'no response'] as const) {
  test(`live intake matches main after a channel save with ${fault} on the enrollment probe`, async () => {
    const t = await setup({ discordStarts: true }, { trigger: 'every' }, { live: true });
    const channel = '123456789012345675';
    const socket = t.gw.current;
    let release!: (response: Response) => void;
    const held = new Promise<Response>(resolve => { release = resolve; });
    try {
      if (fault === 'limiter hold') t.http.control.respond = call => call.path === '/gateway'
        ? Response.json({ retry_after: 60 }, { status: 429 }) : undefined;
      if (fault === 'no response') t.http.control.dead = /^\/gateway$/;
      if (fault === 'delayed response' || fault === 'HTTP 502') {
        t.http.control.respond = call => {
          if (call.path !== '/gateway') return;
          const saved = t.database().prepare("SELECT 1 FROM intake_channels WHERE json_extract(body,'$.discordChannelId')=?").get(channel);
          if (saved) return fault === 'HTTP 502' ? new Response(null, { status: 502 }) : held;
        };
      }
      const saved = await bounded(t.saveChannel({ discordChannelId: channel }), undefined, 3000);
      assert.ok(saved.ok);
      t.step(2000);
      const request = { id: t.idSentAt(0), channel_id: channel, author: { id: PETER }, type: 0, content: 'Fix the dated fixture #chore' };
      t.gw.dispatch('MESSAGE_CREATE', request);
      t.gw.dispatch('MESSAGE_CREATE', request);
      await until(() => t.database().prepare('SELECT state FROM bot_messages WHERE id=?').pluck().get(request.id) === 'started');
      assert.equal(t.world.spawns.length, 1);
      assert.equal(t.gw.current, socket);
      assert.doesNotMatch((await t.status()).intake.bot.reason ?? '', /messages? in the enrollment window/);
    } finally {
      release(new Response('{}', { headers: { date: new Date(Date.now()).toUTCString(), 'cf-cache-status': 'MISS' } }));
      await t.stop();
    }
  });
}

test('a public clock probe with a 60 s global 429 leaves a live start in another channel available', async () => {
  const t = await setup({ discordStarts: true }, { trigger: 'every' }, { live: true });
  try {
    await t.restart();
    await t.online();
    await t.pastSlack();
    const socket = t.gw.current;
    t.http.control.respond = call => call.path === '/gateway'
      ? Response.json({ global: true, retry_after: 60 }, { status: 429 }) : undefined;
    const saved = await t.rpc<{ ok: boolean }>('channels.save', {
      channel: { ...factory, id: 'other', name: 'other', discordChannelId: '123456789012345675' }, expectedUpdatedAt: null,
    });
    assert.ok(saved.ok);
    await new Promise<void>(resolve => setImmediate(resolve));
    const before = t.http.calls.length;
    const id = t.send({ channel_id: CH, content: 'Fix the dated fixture #chore' });
    const state = () => t.database().prepare('SELECT state FROM bot_messages WHERE id=?').pluck().get(id);
    await until(() => ['started', 'refused'].includes(String(state())));
    assert.equal(state(), 'started');
    assert.ok(t.http.calls.slice(before).some(c => c.method === 'GET' && c.path === `/channels/${CH}` && c.auth !== null));
    assert.equal(t.world.spawns.length, 1);
    assert.equal(t.gw.current, socket);
  } finally { await t.stop(); }
});

test('a late public enrollment 429 leaves the reopened server slot available to the live clock', async () => {
  const t = await setup({}, { trigger: 'every' }, { live: true });
  let release!: (r: Response) => void;
  const delayed = new Promise<Response>(resolve => { release = resolve; });
  try {
    let reset = 0;
    let rejected = false;
    let clocks = 0;
    t.http.control.respond = call => {
      if (call.path === '/users/@me') return new Response(null, { status: 502 });
      if (call.path !== '/gateway' || call.auth !== null) return;
      if (Date.now() < reset) { rejected = true; return delayed; }
      reset = Date.now() + 1000;
      clocks++;
    };
    assert.ok((await t.rpc<{ ok: boolean }>('channels.save', {
      channel: { ...factory, id: 'other', name: 'other', discordChannelId: '123456789012345675' }, expectedUpdatedAt: null,
    })).ok);
    await until(() => rejected);
    t.step(1100);
    release(Response.json({ global: true, retry_after: 1 }, {
      status: 429, headers: { 'x-ratelimit-global': 'true', 'retry-after': '1' },
    }));
    await until(() => !!t.database().prepare("SELECT 1 FROM discord_limits WHERE scope='discord:public' AND bucket='*' AND blocked_until>?").get(Date.now()));
    await t.harness.behavior.setSettings({ discordStarts: true });
    await new Promise<void>(resolve => setImmediate(resolve));
    t.step(62_000);
    const id = t.send({ content: 'Fix the dated fixture #chore' });
    const state = () => t.database().prepare('SELECT state FROM bot_messages WHERE id=?').pluck().get(id);
    await until(() => ['started', 'refused'].includes(String(state())));
    assert.equal(state(), 'started');
    assert.equal(t.world.spawns.length, 1);
    assert.ok(clocks >= 2);
  } finally { release(new Response(null, { status: 429 })); await t.stop(); }
});

test('the live clock anchors from origin headers while its response body is stalled', async () => {
  const t = await setup({}, { trigger: 'every' }, { live: true });
  try {
    let cancellations = 0;
    t.http.control.respond = call => {
      if (call.path !== '/gateway') return;
      const body = new ReadableStream({ cancel() { cancellations++; } });
      return new Response(body, { headers: {
        date: new Date(Date.now()).toUTCString(), 'cf-cache-status': 'MISS', 'content-type': 'application/json',
      } });
    };
    await t.harness.behavior.setSettings({ discordStarts: true });
    await until(() => cancellations > 0);
    await t.pastSlack();
    const id = t.send({ content: 'Fix the dated fixture #chore' });
    await until(() => t.database().prepare('SELECT state FROM bot_messages WHERE id=?').pluck().get(id) === 'started');
    assert.equal(t.world.spawns.length, 1);
  } finally { await t.stop(); }
});

test('channel edits still reject a thread while a live channel lookup is outstanding', async () => {
  const t = await setup({ discordStarts: true }, { trigger: 'every' }, { live: true });
  let release!: (r: Response) => void;
  const pending = new Promise<Response>(resolve => { release = resolve; });
  try {
    await t.restart();
    await t.online();
    await t.pastSlack();
    const other = '123456789012345675';
    t.http.control.types.set(other, 11);
    let checking = false;
    t.http.control.respond = call => {
      if (call.method === 'GET' && call.path === `/channels/${CH}`) { checking = true; return pending; }
    };
    const id = t.send({ content: 'Fix the dated fixture #chore' });
    await until(() => checking);
    const edit = await t.saveChannel({ discordChannelId: other });
    assert.equal(edit.ok, false);
    assert.match(edit.problems?.join(' ') ?? '', /thread/);
    assert.ok(t.http.calls.some(c => c.method === 'GET' && c.path === `/channels/${other}`));
    release(Response.json({ id: CH, type: 0 }));
    await until(() => t.database().prepare('SELECT state FROM bot_messages WHERE id=?').pluck().get(id) === 'started');
    assert.equal(t.world.spawns.length, 1);
  } finally { release(Response.json({ id: CH, type: 0 })); await t.stop(); }
});

test('a channel save leaves the second unadvertised bot slot for a live channel lookup', async () => {
  const t = await setup({ discordStarts: true }, { trigger: 'every' }, { live: true });
  try {
    await t.restart();
    await t.online();
    await t.pastSlack();
    let remaining = 2;
    const spent: string[] = [];
    t.http.control.respond = call => {
      if (!call.auth) return;
      if (remaining-- <= 0) return Response.json({ global: true, retry_after: 31 }, { status: 429 });
      spent.push(call.path);
    };
    const other = '123456789012345675';
    assert.ok((await t.rpc<{ ok: boolean }>('channels.save', {
      channel: { ...factory, id: 'other', name: 'other', discordChannelId: other }, expectedUpdatedAt: null,
    })).ok);
    assert.deepEqual(spent, [`/channels/${other}`]);
    const id = t.send({ content: 'Fix the dated fixture #chore' });
    await until(() => t.database().prepare('SELECT state FROM bot_messages WHERE id=?').pluck().get(id) === 'started');
    assert.deepEqual(spent, [`/channels/${other}`, `/channels/${CH}`]);
    assert.equal(t.world.spawns.length, 1);
  } finally { await t.stop(); }
});
