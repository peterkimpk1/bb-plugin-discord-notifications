/**
 * NM-3461 (FV-18): when a run started from Discord finishes, its verified evidence goes into its
 * Discord thread with its final reply (FV-40): a demo file with its clip, a screen recording, a
 * screenshot. Only media proven to come from a seeded local preview or a local capture of a demo file
 * is uploaded; anything else is withheld with a note. Driven through the whole plugin on the fake BB host and fake Discord: nothing
 * reaches Discord or BB, and the run's task attachments come from `fakes/evidence.ts`.
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createFakePluginHost } from '@get-bb/plugin-sdk/testing';
import { syntheticScreenshot } from '../src/discord/png.ts';
import { hostSetup, until, type Host } from './fakes/host.ts';
import { CAPTURE_DIR, LEASE, clip, demo, fakeTasks, mp4, page, screenshot, type TaskFile } from './fakes/evidence.ts';

const setup = hostSetup(createFakePluginHost as never);
const ticks = () => new Promise(resolve => setTimeout(resolve, 150));

/** A run's task holding `files`, each attached as BB Tasks first lists it, so after the run began. */
function tasks(files: TaskFile[]) {
  return fakeTasks({ 'NM-9': files }, () => new Date(Date.now()).toISOString());
}

async function live(files: TaskFile[], settings: Record<string, string | number | boolean> = {}, channel = {}) {
  const task = tasks(files);
  const t = await setup({ discordStarts: true, appUrl: 'https://peter.getbb.app', postRunEvidence: true, ...settings }, channel,
    { live: true, repliesMs: 15, evidence: { attachments: task.source, shrink: null } });
  t.world.bb.tasks['NM-9'] = { id: 'tsk_nm9', tracker: 'trk_nm', threads: [] };
  return { t, task };
}

/** Starts a run for task NM-9 from Discord, and lets it finish with `output`. */
async function finish(t: Host, output: string) {
  const id = t.send({ content: 'Fix the save button task:NM-9 #chore' });
  await until(() => t.repliesIn(id).length > 0);
  assert.match(t.repliesIn(id)[0]!, /Started/);
  await until(() => t.rows('SELECT 1 FROM bot_run_archives WHERE discord_id=? AND run_id IS NOT NULL', id).length === 1);
  const run = t.world.bb.threads[0]!;
  run.status = 'idle';
  run.output = output;
  return id;
}
const after = (t: Host, id: string) => t.http.replies().filter(r => r.thread === id).slice(1);

test('a finished run\'s verified demo file and clip follow its final reply in its Discord thread', async () => {
  const shot = syntheticScreenshot('after', 320, 200);
  const { t } = await live([...demo('save-demo', page('Save demo'), mp4(5000, 2)), ...screenshot('saved.png', shot)]);
  try {
    const id = await finish(t, 'The save button now keeps the draft.');
    await until(() => after(t, id).length === 2);
    await ticks();
    const [reply, evidence, ...more] = after(t, id);
    assert.equal(more.length, 0);
    assert.match(reply!.content, /^\*\*Finished\.\*\*/);
    assert.match(reply!.content, /keeps the draft/);
    assert.deepEqual(reply!.files, [], 'the reply itself stays one message with no file');
    assert.match(evidence!.content, /^\*\*Run evidence\*\*/);
    // A seeded screenshot and a captured demo: the line names both, and claims a seed for neither alone (review read 2).
    assert.match(evidence!.content, /^-# Each file came from a seeded local preview or a local capture of a demo file, and was checked against its provenance record\.$/m);
    assert.deepEqual(evidence!.files, ['save-demo.mp4', 'save-demo.html', 'saved.png']);
    assert.deepEqual(evidence!.body.allowed_mentions, { parse: [], users: [] });
    for (const leak of [CAPTURE_DIR, '/Users/', LEASE, 'provenance.json']) assert.ok(!JSON.stringify(evidence!.body).includes(leak), leak);
    // Another sweep, another idle event and a restart post nothing again.
    await t.emit('thread.idle', t.world.bb.threads[0]!.id);
    await t.restart();
    await ticks();
    assert.equal(after(t, id).length, 2);
  } finally { await t.stop(); }
});

test('a finished run\'s unproven media is withheld from its thread, and the thread is told', async () => {
  const { t } = await live([{ name: 'mockup.png', mime: 'image/png', data: syntheticScreenshot('before', 300, 200) }, ...clip('flow.mp4', mp4(4000), { source: { seeds: [] } })]);
  try {
    const id = await finish(t, 'Done.');
    await until(() => after(t, id).length === 2);
    const [, evidence] = after(t, id);
    assert.deepEqual(evidence!.files, []);
    assert.match(evidence!.content, /Withheld 2 files: 1 has no provenance record, 1 is not from a seeded preview\./);
  } finally { await t.stop(); }
});

test('a verified demo whose HTML holds a home path is withheld with its clip in the run\'s thread, under a note that does not say why', async () => {
  const html = new TextEncoder().encode('<!doctype html><title>Save demo</title><main><code>/Users/peterkim/Projects/npi-manager</code></main>');
  const { t } = await live(demo('save-demo', html, mp4(5000, 2)));
  try {
    const id = await finish(t, 'Done.');
    await until(() => after(t, id).length === 2);
    const [, evidence] = after(t, id);
    assert.deepEqual(evidence!.files, []);
    assert.match(evidence!.content, /Withheld 2 files: 1 holds text that cannot be posted safely, 1 belongs with a clip or demo file that was withheld\./);
    assert.ok(!JSON.stringify(evidence!.body).includes('peterkim'));
  } finally { await t.stop(); }
});

test('a channel that shows summaries gets the fixed line only, with no evidence', async () => {
  const { t, task } = await live(screenshot('saved.png', syntheticScreenshot('after', 320, 200)), {}, { level: 'summary' });
  try {
    const id = await finish(t, 'Words a summary channel never shows.');
    await until(() => after(t, id).length >= 1);
    await ticks();
    assert.deepEqual(after(t, id).map(r => [r.content, r.files]), [['**Finished.** This channel shows summaries only, so the run\'s final reply is in BB.', []]]);
    assert.ok(task.lists.length <= 1);
  } finally { await t.stop(); }
});

test('with evidence off, which is the default, a finished run\'s reply goes as before and its task is not read', async () => {
  const { t, task } = await live(screenshot('saved.png', syntheticScreenshot('after', 320, 200)), { postRunEvidence: false });
  try {
    const id = await finish(t, 'Done without evidence.');
    await until(() => after(t, id).length === 1);
    await ticks();
    assert.equal(after(t, id).length, 1);
    assert.deepEqual(after(t, id)[0]!.files, []);
    assert.deepEqual(task.lists, []);
    assert.deepEqual(task.reads, []);
  } finally { await t.stop(); }
});

test('a run whose task BB Tasks cannot read still posts its final reply, without evidence', async () => {
  const { t, task } = await live(screenshot('saved.png', syntheticScreenshot('after', 320, 200)));
  task.source.list = async () => { throw new Error('the tasks plugin is not answering'); };
  try {
    const id = await finish(t, 'Finished while BB Tasks was down.');
    await until(() => after(t, id).length === 1);
    await ticks();
    assert.equal(after(t, id).length, 1);
    assert.match(after(t, id)[0]!.content, /Finished while BB Tasks was down/);
  } finally { await t.stop(); }
});
