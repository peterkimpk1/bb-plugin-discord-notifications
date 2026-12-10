/**
 * FV-40 (NM-3737): when a run Claudia started from Discord finishes, its final reply goes to that
 * run's Discord thread, once, redacted, capped and unable to ping. Driven through the fake BB and
 * the fake Discord HTTP side: nothing here reaches Discord or BB.
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import Database from 'better-sqlite3';
import { createFakePluginHost } from '@get-bb/plugin-sdk/testing';
import { MIGRATIONS } from '../src/db.ts';
import { createSealer } from '../src/egress.ts';
import { recordCreatedRunThread } from '../src/bot/archive.ts';
import { createRunReplies, RUN_REPLY_MIGRATIONS } from '../src/bot/run-replies.ts';
import { createStartStore } from '../src/bot/starts.ts';
import { BOT_TOKEN, CH, PETER, hostSetup, until, type Host } from './fakes/host.ts';

const setup = hostSetup(createFakePluginHost as never);
const live = (settings: Record<string, string | number | boolean> = {}, channel = {}, repliesMs = 15) =>
  setup({ discordStarts: true, appUrl: 'https://peter.getbb.app', ...settings }, channel, { live: true, repliesMs });
const ticks = () => new Promise(resolve => setTimeout(resolve, 120));

async function start(t: Host) {
  const id = t.send({ content: 'Fix the marketing test #chore' });
  await until(() => t.repliesIn(id).length > 0);
  assert.match(t.repliesIn(id)[0]!, /Started/);
  await until(() => t.rows('SELECT 1 FROM bot_run_archives WHERE discord_id=? AND run_id IS NOT NULL', id).length === 1);
  return { id, run: t.world.bb.threads[0]! };
}
const finalReplies = (t: Host, id: string) => t.http.replies().filter(r => r.thread === id).slice(1);

test('a finished run posts its final reply once in its own Discord thread, redacted and unable to ping', async () => {
  const t = await live();
  try {
    const { id, run } = await start(t);
    await ticks();
    assert.equal(finalReplies(t, id).length, 0, 'nothing while the run works');
    run.status = 'idle';
    run.output = [
      'The triage answer is **yes**: the flaky test is the date fixture.',
      `Token ${BOT_TOKEN} and file /Users/peterkim/secret/notes.md.`,
      'Thanks <@111111111111111111> and @everyone, see https://peter.getbb.app/projects/p/threads/thr_x for more.',
    ].join('\n\n');
    await until(() => finalReplies(t, id).length === 1);
    const reply = finalReplies(t, id)[0]!;
    assert.match(reply.content, /the flaky test is the date fixture/);
    assert.ok(!reply.content.includes(BOT_TOKEN), 'the bot token is redacted');
    assert.ok(!reply.content.includes('/Users/peterkim'), 'the home path is redacted');
    assert.ok(!reply.content.includes('getbb.app'), 'no BB link');
    assert.ok(!/<@!?\d+>/.test(reply.content), 'no user mention');
    assert.ok(!reply.content.includes('@everyone'), 'no @everyone');
    assert.deepEqual(reply.body.allowed_mentions, { parse: [], users: [] });
    assert.equal(reply.files.length, 0);
    // Another sweep, another idle event and a restart add nothing.
    await t.emit('thread.idle', run.id);
    await ticks();
    await t.restart();
    await ticks();
    assert.equal(finalReplies(t, id).length, 1);
    assert.equal(t.rows('SELECT 1 FROM notices WHERE id LIKE ?', `bot:${id}~run#%`).length > 0, true);
  } finally { await t.stop(); }
});

test('a signed link in the run\'s reply keeps no query, fragment or signature', async () => {
  const t = await live();
  try {
    const { id, run } = await start(t);
    const signature = '0f1e2d3c4b5a69788796a5b4c3d2e1f00f1e2d3c4b5a69788796a5b4c3d2e1f0';
    run.status = 'idle';
    run.output = [
      `Clip: https://media.example.test/v/clip.mp4?hdnts=exp=1767225600~acl=/v/*~hmac=${signature}`,
      'Shot: [screenshot](https://bucket.s3.amazonaws.com/x.png?X-Amz-Signature=abcdef0123456789&X-Amz-Credential=AKIAEXAMPLE#frag)',
      'Docs: https://example.com/guide',
    ].join('\n\n');
    await until(() => finalReplies(t, id).length === 1);
    const content = finalReplies(t, id)[0]!.content;
    for (const part of [signature, 'hdnts', 'hmac', 'X-Amz', 'AKIAEXAMPLE', '#frag', '?']) assert.ok(!content.includes(part), `Discord was sent "${part}"`);
    assert.match(content, /https:\/\/media\.example\.test\/v\/clip\.mp4/);
    assert.match(content, /https:\/\/example\.com\/guide/);
  } finally { await t.stop(); }
});

test('a token in a link\'s user info or in a known token-bearing path never reaches Discord (review read 1, P1 1)', async () => {
  const t = await live();
  try {
    const { id, run } = await start(t);
    const secrets = {
      githubUserInfo: 'abcdef0123456789abcdef0123456789abcdef01',
      hfUserInfo: 'hf_AbCdEfGhIjKlMnOpQrStUvWxYz0123456789',
      basicUser: 'deploy-robot-user',
      slack: 'aBcDeFgHiJkLmNoPqRsTuVwX',
      slackTeam: 'T0123ABCD',
      telegram: 'AAHdqTcvCH1vGWJxfSeofSAs0K5PALDsaw',
      teams: 'abcdef0123456789abcdef0123456789',
      zapier: 'z9y8x7w',
      ifttt: 'dKeyAbc123XYZ456qrs',
      escaped: 'escapedSlackSecret123',
      hfBare: 'hf_ZyXwVuTsRqPoNmLkJiHgFeDcBa9876543210',
    };
    run.status = 'idle';
    run.output = [
      `Pushed with git push https://${secrets.githubUserInfo}@github.com/o/r.git main`,
      `Dataset: https://${secrets.hfUserInfo}@huggingface.co/datasets/o/d`,
      `Mirror: https://${secrets.basicUser}@example.com/repo`,
      `Slack: https://hooks.slack.com/services/${secrets.slackTeam}/B0123ABCD/${secrets.slack}`,
      `Telegram: https://api.telegram.org/bot123456789:${secrets.telegram}/sendMessage`,
      `Teams: https://contoso.webhook.office.com/webhookb2/1111-2222@3333-4444/IncomingWebhook/${secrets.teams}/5555-6666`,
      `Zapier: https://hooks.zapier.com/hooks/catch/123456/${secrets.zapier}/`,
      `IFTTT: https://maker.ifttt.com/trigger/deploy/with/key/${secrets.ifttt}`,
      `Escaped: https%3A%2F%2Fhooks.slack.com%2Fservices%2FT0123%2FB0123%2F${secrets.escaped}`,
      `Logged in with ${secrets.hfBare} on the box.`,
      'Docs: https://example.com/guide',
    ].join('\n\n');
    await until(() => finalReplies(t, id).length === 1);
    const content = finalReplies(t, id)[0]!.content;
    for (const [name, secret] of Object.entries(secrets)) assert.ok(!content.includes(secret), `Discord was sent the ${name} token`);
    assert.ok(!content.includes('@github.com') && !content.includes('@huggingface.co') && !content.includes('@example.com'), 'no user info is left');
    assert.match(content, /https:\/\/github\.com\/o\/r\.git/, 'the link itself stays');
    assert.match(content, /https:\/\/example\.com\/guide/);
  } finally { await t.stop(); }
});

test('a long reply is capped to one Discord message with a plain note that it continues in BB', async () => {
  const t = await live();
  try {
    const { id, run } = await start(t);
    run.status = 'idle';
    run.output = Array.from({ length: 120 }, (_, i) => `Paragraph ${i}: the investigation found another detail worth writing down.`).join('\n\n');
    await until(() => finalReplies(t, id).length === 1);
    await ticks();
    const replies = finalReplies(t, id);
    assert.equal(replies.length, 1, 'one message, not several parts');
    assert.ok(replies[0]!.content.length <= 2000);
    assert.equal(replies[0]!.files.length, 0, 'no attached file');
    assert.match(replies[0]!.content, /Paragraph 0:/);
    assert.match(replies[0]!.content, /continues in BB/);
    assert.ok(!/https?:\/\//.test(replies[0]!.content), 'the note carries no link');
  } finally { await t.stop(); }
});

test('the reply carries the run\'s pull request link, and only a GitHub pull request link', async () => {
  const t = await live({}, { runsAtOnce: 2 });
  try {
    const { id, run } = await start(t);
    run.pullRequest = 'https://github.com/peterkimpk1/example/pull/42';
    run.status = 'idle';
    run.output = 'Opened the fix.';
    await until(() => finalReplies(t, id).length === 1);
    assert.match(finalReplies(t, id)[0]!.content, /https:\/\/github\.com\/peterkimpk1\/example\/pull\/42/);

    const second = t.send({ content: 'Fix the other test #chore' });
    await until(() => t.repliesIn(second).length > 0 && t.world.bb.threads.length === 2);
    const other = t.world.bb.threads[1]!;
    other.pullRequest = 'https://evil.example/peterkimpk1/example/pull/43?token=abc';
    other.status = 'idle';
    other.output = 'Done.';
    await until(() => finalReplies(t, second).length === 1);
    assert.ok(!finalReplies(t, second)[0]!.content.includes('evil.example'));
  } finally { await t.stop(); }
});

test('a failed run posts a short failure line, never its text', async () => {
  const t = await live();
  try {
    const { id, run } = await start(t);
    run.status = 'error';
    run.output = 'Stack trace with private detail: ECONNREFUSED at db.internal';
    await until(() => finalReplies(t, id).length === 1);
    const reply = finalReplies(t, id)[0]!;
    assert.ok(!reply.content.includes('ECONNREFUSED'));
    assert.ok(!reply.content.includes('private detail'));
    assert.match(reply.content, /failed|error/i);
    assert.ok(reply.content.length < 300, 'a short line');
  } finally { await t.stop(); }
});

test('a run at rest with no final reply yet posts nothing', async () => {
  const t = await live();
  try {
    const { id, run } = await start(t);
    run.status = 'idle';
    await ticks();
    assert.equal(finalReplies(t, id).length, 0);
    run.output = 'Now there is an answer.';
    await until(() => finalReplies(t, id).length === 1);
  } finally { await t.stop(); }
});

test('a restart after the reply was queued and before it went out posts it once', async () => {
  const t = await live();
  try {
    const { id, run } = await start(t);
    await t.stopService('deliver');
    run.status = 'idle';
    run.output = 'The answer, queued before the restart.';
    await until(() => t.rows('SELECT 1 FROM notices WHERE id LIKE ?', `bot:${id}~run#%`).length > 0);
    await t.restart();
    await until(() => finalReplies(t, id).length === 1);
    await ticks();
    assert.equal(finalReplies(t, id).length, 1);
  } finally { await t.stop(); }
});

test('a restart while the run still works, then its finish, posts once', async () => {
  const t = await live();
  try {
    const { id, run } = await start(t);
    await t.restart();
    await ticks();
    run.status = 'idle';
    run.output = 'Finished after the restart.';
    await until(() => finalReplies(t, id).length === 1);
    await t.restart();
    await ticks();
    assert.equal(finalReplies(t, id).length, 1);
  } finally { await t.stop(); }
});

test('the thread.idle event posts without waiting for the next sweep', async () => {
  const t = await live({}, {}, 600_000);
  try {
    const { id, run } = await start(t);
    run.output = 'Answered right away.';
    await t.emit('thread.idle', run.id);
    await until(() => finalReplies(t, id).length === 1);
  } finally { await t.stop(); }
});

test('with the setting off nothing is posted, and turning it on later does not post a run that finished while it was off', async () => {
  const t = await live({ discordRunReplies: false });
  try {
    const { id, run } = await start(t);
    assert.match(t.repliesIn(id)[0]!, /Nothing more is posted here: follow the run in BB\./, 'the started reply says what main says');
    run.status = 'idle';
    run.output = 'Finished while replies were off.';
    await until(() => t.rows('SELECT 1 FROM bot_run_replies WHERE run_id=?', run.id).length === 1);
    await t.harness.behavior.setSettings({ discordRunReplies: true });
    await ticks();
    assert.equal(finalReplies(t, id).length, 0);
  } finally { await t.stop(); }
});

test('a run that finishes while intake is paused posts once the pause ends', async () => {
  const t = await live();
  try {
    const { id, run } = await start(t);
    await t.harness.behavior.setSettings({ intakePaused: true });
    run.status = 'idle';
    run.output = 'Finished during the pause.';
    await ticks();
    assert.equal(finalReplies(t, id).length, 0);
    assert.equal(t.rows('SELECT 1 FROM bot_run_replies WHERE run_id=?', run.id).length, 0, 'nothing recorded while paused');
    await t.harness.behavior.setSettings({ intakePaused: false });
    await until(() => finalReplies(t, id).length === 1);
  } finally { await t.stop(); }
});

test('a summary-only channel gets a fixed line, not the run\'s text', async () => {
  const t = await live({}, { level: 'summary' });
  try {
    const { id, run } = await start(t);
    run.status = 'idle';
    run.output = 'Words the run wrote that a summary channel never shows.';
    await until(() => finalReplies(t, id).length === 1);
    const reply = finalReplies(t, id)[0]!;
    assert.ok(!reply.content.includes('Words the run wrote'));
    assert.match(reply.content, /Finished/);
  } finally { await t.stop(); }
});

test('nothing is posted once the channel is no longer configured for that Discord channel', async () => {
  const t = await live();
  try {
    const { id, run } = await start(t);
    await t.setChannel({ discordChannelId: '' });
    run.status = 'idle';
    run.output = 'An answer for a channel that is gone.';
    await ticks();
    assert.equal(finalReplies(t, id).length, 0);
  } finally { await t.stop(); }
});

test('a reply queued before the bot token was removed is never sent', async () => {
  const t = await live();
  try {
    const { id, run } = await start(t);
    await t.stopService('deliver');
    run.status = 'idle';
    run.output = 'Queued, then the token went.';
    await until(() => t.rows('SELECT 1 FROM notices WHERE id LIKE ?', `bot:${id}~run#%`).length > 0);
    await t.harness.behavior.setSettings({ discordBotToken: '' });
    await t.restart();
    await until(() => t.rows("SELECT 1 FROM notices WHERE id LIKE ? AND status IN ('pending','sending')", `bot:${id}~run#%`).length === 0);
    assert.equal(finalReplies(t, id).length, 0);
  } finally { await t.stop(); }
});

test('a deleted BB thread posts nothing and is not read again', async () => {
  const t = await live();
  try {
    const { id, run } = await start(t);
    t.world.bb.threads.splice(0, 1);
    await until(() => t.rows("SELECT 1 FROM bot_run_replies WHERE run_id=? AND outcome='gone'", run.id).length === 1);
    assert.equal(finalReplies(t, id).length, 0);
  } finally { await t.stop(); }
});

/** One sweep over a bare database, every run idle with an answer: the events it queued. */
async function sweepPosts(db: Database.Database): Promise<string[]> {
  const posted: string[] = [];
  const sweep = createRunReplies({
    db: db as never, seal: createSealer(() => ({ secrets: [], bbHosts: [] })),
    runs: {
      get: async ({ threadId }) => ({ id: threadId, status: 'idle', deletedAt: null, queuedMessageCount: 0, environmentId: null }),
      output: async () => ({ output: 'An answer.' }),
      pullRequest: async () => ({ outcome: 'absent' }),
    },
    channels: { get: () => ({ discordChannelId: CH }) as never },
    delivery: { postPayloads: (event: string) => { posted.push(event); return true; } } as never,
    on: () => true, paused: () => false, queued: () => undefined,
  });
  await sweep(() => true, new AbortController().signal);
  return posted;
}
const startRow = (db: Database.Database, id: string, state: string, runThreadId: string | null) => db.prepare(`INSERT INTO bot_starts(request_id,channel,author_id,state,
  project_id,host_id,seat,work,provider,model,effort,permission_mode,pull_request,workspace,title,sent_at,run_thread_id) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
  .run(id, 'factory', PETER, state, 'proj_npi', 'host_peter', 'chores-reviews', 'chore', 'codex', 'gpt-6.2-sol', 'high', 'accept-edits', 'ready', 'bb-worktree', 'title', 0, runThreadId);
const threadRow = (db: Database.Database, id: string) => db.prepare(`INSERT INTO bot_threads(discord_thread_id,origin_message_id,channel,parent_channel_id,author_id,request,created_at)
  VALUES(?,?,?,?,?,?,?)`).run(id, id, 'factory', CH, PETER, 'request', 0);

test('an upgrade posts no run whose start or thread existed before it, even one BB confirms afterwards (review read 1, P1 2)', async () => {
  const db = new Database(':memory:');
  const first = MIGRATIONS.indexOf(RUN_REPLY_MIGRATIONS[0]!);
  assert.ok(first > 0, 'appended to the one migration list');
  const after = first + RUN_REPLY_MIGRATIONS.length;
  assert.deepEqual(MIGRATIONS.slice(first, after), RUN_REPLY_MIGRATIONS, 'in one piece, after every list before it');
  assert.ok(!RUN_REPLY_MIGRATIONS.some(sql => /^\s*ALTER\b/i.test(sql)), 'no bare ALTER');
  for (const sql of MIGRATIONS.slice(0, first)) db.exec(sql);
  // On main: a start BB never confirmed, whose "Not confirmed" reply opened its thread (run_id NULL).
  const unconfirmed = '1500000000000000001';
  startRow(db, unconfirmed, 'unknown', null);
  threadRow(db, unconfirmed);
  recordCreatedRunThread(db as never, unconfirmed);
  // A confirmed start whose started reply is still in the outbox: bound, its thread not yet created.
  const queued = '1500000000000000002';
  startRow(db, queued, 'confirmed', 'thr_queued');
  threadRow(db, queued);
  // A run confirmed long ago whose start record was pruned: only its thread and archive row are left.
  const pruned = '1500000000000000003';
  threadRow(db, pruned);
  db.prepare('INSERT INTO bot_run_archives(discord_id, run_id) VALUES(?,?)').run(pruned, 'thr_pruned');
  for (const sql of RUN_REPLY_MIGRATIONS) db.exec(sql);
  // Replayed whole, it changes nothing and throws nothing.
  for (const sql of RUN_REPLY_MIGRATIONS) db.exec(sql);
  for (const sql of MIGRATIONS.slice(after)) db.exec(sql);
  // After the upgrade BB shows the unconfirmed run (`settleUnshown`), and the queued started reply opens its thread.
  assert.equal(createStartStore(db as never, createSealer(() => ({ secrets: [], bbHosts: [] }))).confirm(unconfirmed, 'thr_unconfirmed', Date.now()), true);
  recordCreatedRunThread(db as never, queued);
  assert.equal(db.prepare('SELECT count(*) FROM bot_run_archives WHERE run_id IS NOT NULL').pluck().get(), 3, 'all three now look like runs with threads');
  assert.deepEqual(await sweepPosts(db), [], 'none of them is posted');
  // A start made after the upgrade is posted.
  const fresh = '1500000000000000004';
  startRow(db, fresh, 'confirmed', 'thr_fresh');
  threadRow(db, fresh);
  recordCreatedRunThread(db as never, fresh);
  assert.deepEqual(await sweepPosts(db), [`bot:${fresh}~run`]);
});
