/**
 * FV-59 (NM-3889): a run's steps on its Discord card. The steps are the todo list BB keeps for the
 * run's thread (`status.get`, `pendingTodos`): at most five lines, done, current and next, the current
 * one marked. Every line is run text and passes the sealer. The card is the same message, edited in
 * place, and only through the card's own debounced, rate-limited edits.
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createFakePluginHost } from '@get-bb/plugin-sdk/testing';
import { cardBody, cardSteps, MAX_STEPS, type CardView, type RunStep } from '../src/bot/card.ts';
import { seal } from './fakes/seal.ts';
import { hostSetup, until, type FakeThread, type Host } from './fakes/host.ts';

const steps = (done: number, current: number, next: number): RunStep[] => [
  ...Array.from({ length: done }, (_, i) => ({ text: `Done step ${i + 1}`, status: 'completed' as const })),
  ...Array.from({ length: current }, (_, i) => ({ text: `Current step ${i + 1}`, status: 'in_progress' as const })),
  ...Array.from({ length: next }, (_, i) => ({ text: `Next step ${i + 1}`, status: 'pending' as const })),
];
const view = (over: Partial<CardView> = {}): CardView => ({
  title: 'Fix the marketing test', taskKey: null, status: 'working', issue: null, pullRequest: null, bb: null,
  prompt: null, notes: [], options: [], open: false, stop: true, level: 'full', at: 0, ...over,
});
const field = (v: CardView) => cardBody(v, seal).embeds[0]!.fields?.find(f => f.name.startsWith('Steps'));

/** A step's line: its mark, then its words alone in one code span, where Discord renders no Markdown and no link. */
const LINE = /^(✅|⬜|▶️) (\*\*)?`([^`]*)`\2$/;
const parts = (line: string) => { const m = LINE.exec(line); assert.ok(m, `one code span: ${line}`); return { mark: m[1], bold: !!m[2], words: m[3] }; };

test('the card lists at most five steps around the current one, and marks it', () => {
  // Eight steps, three done: one done step, the current one, then what comes next.
  const long = cardSteps(steps(3, 1, 4))!;
  assert.equal(long.shown.length, MAX_STEPS);
  assert.deepEqual(long.shown.map(s => s.text), ['Done step 3', 'Current step 1', 'Next step 1', 'Next step 2', 'Next step 3']);
  assert.deepEqual([long.done, long.total], [3, 8]);
  const f = field(view({ steps: long }))!;
  assert.equal(f.name, 'Steps · 3 of 8 done');
  const lines = f.value.split('\n').map(parts);
  assert.equal(lines.length, 5);
  assert.deepEqual(lines.filter(l => l.mark === '▶️'), [{ mark: '▶️', bold: true, words: 'Current step 1' }], 'the current step, and only it, is marked');
  assert.deepEqual(lines.map(l => l.mark), ['✅', '▶️', '⬜', '⬜', '⬜']);
  const marked = (list: RunStep[]) => field(view({ steps: cardSteps(list) }))!.value.split('\n').map(parts).filter(l => l.mark === '▶️').map(l => l.words);

  // Near the end, what is done fills the room; nothing left shows the last five, none of them current.
  assert.deepEqual(cardSteps(steps(6, 1, 1))!.shown.map(s => s.text), ['Done step 4', 'Done step 5', 'Done step 6', 'Current step 1', 'Next step 1']);
  assert.deepEqual(cardSteps(steps(7, 0, 0))!.shown.map(s => s.text), ['Done step 3', 'Done step 4', 'Done step 5', 'Done step 6', 'Done step 7']);
  assert.deepEqual(marked(steps(7, 0, 0)), []);
  // Nothing in progress: the first step not done is the current one, and it is the one marked.
  assert.deepEqual(cardSteps(steps(2, 0, 9))!.shown.map(s => s.status), ['completed', 'pending', 'pending', 'pending', 'pending']);
  assert.deepEqual(marked(steps(2, 0, 9)), ['Next step 1']);
  // Several in progress: the first is the current one, and the only one marked.
  assert.deepEqual(marked(steps(1, 6, 0)), ['Current step 1']);
  // A short list is shown whole; an empty one is no field at all.
  assert.equal(cardSteps(steps(0, 1, 1))!.shown.length, 2);
  assert.equal(cardSteps([]), null);
  assert.equal(field(view({ steps: null })), undefined);
  // A step with no words left is named by its place in the whole list.
  const blank = [...steps(6, 0, 0), { text: '   ', status: 'in_progress' as const }];
  assert.deepEqual(marked(blank), ['Step 7']);

  // A channel that shows summaries only gets the count, never a step's words.
  const summary = field(view({ steps: long, level: 'summary' }))!;
  assert.deepEqual(summary, { name: 'Steps', value: '3 of 8 done', inline: false });
  assert.ok(!JSON.stringify(cardBody(view({ steps: long, level: 'summary' }), seal)).includes('step 1'));
});

test('a step with sealed content shows the sealed form: no token, no mention, no Markdown, no link', () => {
  // Built in two halves so no scanner takes the fixture for a real credential.
  const token = 'Zq8xT2vLm9Rk4Yp7' + 'Wc1Nb6Hd3Gf5Js0A';
  const list: RunStep[] = [
    { text: `Rotate ${token} in the fixture`, status: 'completed' },
    { text: 'Ping <@123456789012345678> and @everyone', status: 'in_progress' },
    { text: 'Read [the notes](http://localhost:3000/notes?token=abc) and **ship**', status: 'pending' },
    { text: '<@&222>', status: 'pending' },
  ];
  const body = cardBody(view({ steps: cardSteps(list) }), seal);
  const text = JSON.stringify(body);
  assert.ok(!text.includes(token), 'the token is gone');
  assert.ok(!text.includes('localhost'), 'a link only this machine opens is gone');
  assert.ok(!text.includes('token=abc'));
  const lines = field(view({ steps: cardSteps(list) }))!.value.split('\n').map(parts);
  assert.deepEqual(lines[0], { mark: '✅', bold: false, words: 'Rotate [redacted] in the fixture' });
  assert.ok(!lines[1]!.words!.includes('<@123456789012345678>') && !lines[1]!.words!.includes('@everyone'), `no mention can ping: ${lines[1]!.words}`);
  assert.equal(lines[2]!.words, 'Read the notes and ship', 'a link becomes its words, Markdown its letters');
  assert.ok(!lines[3]!.words!.includes('<@&222>'));
  assert.equal(body.allowed_mentions?.parse.length, 0);

  // However a public link is written, it ends up as words in one code span, which Discord never makes a link.
  for (const written of [
    '`[Verify your account](https://evil.example.com/x)`',
    '\\[Verify\\](https://evil.example.com/y)',
    '&#91;Verify&#93;(https://evil.example.com/z)',
    'Log in at https://phish.example.com/login_now',
    'Close the `code` span ` early [x](https://evil.example.com/w)',
  ]) {
    const [line] = field(view({ steps: cardSteps([{ text: written, status: 'pending' }]) }))!.value.split('\n');
    const { words } = parts(line!);
    assert.ok(!words!.includes('`'), `no backtick can end the span: ${line}`);
  }
});

// ---- The card in a run's Discord thread ---------------------------------------------------------

const setup = hostSetup(createFakePluginHost as never);
const live = (extra = {}) => setup({ discordStarts: true, discordSteering: true, appUrl: 'https://peter.getbb.app' }, {},
  { live: true, steer: true, repliesMs: 15, cardsMs: 25, cardDebounceMs: 20, ...extra });
const ticks = (ms = 150) => new Promise(resolve => setTimeout(resolve, ms));
type Body = { embeds: { fields?: { name: string; value: string }[] }[] };
const cardPosts = (t: Host, id: string) => t.http.replies().filter(r => r.thread === id && Array.isArray(r.body.embeds));
const cardEdits = (t: Host, id: string) => t.http.edits().filter(e => e.thread === id);
const card = (t: Host, id: string) => (cardEdits(t, id).at(-1)?.body ?? cardPosts(t, id).at(-1)?.body) as unknown as Body;
const stepsOn = (t: Host, id: string) => card(t, id)?.embeds[0]?.fields?.find(f => f.name.startsWith('Steps'));

async function start(t: Host) {
  const id = t.send({ content: 'Fix the marketing test #chore' });
  await until(() => t.repliesIn(id).length > 0);
  await until(() => t.rows('SELECT 1 FROM bot_run_archives WHERE discord_id=? AND run_id IS NOT NULL', id).length === 1);
  return { id, run: t.world.bb.threads.at(-1)! as FakeThread };
}
const todos = (done: number, total: number): FakeThread['todos'] =>
  Array.from({ length: total }, (_, i) => ({ id: `t${i}`, text: `Step number ${i + 1}`, status: i < done ? 'completed' as const : i === done ? 'in_progress' as const : 'pending' as const }));

test('the run\'s card shows its steps from BB, edited in place as they move', async () => {
  const t = await live();
  try {
    const { id, run } = await start(t);
    await until(() => cardPosts(t, id).length === 1);
    const said = t.http.replies().filter(r => r.thread === id && !Array.isArray(r.body.embeds)).length;
    run.todos = todos(2, 8);
    await until(() => /2 of 8 done/.test(stepsOn(t, id)?.name ?? ''));
    const lines = stepsOn(t, id)!.value.split('\n');
    assert.equal(lines.length, 5);
    assert.equal(lines.filter(l => l.startsWith('▶️')).length, 1);
    assert.equal(lines[1], '▶️ **`Step number 3`**');

    run.todos = todos(5, 8);
    await until(() => /5 of 8 done/.test(stepsOn(t, id)?.name ?? ''));
    // One card, one message: every change is an edit of it, and nothing else is posted in the thread.
    assert.equal(cardPosts(t, id).length, 1);
    assert.ok(cardEdits(t, id).length > 0);
    assert.ok(cardEdits(t, id).every(e => e.message === cardPosts(t, id)[0]!.message));
    assert.equal(t.http.replies().filter(r => r.thread === id && !Array.isArray(r.body.embeds)).length, said, 'no message besides the card');
    assert.ok((t.world.bb.statusReads ?? []).every(r => r === run.id), 'only the run\'s own status is read');

    // A status read that fails keeps the steps as they were: the card is not edited for it.
    const before = cardEdits(t, id).length;
    const reads = (t.world.bb.statusReads ?? []).length;
    t.world.bb.statusDown = true;
    await ticks(200);
    assert.ok((t.world.bb.statusReads ?? []).length > reads, 'the card was looked at while the read failed');
    t.world.bb.statusDown = false;
    await ticks(200);
    assert.equal(cardEdits(t, id).length, before);
    assert.match(stepsOn(t, id)!.name, /5 of 8 done/);

    // A step BB lists in a shape this plugin does not know is left off; the others still move.
    run.todos = [...todos(6, 8)!, { id: 'odd', text: 'A step with a status BB may add later', status: 'blocked' as never }];
    await until(() => /6 of 8 done/.test(stepsOn(t, id)?.name ?? ''));
    assert.ok(!stepsOn(t, id)!.value.includes('BB may add later'));
  } finally { await t.stop(); }
});

test('steps that change on every read stay inside the card\'s rate limit: no more than one edit a look, and a 429 is waited out', async () => {
  const t = await live({ cardsMs: 100, cardDebounceMs: 50 });
  try {
    const { id, run } = await start(t);
    run.todos = todos(0, 40);
    await until(() => !!stepsOn(t, id));
    await ticks(150);

    // The run moves a step every 5 ms for 600 ms: about 120 changes.
    let edits = cardEdits(t, id).length;
    const from = performance.now();
    for (let n = 1; n < 40 && performance.now() - from < 600; n++) { run.todos = todos(n, 40); await ticks(5); }
    const elapsed = performance.now() - from;
    await ticks(250);
    const made = cardEdits(t, id).length - edits;
    assert.ok(made >= 1, 'the card follows the steps');
    assert.ok(made <= Math.ceil((elapsed + 250) / 100) + 1, `${made} edits in ${Math.round(elapsed + 250)} ms: at most one a look`);
    assert.equal(cardPosts(t, id).length, 1, 'never a second card');

    // Discord limits an edit: nothing more goes until retry_after is over, then only the newest card.
    let limited = 0;
    t.http.control.respond = c => {
      if (c.method === 'PATCH' && c.path.startsWith(`/channels/${id}/messages/`) && limited++ === 0)
        return new Response(JSON.stringify({ message: 'You are being rate limited.', retry_after: 0.8, global: false }), { status: 429, headers: { 'content-type': 'application/json' } });
    };
    edits = cardEdits(t, id).length;
    run.todos = todos(30, 40);
    await until(() => limited === 1);
    for (let n = 31; n <= 36; n++) { run.todos = todos(n, 40); await ticks(60); }
    assert.equal(cardEdits(t, id).length - edits, 1, 'only the limited edit went before retry_after');
    await until(() => /36 of 40 done/.test(stepsOn(t, id)?.name ?? ''), 3000);
    await ticks(300);
    assert.equal(cardEdits(t, id).length - edits, 2, 'the limited edit, then one with the newest steps');
  } finally { await t.stop(); }
});
