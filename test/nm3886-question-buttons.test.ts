/**
 * NM-3886, part 2: the bot's question carries one button per option. A press by the request's sender
 * is their number: it is admitted as that answer and takes the same path a typed number takes, so it
 * starts the picked work once, under the original request. The buttons come off with the press.
 * Anyone else's press does nothing and gets a private note. The typed number keeps working.
 * Driven through the fake gateway, the fake Discord HTTP side and the fake BB.
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createFakePluginHost } from '@get-bb/plugin-sdk/testing';
import { optionsKey } from '../src/bot/choice.ts';
import { AK, hostSetup, JEV_KEY, until, type Host } from './fakes/host.ts';

const setup = hostSetup(createFakePluginHost as never);
const live = (settings: Record<string, string | number | boolean> = {}, channel = {}, extra = {}) =>
  setup({ discordStarts: true, typesafeApiKey: JEV_KEY, ...settings }, channel, { live: true, ...extra });
const jev = (chore: number, ui: number) => Response.json({ model: 'jev-1.14.0', answers: {
  work: { type: 'choice', choice: 'chore', confidence: chore, probabilities: { chore, 'ui-small': ui } },
  intent: { type: 'choice', choice: 'request', confidence: 0.97, probabilities: { request: 0.97, question: 0.02, chatter: 0.01 } },
  needs_decision: { type: 'noul', noul: 0.02 }, production: { type: 'noul', noul: 0.01 },
}, usage: { input_tokens: 40, output_tokens: 0 } });
const unsure = (t: Host) => { t.http.control.respond = call => (call.path === '/v1/systemone' ? jev(0.52, 0.46) : undefined); };
const stateOf = (t: Host, id: string) => t.rows<{ state: string; detail: string }>('SELECT state, detail FROM bot_messages WHERE id=?', id)[0];
const settled = (t: Host, id: string) => until(() => !['queued', 'handling', undefined].includes(stateOf(t, id)?.state), 8000);
const ticks = (ms = 150) => new Promise(resolve => setTimeout(resolve, ms));
const starts = (t: Host) => t.rows<{ request_id: string; state: string; work: string }>('SELECT request_id, state, work FROM bot_starts');
interface Btn { type: number; style: number; label: string; custom_id: string }
/** The question the bot posted under request `q`: its Discord message and its buttons. */
function question(t: Host, q: string) {
  const posted = t.http.replies().find(r => r.thread === q && Array.isArray(r.body.components))!;
  assert.ok(posted, 'the question carries buttons');
  const buttons = (posted.body.components as { components: Btn[] }[]).flatMap(row => row.components);
  return { message: posted.message, buttons };
}
async function ask(t: Host, content = 'Tidy the login page spacing') {
  unsure(t);
  const q = t.send({ content });
  await settled(t, q);
  await until(() => t.repliesIn(q).length === 1);
  return q;
}
/** A press, with an id Discord would give it now. */
const press = (t: Host, q: string, button: Btn, user?: string) =>
  t.gw.interaction({ id: t.idSentAt(0), channel: q, message: question(t, q).message, custom: button.custom_id, ...(user ? { user } : {}) });
const callback = (t: Host, interaction: string) => t.http.callbacks().find(c => c.interaction === interaction);

test('the question has one button per option, and the sender\'s press starts the picked work once and takes the buttons off', async () => {
  const t = await live();
  try {
    const q = await ask(t);
    const { buttons } = question(t, q);
    assert.deepEqual(buttons.map(b => [b.type, b.style, b.label]), [[2, 1, '1. chore'], [2, 1, '2. ui-small']]);
    const set = optionsKey(['chore', 'ui-small']);
    assert.deepEqual(buttons.map(b => b.custom_id), [`bbsteer:work:${q}:1:${set}`, `bbsteer:work:${q}:2:${set}`]);
    assert.equal(t.world.spawns.length, 0);

    const p = press(t, q, buttons[1]!);
    await until(() => !!callback(t, p));
    // The press is answered by taking the buttons off the question, in the same request.
    assert.deepEqual(callback(t, p)!.body, { type: 7, data: { components: [] } });
    await settled(t, p);
    assert.equal(stateOf(t, p)!.state, 'started', stateOf(t, p)!.detail);
    assert.equal(t.world.spawns.length, 1);
    assert.deepEqual(starts(t).map(s => [s.request_id, s.state, s.work]), [[q, 'confirmed', 'ui-small']]);
    await until(() => t.repliesIn(q).length === 2);
    assert.match(t.repliesIn(q)[1]!, /^\*\*Started\.\*\* ui-small → ui-author/);
    // A press is no Discord message: the bot puts no reaction on one.
    await ticks();
    assert.deepEqual(t.http.reactions(p), []);

    // The same button pressed again, from a client that still shows it: nothing more starts, and it comes off there too.
    const again = press(t, q, buttons[0]!);
    await until(() => !!callback(t, again));
    assert.deepEqual(callback(t, again)!.body, { type: 7, data: { components: [] } });
    await ticks();
    assert.equal(t.world.spawns.length, 1);
    assert.equal(stateOf(t, again), undefined, 'a press on an answered question is not admitted');
  } finally { await t.stop(); }
});

test('only the sender\'s press counts: anyone else starts nothing, gets a private note, and the buttons stay', async () => {
  const t = await live();
  try {
    const q = await ask(t);
    const { buttons } = question(t, q);
    const p = press(t, q, buttons[0]!, AK);
    await until(() => !!callback(t, p));
    const body = callback(t, p)!.body as { type: number; data: { content: string; flags: number } };
    assert.deepEqual([body.type, body.data.flags], [4, 64]);
    assert.equal(body.data.content, 'Only the person who asked can answer this.');
    await ticks();
    assert.equal(t.world.spawns.length, 0);
    assert.equal(stateOf(t, p), undefined);
    // The sender's press still works.
    const mine = press(t, q, buttons[0]!);
    await settled(t, mine);
    assert.equal(stateOf(t, mine)!.state, 'started', stateOf(t, mine)!.detail);
    assert.equal(t.world.spawns.length, 1);
  } finally { await t.stop(); }
});

test('two presses at once start one run, and the second reaches nothing: not a second start, not the run', async () => {
  // Steering on: a stray second answer must not be sent to the new run as a message.
  const t = await live({ discordSteering: true }, {}, { steer: true, repliesMs: 15, cardsMs: 25, cardDebounceMs: 20 });
  try {
    const q = await ask(t);
    const { buttons } = question(t, q);
    let release!: () => void;
    t.world.bb.hold = new Promise<void>(resolve => { release = resolve; });
    const a = press(t, q, buttons[0]!);
    const b = press(t, q, buttons[1]!);
    await until(() => t.world.spawns.length >= 1);
    await ticks(200);
    release();
    await settled(t, a);
    await settled(t, b);
    await ticks(300);
    assert.equal(t.world.spawns.length, 1);
    assert.deepEqual(starts(t).map(s => [s.request_id, s.state]), [[q, 'confirmed']]);
    assert.deepEqual(t.world.sends, [], 'nothing was sent into the run');
    assert.deepEqual([stateOf(t, a)!.state, stateOf(t, b)!.state].sort(), ['ignored', 'started']);
  } finally { await t.stop(); }
});

test('the typed number keeps working, and a press after it does nothing', async () => {
  const t = await live();
  try {
    const q = await ask(t);
    const { buttons } = question(t, q);
    const n = t.send({ content: '1', channel_id: q });
    await settled(t, n);
    assert.equal(stateOf(t, n)!.state, 'started', stateOf(t, n)!.detail);
    const p = press(t, q, buttons[1]!);
    await until(() => !!callback(t, p));
    assert.deepEqual(callback(t, p)!.body, { type: 7, data: { components: [] } });
    await ticks();
    assert.equal(t.world.spawns.length, 1);
    assert.deepEqual(starts(t).map(s => s.work), ['chore']);
  } finally { await t.stop(); }
});

test('a button of another question, a button that names no option, and a press while intake is paused do nothing', async () => {
  const t = await live();
  try {
    const q = await ask(t);
    const { buttons, message } = question(t, q);
    const set = optionsKey(['chore', 'ui-small']);
    for (const custom of [`bbsteer:work:${q}:3:${set}`, `bbsteer:work:${q}:0:${set}`, `bbsteer:work:123456789012345678:1:${set}`, `bbsteer:work:${q}:1:2`, `bbsteer:work:${q}:1`, `bbsteer:work:${q}:1:${optionsKey(['chore'])}`, `bbsteer:work:${q}`]) {
      t.gw.interaction({ id: t.idSentAt(0), channel: q, message, custom });
    }
    await ticks(300);
    assert.equal(t.world.spawns.length, 0);
    assert.deepEqual(starts(t), []);

    await t.harness.behavior.setSettings({ intakePaused: true });
    const before = t.http.callbacks().length;
    const p = press(t, q, buttons[0]!);
    await ticks(300);
    assert.equal(t.http.callbacks().length, before, 'a paused bot answers nothing, not even a press');
    assert.equal(stateOf(t, p), undefined);
    assert.equal(t.world.spawns.length, 0);
  } finally { await t.stop(); }
});

test('a crash after the spawn call a press made starts nothing again', async () => {
  const t = await live();
  let dead: (() => Promise<void>) | undefined;
  try {
    const q = await ask(t);
    const { buttons } = question(t, q);
    t.world.bb.spawn = 'hang';
    const p = press(t, q, buttons[0]!);
    await until(() => t.world.spawns.length === 1);
    t.world.bb.spawn = 'ok';
    dead = await t.crash();
    await settled(t, p);
    assert.equal(stateOf(t, p)!.state, 'started', stateOf(t, p)!.detail);
    assert.equal(t.world.spawns.length, 1, 'no second spawn call');
    assert.deepEqual(starts(t).map(s => [s.request_id, s.state]), [[q, 'confirmed']]);
  } finally { await dead?.(); await t.stop(); }
});

test('with starting off, and in a channel that shows summaries, the buttons are there and a press answers as the number does', async () => {
  const t = await setup({ discordStarts: false, typesafeApiKey: JEV_KEY }, { level: 'summary' });
  try {
    const q = await ask(t);
    const { buttons } = question(t, q);
    // A label is the option's number and its work type's registry name: nothing anyone wrote.
    assert.deepEqual(buttons.map(b => b.label), ['1. chore', '2. ui-small']);
    const p = press(t, q, buttons[0]!);
    await settled(t, p);
    await until(() => t.repliesIn(q).length === 2);
    assert.match(t.repliesIn(q)[1]!, /^\*\*Dry run\.\*\* This bot starts nothing\./);
  } finally { await t.stop(); }
});

test('a button of an earlier question about the same request never starts other work than its label', async () => {
  const t = await live();
  try {
    const q = await ask(t);
    const { buttons } = question(t, q);
    // The same request is asked about again with other options: the question the old buttons were made for is gone.
    t.rows('UPDATE bot_threads SET choice=json_set(choice, \'$.options\', json(?)) WHERE discord_thread_id=? RETURNING discord_thread_id', JSON.stringify(['ui-small', 'chore']), q);
    const p = press(t, q, buttons[1]!);
    await until(() => !!callback(t, p));
    assert.deepEqual(callback(t, p)!.body, { type: 7, data: { components: [] } });
    await ticks(300);
    assert.equal(stateOf(t, p), undefined, 'the stale press is not admitted');
    assert.equal(t.world.spawns.length, 0);
    assert.deepEqual(starts(t), []);
    // The number still answers the question that is open.
    const n = t.send({ content: '1', channel_id: q });
    await settled(t, n);
    assert.deepEqual(starts(t).map(s => s.work), ['ui-small']);
  } finally { await t.stop(); }
});
