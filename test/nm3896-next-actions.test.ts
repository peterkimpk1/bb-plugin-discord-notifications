/**
 * FV-63 (NM-3896): suggested next actions on a run's card, as buttons. A run that finished well
 * suggests what to do next: Address review comments while its pull request is open, and up to three
 * `Next:` lines of its own final message, sealed, with any that reads like a merge, a deploy or an
 * approval dropped. Only the run's starter and the owner can press one, once per run. A press on a
 * finished run starts a follow-up run through the start gate, refused exactly as a typed request
 * would be; on a run that is going again it is sent to the run as a steer. Driven through the fake
 * gateway, the fake Discord HTTP side and the fake BB.
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createFakePluginHost } from '@get-bb/plugin-sdk/testing';
import { cardBody, decodeButton, encodeButton, nextDigest, proposedNext, type CardView } from '../src/bot/card.ts';
import { buildBrief, NEXT_LINES } from '../src/intake/brief.ts';
import { seal } from './fakes/seal.ts';
import { AK, JEV_KEY, PETER, hostSetup, until, type FakeThread, type Host } from './fakes/host.ts';

// ---- The pure parts ---------------------------------------------------------------------------

test('a suggestion that reads like an approval gets no button; the rest are sealed run text', () => {
  // Built in two halves so no scanner takes the fixture for a real credential.
  const token = 'Zq8xT2vLm9Rk4Yp7' + 'Wc1Nb6Hd3Gf5Js0A';
  const output = [
    'Fixed the dated marketing test and opened the pull request.',
    '',
    'Next: Merge the pull request',
    'Next: Deploy it to production',
    'Next: Approve the migration',
    `Next: Rotate ${token} in the fixture`,
    'Next: Add a test for the leap day',
    '- **Next:** Cover the time zone edge',
    'Next: Add a test for the leap day',
    'Next:   ',
    `Next: ${'x'.repeat(240)}`,
    'Not next: this is prose',
  ].join('\n');
  assert.deepEqual(proposedNext(output, seal), ['Add a test for the leap day', 'Cover the time zone edge']);
  for (const approval of ['Merge the pull request', 'Deploy it to production', 'Approve the migration', 'Run it on prod'])
    assert.deepEqual(proposedNext(`Next: ${approval}`, seal), [], approval);
  // What the button shows is all it sends: a line the label would cut, or show other than written, is no button.
  assert.deepEqual(proposedNext(`Next: ${'Add a leap day test to the date helpers and '.repeat(2)}also delete the retention check`, seal), []);
  assert.deepEqual(proposedNext('Next: Read [the guide](https://example.com/x) first', seal), []);
  assert.deepEqual(proposedNext('Next: Read **the guide** first', seal), []);
  // Only the last three a run proposed are kept.
  assert.deepEqual(proposedNext(['Next: One', 'Next: Two', 'Next: Three', 'Next: Four'].join('\n'), seal), ['Two', 'Three', 'Four']);

  // A button names its text by digest, and nothing else decodes as one.
  const id = encodeButton({ kind: 'next', index: 1, digest: nextDigest('Cover the time zone edge') })!;
  assert.deepEqual(decodeButton(id), { kind: 'next', index: 1, digest: nextDigest('Cover the time zone edge') });
  for (const bad of ['bbsteer:next:4:0123456789ab', 'bbsteer:next:1:XYZ', 'bbsteer:next:1', 'bbsteer:next:-1:0123456789ab']) assert.equal(decodeButton(bad), null, bad);

  // On the card: a row of the suggestions; a summary channel shows only the fixed one, never run text.
  const view = (level: 'full' | 'summary'): CardView => ({
    title: 'Fix the dated test', taskKey: null, status: 'pr_ready', issue: null, pullRequest: null, bb: null, prompt: null, notes: [], options: [],
    open: false, stop: false, level, at: 0,
    next: [
      { text: 'Address the review comments on https://github.com/o/r/pull/7', customId: encodeButton({ kind: 'next', index: 0, digest: 'aaaaaaaaaaaa' })!, fixed: 'Address review comments' },
      { text: 'Cover the time zone edge', customId: encodeButton({ kind: 'next', index: 1, digest: 'bbbbbbbbbbbb' })! },
    ],
  });
  const labels = (level: 'full' | 'summary') => cardBody(view(level), seal).components.flatMap(r => r.components).map(b => b.label);
  assert.deepEqual(labels('full'), ['Address review comments', 'Cover the time zone edge']);
  assert.deepEqual(labels('summary'), ['Address review comments']);
});

test('the brief of a run started from Discord asks for up to three Next: lines, and no merge, deploy or approval', () => {
  const brief = buildBrief({
    channel: { name: 'factory', area: null } as never, seat: { seat: 'chores-reviews', provider: 'codex', model: 'gpt-6.2-sol', effort: 'high', serviceTier: 'default', shape: 'one-thread' } as never,
    work: 'chore', why: ['#chore was given'], task: null, needsDecision: false, author: PETER, collaborator: false, request: 'Fix it', startedFromDiscord: true, whole: true,
  });
  assert.ok(brief.includes(NEXT_LINES));
  assert.match(NEXT_LINES, /up to three lines that each start with "Next:"/);
  assert.match(NEXT_LINES, /never propose merging, deploying, approving or touching production/);
  // Before the quoted request: nothing the requester typed can come between the rule and the run.
  assert.ok(brief.indexOf(NEXT_LINES) < brief.indexOf('Request from Discord'));
});

// ---- On a run's card -----------------------------------------------------------------------------

const setup = hostSetup(createFakePluginHost as never);
const live = (settings: Record<string, string | number | boolean> = {}, channel = {}) =>
  setup({ discordStarts: true, discordSteering: true, appUrl: 'https://peter.getbb.app', ...settings }, channel,
    { live: true, steer: true, repliesMs: 15, cardsMs: 25, cardDebounceMs: 20 });
const ticks = (ms = 150) => new Promise(resolve => setTimeout(resolve, ms));

interface Button { type: number; style: number; label: string; custom_id?: string; url?: string; disabled?: boolean }
interface CardBody { embeds: unknown[]; components?: { type: number; components: Button[] }[] }
const cardPosts = (t: Host, id: string) => t.http.replies().filter(r => r.thread === id && Array.isArray(r.body.embeds));
const card = (t: Host, id: string) => (t.http.edits().filter(e => e.thread === id).at(-1)?.body ?? cardPosts(t, id).at(-1)?.body) as unknown as CardBody;
const buttons = (t: Host, id: string) => (card(t, id)?.components ?? []).flatMap(row => row.components);
const nextButtons = (t: Host, id: string) => buttons(t, id).filter(b => b.custom_id?.startsWith('bbsteer:next:'));
async function cardMessage(t: Host, id: string) {
  await until(() => cardPosts(t, id).length === 1);
  return cardPosts(t, id)[0]!.message;
}
const callbackOf = (t: Host, interaction: string) => t.http.callbacks().find(c => c.interaction === interaction);
const note = (t: Host, interaction: string) => (callbackOf(t, interaction)!.body as { type: number; data?: { content: string; flags: number } });
const stateOf = (t: Host, id: string) => t.rows<{ state: string; detail: string }>('SELECT state, detail FROM bot_messages WHERE id=?', id)[0];
const settled = (t: Host, id: string) => until(() => !['queued', 'handling', undefined].includes(stateOf(t, id)?.state), 8000);

async function start(t: Host, content = 'Fix the dated marketing test #chore', author = PETER) {
  const id = t.send({ content, author: { id: author } });
  await until(() => t.repliesIn(id).length > 0);
  assert.match(t.repliesIn(id)[0]!, /Started/);
  await until(() => t.rows('SELECT 1 FROM bot_run_archives WHERE discord_id=? AND run_id IS NOT NULL', id).length === 1);
  return { id, run: t.world.bb.threads.at(-1)! as FakeThread };
}
const OUTPUT = ['Fixed it and opened the pull request.', '', 'Next: Add a test for the leap day', 'Next: Merge the pull request', 'Next: Cover the time zone edge'].join('\n');
/** The run finishes well, with a pull request and the final message above, and its card offers what to do next. */
async function finish(t: Host, id: string, run: FakeThread, pullRequest: string | null = 'https://github.com/peterkimpk1/example/pull/42', output = OUTPUT) {
  await cardMessage(t, id);
  if (pullRequest) run.pullRequest = pullRequest;
  run.output = output;
  run.status = 'idle';
  await t.emit('thread.idle', run.id);
  await until(() => nextButtons(t, id).length > 0);
}
const press = async (t: Host, id: string, label: string, user = PETER) => {
  const button = nextButtons(t, id).find(b => b.label === label);
  assert.ok(button, `the card has ${label}`);
  return t.gw.interaction({ id: t.idSentAt(0), channel: id, message: await cardMessage(t, id), custom: button.custom_id!, user });
};

test('a finished run\'s card suggests addressing review comments and its own Next: lines, never one that reads like an approval', async () => {
  const t = await live();
  try {
    const { id, run } = await start(t);
    await finish(t, id, run);
    assert.deepEqual(nextButtons(t, id).map(b => b.label), ['Address review comments', 'Add a test for the leap day', 'Cover the time zone edge']);
    assert.ok(!JSON.stringify(card(t, id)).includes('Merge the pull request'), 'the merge line has no button');
    // Address review comments starts a follow-up that names the pull request: its link passes the seal unchanged.
    const p = await press(t, id, 'Address review comments');
    await settled(t, p);
    assert.equal(stateOf(t, p)!.state, 'started', stateOf(t, p)!.detail);
    assert.match(JSON.stringify((t.world.spawns[1] as { input: unknown }).input), /Address the review comments on https:\/\/github\.com\/peterkimpk1\/example\/pull\/42/);
    // A run with no pull request has no review comments to address.
    const other = await start(t, 'Tidy the settings copy #chore');
    await finish(t, other.id, other.run, null);
    assert.deepEqual(nextButtons(t, other.id).map(b => b.label), ['Add a test for the leap day', 'Cover the time zone edge']);
  } finally { await t.stop(); }
});

test('only the starter and the owner can press; one press, once: it starts a follow-up run and the buttons come off', async () => {
  const t = await live();
  try {
    const { id, run } = await start(t);
    await finish(t, id, run);
    // Someone else: a private line, and nothing starts.
    const stranger = await press(t, id, 'Add a test for the leap day', AK);
    await until(() => !!callbackOf(t, stranger));
    assert.deepEqual([note(t, stranger).type, note(t, stranger).data!.flags], [4, 64]);
    assert.match(note(t, stranger).data!.content, /Only the person who started this run, or the owner/);
    await ticks();
    assert.equal(t.world.spawns.length, 1);
    assert.equal(stateOf(t, stranger), undefined);

    // The starter: acknowledged at once, and the follow-up starts through the start gate, in its own thread.
    const p = await press(t, id, 'Add a test for the leap day');
    await until(() => !!callbackOf(t, p));
    assert.equal(note(t, p).type, 6);
    await settled(t, p);
    assert.equal(stateOf(t, p)!.state, 'started', stateOf(t, p)!.detail);
    assert.equal(t.world.spawns.length, 2);
    const brief = JSON.stringify((t.world.spawns[1] as { input: unknown }).input);
    assert.match(brief, /Add a test for the leap day/);
    assert.ok(!brief.includes('Fix the dated marketing test'), 'the follow-up is briefed with the action, not the old request');
    // It starts in a new worktree, so it is told which run it follows, to build on that run's work.
    assert.ok(brief.includes(`Follow-up: this request is a next action suggested by the finished BB thread ${run.id}.`));
    assert.match(brief, /build on its branch or pull request/);
    await until(() => t.http.created().length === 1);
    await until(() => t.repliesIn(id).some(r => /^\*\*Follow-up started\.\*\*/.test(r)));
    const child = t.http.created()[0]!.id;
    await until(() => t.repliesIn(child).length > 0);
    assert.match(t.repliesIn(child)[0]!, /^Follow-up of https:\/\/discord\.com\/channels\/\d+\/\d+\n\*\*Started\.\*\*/);
    // The buttons come off, every one of them.
    await until(() => nextButtons(t, id).length === 0);

    // Another press from a client that still shows them: a private line, and nothing more starts.
    const again = t.gw.interaction({ id: t.idSentAt(0), channel: id, message: await cardMessage(t, id), custom: encodeButton({ kind: 'next', index: 2, digest: nextDigest('Cover the time zone edge') })!, user: PETER });
    await until(() => !!callbackOf(t, again));
    assert.deepEqual([note(t, again).type, note(t, again).data!.content], [4, 'A next action was already chosen for this run.']);
    await ticks(300);
    assert.equal(t.world.spawns.length, 2);
  } finally { await t.stop(); }
});

test('a follow-up run is refused by the start gate exactly as a typed request would be', async () => {
  const t = await live();
  try {
    const { id, run } = await start(t);
    await finish(t, id, run);
    t.world.bb.offline.add('host_peter');
    // The same words typed in the channel: refused by the gate.
    const typed = t.send({ content: 'Add a test for the leap day #chore' });
    await settled(t, typed);
    const p = await press(t, id, 'Add a test for the leap day');
    await settled(t, p);
    assert.equal(stateOf(t, typed)!.state, 'refused');
    assert.deepEqual(stateOf(t, p), stateOf(t, typed), 'the same verdict, for the same reason');
    assert.match(stateOf(t, p)!.detail, /your machine `host_peter` is offline/);
    // Said in the same words a typed request gets.
    const first = (r: string) => r.split('\n')[0];
    await until(() => t.repliesIn(id).some(r => /^\*\*Not started\.\*\*/.test(r)));
    assert.equal(first(t.repliesIn(id).find(r => /^\*\*Not started\.\*\*/.test(r))!), first(t.repliesIn(typed)[0]!));
    assert.equal(t.world.spawns.length, 1);
    assert.deepEqual(t.http.created(), []);
    // Nothing started, so the press is not spent: the buttons come back.
    await until(() => nextButtons(t, id).length === 3);
  } finally { await t.stop(); }
});

test('on a run that is going again, a press is sent to the run as a steer, once', async () => {
  const t = await live();
  try {
    const { id, run } = await start(t);
    await finish(t, id, run);
    // The run was continued in BB: it is going again, and its card still shows what was suggested.
    run.status = 'active';
    const p = await press(t, id, 'Cover the time zone edge');
    await until(() => t.world.sends.length === 1);
    assert.deepEqual(t.world.sends[0], { threadId: run.id, input: [{ type: 'text', text: 'Cover the time zone edge', mentions: [] }], mode: 'steer-if-active' });
    assert.equal(note(t, p).type, 6);
    assert.equal(t.world.spawns.length, 1, 'no new run');
    // The card follows the run again, without the buttons.
    await until(() => nextButtons(t, id).length === 0 && buttons(t, id).some(b => b.label === 'Stop'));
    const again = t.gw.interaction({ id: t.idSentAt(0), channel: id, message: await cardMessage(t, id), custom: encodeButton({ kind: 'next', index: 1, digest: nextDigest('Add a test for the leap day') })!, user: PETER });
    await until(() => !!callbackOf(t, again));
    assert.equal(note(t, again).data!.content, 'A next action was already chosen for this run.');
    await ticks(200);
    assert.equal(t.world.sends.length, 1);
  } finally { await t.stop(); }
});

test('a collaborator who started the run can press too; a line equal to the run\'s request is still a follow-up', async () => {
  const t = await live({ discordCollaboratorStarts: true });
  try {
    const { id, run } = await start(t, 'Cover the time zone edge #chore', AK);
    await finish(t, id, run, null, 'Done.\n\nNext: Cover the time zone edge #chore');
    assert.deepEqual(nextButtons(t, id).map(b => b.label), ['Cover the time zone edge #chore']);
    const p = await press(t, id, 'Cover the time zone edge #chore', AK);
    await settled(t, p);
    assert.equal(stateOf(t, p)!.state, 'started', stateOf(t, p)!.detail);
    await until(() => t.repliesIn(id).some(r => /^\*\*Follow-up started\.\*\*/.test(r)));
    assert.ok(!t.repliesIn(id).some(r => /Retried/.test(r)), 'said as a follow-up, never as a retry');
  } finally { await t.stop(); }
});

test('a follow-up is routed as a typed request: its own tag, else the classifier, else the work its run ran as', async () => {
  const t = await live({ typesafeApiKey: JEV_KEY });
  try {
    let jev = 0;
    t.http.control.respond = call => (call.path === '/v1/systemone' && ++jev ? Response.json({ model: 'jev-1.14.0', answers: {
      work: { type: 'choice', choice: 'review', confidence: 0.99, probabilities: { review: 0.99, chore: 0.01 } },
      intent: { type: 'choice', choice: 'request', confidence: 0.97, probabilities: { request: 0.97, question: 0.02, chatter: 0.01 } },
      needs_decision: { type: 'noul', noul: 0.99 }, production: { type: 'noul', noul: 0.01 },
    }, usage: { input_tokens: 40, output_tokens: 0 } }) : undefined);
    const work = (id: string) => t.rows<{ work: string }>('SELECT work FROM bot_starts WHERE request_id=?', id)[0]?.work;
    const { id, run } = await start(t);
    await finish(t, id, run, null, 'Done.\n\nNext: Review the date helpers for other edge cases');
    const before = jev;
    const p = await press(t, id, 'Review the date helpers for other edge cases');
    await settled(t, p);
    assert.equal(stateOf(t, p)!.state, 'started', stateOf(t, p)!.detail);
    assert.ok(jev > before, 'the classifier read it');
    assert.equal(work(p), 'review', 'the classifier\'s route, not the chore the run ran as');
  } finally { await t.stop(); }
});

test('a steered run that later fails can still be retried; a press on a run waiting on a question sends nothing', async () => {
  const t = await live();
  try {
    const { id, run } = await start(t);
    await finish(t, id, run);
    run.status = 'active';
    await press(t, id, 'Cover the time zone edge');
    await until(() => t.world.sends.length === 1);
    await until(() => buttons(t, id).some(b => b.label === 'Stop'));
    // The steered run fails: its card offers Retry, which a steer did not spend.
    run.status = 'error';
    await t.emit('thread.failed', run.id);
    await until(() => buttons(t, id).some(b => b.label === 'Retry'));

    const other = await start(t, 'Tidy the settings copy #chore');
    await finish(t, other.id, other.run);
    // Going again, and waiting on a question: nothing is sent, and the card shows the question.
    other.run.status = 'active';
    t.world.bb.interactions[other.run.id] = [{
      id: 'int_q1', status: 'pending', threadId: other.run.id, createdAt: Date.now(), turnId: 'turn_1', providerId: 'claude-code', providerRequestId: 'req_q1', providerThreadId: 'pt_1',
      resolution: null, resolvedAt: null, statusReason: null,
      payload: { kind: 'user_question', questions: [{ id: 'q_1', prompt: 'Which fixture?', multiSelect: false, allowFreeText: false, options: [{ label: 'Tenant A', value: 'a' }, { label: 'Tenant B', value: 'b' }] }] },
    }];
    const p = await press(t, other.id, 'Add a test for the leap day');
    await until(() => !!callbackOf(t, p));
    await until(() => buttons(t, other.id).some(b => b.label === 'Tenant B'));
    assert.equal(nextButtons(t, other.id).length, 0);
    await ticks(200);
    assert.equal(t.world.sends.length, 1, 'only the first run\'s steer');
  } finally { await t.stop(); }
});
