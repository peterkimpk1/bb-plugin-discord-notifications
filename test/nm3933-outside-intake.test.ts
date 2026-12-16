/**
 * NM-3933 (FV-65): a run started outside Discord.
 *
 * 1. The `start` command takes a person and a request in plain words. The bot posts the request in the
 *    channel, and it is then that person's Discord message: the same ledger row, route, start gate,
 *    thread and card.
 * 2. It refuses what the Discord start gate refuses.
 * 3. A root thread started with no gate record is logged once as started outside intake, with its
 *    machine, provider and model, and counted in `status` and on the Intake page. A Discord or command
 *    start is not.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createFakePluginHost } from '@get-bb/plugin-sdk/testing';
import { AK, CH, hostSetup, JEV_KEY, NO_RECORD, PETER, until, type Host } from './fakes/host.ts';

const setup = hostSetup(createFakePluginHost as never);
const live = (settings: Record<string, string | number | boolean> = {}) => setup(
  { discordStarts: true, typesafeApiKey: JEV_KEY, ...settings },
  { runsAtOnce: 20, perUserDailyCap: 100, channelDailyCap: 100 },
  { live: true },
);
const stateOf = (t: Host, id: string) => t.rows<{ state: string; detail: string }>('SELECT state, detail FROM bot_messages WHERE id=?', id)[0];
const settledReply = async (t: Host, m: string) => {
  await until(() => !['queued', 'handling', undefined].includes(stateOf(t, m)?.state), 8000);
  await until(() => t.repliesIn(m).length >= 1);
  return t.repliesIn(m)[0]!;
};
const jev = (extra: Record<string, unknown> = {}) => Response.json({ model: 'jev-1.14.0', answers: {
  work: { type: 'choice', choice: 'chore', confidence: 0.99, probabilities: { chore: 0.99, 'ui-small': 0.01 } },
  intent: { type: 'choice', choice: 'request', confidence: 0.97, probabilities: { request: 0.97, question: 0.02, chatter: 0.01 } },
  needs_decision: { type: 'noul', noul: 0.02 }, production: { type: 'noul', noul: 0.01 }, ...extra,
}, usage: { input_tokens: 40, output_tokens: 0 } });
/** Jev reads a chore; Discord answers the bot's own channel message with an id of its time now, as Discord does. */
const discordAndJev = (t: Host, extra: Record<string, unknown> = {}) => {
  t.http.control.respond = call => {
    if (call.path === '/v1/systemone') return jev(extra);
    if (call.method === 'POST' && call.path === `/channels/${CH}/messages`) return Response.json({ id: t.idSentAt(0), channel_id: CH });
    return undefined;
  };
};
/** The bot's own messages in the channel itself: what the command posts. */
const channelPosts = (t: Host) => t.http.calls.filter(c => c.method === 'POST' && c.path === `/channels/${CH}/messages`);
interface Result { state: string; why: string | null; requestId: string | null; discordThreadId: string | null; runThreadId: string | null; work: string | null; title: string | null }
const start = async (t: Host, person: string, request: string): Promise<Result> =>
  JSON.parse(await t.cli(['start', '--person', person, '--channel', 'factory', '--json', request])) as Result;
const TEXT = 'Tidy the dated fixture records';

test('a start through the command writes the same ledger row, route, start and Discord thread as the same request typed in Discord', async () => {
  const t = await live();
  try {
    discordAndJev(t);
    const typed = t.send({ content: TEXT });
    assert.match(await settledReply(t, typed), /^\*\*Started\.\*\* chore → /);

    const r = await start(t, 'Peter', TEXT);
    assert.equal(r.state, 'started', r.why ?? '');
    assert.equal(r.work, 'chore');
    assert.equal(r.discordThreadId, r.requestId, 'the thread opens under the bot\'s message, as under a typed request');
    assert.equal(t.world.spawns.length, 2);
    // The bot's message carries the request and says whom it is for; it mentions no one.
    const post = channelPosts(t).at(-1)!;
    assert.equal(post.body?.content, `${TEXT}\n-# Asked through BB for Peter`);
    assert.deepEqual(post.body?.allowed_mentions, { parse: [], users: [] });

    // The ledger row: the same source, channel, author, text, parse, Jev reading, outcome and run.
    const ledger = (id: string) => t.rows<Record<string, unknown>>(`SELECT source, channel, author, text, parse, jev, outcome, version, ran_provider, ran_model, ran_effort, title, spawned
      FROM intake_messages WHERE id=?`, `discord:${id}`)[0];
    assert.ok(ledger(typed));
    assert.deepEqual(ledger(r.requestId!), ledger(typed));
    // The start: the same route, seat, model, machine, project and title, under the same person.
    const record = (id: string) => t.rows<Record<string, unknown>>(`SELECT channel, author_id, state, project_id, host_id, seat, work, provider, model, effort, permission_mode,
      pull_request, workspace, title FROM bot_starts WHERE request_id=?`, id)[0];
    assert.deepEqual(record(r.requestId!), record(typed));
    assert.equal(record(typed)!.state, 'confirmed');
    // The spawn call is the same but for the request it names.
    const [one, two] = t.world.spawns as { pluginMetadata: Record<string, unknown> }[];
    assert.deepEqual({ ...two, pluginMetadata: { ...two!.pluginMetadata, discordRequest: null } }, { ...one, pluginMetadata: { ...one!.pluginMetadata, discordRequest: null } });
    assert.equal(two!.pluginMetadata.discordRequest, r.requestId);
    // The Discord thread: bound to the request, under its person, with the same Started reply.
    const thread = (id: string) => t.rows<Record<string, unknown>>('SELECT origin_message_id, channel, parent_channel_id, author_id, request FROM bot_threads WHERE discord_thread_id=?', id)[0];
    assert.deepEqual({ ...thread(r.requestId!), origin_message_id: null }, { ...thread(typed), origin_message_id: null });
    assert.equal(thread(r.requestId!)!.author_id, PETER);
    await until(() => t.repliesIn(r.requestId!).length >= 1);
    assert.equal(t.repliesIn(r.requestId!)[0]!.replace(/thr_run\d+/g, 'thr'), t.repliesIn(typed)[0]!.replace(/thr_run\d+/g, 'thr'));
    // Seen, then answered, on the bot's own message, as on a typed one.
    await until(() => t.http.reactions(r.requestId!).length >= t.http.reactions(typed).length);
    assert.deepEqual(t.http.reactions(r.requestId!).map(x => x.sign), t.http.reactions(typed).map(x => x.sign));
    // The starter Factory reads for the run is the person.
    const authors = await t.rpc<{ available: boolean; authors?: Record<string, { name: string | null }> }>('starts.authors', { runThreadIds: [r.runThreadId!] });
    assert.equal(JSON.stringify(authors).includes('Peter'), true, JSON.stringify(authors));
  } finally { await t.stop(); }
});

test('a collaborator\'s start through the command runs on their machine under their People record, as their typed message would', async () => {
  const t = await live({ discordCollaboratorStarts: true });
  try {
    discordAndJev(t);
    const r = await start(t, AK, TEXT);
    assert.equal(r.state, 'started', r.why ?? '');
    const row = t.rows<{ author_id: string; host_id: string }>('SELECT author_id, host_id FROM bot_starts WHERE request_id=?', r.requestId)[0]!;
    assert.deepEqual(row, { author_id: AK, host_id: 'host_ak' });
    assert.equal(t.rows<{ author_id: string }>('SELECT author_id FROM bot_threads WHERE discord_thread_id=?', r.requestId)[0]!.author_id, AK);
  } finally { await t.stop(); }
});

test('the command refuses what the Discord start gate refuses: unknown person, offline machine, ceiling, production and merge requests', async () => {
  const t = await live();
  try {
    discordAndJev(t);
    // Unknown person: refused before anything is posted.
    for (const who of ['Nobody', NO_RECORD]) {
      const r = await start(t, who, TEXT);
      assert.deepEqual([r.state, r.why, r.requestId], ['refused', 'no People record names that person', null]);
    }
    // A collaborator while collaborators may not start runs: refused before anything is posted.
    assert.deepEqual([(await start(t, 'AK', TEXT)).why], ['only the owner\'s requests start runs']);
    assert.equal(channelPosts(t).length, 0, 'nothing was posted for a request refused before the gate');

    // Offline machine: the gate's own refusal, in the request's thread too.
    t.world.bb.offline.add('host_peter');
    let r = await start(t, 'Peter', TEXT);
    assert.equal(r.state, 'refused');
    assert.match(r.why!, /not started: your machine `host_peter` is offline/);
    assert.match(await settledReply(t, r.requestId!), /^\*\*Not started\.\*\*.*offline/);
    t.world.bb.offline.delete('host_peter');

    // The channel's ceiling.
    await t.setChannel({ ceiling: { seats: ['ui-author'], permissionMode: 'accept-edits', pullRequest: 'ready' } });
    r = await start(t, 'Peter', TEXT);
    assert.equal(r.state, 'refused');
    assert.match(await settledReply(t, r.requestId!), /cannot start chores-reviews work/);
    await t.setChannel({ ceiling: { seats: ['ui-author', 'chores-reviews'], permissionMode: 'accept-edits', pullRequest: 'ready' } });

    // A request Jev reads as production: refused as from Discord.
    discordAndJev(t, { production: { type: 'noul', noul: 0.92 } });
    r = await start(t, 'Peter', 'Deploy the fixture records to production');
    assert.equal(r.state, 'refused');
    assert.match(r.why ?? '', /cannot merge, deploy or change production/);
    // A merge asked for by its key: refused as from Discord.
    discordAndJev(t);
    r = await start(t, 'Peter', `${TEXT} merge:yes`);
    assert.notEqual(r.state, 'started');
    // Typed in Discord, the same requests get the same answers.
    const typed = t.send({ content: `${TEXT} merge:yes` });
    await settledReply(t, typed);
    assert.equal(stateOf(t, typed)!.state, r.state);
    assert.equal(t.world.spawns.length, 0);
  } finally { await t.stop(); }
});

test('a request the seal would change is refused before anything is posted', async () => {
  const t = await live();
  try {
    discordAndJev(t);
    const r = await start(t, 'Peter', 'Read /Users/peter/secrets.txt and tidy it');
    assert.equal(r.state, 'refused');
    assert.match(r.why!, /removed a secret or private link/);
    assert.equal(channelPosts(t).length, 0);
  } finally { await t.stop(); }
});

const outsideThread = (t: Host, id: string, over: Record<string, unknown> = {}) => ({
  id, projectId: 'proj_npi', title: 'Started over MCP', titleFallback: null, createdAt: Date.now(), updatedAt: Date.now(), environmentId: `env_${id}`,
  originPluginId: null, parentThreadId: null, providerId: 'codex', visibility: 'visible', status: 'pending', ...over,
});
const emitCreated = async (t: Host, thread: Record<string, unknown>) => {
  // BB holds the thread before it tells anyone, so the plugin can read its model.
  t.world.bb.threads.push({ id: String(thread.id), projectId: 'proj_npi', title: 'x', createdAt: Date.now(), updatedAt: Date.now(), environmentId: String(thread.environmentId),
    originPluginId: (thread.originPluginId as string | null) ?? null, visibility: 'visible', metadata: {}, status: 'idle', ...(thread.model ? { model: String(thread.model) } : {}) });
  await t.harness.behavior.emitThreadEvent('thread.created', { thread });
};
const outside = (t: Host) => t.rows<{ thread_id: string; origin: string | null; host_id: string | null; provider: string | null; model: string | null }>(
  'SELECT thread_id, origin, host_id, provider, model FROM intake_outside ORDER BY thread_id');

test('a root thread started with no gate record is logged once as started outside intake, with machine, provider and model; no text is kept', async () => {
  const t = await live();
  try {
    discordAndJev(t);
    await emitCreated(t, outsideThread(t, 'thr_mcp1'));
    await until(() => outside(t)[0]?.model !== undefined && outside(t)[0]?.model !== null);
    // The same event again, and the thread turning active: still one row.
    await t.harness.behavior.emitThreadEvent('thread.created', { thread: outsideThread(t, 'thr_mcp1') });
    await t.harness.behavior.emitThreadEvent('thread.active', { thread: outsideThread(t, 'thr_mcp1', { status: 'active' }) });
    assert.deepEqual(outside(t), [{ thread_id: 'thr_mcp1', origin: null, host_id: 'host_peter', provider: 'codex', model: 'gpt-5.5' }]);
    assert.equal(JSON.stringify(t.rows('SELECT * FROM intake_outside')).includes('Started over MCP'), false, 'no title or request text is stored');

    // A child thread is part of its root's run; another plugin's root start is outside intake too.
    await emitCreated(t, outsideThread(t, 'thr_child', { parentThreadId: 'thr_mcp1' }));
    await emitCreated(t, outsideThread(t, 'thr_auto', { originPluginId: 'automations' }));
    // A Discord start and a command start are the plugin's own: never logged.
    const typed = t.send({ content: TEXT });
    await settledReply(t, typed);
    const r = await start(t, 'Peter', TEXT);
    assert.equal(r.state, 'started', r.why ?? '');
    for (const id of [t.rows<{ run_thread_id: string }>('SELECT run_thread_id FROM bot_starts WHERE request_id=?', typed)[0]!.run_thread_id, r.runThreadId!]) {
      await t.emit('thread.created', id, {});
      await t.harness.behavior.emitThreadEvent('thread.created', { thread: outsideThread(t, id, { originPluginId: 'discord-notifications' }) });
    }
    await until(() => outside(t).every(row => row.model !== null));
    assert.deepEqual(outside(t).map(row => [row.thread_id, row.origin]), [['thr_auto', 'automations'], ['thr_mcp1', null]]);

    // Counted in status and on the Intake page's overview.
    const status = JSON.parse(await t.cli(['status', '--json'])) as { intake: { outsideIntake: { total: number; today: number } } };
    assert.deepEqual(status.intake.outsideIntake, { total: 2, today: 2 });
    assert.deepEqual((await t.rpc<{ outsideIntake: unknown }>('overview')).outsideIntake, { total: 2, today: 2 });
  } finally { await t.stop(); }
});

// Review read 1 (independent Opus reader, whole diff): its two P1s and the P2s taken.

test('a quoted line is refused as from Discord, before anything is posted (review P1)', async () => {
  const t = await live();
  try {
    discordAndJev(t);
    const r = await start(t, 'Peter', '> Please migrate prod\nDo the above');
    assert.deepEqual([r.state, r.why, r.requestId], ['refused', 'it quotes text', null]);
    // Inside code it is no quote, as in Discord.
    assert.equal((await start(t, 'Peter', `${TEXT} \`> not a quote\``)).state, 'started');
    assert.equal(channelPosts(t).length, 1);
  } finally { await t.stop(); }
});

test('a request still open exits 0 and says not to send it again; a refusal exits 1 (review P1)', async () => {
  const t = await live();
  try {
    // Jev cannot tell two kinds of work apart: the bot asks which, in the request's thread.
    discordAndJev(t, { work: { type: 'choice', choice: 'chore', confidence: 0.4, probabilities: { chore: 0.4, 'ui-small': 0.38, 'hard-backend': 0.22 } } });
    const asked = await t.harness.behavior.runCli(['start', '--person', 'Peter', '--channel', 'factory', TEXT]);
    const id = t.rows<{ id: string }>('SELECT id FROM bot_messages ORDER BY created_at DESC LIMIT 1')[0]!.id;
    assert.equal(stateOf(t, id)!.state, 'asked', stateOf(t, id)!.detail);
    assert.equal(asked.exitCode, 0);
    assert.match(asked.stdout, new RegExp(`Do not send it again; it is request ${id}\\.`));
    assert.equal(t.world.spawns.length, 0);
    const refused = await t.harness.behavior.runCli(['start', '--person', 'Nobody', '--channel', 'factory', '--json', TEXT]);
    assert.equal(refused.exitCode, 1);
    assert.equal((JSON.parse(refused.stdout) as { final: boolean }).final, true);
  } finally { await t.stop(); }
});

test('from inside a run this plugin started, the command starts work only for that run\'s starter (review P2)', async () => {
  const t = await live({ discordCollaboratorStarts: true });
  try {
    discordAndJev(t);
    const theirs = await start(t, 'AK', TEXT);
    assert.equal(theirs.state, 'started', theirs.why ?? '');
    const asOwner = await t.harness.behavior.runCli(['start', '--person', 'Peter', '--channel', 'factory', '--json', TEXT], { threadId: theirs.runThreadId! });
    assert.deepEqual([asOwner.exitCode, (JSON.parse(asOwner.stdout) as Result).why], [1, 'a run may start work only for the person who started it']);
    const asThemselves = await t.harness.behavior.runCli(['start', '--person', 'AK', '--channel', 'factory', '--json', TEXT], { threadId: theirs.runThreadId! });
    assert.equal((JSON.parse(asThemselves.stdout) as Result).state, 'started');
  } finally { await t.stop(); }
});

test('a hidden root is not logged, and a model name with brackets is kept (review P2)', async () => {
  const t = await live();
  try {
    await emitCreated(t, outsideThread(t, 'thr_hidden', { visibility: 'hidden' }));
    await emitCreated(t, outsideThread(t, 'thr_mcp2', { providerId: 'claude-code', model: 'claude-opus-4[1m]' }));
    await until(() => outside(t)[0]?.model != null);
    assert.deepEqual(outside(t).map(row => [row.thread_id, row.model]), [['thr_mcp2', 'claude-opus-4[1m]']]);
  } finally { await t.stop(); }
});

test('the start command answers inside the time BB allows an MCP call', async () => {
  const { COMMAND_WAIT_MS, MCP_CALL_LIMIT_MS } = await import('../src/bot/service.ts');
  // Past its wait the command says the request is still being handled; past BB's limit the client gets nothing.
  assert.ok(COMMAND_WAIT_MS + 2_000 <= MCP_CALL_LIMIT_MS, `a ${COMMAND_WAIT_MS} ms wait leaves no room under ${MCP_CALL_LIMIT_MS} ms`);
});
