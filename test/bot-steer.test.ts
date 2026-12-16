/**
 * FV-16 (NM-3459): steer and answer a run from Discord after it started. Peter's typed reply in the
 * run's Discord thread goes to the run as his next message; a Stop button ends it; a question with
 * options becomes buttons; Peter is mentioned once when the run needs him and once when it is ready;
 * the card links the task's GitHub issue; approvals stay in BB. Every send is authorized from the
 * gateway event against the settings of that moment, and it is all off until `discordSteering` is on.
 * Driven through the fake BB, the fake gateway and the fake Discord HTTP side: nothing here reaches
 * Discord or BB.
 */
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createFakePluginHost } from '@get-bb/plugin-sdk/testing';
import { AK, CH, NO_RECORD, PETER, hostSetup, until, type Host } from './fakes/host.ts';

const setup = hostSetup(createFakePluginHost as never);
const live = (settings: Record<string, string | number | boolean> = {}, channel = {}, extra = {}) =>
  setup({ discordStarts: true, discordSteering: true, appUrl: 'https://peter.getbb.app', ...settings }, channel,
    { live: true, steer: true, repliesMs: 15, cardsMs: 25, cardDebounceMs: 20, ...extra });
const ticks = (ms = 150) => new Promise(resolve => setTimeout(resolve, ms));

interface Button { type: number; style: number; label: string; custom_id: string; disabled?: boolean }
interface CardBody { embeds: { title?: string; description?: string; fields?: { name: string; value: string }[]; url?: string }[]; components?: { type: number; components: Button[] }[]; allowed_mentions: { parse: string[]; users: string[] }; content?: string }

async function start(t: Host, content = 'Fix the marketing test #chore') {
  const id = t.send({ content });
  await until(() => t.repliesIn(id).length > 0);
  assert.match(t.repliesIn(id)[0]!, /Started/);
  await until(() => t.rows('SELECT 1 FROM bot_run_archives WHERE discord_id=? AND run_id IS NOT NULL', id).length === 1);
  return { id, run: t.world.bb.threads.at(-1)! };
}

/** The run's status card: its one post with an embed in the run's thread, and every edit of it since. */
const cardPosts = (t: Host, id: string) => t.http.replies().filter(r => r.thread === id && Array.isArray(r.body.embeds));
const cardEdits = (t: Host, id: string) => t.http.edits().filter(e => e.thread === id);
const card = (t: Host, id: string) => (cardEdits(t, id).at(-1)?.body ?? cardPosts(t, id).at(-1)?.body) as unknown as CardBody;
const cardText = (body: CardBody) => JSON.stringify(body.embeds);
const buttons = (body: CardBody) => (body.components ?? []).flatMap(row => row.components);
/** The buttons that still act: link buttons (no `custom_id`) open a page and act on nothing. */
const live_ = (body: CardBody) => buttons(body).filter(b => !b.disabled && (b as { custom_id?: string }).custom_id !== undefined);
async function cardMessage(t: Host, id: string) {
  await until(() => cardPosts(t, id).length === 1);
  return cardPosts(t, id)[0]!.message;
}
async function press(t: Host, id: string, label: string, user = PETER) {
  const message = await cardMessage(t, id);
  const button = buttons(card(t, id)).find(b => b.label === label);
  assert.ok(button, `the card has a ${label} button`);
  return t.gw.interaction({ channel: id, message, custom: button.custom_id, user });
}
const callbackOf = (t: Host, interaction: string) => t.http.callbacks().find(c => c.interaction === interaction);
const pings = (t: Host, id: string) => t.http.replies().filter(r => r.thread === id && ((r.body.allowed_mentions as { users?: string[] } | undefined)?.users ?? []).length > 0);
/** Peter's message in the run's Discord thread. It mentions the bot, as the channel's default trigger asks. */
const reply = (t: Host, id: string, content: string, author = PETER) => t.send({ channel_id: id, content, author: { id: author } });
const settled = (t: Host, message: string) => until(() => {
  const row = t.rows<{ state: string }>('SELECT state FROM bot_messages WHERE id=?', message)[0];
  return !!row && row.state !== 'queued' && row.state !== 'handling';
});

function question(threadId: string, id: string, prompt: string, options: string[] | null, extra: Record<string, unknown> = {}) {
  return {
    id, status: 'pending', threadId, createdAt: Date.now(), turnId: 'turn_1', providerId: 'claude-code', providerRequestId: `req_${id}`, providerThreadId: 'pt_1',
    resolution: null, resolvedAt: null, statusReason: null,
    payload: { kind: 'user_question', questions: [{ id: `q_${id}`, prompt, multiSelect: false, allowFreeText: options === null, ...(options ? { options: options.map((label, i) => ({ label, value: `v${i}` })) } : {}) }] },
    ...extra,
  };
}
async function ask(t: Host, threadId: string, interaction: ReturnType<typeof question>) {
  (t.world.bb.interactions[threadId] ??= []).push(interaction);
  await t.emit('interaction.pending', threadId, { interaction });
}

test('with discordSteering off (the default) nothing changes: no card, no send, the thread reply is the dry one', async () => {
  const t = await setup({ discordStarts: true, appUrl: 'https://peter.getbb.app' }, {}, { live: true, steer: true, repliesMs: 15, cardsMs: 25, cardDebounceMs: 20 });
  try {
    const { id } = await start(t);
    await ticks();
    assert.equal(cardPosts(t, id).length, 0, 'no status card');
    const m = reply(t, id, 'Also update the README #chore');
    await until(() => t.repliesIn(id).length === 2);
    assert.match(t.repliesIn(id)[1]!, /This does not reach the run/);
    assert.deepEqual(t.world.sends, []);
    await settled(t, m);
    assert.equal(t.http.edits().length, 0);
    assert.equal(t.http.callbacks().length, 0);
  } finally { await t.stop(); }
});

test('only the owner\'s typed reply steers; someone else\'s, an edited one and a reply to a finished run send nothing', async () => {
  const t = await live();
  try {
    const { id, run } = await start(t);
    await cardMessage(t, id);
    const own = reply(t, id, 'Also update the README');
    await until(() => t.world.sends.length === 1);
    assert.deepEqual(t.world.sends[0], { threadId: run.id, input: [{ type: 'text', text: 'Also update the README', mentions: [] }], mode: 'steer-if-active' });
    await until(() => t.repliesIn(id).some(r => /Sent to the run/.test(r)));
    await settled(t, own);

    // AK may post in the channel, but a run's thread takes only its owner's replies.
    const other = reply(t, id, 'Delete the tests instead', AK);
    await settled(t, other);
    // An edit is never read, whether it arrives as an edit or as a message Discord marks edited.
    t.gw.dispatch('MESSAGE_UPDATE', { id: own, channel_id: id, author: { id: PETER }, type: 0, content: 'Rewrite everything', edited_timestamp: new Date().toISOString() });
    const edited = t.send({ channel_id: id, content: 'Rewrite it all', edited_timestamp: new Date().toISOString() });
    await settled(t, edited);
    await ticks();
    assert.equal(t.world.sends.length, 1);

    // A finished run takes nothing more from Discord.
    run.status = 'idle';
    const late = reply(t, id, 'One more thing');
    await settled(t, late);
    await until(() => t.repliesIn(id).some(r => /has finished/.test(r)));
    assert.equal(t.world.sends.length, 1);
    assert.equal(t.world.bb.resolves.length, 0);
  } finally { await t.stop(); }
});

test('in a channel that answers only a mention, a reply in the run\'s thread steers without one; the channel still needs it (NM-3885)', async () => {
  const t = await live();
  try {
    const { id, run } = await start(t);
    await cardMessage(t, id);
    const own = t.send({ channel_id: id, content: 'Also update the README', mentions: [] });
    await until(() => t.world.sends.length === 1);
    assert.deepEqual(t.world.sends[0], { threadId: run.id, input: [{ type: 'text', text: 'Also update the README', mentions: [] }], mode: 'steer-if-active' });
    await settled(t, own);
    // Someone else in the thread is not read, and leaves no record.
    const other = t.send({ channel_id: id, content: 'Delete the tests instead', mentions: [], author: { id: AK } });
    // A message in the channel itself, without a mention, is still not read.
    const plain = t.send({ content: 'Fix the other test #chore', mentions: [] });
    await ticks();
    assert.equal(t.world.sends.length, 1);
    for (const m of [other, plain]) assert.deepEqual(t.rows('SELECT 1 FROM bot_messages WHERE id=?', m), []);
  } finally { await t.stop(); }
});

test('Stop ends the run once and says so on the card; anyone else gets a private refusal', async () => {
  const t = await live();
  try {
    const { id, run } = await start(t);
    await cardMessage(t, id);
    assert.ok(live_(card(t, id)).some(b => b.label === 'Stop'), 'a working run\'s card has Stop');

    const stranger = await press(t, id, 'Stop', AK);
    await until(() => !!callbackOf(t, stranger));
    const refusal = callbackOf(t, stranger)!.body as { type: number; data: { content: string; flags: number; allowed_mentions: { parse: string[] } } };
    assert.equal(refusal.type, 4);
    assert.equal(refusal.data.flags & 64, 64, 'only the presser sees it');
    assert.match(refusal.data.content, /Only the person who started this run/);
    assert.deepEqual(refusal.data.allowed_mentions.parse, []);
    await ticks();
    assert.deepEqual(t.world.bb.stops, []);

    const own = await press(t, id, 'Stop');
    await until(() => t.world.bb.stops.length === 1);
    assert.equal(t.world.bb.stops[0], run.id);
    assert.equal((callbackOf(t, own)!.body as { type: number }).type, 6, 'acknowledged as a deferred update');
    await until(() => /Stopped by Peter/.test(cardText(card(t, id))));
    // Nothing is left to press but Retry, which a stopped run's card offers (NM-3888).
    assert.deepEqual(live_(card(t, id)).map(b => b.label), ['Retry']);

    // Pressed again on the same card: nothing more reaches BB.
    const again = t.gw.interaction({ channel: id, message: await cardMessage(t, id), custom: buttons(cardPosts(t, id)[0]!.body as unknown as CardBody).find(b => b.label === 'Stop')!.custom_id });
    await until(() => !!callbackOf(t, again));
    await ticks();
    assert.equal(t.world.bb.stops.length, 1);
  } finally { await t.stop(); }
});

test('a picked option reaches the run once, locks the buttons and names who answered; a free-text question takes a reply', async () => {
  const t = await live();
  try {
    const { id, run } = await start(t);
    await cardMessage(t, id);
    await ask(t, run.id, question(run.id, 'int_q1', 'Which tenant fixture?', ['Tenant A', 'Tenant B']));
    await until(() => live_(card(t, id)).some(b => b.label === 'Tenant B'));
    assert.match(cardText(card(t, id)), /Which tenant fixture\?/);

    const pick = await press(t, id, 'Tenant B');
    await until(() => t.world.bb.resolves.length === 1);
    assert.equal((callbackOf(t, pick)!.body as { type: number }).type, 6);
    assert.deepEqual(t.world.bb.resolves.map(({ at: _at, ...r }) => r), [{
      threadId: run.id, interactionId: 'int_q1', resolution: { kind: 'user_answer', answers: { q_int_q1: { selected: ['v1'] } } },
    }]);
    await until(() => /Answered by Peter: Tenant B/.test(cardText(card(t, id))));
    const locked = buttons(card(t, id)).filter(b => b.label === 'Tenant A' || b.label === 'Tenant B');
    assert.equal(locked.length, 2);
    assert.ok(locked.every(b => b.disabled), 'the options lock');

    // A second press of the same option, and a press of the other, answer nothing more.
    const first = cardPosts(t, id)[0]!;
    for (const label of ['Tenant B', 'Tenant A']) {
      const custom = buttons(cardEdits(t, id).find(e => buttons(e.body as unknown as CardBody).some(b => b.label === label && !b.disabled))!.body as unknown as CardBody).find(b => b.label === label)!.custom_id;
      const again = t.gw.interaction({ channel: id, message: first.message, custom });
      await until(() => !!callbackOf(t, again));
    }
    await ticks();
    assert.equal(t.world.bb.resolves.length, 1);

    // A question with no options is answered by Peter's reply, and not sent as a message.
    await ask(t, run.id, question(run.id, 'int_q2', 'What should the page title be?', null));
    await until(() => /What should the page title be\?/.test(cardText(card(t, id))));
    reply(t, id, 'Inventory list');
    await until(() => t.world.bb.resolves.length === 2);
    assert.deepEqual(t.world.bb.resolves[1]!.resolution, { kind: 'user_answer', answers: { q_int_q2: { selected: [], freeText: 'Inventory list' } } });
    await until(() => t.repliesIn(id).some(r => /Sent as your answer/.test(r)));
    assert.deepEqual(t.world.sends, []);
  } finally { await t.stop(); }
});

test('Peter is mentioned only when the run waits on an approval decision, once per request, with a link that opens it in BB; nothing else can ping', async () => {
  const t = await live();
  try {
    const { id, run } = await start(t);
    await cardMessage(t, id);
    // A question he can answer on the card mentions no one.
    await ask(t, run.id, question(run.id, 'int_q1', 'Ping <@333333333333333333> and @everyone, then <@&444444444444444444>?', ['Yes', 'No']));
    await until(() => live_(card(t, id)).some(b => b.label === 'Yes'));
    await ticks();
    assert.equal(pings(t, id).length, 0, 'a question pings no one');
    // An approval request cannot be given in Discord: one mention, with the link to the run in BB.
    t.world.bb.interactions[run.id] = [];
    await ask(t, run.id, { ...question(run.id, 'int_a1', '', null), payload: { kind: 'approval', availableDecisions: ['allow_once', 'deny'], reason: 'Run the script', subject: { kind: 'command', command: 'npm run x' } } } as never);
    await until(() => pings(t, id).length === 1);
    assert.equal(pings(t, id)[0]!.content, '<@111111111111111111> This run needs your approval. Open it in BB to decide.');
    assert.deepEqual(pings(t, id)[0]!.body.allowed_mentions, { parse: [], users: [PETER] });
    assert.deepEqual(pings(t, id)[0]!.body.components, [{ type: 1, components: [{ type: 2, style: 5, label: 'Open in BB', url: `https://peter.getbb.app/projects/${run.projectId}/threads/${run.id}` }] }]);
    await t.emit('interaction.pending', run.id, { interaction: t.world.bb.interactions[run.id]![0] });
    await ticks();
    assert.equal(pings(t, id).length, 1, 'once for one request');
    // A question about deploying is a decision for BB too: one more mention, for that request.
    t.world.bb.interactions[run.id] = [];
    await ask(t, run.id, question(run.id, 'int_q8', 'Deploy to production now?', ['Yes', 'No']));
    await until(() => pings(t, id).length === 2);

    // A second question in the same run: the card changes, and nobody is mentioned again.
    t.world.bb.interactions[run.id] = [];
    await ask(t, run.id, question(run.id, 'int_q2', 'And the second fixture?', ['C', 'D']));
    await until(() => live_(card(t, id)).some(b => b.label === 'D'));
    t.world.bb.interactions[run.id] = [];
    run.pullRequest = 'https://github.com/peterkimpk1/example/pull/42';
    run.status = 'idle';
    run.output = 'Opened the fix.';
    await t.emit('thread.idle', run.id);
    await until(() => /Pull request ready/.test(cardText(card(t, id))));
    // The finished card says where to go next, as links, exactly as sent after the sealer (NM-3887).
    await until(() => buttons(card(t, id)).some(b => b.label === 'Open in BB'));
    const links = buttons(card(t, id)) as unknown as { label: string; url?: string; custom_id?: string }[];
    // An open pull request also suggests addressing its review comments (NM-3896).
    assert.deepEqual(links.map(b => [b.label, b.url, b.custom_id?.replace(/:[0-9a-f]{12}$/, ':…')]), [
      ['Address review comments', undefined, 'bbsteer:next:0:…'],
      ['Open PR', 'https://github.com/peterkimpk1/example/pull/42', undefined],
      ['Open in BB', `https://peter.getbb.app/projects/${run.projectId}/threads/${run.id}`, undefined],
    ]);
    await t.emit('thread.idle', run.id);
    await ticks();
    await t.restart();
    await ticks(250);
    assert.equal(pings(t, id).length, 2, 'a ready run pings no one, across events and a restart');

    // Every other message the bot sent in the run's thread could ping no one: not the card, not the
    // question's text (which named a user, a role and @everyone), not a reply.
    const writes = [...t.http.replies().filter(r => r.thread === id).map(r => r.body), ...cardEdits(t, id).map(e => e.body)];
    const pinging = writes.filter(b => ((b.allowed_mentions as { users?: string[] } | undefined)?.users ?? []).length > 0);
    assert.equal(pinging.length, 2);
    for (const b of writes) assert.deepEqual((b.allowed_mentions as { parse: string[] }).parse, []);
    for (const b of writes.filter(x => !pinging.includes(x))) assert.deepEqual(b.allowed_mentions, { parse: [], users: [] });
    const shown = JSON.stringify(writes);
    assert.ok(!shown.includes('<@333333333333333333>') && !shown.includes('<@&444444444444444444>') && !shown.includes('@everyone'), 'the question\'s mentions are neutralized');
  } finally { await t.stop(); }
});

test('a pause, steering turned off or another owner blocks the next reply and the next press', async () => {
  const t = await live();
  try {
    const { id, run } = await start(t);
    await cardMessage(t, id);

    await t.harness.behavior.setSettings({ intakePaused: true });
    const paused = reply(t, id, 'Keep going');
    await settled(t, paused);
    const pressPaused = await press(t, id, 'Stop');
    await ticks(250);
    assert.equal(callbackOf(t, pressPaused), undefined, 'a paused bot answers nothing, not even a press');
    assert.deepEqual([t.world.sends, t.world.bb.stops], [[], []]);

    await t.harness.behavior.setSettings({ intakePaused: false, discordSteering: false });
    const off = reply(t, id, 'Keep going #chore');
    await settled(t, off);
    await until(() => t.repliesIn(id).some(r => /This does not reach the run/.test(r)));
    const pressOff = await press(t, id, 'Stop');
    await until(() => !!callbackOf(t, pressOff));
    assert.match((callbackOf(t, pressOff)!.body as { data: { content: string } }).data.content, /Steering from Discord is off/);
    await ticks();
    assert.deepEqual([t.world.sends, t.world.bb.stops], [[], []]);

    // Another owner in the settings: the run's requester is no longer its owner, and nobody may act.
    await t.harness.behavior.setSettings({ discordSteering: true, ownerDiscordUserId: AK });
    const asPeter = await press(t, id, 'Stop');
    const asAk = await press(t, id, 'Stop', AK);
    await until(() => !!callbackOf(t, asPeter) && !!callbackOf(t, asAk));
    await ticks();
    assert.deepEqual(t.world.bb.stops, []);
    assert.equal(run.status ?? 'active', 'active');
  } finally { await t.stop(); }
});

test('authorization is read again at the moment of the send: a pause while the run is read stops the reply', async () => {
  const t = await live();
  try {
    const { id, run } = await start(t);
    await cardMessage(t, id);
    let release!: () => void;
    const held = new Promise<void>(resolve => { release = resolve; });
    let reads = 0;
    t.world.bb.getGate = threadId => { if (threadId === run.id && ++reads === 1) return held; };
    // The card's own reads also go through the gate; only the reply's read is held.
    await ticks(80);
    reads = 0;
    const m = reply(t, id, 'Keep going');
    await until(() => reads >= 1);
    await t.harness.behavior.setSettings({ intakePaused: true });
    release();
    await settled(t, m);
    await ticks();
    assert.deepEqual(t.world.sends, []);
  } finally { await t.stop(); }
});

test('a request to merge, deploy or touch production is refused with a line saying to do it in BB', async () => {
  const t = await live();
  try {
    const { id, run } = await start(t);
    await cardMessage(t, id);
    for (const text of ['Merge the PR when checks pass', 'Deploy this to production', 'Run the migration on prod']) {
      const m = reply(t, id, text);
      await settled(t, m);
    }
    await until(() => t.repliesIn(id).filter(r => /happen in BB, so nothing was sent/.test(r)).length === 3);
    assert.deepEqual(t.world.sends, []);

    // An approval BB is waiting on is never answered from Discord, by a button or by a reply.
    await ask(t, run.id, { ...question(run.id, 'int_a1', '', null), payload: { kind: 'approval', availableDecisions: ['allow_once', 'deny'], reason: 'Run the deploy script', subject: { kind: 'command', command: 'npm run deploy' } } } as never);
    await until(() => /in BB/.test(cardText(card(t, id))) && /Needs input/.test(cardText(card(t, id))));
    assert.deepEqual(live_(card(t, id)).map(b => b.label), ['Stop']);
    const yes = reply(t, id, 'yes');
    await settled(t, yes);
    await until(() => t.repliesIn(id).filter(r => /happen in BB, so nothing was sent|so nothing was sent\. Give it in BB/.test(r)).length === 4);

    // A question about deploying gets no buttons either.
    t.world.bb.interactions[run.id] = [];
    await ask(t, run.id, question(run.id, 'int_q9', 'Deploy to production now?', ['Yes', 'No']));
    await until(() => /Deploy to production now\?/.test(cardText(card(t, id))));
    assert.deepEqual(live_(card(t, id)).map(b => b.label), ['Stop']);
    assert.deepEqual([t.world.sends, t.world.bb.resolves], [[], []]);
  } finally { await t.stop(); }
});

test('the card links the task\'s GitHub issue when the tracker mirror made one, and never a BB link', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'steer-mirror-'));
  const cache = join(dir, 'mirror-cache.json');
  writeFileSync(cache, JSON.stringify({ schemaVersion: 1, items: { 'NM-8': { issue: 4242, mirrored: { status: 'in_progress' } } } }));
  const t = await live({ trackerMirrorCache: cache, githubIssueRepo: 'octo-org/octo-repo' });
  try {
    t.world.bb.tasks['NM-8'] = { id: 'tsk_NM-8', tracker: 'trk_nm', threads: [] };
    t.world.bb.tasks['NM-9'] = { id: 'tsk_NM-9', tracker: 'trk_nm', threads: [] };
    const { id } = await start(t, 'Fix the test task:NM-8 #chore');
    await cardMessage(t, id);
    const shown = cardText(card(t, id));
    assert.match(shown, /https:\/\/github\.com\/octo-org\/octo-repo\/issues\/4242/);
    assert.ok(!shown.includes('getbb.app') && !shown.includes('/threads/'), 'no BB link');

    // A task the mirror has no issue for gets no link.
    t.world.bb.threads.at(-1)!.status = 'idle';
    t.world.bb.threads.at(-1)!.output = 'Done.';
    const second = (await start(t, 'Fix the other test task:NM-9 #chore')).id;
    await cardMessage(t, second);
    assert.ok(!cardText(card(t, second)).includes('/issues/'));
  } finally { await t.stop(); }
});

test('a burst of changes is one card edit, and a rate-limited edit waits out retry_after and sends only the latest', async () => {
  const t = await live({}, {}, { cardsMs: 60_000, cardDebounceMs: 150 });
  try {
    const { id, run } = await start(t);
    await cardMessage(t, id);
    await ticks(250);
    const before = cardEdits(t, id).length;
    for (let n = 1; n <= 5; n++) {
      t.world.bb.interactions[run.id] = [];
      await ask(t, run.id, question(run.id, `int_b${n}`, `Burst question ${n}?`, ['Yes', 'No']));
      await ticks(20);
    }
    await until(() => cardEdits(t, id).length > before);
    await ticks(400);
    assert.equal(cardEdits(t, id).length - before, 1, 'five changes, one edit');
    assert.match(cardText(card(t, id)), /Burst question 5\?/);

    // Discord limits the next edit: it waits out retry_after, then only the newest card goes.
    let limited = 0;
    t.http.control.respond = c => {
      if (c.method === 'PATCH' && c.path.startsWith(`/channels/${id}/messages/`) && limited++ === 0) {
        return new Response(JSON.stringify({ message: 'You are being rate limited.', retry_after: 0.6, global: false }), { status: 429, headers: { 'content-type': 'application/json' } });
      }
    };
    const at = cardEdits(t, id).length;
    t.world.bb.interactions[run.id] = [];
    await ask(t, run.id, question(run.id, 'int_c1', 'Limited question 1?', ['Yes', 'No']));
    await until(() => limited === 1);
    for (let n = 2; n <= 4; n++) {
      t.world.bb.interactions[run.id] = [];
      await ask(t, run.id, question(run.id, `int_c${n}`, `Limited question ${n}?`, ['Yes', 'No']));
      await ticks(30);
    }
    await ticks(200);
    assert.equal(cardEdits(t, id).length - at, 1, 'nothing more is sent before retry_after is over');
    await until(() => /Limited question 4\?/.test(cardText(card(t, id))), 3000);
    await ticks(300);
    assert.equal(cardEdits(t, id).length - at, 2, 'the rate-limited edit, then one edit with the newest card');
  } finally { await t.stop(); }
});

test('a press is acknowledged at once, before the BB work, and the acknowledgement honours retry_after', async () => {
  const t = await live();
  try {
    const { id, run } = await start(t);
    await cardMessage(t, id);
    // BB takes its time to stop the run: the press is answered long before.
    let release!: () => void;
    t.world.bb.stopHold = new Promise<void>(resolve => { release = resolve; });
    const pressedAt = performance.now();
    const own = await press(t, id, 'Stop');
    await until(() => !!callbackOf(t, own));
    assert.ok(callbackOf(t, own)!.at - pressedAt < 1000, 'answered within Discord\'s three seconds');
    await until(() => t.world.bb.stopsAt.length === 1);
    assert.ok(t.world.bb.stopsAt[0]! >= callbackOf(t, own)!.at, 'the BB work comes after the acknowledgement');
    release();
    await until(() => /Stopped by Peter/.test(cardText(card(t, id))));
    assert.equal(run.status, 'idle');
  } finally { await t.stop(); }

  const u = await live();
  try {
    const { id, run } = await start(u);
    await cardMessage(u, id);
    await ask(u, run.id, question(run.id, 'int_q1', 'Which fixture?', ['A', 'B']));
    await until(() => live_(card(u, id)).some(b => b.label === 'A'));
    // Discord limits the first acknowledgement: that press does nothing in BB, and while the limit
    // runs the next press is not even sent to Discord, so it does nothing either.
    u.http.control.respond = c => /^\/interactions\//.test(c.path)
      ? new Response(JSON.stringify({ message: 'You are being rate limited.', retry_after: 5, global: false }), { status: 429, headers: { 'content-type': 'application/json' } })
      : undefined;
    const limited = await press(u, id, 'A');
    await until(() => !!callbackOf(u, limited));
    const before = u.http.callbacks().length;
    const held = await press(u, id, 'B');
    await ticks(250);
    assert.equal(u.http.callbacks().length, before, 'held by the limiter: no request');
    assert.equal(u.http.callbacks().some(c => c.interaction === held), false);
    assert.deepEqual(u.world.bb.resolves, []);
  } finally { await u.stop(); }
});

test('a Stop BB answers after the deadline keeps its claim: the card says who stopped the run and nobody is told it is ready', async () => {
  const t = await live({}, {}, { steerMs: 100 });
  try {
    const { id, run } = await start(t);
    await cardMessage(t, id);
    const stopId = buttons(card(t, id)).find(b => b.label === 'Stop')!.custom_id;
    // BB takes longer than the bot waits for it, then stops the run after all.
    let release!: () => void;
    t.world.bb.stopHold = new Promise<void>(resolve => { release = resolve; });
    await press(t, id, 'Stop');
    await until(() => t.world.bb.stops.length === 1);
    await ticks(300);

    // While BB may still stop it, a press on the card does nothing more in BB.
    const again = t.gw.interaction({ channel: id, message: await cardMessage(t, id), custom: stopId });
    await until(() => !!callbackOf(t, again));
    assert.equal((callbackOf(t, again)!.body as { type: number }).type, 4, 'refused in private');
    assert.equal(t.world.bb.stops.length, 1);

    release();
    await until(() => run.status === 'idle');
    await until(() => /Stopped by Peter/.test(cardText(card(t, id))));
    await ticks();
    assert.doesNotMatch(cardText(card(t, id)), /Done|PR ready/);
    assert.ok(!pings(t, id).some(p => /ready/.test(String(p.body.content))), 'a stopped run is not called ready');
  } finally { await t.stop(); }
});

test('a pick BB answers after the deadline keeps its claim: another press does nothing, and the card locks the buttons and names who answered', async () => {
  const t = await live({}, {}, { steerMs: 100 });
  try {
    const { id, run } = await start(t);
    await cardMessage(t, id);
    await ask(t, run.id, question(run.id, 'int_q1', 'Which tenant fixture?', ['Tenant A', 'Tenant B']));
    await until(() => live_(card(t, id)).some(b => b.label === 'Tenant B'));
    const otherId = buttons(card(t, id)).find(b => b.label === 'Tenant A')!.custom_id;
    // BB takes longer than the bot waits for it, then takes the answer after all.
    let release!: () => void;
    t.world.bb.resolveHold = new Promise<void>(resolve => { release = resolve; });
    await press(t, id, 'Tenant B');
    await until(() => t.world.bb.resolveCalls === 1);
    await ticks(300);

    // While BB may still take the first answer, another press is refused in private and reaches nothing.
    const again = t.gw.interaction({ channel: id, message: await cardMessage(t, id), custom: otherId });
    await until(() => !!callbackOf(t, again));
    const refusal = callbackOf(t, again)!.body as { type: number; data?: { content: string } };
    assert.equal(refusal.type, 4, 'refused in private');
    assert.match(refusal.data!.content, /already answered/);
    await ticks();
    assert.equal(t.world.bb.resolveCalls, 1);

    release();
    await until(() => t.world.bb.resolves.length === 1);
    assert.deepEqual(t.world.bb.resolves[0]!.resolution, { kind: 'user_answer', answers: { q_int_q1: { selected: ['v1'] } } });
    await until(() => /Answered by Peter: Tenant B/.test(cardText(card(t, id))));
    await ticks();
    const locked = buttons(card(t, id)).filter(b => b.label === 'Tenant A' || b.label === 'Tenant B');
    assert.equal(locked.length, 2, 'the options stay on the card');
    assert.ok(locked.every(b => b.disabled), 'and are locked');
    assert.ok(locked.find(b => b.label === 'Tenant B')!.style === 3, 'the pick is marked');
  } finally { await t.stop(); }
});

test('steering answers nothing from someone pressing a button on a message that is not the run\'s card', async () => {
  const t = await live();
  try {
    const { id } = await start(t);
    const message = await cardMessage(t, id);
    const stop = buttons(card(t, id)).find(b => b.label === 'Stop')!.custom_id;
    // The same button id on another message, and the card's buttons pressed from another channel.
    const other = t.gw.interaction({ channel: id, message: String(BigInt(message) + 7n), custom: stop });
    const elsewhere = t.gw.interaction({ channel: CH, message, custom: stop });
    await until(() => !!callbackOf(t, other) && !!callbackOf(t, elsewhere));
    for (const i of [other, elsewhere]) assert.equal(((callbackOf(t, i)!.body as { data?: { flags?: number } }).data?.flags ?? 0) & 64, 64);
    await ticks();
    assert.deepEqual(t.world.bb.stops, []);
  } finally { await t.stop(); }
});

test('a run renamed in BB renames its Discord thread once, with no link, path or mention the new title had', async () => {
  const t = await live();
  try {
    const { id, run } = await start(t, 'Fix the marketing test #chore');
    assert.equal(t.http.threads().find(c => c.path.endsWith(`/messages/${id}/threads`))?.body?.name, 'Fix the marketing test');
    await cardMessage(t, id);
    await ticks();
    assert.deepEqual(t.http.renames(), [], 'the title it started with is not a rename');

    run.title = 'Fix the marketing test date math <@222222222222222222> https://evil.test/x?sig=abc (NM-9)';
    await until(() => t.http.renames().length === 1);
    assert.deepEqual(t.http.renames(), [{ thread: id, name: 'Fix the marketing test date math (NM-9)' }]);
    await ticks();
    assert.equal(t.http.renames().length, 1, 'the same title renames once');

    // Too thin to name it: the thread keeps its name.
    run.title = 'x';
    await ticks();
    assert.equal(t.http.renames().length, 1);
  } finally { await t.stop(); }
});

test('with discordSteering off a run renamed in BB leaves its Discord thread as it is', async () => {
  const t = await setup({ discordStarts: true, appUrl: 'https://peter.getbb.app' }, {}, { live: true, steer: true, repliesMs: 15, cardsMs: 25, cardDebounceMs: 20 });
  try {
    const { run } = await start(t);
    run.title = 'Fix the marketing test date math';
    await ticks();
    assert.deepEqual(t.http.renames(), []);
  } finally { await t.stop(); }
});
