/**
 * NM-3888: Retry on the card of a run that failed or was stopped. A press by the run's starter or the
 * owner starts the same request again as a new run with its own Discord thread, through the start
 * gate, at most once per run: across two presses at once, a press repeated, and a crash after the
 * spawn call. Anyone else's press does nothing. A retry the gate refuses says why in one line, and
 * Retry comes back. Driven through the fake gateway, the fake Discord HTTP side and the fake BB.
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createFakePluginHost } from '@get-bb/plugin-sdk/testing';
import { GUILD_ID } from './fakes/discord.ts';
import { AK, PETER, hostSetup, until, type Host } from './fakes/host.ts';

const setup = hostSetup(createFakePluginHost as never);
const live = (settings: Record<string, string | number | boolean> = {}, channel = {}, extra = {}) =>
  setup({ discordStarts: true, discordSteering: true, appUrl: 'https://peter.getbb.app', ...settings }, channel,
    { live: true, steer: true, repliesMs: 15, cardsMs: 25, cardDebounceMs: 20, ...extra });
const ticks = (ms = 150) => new Promise(resolve => setTimeout(resolve, ms));

interface Button { type: number; style: number; label: string; custom_id?: string; disabled?: boolean }
interface CardBody { embeds: unknown[]; components?: { type: number; components: Button[] }[] }
const RETRY = 'bbsteer:retry';

async function start(t: Host, content = 'Fix the marketing test #chore') {
  const id = t.send({ content });
  await until(() => t.repliesIn(id).length > 0);
  assert.match(t.repliesIn(id)[0]!, /Started/);
  await until(() => t.rows('SELECT 1 FROM bot_run_archives WHERE discord_id=? AND run_id IS NOT NULL', id).length === 1);
  return { id, run: t.world.bb.threads.at(-1)! };
}
const cardPosts = (t: Host, id: string) => t.http.replies().filter(r => r.thread === id && Array.isArray(r.body.embeds));
const card = (t: Host, id: string) => (t.http.edits().filter(e => e.thread === id).at(-1)?.body ?? cardPosts(t, id).at(-1)?.body) as unknown as CardBody;
const labels = (t: Host, id: string) => (card(t, id)?.components ?? []).flatMap(row => row.components).filter(b => !b.disabled && b.custom_id !== undefined).map(b => b.label);
async function cardMessage(t: Host, id: string) {
  await until(() => cardPosts(t, id).length === 1);
  return cardPosts(t, id)[0]!.message;
}
/** The run fails in BB, and its card says so. */
async function fail(t: Host, id: string, run: { id: string; status?: string }) {
  await cardMessage(t, id);
  run.status = 'error';
  await t.emit('thread.failed', run.id);
  await until(() => /Failed/i.test(JSON.stringify(card(t, id).embeds)));
}
const press = async (t: Host, id: string, user = PETER) => t.gw.interaction({ id: t.idSentAt(0), channel: id, message: await cardMessage(t, id), custom: RETRY, user });
const callbackOf = (t: Host, interaction: string) => t.http.callbacks().find(c => c.interaction === interaction);
const note = (t: Host, interaction: string) => (callbackOf(t, interaction)!.body as { type: number; data?: { content: string; flags: number } });
const stateOf = (t: Host, id: string) => t.rows<{ state: string; detail: string }>('SELECT state, detail FROM bot_messages WHERE id=?', id)[0];
const settled = (t: Host, id: string) => until(() => !['queued', 'handling', undefined].includes(stateOf(t, id)?.state), 8000);
const starts = (t: Host) => t.rows<{ request_id: string; state: string; work: string }>('SELECT request_id, state, work FROM bot_starts ORDER BY sent_at, rowid');
const jump = (thread: string) => `https://discord.com/channels/${GUILD_ID}/${thread}`;

test('a failed run\'s card has Retry; the starter\'s press starts the same request once, in its own thread, and Retry comes off', async () => {
  const t = await live();
  try {
    const { id, run } = await start(t);
    await cardMessage(t, id);
    assert.ok(!labels(t, id).includes('Retry'), 'a run that is going has no Retry');
    await fail(t, id, run);
    await until(() => labels(t, id).includes('Retry'));

    const p = await press(t, id);
    await until(() => !!callbackOf(t, p));
    assert.equal(note(t, p).type, 6, 'acknowledged as a deferred update');
    await settled(t, p);
    assert.equal(stateOf(t, p)!.state, 'started', stateOf(t, p)!.detail);
    assert.equal(t.world.spawns.length, 2);
    assert.deepEqual(starts(t).map(s => [s.request_id, s.state, s.work]), [[id, 'confirmed', 'chore'], [p, 'confirmed', 'chore']]);
    // The new run is no child of the old one, and is briefed with the same request.
    const again = t.world.spawns[1] as { parentThreadId?: string | null; input: { text: string }[] };
    assert.ok(!again.parentThreadId);
    assert.match(JSON.stringify(again.input), /Fix the marketing test/);
    // It has a thread of its own, linked from the old one, and says where it came from.
    await until(() => t.http.created().length === 1);
    const child = t.http.created()[0]!.id;
    await until(() => t.repliesIn(id).some(r => /^\*\*Retried\.\*\*/.test(r)));
    assert.ok(t.repliesIn(id).find(r => /^\*\*Retried\.\*\*/.test(r))!.includes(jump(child)));
    await until(() => t.repliesIn(child).length > 0);
    assert.match(t.repliesIn(child)[0]!, new RegExp(`^Retry of ${jump(id).replace(/[/.]/g, '\\$&')}\\n\\*\\*Started\\.\\*\\*`));
    // No reaction goes on a press, and the old card no longer offers Retry.
    await until(() => !labels(t, id).includes('Retry'));
    assert.deepEqual(t.http.reactions(p), []);

    // Pressed again from a client that still shows it: a private line, and nothing more starts.
    const more = await press(t, id);
    await until(() => !!callbackOf(t, more));
    assert.deepEqual([note(t, more).type, note(t, more).data!.flags, note(t, more).data!.content], [4, 64, 'This run was already retried.']);
    await ticks();
    assert.equal(t.world.spawns.length, 2);
    assert.equal(stateOf(t, more), undefined);
  } finally { await t.stop(); }
});

test('a stopped run\'s card has Retry too', async () => {
  const t = await live();
  try {
    const { id } = await start(t);
    const message = await cardMessage(t, id);
    t.gw.interaction({ channel: id, message, custom: 'bbsteer:stop' });
    await until(() => t.world.bb.stops.length === 1);
    await until(() => labels(t, id).includes('Retry'));
    const p = await press(t, id);
    await settled(t, p);
    assert.equal(stateOf(t, p)!.state, 'started', stateOf(t, p)!.detail);
    assert.equal(t.world.spawns.length, 2);
  } finally { await t.stop(); }
});

test('only the starter and the owner retry: anyone else starts nothing and gets a private line', async () => {
  const t = await live();
  try {
    const { id, run } = await start(t);
    await fail(t, id, run);
    await until(() => labels(t, id).includes('Retry'));
    const p = await press(t, id, AK);
    await until(() => !!callbackOf(t, p));
    assert.deepEqual([note(t, p).type, note(t, p).data!.flags], [4, 64]);
    assert.match(note(t, p).data!.content, /Only the person who started this run/);
    await ticks();
    assert.equal(t.world.spawns.length, 1);
    assert.equal(stateOf(t, p), undefined);
    assert.ok(labels(t, id).includes('Retry'), 'Retry stays for the starter');
  } finally { await t.stop(); }
});

test('a run that is going, and one that finished well, cannot be retried even by a forged press', async () => {
  const t = await live();
  try {
    const { id, run } = await start(t);
    await cardMessage(t, id);
    const going = await press(t, id);
    await until(() => !!callbackOf(t, going));
    await ticks(300);
    assert.equal(t.world.spawns.length, 1);
    run.status = 'idle';
    run.output = 'Done.';
    await t.emit('thread.idle', run.id);
    await until(() => /Done|Finished|ready/i.test(JSON.stringify(card(t, id).embeds)));
    await ticks();
    assert.ok(!labels(t, id).includes('Retry'), 'a run that finished well has no Retry');
    const done = await press(t, id);
    await until(() => !!callbackOf(t, done));
    await ticks(300);
    assert.equal(t.world.spawns.length, 1);
    assert.deepEqual(starts(t).map(s => s.request_id), [id]);
  } finally { await t.stop(); }
});

test('a retry the start gate refuses says why in one line, starts nothing, and Retry comes back', async () => {
  const t = await live();
  try {
    const { id, run } = await start(t);
    await fail(t, id, run);
    await until(() => labels(t, id).includes('Retry'));
    t.world.bb.offline.add('host_peter');
    const p = await press(t, id);
    await settled(t, p);
    assert.equal(stateOf(t, p)!.state, 'refused', stateOf(t, p)!.detail);
    await until(() => t.repliesIn(id).some(r => /^\*\*Not retried\.\*\*/.test(r)));
    const said = t.repliesIn(id).find(r => /^\*\*Not retried\.\*\*/.test(r))!;
    assert.match(said, /^\*\*Not retried\.\*\* Your machine `host_peter` is offline\.$/);
    assert.equal(t.world.spawns.length, 1);
    assert.deepEqual(t.http.created(), []);
    // Retry is offered again, and works once the machine is back.
    await until(() => labels(t, id).includes('Retry'));
    t.world.bb.offline.delete('host_peter');
    const again = await press(t, id);
    await settled(t, again);
    assert.equal(stateOf(t, again)!.state, 'started', stateOf(t, again)!.detail);
    assert.equal(t.world.spawns.length, 2);
  } finally { await t.stop(); }
});

test('two presses at once start one run', async () => {
  const t = await live();
  try {
    const { id, run } = await start(t);
    await fail(t, id, run);
    await until(() => labels(t, id).includes('Retry'));
    let release!: () => void;
    t.world.bb.hold = new Promise<void>(resolve => { release = resolve; });
    const a = await press(t, id);
    const b = await press(t, id);
    await until(() => !!callbackOf(t, a) && !!callbackOf(t, b));
    await ticks(200);
    release();
    await until(() => t.world.spawns.length >= 2);
    await ticks(400);
    assert.equal(t.world.spawns.length, 2, 'the first run and one retry');
    assert.equal(starts(t).length, 2);
    assert.deepEqual([note(t, a).type, note(t, b).type].sort(), [4, 6]);
  } finally { await t.stop(); }
});

test('a crash after the spawn call a retry made starts nothing again', async () => {
  const t = await live();
  let dead: (() => Promise<void>) | undefined;
  try {
    const { id, run } = await start(t);
    await fail(t, id, run);
    await until(() => labels(t, id).includes('Retry'));
    t.world.bb.spawn = 'hang';
    const p = await press(t, id);
    await until(() => t.world.spawns.length === 2);
    t.world.bb.spawn = 'ok';
    dead = await t.crash();
    await settled(t, p);
    assert.equal(t.world.spawns.length, 2, 'no third spawn call');
    assert.deepEqual(starts(t).map(s => s.request_id), [id, p]);
    // The retry is spent either way: a press after the crash starts nothing.
    const more = await press(t, id);
    await until(() => !!callbackOf(t, more));
    await ticks(300);
    assert.equal(t.world.spawns.length, 2);
  } finally { await dead?.(); await t.stop(); }
});

test('no Retry while starting is off, or for a request that reads like a merge or a deploy', async () => {
  const t = await live();
  try {
    const deploy = await start(t, 'Tidy the approval page copy #chore');
    await fail(t, deploy.id, deploy.run);
    await ticks(200);
    assert.ok(!labels(t, deploy.id).includes('Retry'));
    const forged = await press(t, deploy.id);
    await until(() => !!callbackOf(t, forged));
    assert.deepEqual([note(t, forged).type, note(t, forged).data!.content], [4, 'This run cannot be retried from Discord right now. Use BB.']);

    const { id, run } = await start(t);
    await fail(t, id, run);
    await until(() => labels(t, id).includes('Retry'));
    await t.harness.behavior.setSettings({ discordStarts: false });
    const off = await press(t, id);
    await until(() => !!callbackOf(t, off));
    assert.equal(note(t, off).type, 4);
    await ticks(300);
    assert.equal(t.world.spawns.length, 2, 'the two first runs and nothing else');
  } finally { await t.stop(); }
});

test('a retry that fails can be retried in its own thread, and a run spawned from a run\'s thread has no Retry', async () => {
  const t = await live({ discordThreadSpawns: true });
  try {
    const { id, run } = await start(t);
    // A spawned child that fails: its card offers no Retry, and a forged press starts nothing.
    const command = t.send({ channel_id: id, content: 'spawn Add the card tests #chore' });
    await settled(t, command);
    await until(() => t.http.created().length === 1);
    const spawnedThread = t.http.created()[0]!.id;
    const spawnedRun = t.world.bb.threads.at(-1)!;
    await fail(t, spawnedThread, spawnedRun);
    await ticks(200);
    assert.ok(!labels(t, spawnedThread).includes('Retry'));
    const forged = await press(t, spawnedThread);
    await until(() => !!callbackOf(t, forged));
    assert.equal(note(t, forged).data!.content, 'This run cannot be retried from Discord right now. Use BB.');

    // The first run fails and is retried; the retry fails too, and its own card offers Retry.
    await fail(t, id, run);
    await until(() => labels(t, id).includes('Retry'));
    const first = await press(t, id);
    await settled(t, first);
    assert.equal(stateOf(t, first)!.state, 'started', stateOf(t, first)!.detail);
    await until(() => t.http.created().length === 2);
    const retryThread = t.http.created()[1]!.id;
    const retryRun = t.world.bb.threads.at(-1)!;
    await fail(t, retryThread, retryRun);
    await until(() => labels(t, retryThread).includes('Retry'));
    const second = await press(t, retryThread);
    await settled(t, second);
    assert.equal(stateOf(t, second)!.state, 'started', stateOf(t, second)!.detail);
    assert.deepEqual(starts(t).map(s => s.request_id), [id, command, first, second]);
    assert.equal(t.world.spawns.length, 4);
  } finally { await t.stop(); }
});
