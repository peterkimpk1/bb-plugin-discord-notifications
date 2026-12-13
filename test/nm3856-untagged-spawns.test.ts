/**
 * NM-3856, the follow-up to NM-3854: a spawn command in a run's Discord thread no longer needs a work
 * tag. Its request is routed as a channel message is: a tag first, then a learned rule, then the
 * classifier. Every other spawn check holds. When nothing picks one route, the command is refused and
 * told to add a tag.
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createFakePluginHost } from '@get-bb/plugin-sdk/testing';
import { CH, JEV_KEY, hostSetup, until, type Host } from './fakes/host.ts';

const setup = hostSetup(createFakePluginHost as never);
const live = (settings: Record<string, string | number | boolean> = {}) =>
  setup({ discordStarts: true, discordThreadSpawns: true, discordSteering: true, startsAtOnce: 3, ...settings }, { runsAtOnce: 3 },
    { live: true, steer: true, repliesMs: 15, cardsMs: 25, cardDebounceMs: 20 });
interface SpawnArgs { parentThreadId?: string; providerId: string; model: string; input: { text: string }[] }
const spawned = (t: Host) => t.world.spawns as SpawnArgs[];
const said = (t: Host, thread: string, pattern: RegExp) => until(() => t.repliesIn(thread).some(r => pattern.test(r)));
/** Jev reads ui work, a request, with nothing to decide. */
const jevUi = (t: Host) => {
  t.http.control.respond = call => (call.path === '/v1/systemone' ? Response.json({ model: 'jev-1.14.0', answers: {
    work: { type: 'choice', choice: 'ui', confidence: 0.98, probabilities: { ui: 0.98, chore: 0.02 } },
    intent: { type: 'choice', choice: 'request', confidence: 0.97, probabilities: { request: 0.97, question: 0.02, chatter: 0.01 } },
    needs_decision: { type: 'noul', noul: 0.02 }, production: { type: 'noul', noul: 0.01 },
  }, usage: { input_tokens: 40, output_tokens: 0 } }) : undefined);
};
async function start(t: Host) {
  const id = t.send({ content: 'Fix the marketing test #chore' });
  await until(() => t.repliesIn(id).length > 0);
  assert.match(t.repliesIn(id)[0]!, /Started/);
  await until(() => t.rows('SELECT 1 FROM bot_run_archives WHERE discord_id=? AND run_id IS NOT NULL', id).length === 1);
  return { id, run: t.world.bb.threads.at(-1)! };
}

test('an untagged spawn command starts a child on the classifier\'s route (NM-3856)', async () => {
  const t = await live({ typesafeApiKey: JEV_KEY });
  try {
    jevUi(t);
    const { id, run } = await start(t);
    t.send({ channel_id: id, content: 'spawn Add the card tests' });
    await until(() => spawned(t).length === 2);
    const child = spawned(t)[1]!;
    assert.equal(child.parentThreadId, run.id);
    assert.deepEqual([child.providerId, child.model], ['claude-code', 'claude-opus-5-5'], 'the ui seat, as Jev read it');
    assert.match(child.input[0]!.text, /Routed as ui: Jev reads ui/);
    await said(t, id, /Spawned/);
    assert.equal(t.http.created().length, 1, 'the child got its own Discord thread');
  } finally { await t.stop(); }
});

test('an untagged spawn with a model: override runs that model on the classifier\'s route (NM-3856)', async () => {
  const t = await live({ typesafeApiKey: JEV_KEY });
  try {
    jevUi(t);
    const { id } = await start(t);
    t.send({ channel_id: id, content: 'spawn Add the card tests model:claude-sonnet-5-5' });
    await until(() => spawned(t).length === 2);
    assert.deepEqual([spawned(t)[1]!.providerId, spawned(t)[1]!.model], ['claude-code', 'claude-sonnet-5-5']);
  } finally { await t.stop(); }
});

test('with no classifier an untagged spawn starts nothing and is told to add a work tag (NM-3856)', async () => {
  const t = await live();
  try {
    const { id } = await start(t);
    const before = t.repliesIn(id).length;
    t.send({ channel_id: id, content: 'spawn Add the card tests' });
    await until(() => t.repliesIn(id).length > before);
    const reply = t.repliesIn(id).slice(before).join('\n');
    assert.match(reply, /add a work tag/i);
    assert.doesNotMatch(reply, /A spawn needs a work tag/);
    assert.equal(spawned(t).length, 1);
    assert.equal(t.http.created().length, 0);
    void CH;
  } finally { await t.stop(); }
});
