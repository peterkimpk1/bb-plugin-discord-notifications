import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createFakePluginHost } from '@get-bb/plugin-sdk/testing';
import type { ChannelInput } from '../src/intake/channels.ts';
import type { ChannelView, Overview, TryResult } from '../src/rpc.ts';
import plugin from '../server.ts';

const registryPath = new URL('./fixtures/registry.json', import.meta.url).pathname;
const notifyHook = 'https://discord.com/api/webhooks/123456789012345678/notify-token';
const channelHook = 'https://discord.com/api/webhooks/223456789012345678/channel-token';
const PETER = '111111111111111111';
const FRIEND = '222222222222222222';

async function host(settings: Record<string, string | number | boolean> = {}) {
  const fake = createFakePluginHost({
    pluginId: 'discord-notifications',
    settings: { webhookUrl: notifyHook, registryPath, ownerDiscordUserId: PETER, ...settings },
    sdk: { projects: { list: async () => [{ id: 'proj_npi', name: 'npi-manager' }, { id: 'proj_gtm', name: 'GTM' }] } as never },
  });
  await plugin(fake.bb);
  const rpc = <T>(method: string, input: unknown = null) => fake.harness.behavior.callRpc(method, input) as Promise<T>;
  return { ...fake, rpc };
}

const factory: ChannelInput = {
  id: 'factory', name: 'factory', area: 'Factory views and dashboards', projectId: 'proj_npi', otherProjectIds: [], discordChannelId: '123456789012345678',
  keywords: [{ word: 'migration', work: 'complex-backend' }], allowedUserIds: [PETER, FRIEND],
  ceiling: { seats: ['ui-author', 'chores-reviews'], permissionMode: 'accept-edits', pullRequest: 'draft' },
  perUserDailyCap: 3, channelDailyCap: 10, unknownSenders: 'silent', runsAtOnce: 1, trigger: 'mention', level: 'full',
};

test('the default channel is the existing webhook, and channel webhooks are write-only', async () => {
  const { harness, rpc } = await host();
  try {
    const overview = await rpc<Overview>('overview');
    assert.equal(overview.registry.ok, true);
    assert.deepEqual(overview.registry.seats.map(s => s.name).sort(), ['chores-reviews', 'hard-backend', 'lead', 'light', 'ui-author']);

    const { channels } = await rpc<{ channels: ChannelView[] }>('channels.list');
    assert.equal(channels.length, 1);
    assert.equal(channels[0]!.isDefault, true);
    assert.equal(channels[0]!.webhookSet, true, 'the notifications webhook counts as the default channel\'s');

    const saved = await rpc<{ ok: true; channel: ChannelView }>('channels.save', { channel: factory, expectedUpdatedAt: null });
    assert.equal(saved.ok, true);
    assert.equal(saved.channel.webhookSet, false);
    const stale = await rpc<{ ok: boolean; problems: string[] }>('channels.save', { channel: { ...factory, area: 'x' }, expectedUpdatedAt: 1 });
    assert.equal(stale.ok, false, 'a save over a newer version is refused');

    const set = await rpc<{ ok: boolean; webhookSet: boolean }>('channels.setWebhook', { id: 'factory', url: channelHook });
    assert.deepEqual({ ok: set.ok, webhookSet: set.webhookSet }, { ok: true, webhookSet: true });
    const bad = await rpc<{ ok: boolean; problems: string[] }>('channels.setWebhook', { id: 'factory', url: 'http://example.com/hook' });
    assert.equal(bad.ok, false);

    const everything = JSON.stringify([await rpc('channels.list'), await rpc('overview'), await rpc('learning.get')]);
    assert.ok(!everything.includes('channel-token') && !everything.includes('notify-token'), 'no RPC returns a webhook');
    const cli = await harness.behavior.runCli(['status']);
    assert.ok(!cli.stdout.includes('channel-token') && !cli.stdout.includes('notify-token'), 'status prints no webhook');
    assert.equal(JSON.parse(cli.stdout).configured, true, 'notifications still see their webhook');

    const removeDefault = await rpc<{ ok: boolean }>('channels.remove', { id: 'default' });
    assert.equal(removeDefault.ok, false);
    assert.equal((await rpc<{ ok: boolean }>('channels.remove', { id: 'factory' })).ok, true);
    const again = await rpc<{ ok: true; channel: ChannelView }>('channels.save', { channel: factory, expectedUpdatedAt: null });
    assert.equal(again.channel.webhookSet, false, 'removing a channel removes its webhook');
    assert.equal(JSON.parse((await harness.behavior.runCli(['status'])).stdout).configured, true, 'the notifications webhook is untouched');
  } finally { await harness.lifecycle.dispose(); }
});

test('every Discord switch is on by default, and no setting limits the runs at once (Peter, 2026-12-14)', async () => {
  const { harness } = await host();
  try {
    const status = JSON.parse((await harness.behavior.runCli(['status', '--json'])).stdout) as { intake: { starts: Record<string, unknown> } };
    assert.deepEqual([status.intake.starts.on, status.intake.starts.collaborators], [true, true]);
    assert.equal(status.intake.starts.atOnce, undefined, 'there is no runs-at-once setting');
    const plugin = readFileSync(new URL('../server.ts', import.meta.url), 'utf8');
    for (const key of ['discordStarts', 'discordCollaboratorStarts', 'discordSteering', 'discordThreadSpawns', 'discordRunReplies']) {
      assert.match(plugin, new RegExp(`${key}: \\{ type: 'boolean', label: '[^']*(?:\\\\'[^']*)*', default: true,`), key);
    }
  } finally { await harness.lifecycle.dispose(); }
});

test('a dry run from the page and the classify command print the route and start nothing', async () => {
  const { harness, rpc } = await host();
  try {
    await rpc('channels.save', { channel: factory, expectedUpdatedAt: null });

    const routed = await rpc<TryResult>('channels.try', { id: 'factory', text: 'Fix the dated marketing test #chore', user: '' });
    assert.equal(routed.kind, 'route');
    assert.match(routed.headline, /^chore → chores-reviews/);
    assert.match(routed.commands[0]!, /^bb thread spawn --project proj_npi .*--model gpt-6\.2-sol --reasoning-level high .*--permission-mode auto/);

    const over = await rpc<TryResult>('channels.try', { id: 'factory', text: 'Rework the pricing math #complex-backend', user: '' });
    assert.equal(over.kind, 'refused');
    assert.match(over.why.join(' '), /cannot start hard-backend work/);

    const stranger = await rpc<TryResult>('channels.try', { id: 'factory', text: 'Fix it #chore', user: '333333333333333333' });
    assert.equal(stranger.kind, 'refused');
    const friend = await rpc<TryResult>('channels.try', { id: 'factory', text: 'Fix it #chore', user: FRIEND });
    // Collaborators may start runs by default (Peter, 2026-12-14): a friend with no People record is told there is no machine.
    assert.doesNotMatch(friend.why.join(' '), /You are not set up to start runs\. Ask the owner\./);
    assert.match(friend.why.join(' '), /has no People record, so there is no machine to run on/);

    // Nothing reads what a plain request means without the classifier, so it is offered the kinds of work instead of a guess or a dead end.
    const noJev = await rpc<TryResult>('channels.try', { id: 'factory', text: 'Can you tidy the factory dashboard?', user: '' });
    assert.equal(noJev.kind, 'choose', 'without the classifier and without a hint, it offers a choice instead of guessing');

    const out = await harness.behavior.runCli(['classify', 'Delete the dead code #chore effort:max', '--channel', 'factory']);
    assert.equal(out.exitCode, 0, out.stderr);
    assert.match(out.stdout, /bb thread spawn/);
    assert.match(out.stdout, /--reasoning-level max/);
    assert.match(out.stdout, /Nothing was started/);

    const refusedModel = await harness.behavior.runCli(['classify', 'Delete the dead code #chore model:gpt-4o', '--channel', 'factory']);
    assert.match(refusedModel.stdout, /gpt-4o/);
    assert.doesNotMatch(refusedModel.stdout, /bb thread spawn/);

    const missing = await harness.behavior.runCli(['classify', 'x', '--channel', 'nope']);
    assert.notEqual(missing.exitCode, 0);

    assert.deepEqual(harness.inspection.sdk.callsTo('threads.spawn'), []);
    assert.deepEqual(harness.inspection.sdk.callsTo('threads.create'), []);
    assert.deepEqual(harness.inspection.sdk.callsTo('threads.sendMessage'), []);
  } finally { await harness.lifecycle.dispose(); }
});

test('status reports the intake phase, and learning is off the agent loop', async () => {
  const { harness, rpc } = await host({ learningMode: 'off' });
  try {
    const status = JSON.parse((await harness.behavior.runCli(['status'])).stdout);
    assert.match(status.intake.phase, /starts no thread/);
    assert.equal(status.intake.registry, 'v1 with 5 seats');
    assert.equal(status.intake.jevConfigured, false);
    const run = await rpc<{ created: unknown[]; problems: string[] }>('learning.run');
    assert.deepEqual(run.created, []);
    assert.match(run.problems[0]!, /Learning is off/);
    assert.ok(harness.registrations.schedules.some(s => s.name === 'learn'), 'learning runs on a schedule');
  } finally { await harness.lifecycle.dispose(); }
});
