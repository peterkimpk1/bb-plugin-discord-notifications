/**
 * Starting on the four-bucket registry (FV-42, NM-3756): a seat falls back when its provider or model
 * is unavailable, then to the first model BB lists in a fixed provider order, and Antigravity spawns
 * are spaced so two never go out before the first has started. On the fake host, fake Discord and
 * fake BB; nothing here talks to Discord or BB.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createFakePluginHost } from '@get-bb/plugin-sdk/testing';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { hostSetup, peter, until, type Host } from './fakes/host.ts';
import { ANTIGRAVITY, antigravityInfo, antigravityModels, NEON } from './fakes/models.ts';

const setup = hostSetup(createFakePluginHost as never);
const FOUR = new URL('./fixtures/registry-four.json', import.meta.url).pathname;
const SEATS = ['ui-author', 'hard-backend', 'lead', 'general'];
const registryCopy = (edit: (r: Record<string, any>) => void = () => {}) => {
  const path = join(mkdtempSync(join(tmpdir(), 'discord-registry-')), 'registry.json');
  const r = JSON.parse(readFileSync(FOUR, 'utf8')) as Record<string, any>;
  edit(r);
  writeFileSync(path, JSON.stringify(r));
  return path;
};
type Spawn = { providerId: string; model: string; reasoningLevel?: string; serviceTier?: string; input: { text?: string }[]; pluginMetadata: Record<string, string> };
const spawned = (t: Host) => t.world.spawns as Spawn[];

/** Starting on, on the four-bucket registry, with Antigravity installed and every provider signed in. */
async function four(o: { registry?: string; spacingMs?: number } = {}) {
  const t = await setup(
    { discordStarts: true, startsAtOnce: 5, startsPerDay: 50, registryPath: o.registry ?? registryCopy() },
    { keywords: [], runsAtOnce: 5, perUserDailyCap: 50, channelDailyCap: 50, ceiling: { seats: SEATS, permissionMode: 'accept-edits', pullRequest: 'ready' } },
    { live: true, ...(o.spacingMs ? { spacingMs: o.spacingMs } : {}) },
  );
  t.world.bb.providers.catalog[ANTIGRAVITY] = antigravityModels();
  t.world.bb.providers.infos[ANTIGRAVITY] = antigravityInfo();
  t.world.bb.providerStates.push([ANTIGRAVITY, 'Antigravity', 'agy login']);
  // The setup's People record names seats this registry does not have, so it was not saved: save it here.
  const saved = await t.rpc<{ ok: boolean; problems?: string[] }>('people.save', { person: { ...peter, ceiling: { seats: SEATS, permissionMode: 'full', pullRequest: 'ready' } }, expectedUpdatedAt: null });
  assert.equal(saved.ok, true, saved.problems?.join('; '));
  return t;
}
const said = async (t: Host, content: string) => {
  const m = t.send({ content });
  await until(() => t.repliesIn(m).length === 1, 8000);
  return { m, reply: t.repliesIn(m)[0]! };
};
const startOf = (t: Host, id: string) => t.rows<{ seat: string; provider: string; model: string; effort: string; moved: string | null }>('SELECT seat, provider, model, effort, moved FROM bot_starts LEFT JOIN bot_start_moves USING(request_id) WHERE request_id=?', id)[0];

test('a Neon seat starts on Neon while BB lists it; with Antigravity off it starts on its fallback, and the Started reply names the seat, the model that ran and why, in one line', async () => {
  const t = await four();
  try {
    const first = await said(t, 'Make this runway page performance faster #complex-backend');
    assert.match(first.reply, /^\*\*Started\.\*\* complex-backend → hard-backend \(gemini-4-neon-high, model default\) on your machine `host_peter`\./);
    const s = spawned(t)[0]!;
    assert.deepEqual([s.providerId, s.model, 'reasoningLevel' in s], [ANTIGRAVITY, NEON, false]);

    t.world.bb.providers.infos[ANTIGRAVITY] = { ...antigravityInfo() };
    delete (t.world.bb.providers.infos as Record<string, unknown>)[ANTIGRAVITY];
    const moved = await said(t, 'Split the batch cost ledger by lot #complex-backend');
    const line = moved.reply.split('\n')[0]!;
    assert.match(line, /^\*\*Started\.\*\* complex-backend → hard-backend, moved to claude-opus-5-5 \(high\) as its fallback 1 because acp-antigravity is not on in BB, on your machine `host_peter`\.$/);
    const f = spawned(t)[1]!;
    assert.deepEqual([f.providerId, f.model, f.reasoningLevel], ['claude-code', 'claude-opus-5-5', 'high']);
    assert.match(f.input[0]!.text!, /Seat: hard-backend, claude-code\/claude-opus-5-5 at high\./, 'the brief names what actually runs');
    assert.match(f.input[0]!.text!, /moved to claude-opus-5-5 \(high\) as its fallback 1 because acp-antigravity is not on in BB/);
    assert.deepEqual(startOf(t, moved.m), { seat: 'hard-backend', provider: 'claude-code', model: 'claude-opus-5-5', effort: 'high', moved: 'as its fallback 1 because acp-antigravity is not on in BB' });

    // Lead's fallback is Fable; a model Antigravity no longer lists falls back the same way.
    t.world.bb.providers.infos[ANTIGRAVITY] = antigravityInfo();
    t.world.bb.providers.catalog[ANTIGRAVITY] = [{ ...antigravityModels()[0]!, id: 'gemini-3', model: 'gemini-3' }];
    const lead = await said(t, 'Deliver Epic FV end to end #long-horizon');
    assert.match(lead.reply, /^\*\*Started\.\*\* long-horizon → lead, moved to claude-fable-5-2 \(high\) as its fallback 1 because BB does not list gemini-4-neon-high for acp-antigravity, on your machine `host_peter`\./);
  } finally { await t.stop(); }
});

test('Neon falls back when it is signed out or at its usage limit; a usage read that fails is not a limit', async () => {
  const t = await four();
  try {
    t.world.bb.logins.host_peter = { [ANTIGRAVITY]: 'unauthenticated' };
    assert.match((await said(t, 'Make the sync safe under concurrent writes #complex-backend')).reply, /^\*\*Started\.\*\* complex-backend → hard-backend, moved to claude-opus-5-5 \(high\) as its fallback 1 because acp-antigravity is not signed in on your machine, /);
    t.world.bb.logins.host_peter = { [ANTIGRAVITY]: 'expired' };
    assert.match((await said(t, 'Fix the METRC package sync #complex-backend')).reply, /moved to claude-opus-5-5 \(high\) as its fallback 1 because acp-antigravity is not signed in on your machine/);
    t.world.bb.logins.host_peter = {};
    t.world.bb.usage.host_peter = { [ANTIGRAVITY]: 100, 'claude-code': 40 };
    assert.match((await said(t, 'Add RLS to the new lot table #complex-backend')).reply, /moved to claude-opus-5-5 \(high\) as its fallback 1 because acp-antigravity is at its usage limit/);
    t.world.bb.usage.host_peter = { [ANTIGRAVITY]: 99 };
    assert.match((await said(t, 'Add RLS to the newer lot table #complex-backend')).reply, /^\*\*Started\.\*\* complex-backend → hard-backend \(gemini-4-neon-high, model default\)/);
    t.world.bb.usageDown = true;
    assert.match((await said(t, 'Add RLS to the third lot table #complex-backend')).reply, /^\*\*Started\.\*\* complex-backend → hard-backend \(gemini-4-neon-high, model default\)/);
    // No usage answer, and no account email from it, is kept or said anywhere.
    assert.doesNotMatch(JSON.stringify([t.http.replies(), t.logs, await t.status()]), /example\.test/);
  } finally { await t.stop(); }
});

test('a person with only Codex signed in gets a run on every bucket through the last resort, Codex\'s first model', async () => {
  const t = await four();
  try {
    t.world.bb.logins.host_peter = { 'claude-code': 'unauthenticated', [ANTIGRAVITY]: 'unauthenticated', codex: 'ready' };
    for (const [work, seat] of [['ui', 'ui-author'], ['complex-backend', 'hard-backend'], ['long-horizon', 'lead'], ['general', 'general']] as const) {
      const { m, reply } = await said(t, `Do the ${work} piece of the plan #${work}`);
      assert.match(reply.split('\n')[0]!, new RegExp(`^\\*\\*Started\\.\\*\\* ${work} → ${seat}, moved to gpt-6\\.2-astra \\(high\\) as the first model available on your machine because (claude-code|acp-antigravity) is not signed in on your machine, on your machine \`host_peter\`\\.$`), reply);
      const s = spawned(t).at(-1)!;
      assert.deepEqual([s.providerId, s.model, s.reasoningLevel, s.serviceTier], ['codex', 'gpt-6.2-astra', 'high', 'default']);
      assert.equal(startOf(t, m)!.seat, seat);
    }
    assert.equal(spawned(t).length, 4);
  } finally { await t.stop(); }
});

test('when nothing is available the start is refused plainly, naming the seat\'s login first; a typed model: never moves to another model', async () => {
  const t = await four();
  try {
    t.world.bb.logins.host_peter = { 'claude-code': 'unauthenticated', [ANTIGRAVITY]: 'unauthenticated', codex: 'unauthenticated' };
    const { reply } = await said(t, 'Rework the receiving form #ui');
    assert.match(reply, /^\*\*Not started\.\*\* This needs a Claude Code login on your BB machine: ui work runs on the ui-author seat, which uses Claude Code\. Sign in there with `claude \/login`\. No fallback and no other provider BB lists could run it\. Your machine is `host_peter`\./);
    t.world.bb.logins.host_peter = { [ANTIGRAVITY]: 'unauthenticated' };
    const typed = await said(t, 'Rework the cost ledger #complex-backend model:neon');
    assert.match(typed.reply, /^\*\*Not started\.\*\* This needs a `?acp-antigravity`? login|^\*\*Not started\.\*\* This needs a Antigravity login/);
    assert.match(typed.reply, /model: names a model, so nothing else is tried/);
    assert.equal(spawned(t).length, 0);
    // BB's provider list cannot be read: nothing is guessed.
    t.world.bb.logins.host_peter = {};
    t.world.bb.providers.beforeList = () => { throw new Error('BB is not answering'); };
    assert.match((await said(t, 'Rework the receiving list #ui')).reply, /^\*\*Not started\.\*\* BB's providers and their models could not be read/);
    assert.equal(spawned(t).length, 0);
  } finally { await t.stop(); }
});

test('two Neon starts back to back both land on Neon, and the second spawn goes out only after the first thread has started', async () => {
  const t = await four();
  try {
    t.world.bb.spawnStatus = 'starting';
    const first = await said(t, 'Make the runway page faster #complex-backend');
    assert.match(first.reply, /^\*\*Started\.\*\* complex-backend → hard-backend \(gemini-4-neon-high, model default\)/);
    t.world.bb.spawnStatus = null;
    const second = t.send({ content: 'Make the orders page faster #complex-backend' });
    await new Promise(r => setTimeout(r, 400));
    assert.equal(spawned(t).length, 1, 'the second Antigravity spawn waits while the first thread is starting');
    const run1 = t.world.bb.threads.find(x => x.id === 'thr_run1')!;
    run1.status = 'active';
    const flippedAt = performance.now();
    await until(() => t.repliesIn(second).length === 1, 8000);
    assert.equal(spawned(t).length, 2);
    assert.deepEqual(spawned(t).map(s => [s.providerId, s.model]), [[ANTIGRAVITY, NEON], [ANTIGRAVITY, NEON]]);
    assert.ok(performance.now() >= flippedAt);
    assert.match(t.repliesIn(second)[0]!, /^\*\*Started\.\*\* complex-backend → hard-backend \(gemini-4-neon-high, model default\)/, 'the wait is never a reason to fall back');
    // A Claude Code start does not wait on a starting Antigravity thread.
    t.world.bb.spawnStatus = 'starting';
    await said(t, 'Make the stock page faster #complex-backend');
    t.world.bb.spawnStatus = null;
    assert.match((await said(t, 'Rename the vendor column #general')).reply, /^\*\*Started\.\*\* general → general/);
  } finally { await t.stop(); }
});

test('the wait for a starting Antigravity thread is bounded: past it the next Neon start goes ahead on Neon', async () => {
  const t = await four({ spacingMs: 300 });
  try {
    t.world.bb.spawnStatus = 'starting';
    await said(t, 'Make the runway page faster #complex-backend');
    const { reply } = await said(t, 'Make the orders page faster #complex-backend');
    const [firstAt, secondAt] = t.world.spawnedAt!;
    assert.ok(secondAt! - firstAt! >= 290, 'the second spawn waited out the bound, counted from the first spawn');
    assert.match(reply, /^\*\*Started\.\*\* complex-backend → hard-backend \(gemini-4-neon-high, model default\)/);
    assert.deepEqual(spawned(t).map(s => s.providerId), [ANTIGRAVITY, ANTIGRAVITY]);
  } finally { await t.stop(); }
});

test('with no effort floor a seat saved at low, or at an effort only BB names, starts at it; a typed effort: below high starts too', async () => {
  const registry = registryCopy(r => { r.seats.general.effort = 'low'; r.seats['ui-author'].effort = 'ultracode'; });
  const t = await four({ registry });
  try {
    assert.match((await said(t, 'Tidy the old fixtures #general')).reply, /^\*\*Started\.\*\* general → general \(claude-opus-5-5, low\)/);
    assert.match((await said(t, 'Polish the receiving form #ui')).reply, /^\*\*Started\.\*\* ui → ui-author \(claude-opus-5-5, ultracode\)/);
    assert.match((await said(t, 'Tidy the newer fixtures #general effort:medium')).reply, /^\*\*Started\.\*\* general → general \(claude-opus-5-5, medium\)/);
    assert.deepEqual(spawned(t).map(s => s.reasoningLevel), ['low', 'ultracode', 'medium']);
  } finally { await t.stop(); }
});

// ── Review read 1 of PR #22. P1-1, class: a typed choice dropped when a start moves to another model.
// P1-2, class: an await on the single worker's path that can hold every later message for seconds. ──

test('a typed effort: is kept when the seat cannot run: only a fallback or last-resort model that takes it runs, at that effort; when none does the start is refused naming it (review read 1, P1-1)', async () => {
  // The general seat is on a model BB does not list, so every start of it moves. (A typed effort on a
  // seat off Claude Code and Codex is refused by routing, as on main, so the seat is a Claude Code one.)
  const registry = registryCopy(r => {
    r.seats.general.model = 'claude-opus-4';
    r.seats.general.fallbacks = [{ provider: 'codex', model: 'gpt-6.2-sol', effort: 'high' }, { provider: 'claude-code', model: 'claude-opus-5-5', effort: 'high' }];
  });
  const t = await four({ registry });
  try {
    // effort:low with a high fallback: the fallback takes low, so it runs at low, not at its own high.
    const low = await said(t, 'Tidy the old fixtures #general effort:low');
    assert.match(low.reply.split('\n')[0]!, /^\*\*Started\.\*\* general → general, moved to gpt-6\.2-sol \(low\) as its fallback 1 because BB does not list claude-opus-4 for claude-code, /);
    assert.deepEqual([spawned(t)[0]!.providerId, spawned(t)[0]!.model, spawned(t)[0]!.reasoningLevel], ['codex', 'gpt-6.2-sol', 'low']);
    // With no typed effort the fallback runs at its own effort.
    assert.match((await said(t, 'Tidy the older fixtures #general')).reply.split('\n')[0]!, /moved to gpt-6\.2-sol \(high\) as its fallback 1/);
    // effort:max: Codex takes no max, so the first fallback is passed over for the second, at max.
    const max = await said(t, 'Tidy the newest fixtures #general effort:max');
    assert.match(max.reply.split('\n')[0]!, /moved to claude-opus-5-5 \(max\) as its fallback 2 because BB does not list claude-opus-4 for claude-code, /);
    assert.deepEqual([spawned(t)[2]!.providerId, spawned(t)[2]!.reasoningLevel], ['claude-code', 'max']);
    // With Claude Code signed out nothing left takes max: the last resort does not pick a model at
    // another effort, and the refusal names the typed effort.
    t.world.bb.logins.host_peter = { 'claude-code': 'unauthenticated' };
    const none = await said(t, 'Tidy the vendor fixtures #general effort:max');
    assert.match(none.reply, /^\*\*Not started\.\*\* [^\n]*effort max, the effort you typed/);
    assert.equal(spawned(t).length, 3);
  } finally { await t.stop(); }
});

test('a Claude Code message sent while a Neon start waits for the Antigravity thread before it is handled and spawned at once; the waiting start goes out after, answered once (review read 1, P1-2)', async () => {
  const t = await four();
  try {
    t.world.bb.spawnStatus = 'starting';
    await said(t, 'Make the runway page faster #complex-backend');
    t.world.bb.spawnStatus = null;
    const waiting = t.send({ content: 'Make the orders page faster #complex-backend' });
    await new Promise(r => setTimeout(r, 300));
    const general = await said(t, 'Rename the vendor column #general');
    assert.match(general.reply, /^\*\*Started\.\*\* general → general \(claude-opus-5-5, high\)/);
    assert.deepEqual(spawned(t).map(s => s.providerId), [ANTIGRAVITY, 'claude-code'], 'the Claude Code start went out while the Neon one waits');
    assert.equal(t.repliesIn(waiting).length, 0, 'the waiting start has no reply yet');
    // Another message after the worker went idle: the waiting start is not taken up a second time.
    assert.match((await said(t, 'Rename the lot column #general')).reply, /^\*\*Started\.\*\* general → general/);
    t.world.bb.threads.find(x => x.id === 'thr_run1')!.status = 'active';
    await until(() => t.repliesIn(waiting).length === 1, 8000);
    assert.match(t.repliesIn(waiting)[0]!, /^\*\*Started\.\*\* complex-backend → hard-backend \(gemini-4-neon-high, model default\)/);
    assert.deepEqual(spawned(t).map(s => s.providerId), [ANTIGRAVITY, 'claude-code', 'claude-code', ANTIGRAVITY]);
    await new Promise(r => setTimeout(r, 300));
    assert.equal(t.repliesIn(waiting).length, 1, 'answered once');
  } finally { await t.stop(); }
});

test('a Neon start waiting for the one before it is given back when the plugin reloads and answered once by the next load (review read 1, P1-2)', async () => {
  const t = await four();
  try {
    t.world.bb.spawnStatus = 'starting';
    await said(t, 'Make the runway page faster #complex-backend');
    const waiting = t.send({ content: 'Make the orders page faster #complex-backend' });
    await new Promise(r => setTimeout(r, 300));
    await t.reload();
    // Handled once more by the next load, which refuses it as it refuses any request from before a
    // restart; it is neither lost nor started twice.
    await until(() => t.repliesIn(waiting).length === 1, 8000);
    assert.match(t.repliesIn(waiting)[0]!, /^\*\*Not started\.\*\* Starting runs from Discord has not been on without a break since this arrived/);
    await new Promise(r => setTimeout(r, 300));
    assert.equal(t.repliesIn(waiting).length, 1);
    assert.deepEqual(spawned(t).map(s => s.providerId), [ANTIGRAVITY]);
  } finally { await t.stop(); }
});
