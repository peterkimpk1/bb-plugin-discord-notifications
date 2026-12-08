import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createFakePluginHost } from '@get-bb/plugin-sdk/testing';
import { bounded } from '../src/lifecycle.ts';
import { createLimiter } from '../src/discord/limiter.ts';
import { botScope } from '../src/discord/webhook.ts';
import { BOT_TOKEN, PETER, hostSetup, until } from './fakes/host.ts';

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
      if (fault === 'limiter hold') createLimiter(t.database()).block(botScope(BOT_TOKEN), 'gateway', 60_000);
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
