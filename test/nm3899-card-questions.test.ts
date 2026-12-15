/**
 * NM-3899: every question a run asks is clickable on its Discord card. A run that asks several
 * questions at once shows them one at a time, and one that lets several options be picked shows them
 * as toggles with Send. Nothing reaches BB until the last question is answered, and then all of it
 * goes in one answer, once. Questions about merging, deploying or production still stay in BB.
 * Driven through the fake BB, the fake gateway and the fake Discord HTTP side.
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createFakePluginHost } from '@get-bb/plugin-sdk/testing';
import { AK, PETER, hostSetup, until, type Host } from './fakes/host.ts';

const setup = hostSetup(createFakePluginHost as never);
const live = () => setup({ discordStarts: true, discordSteering: true, appUrl: 'https://peter.getbb.app' }, {},
  { live: true, steer: true, repliesMs: 15, cardsMs: 25, cardDebounceMs: 20 });
const ticks = (ms = 150) => new Promise(resolve => setTimeout(resolve, ms));

interface Button { type: number; style: number; label: string; custom_id?: string; disabled?: boolean }
interface CardBody { embeds: unknown[]; components?: { type: number; components: Button[] }[] }
interface Q { id: string; prompt: string; options: string[]; multi?: boolean }

async function start(t: Host) {
  const id = t.send({ content: 'Fix the marketing test #chore' });
  await until(() => t.repliesIn(id).length > 0);
  await until(() => t.rows('SELECT 1 FROM bot_run_archives WHERE discord_id=? AND run_id IS NOT NULL', id).length === 1);
  return { id, run: t.world.bb.threads.at(-1)! };
}
const cardPosts = (t: Host, id: string) => t.http.replies().filter(r => r.thread === id && Array.isArray(r.body.embeds));
const card = (t: Host, id: string) => (t.http.edits().filter(e => e.thread === id).at(-1)?.body ?? cardPosts(t, id).at(-1)?.body) as unknown as CardBody;
const text = (t: Host, id: string) => JSON.stringify(card(t, id)?.embeds ?? []);
const buttons = (t: Host, id: string) => (card(t, id)?.components ?? []).flatMap(row => row.components).filter(b => b.custom_id !== undefined);
const labels = (t: Host, id: string) => buttons(t, id).filter(b => !b.disabled).map(b => b.label);
async function press(t: Host, id: string, label: string, user = PETER) {
  await until(() => cardPosts(t, id).length === 1);
  const button = buttons(t, id).find(b => b.label === label);
  assert.ok(button, `the card has a ${label} button`);
  return t.gw.interaction({ channel: id, message: cardPosts(t, id)[0]!.message, custom: button.custom_id!, user });
}
const callbackOf = (t: Host, interaction: string) => t.http.callbacks().find(c => c.interaction === interaction);

async function ask(t: Host, threadId: string, id: string, questions: Q[]) {
  const interaction = {
    id, status: 'pending', threadId, createdAt: Date.now(), turnId: 'turn_1', providerId: 'claude-code', providerRequestId: `req_${id}`, providerThreadId: 'pt_1',
    resolution: null, resolvedAt: null, statusReason: null,
    payload: { kind: 'user_question', questions: questions.map(q => ({ id: q.id, prompt: q.prompt, multiSelect: q.multi === true, allowFreeText: false, options: q.options.map((label, i) => ({ label, value: `${q.id}_v${i}` })) })) },
  };
  (t.world.bb.interactions[threadId] ??= []).push(interaction);
  await t.emit('interaction.pending', threadId, { interaction });
}
const answers = (t: Host) => t.world.bb.resolves.map(r => (r.resolution as { answers: Record<string, { selected: string[] }> }).answers);

test('several questions are asked one at a time on the card, and one answer with all of them reaches BB once', async () => {
  const t = await live();
  try {
    const { id, run } = await start(t);
    await ask(t, run.id, 'int_two', [
      { id: 'qa', prompt: 'Which fixture?', options: ['Alpha', 'Beta'] },
      { id: 'qb', prompt: 'Which browser?', options: ['Chrome', 'Safari', 'Firefox'] },
    ]);
    await until(() => labels(t, id).includes('Alpha'));
    assert.match(text(t, id), /Question 1 of 2/);
    assert.match(text(t, id), /Which fixture\?/);
    assert.ok(!labels(t, id).includes('Chrome'), 'the second question is not shown yet');

    await press(t, id, 'Beta');
    await until(() => labels(t, id).includes('Safari'));
    assert.match(text(t, id), /Question 2 of 2/);
    assert.deepEqual(t.world.bb.resolves, [], 'nothing reaches BB before the last answer');

    // A button of the first question, pressed from a client that still shows it: it answers nothing.
    t.gw.interaction({ channel: id, message: cardPosts(t, id)[0]!.message, custom: 'bbsteer:pick:int_two:0' });
    await ticks(200);
    assert.deepEqual(t.world.bb.resolves, []);
    assert.match(text(t, id), /Question 2 of 2/);

    await press(t, id, 'Safari');
    await until(() => t.world.bb.resolves.length === 1);
    assert.deepEqual(answers(t), [{ qa: { selected: ['qa_v1'] }, qb: { selected: ['qb_v1'] } }]);
    await until(() => /Answered by Peter/.test(text(t, id)));
    assert.match(text(t, id), /Beta/);
    assert.match(text(t, id), /Safari/);

    // Pressed again: a private line, and nothing more reaches BB.
    const again = t.gw.interaction({ channel: id, message: cardPosts(t, id)[0]!.message, custom: 'bbsteer:pick:int_two:1:1' });
    await until(() => !!callbackOf(t, again));
    assert.match((callbackOf(t, again)!.body as { data: { content: string } }).data.content, /already answered/);
    await ticks();
    assert.equal(t.world.bb.resolveCalls, 1);
  } finally { await t.stop(); }
});

test('a question that takes several options shows toggles and Send, and sends what is selected once', async () => {
  const t = await live();
  try {
    const { id, run } = await start(t);
    await ask(t, run.id, 'int_multi', [{ id: 'qm', prompt: 'Which checks?', options: ['Lint', 'Types', 'Tests'], multi: true }]);
    await until(() => labels(t, id).includes('Send'));
    assert.match(text(t, id), /press Send/);

    // Send with nothing selected sends nothing.
    await press(t, id, 'Send');
    await ticks(200);
    assert.deepEqual(t.world.bb.resolves, []);

    await press(t, id, 'Lint');
    await until(() => buttons(t, id).find(b => b.label === 'Lint')?.style === 3);
    await press(t, id, 'Tests');
    await until(() => buttons(t, id).find(b => b.label === 'Tests')?.style === 3);
    // A second press takes an option back.
    await press(t, id, 'Lint');
    await until(() => buttons(t, id).find(b => b.label === 'Lint')?.style === 1);
    await press(t, id, 'Types');
    await until(() => buttons(t, id).find(b => b.label === 'Types')?.style === 3);
    assert.deepEqual(t.world.bb.resolves, [], 'a toggle reaches BB with nothing');

    await press(t, id, 'Send');
    await until(() => t.world.bb.resolves.length === 1);
    assert.deepEqual(answers(t), [{ qm: { selected: ['qm_v1', 'qm_v2'] } }]);
    await until(() => /Answered by Peter/.test(text(t, id)));
    await ticks();
    assert.equal(t.world.bb.resolveCalls, 1);
  } finally { await t.stop(); }
});

test('only the starter and the owner answer: anyone else changes nothing', async () => {
  const t = await live();
  try {
    const { id, run } = await start(t);
    await ask(t, run.id, 'int_two', [
      { id: 'qa', prompt: 'Which fixture?', options: ['Alpha', 'Beta'] },
      { id: 'qb', prompt: 'Which browser?', options: ['Chrome', 'Safari'] },
    ]);
    await until(() => labels(t, id).includes('Alpha'));
    const p = await press(t, id, 'Alpha', AK);
    await until(() => !!callbackOf(t, p));
    const body = callbackOf(t, p)!.body as { type: number; data: { content: string; flags: number } };
    assert.deepEqual([body.type, body.data.flags], [4, 64]);
    await ticks(200);
    assert.match(text(t, id), /Question 1 of 2/, 'the card did not move on');
    assert.deepEqual(t.world.bb.resolves, []);
  } finally { await t.stop(); }
});

test('questions about merging or deploying stay in BB, whether one or several', async () => {
  const t = await live();
  try {
    const { id, run } = await start(t);
    await ask(t, run.id, 'int_appr', [
      { id: 'qa', prompt: 'Which fixture?', options: ['Alpha', 'Beta'] },
      { id: 'qb', prompt: 'Deploy it after?', options: ['Yes', 'No'] },
    ]);
    await until(() => /Answer (it|them) in BB/.test(text(t, id)));
    await ticks();
    assert.deepEqual(labels(t, id), ['Stop']);
    t.gw.interaction({ channel: id, message: cardPosts(t, id)[0]!.message, custom: 'bbsteer:pick:int_appr:0' });
    await ticks(250);
    assert.deepEqual(t.world.bb.resolves, []);
  } finally { await t.stop(); }
});
