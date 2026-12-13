/**
 * Every run started from Discord is in the auto permission mode, for every provider, whatever the
 * channel's or the person's ceiling says (Peter, 2026-12-13). Only the machine's own most lowers it.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createFakePluginHost } from '@get-bb/plugin-sdk/testing';
import { ceiling, hostSetup, PETER, until, type Host } from './fakes/host.ts';

const setup = hostSetup(createFakePluginHost as never);
const spawned = (t: Host) => t.world.spawns as { providerId: string; permissionMode: string }[];
const start = async (t: Host, content: string) => {
  const m = t.send({ content });
  await until(() => t.repliesIn(m).length === 1);
  return t.repliesIn(m)[0]!;
};

for (const mode of ['accept-edits', 'auto', 'full'] as const) {
  test(`a Codex run and a Claude run both start in auto under a ${mode} channel and person ceiling`, async () => {
    const t = await setup({ discordStarts: true, startsAtOnce: 5 }, {}, { live: true });
    try {
      await t.setChannel({ runsAtOnce: 3, ceiling: { ...ceiling, seats: [...ceiling.seats], permissionMode: mode } });
      await t.setPerson(PETER, { ceiling: { ...ceiling, seats: [...ceiling.seats], permissionMode: mode } });
      const codex = await start(t, 'Fix the dated marketing test #chore');
      const claude = await start(t, 'Tidy the header spacing #ui-small');
      assert.deepEqual(spawned(t).map(s => [s.providerId, s.permissionMode]), [['codex', 'auto'], ['claude-code', 'auto']]);
      assert.match(codex, /ordinary BB thread with the auto permission mode/);
      assert.match(claude, /ordinary BB thread with the auto permission mode/);
    } finally { await t.stop(); }
  });
}

test('a machine that allows only accept-edits still lowers the run to accept-edits', async () => {
  const t = await setup({ discordStarts: true }, {}, { live: true });
  try {
    t.world.bb.maxMode.host_peter = 'accept-edits';
    const reply = await start(t, 'Fix the dated marketing test #chore');
    assert.deepEqual(spawned(t).map(s => s.permissionMode), ['accept-edits']);
    assert.match(reply, /ordinary BB thread with the accept-edits permission mode/);
  } finally { await t.stop(); }
});
