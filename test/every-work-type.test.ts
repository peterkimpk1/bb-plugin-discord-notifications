/**
 * Every Discord channel may start every work type (NM-3645, Peter 2026-12-07): channels separate
 * concerns, not work types. A channel names no work types: a new one, and one saved with an empty or
 * partial list before this, start every work type in the registry, including one added after the
 * channel was saved. Everything else that limits a start still refuses.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createFakePluginHost } from '@get-bb/plugin-sdk/testing';
import { blankChannel, type ChannelInput } from '../src/intake/channels.ts';
import { AK, hostSetup, JEV_KEY, PETER, registryPath, until, type Host } from './fakes/host.ts';

const setup = hostSetup(createFakePluginHost as never);
/** A Discord channel the new channel record reads. */
const FRESH = '123456789012345679';
const ALL_SEATS = ['ui-author', 'hard-backend', 'chores-reviews', 'lead', 'light'];
const ROOMY = { runsAtOnce: 20, perUserDailyCap: 100, channelDailyCap: 100 };
/** The work type added to the registry after the channels were saved. */
const ADDED = 'docs';

const registryCopy = () => {
  const path = join(mkdtempSync(join(tmpdir(), 'discord-registry-')), 'registry.json');
  writeFileSync(path, readFileSync(registryPath, 'utf8'));
  return path;
};
const addWork = (path: string, work: string, seats: string[]) => {
  const r = JSON.parse(readFileSync(path, 'utf8')) as { work: Record<string, string[]> };
  r.work[work] = seats;
  writeFileSync(path, JSON.stringify(r));
};
const registryWork = (path: string) => JSON.parse(readFileSync(path, 'utf8')).work as Record<string, string[]>;

/** Starting on, roomy caps, and the owner's own ceiling reaching every seat, so only the channel could refuse a work type. */
async function live(registry: string, channel: Partial<ChannelInput> = {}, settings: Record<string, string | number | boolean> = {}) {
  const t = await setup({ discordStarts: true, startsAtOnce: 50, startsPerDay: 200, registryPath: registry, ...settings }, { ...ROOMY, ceiling: { seats: ALL_SEATS, permissionMode: 'accept-edits', pullRequest: 'draft' }, ...channel }, { live: true });
  await t.setPerson(PETER, { ceiling: { seats: ALL_SEATS, permissionMode: 'full', pullRequest: 'ready' } });
  return t;
}
const stateOf = (t: Host, id: string) => t.rows<{ state: string; detail: string }>('SELECT state, detail FROM bot_messages WHERE id=?', id)[0];
const titles = (t: Host) => (t.world.spawns as { title: string }[]).map(s => s.title);
const said = async (t: Host, content: string, m: Record<string, unknown> = {}) => {
  // A message given its own id (one sent earlier, by Discord's clock) is followed by that id.
  const sent = t.send({ content, ...m });
  const id = typeof m.id === 'string' ? m.id : sent;
  await until(() => t.repliesIn(id).length >= 1, 8000).catch(() => assert.fail(`"${content}" got no reply: ${stateOf(t, id)?.state} ${stateOf(t, id)?.detail}`));
  return { id, reply: t.repliesIn(id)[0]! };
};

/**
 * Sends one tagged request for each work type in the registry and checks each single-seat one
 * started, under the channel it was sent in. Paired work is refused for its seats, never for its channel.
 */
async function startsEvery(t: Host, registry: string, channel: { name: string; discordId?: string }) {
  for (const [work, seats] of Object.entries(registryWork(registry))) {
    const before = t.world.spawns.length;
    const { reply } = await said(t, `Tidy the dashboard fixtures #${work}`, channel.discordId ? { channel_id: channel.discordId } : {});
    if (seats.length !== 1) {
      // A reason's first letter is capitalised in the reply.
      assert.match(reply, new RegExp(`^\\*\\*Not started\\.\\*\\* ${work} needs ${seats.length} seats working together; start paired work in BB\\.`, 'i'), reply);
      assert.equal(t.world.spawns.length, before);
      continue;
    }
    assert.doesNotMatch(reply, /starts no work|starts only|Channels page/, `${work}: ${reply}`);
    assert.equal(t.world.spawns.length, before + 1, `${work} started in #${channel.name}: ${reply}`);
    assert.match(titles(t).at(-1)!, new RegExp(`^Discord ${work} #${channel.name} `));
  }
}

test('a new channel, saved as the Channels page saves it, starts every registry work type, including one added to the registry after the save', async () => {
  const registry = registryCopy();
  const t = await live(registry);
  try {
    // What the page's New channel form sends, then the owner, the Discord channel and a ceiling over every seat.
    const fresh: ChannelInput = {
      ...blankChannel('fresh', 'fresh'), projectId: 'proj_npi', discordChannelId: FRESH, allowedUserIds: [PETER],
      ceiling: { seats: ALL_SEATS, permissionMode: 'accept-edits', pullRequest: 'draft' }, ...ROOMY,
    };
    assert.ok(!('startWork' in fresh), 'a new channel names no work types');
    const saved = await t.rpc<{ ok: boolean; problems?: string[]; channel?: Record<string, unknown> }>('channels.save', { channel: fresh, expectedUpdatedAt: null });
    assert.equal(saved.ok, true, saved.problems?.join('; '));
    assert.ok(!('startWork' in saved.channel!));

    addWork(registry, ADDED, ['light']);
    t.ageCaches();
    assert.ok(Object.keys(registryWork(registry)).length >= 10);
    await startsEvery(t, registry, { name: 'fresh', discordId: FRESH });
    assert.ok(titles(t).some(x => x.startsWith(`Discord ${ADDED} #fresh `)), 'the work type added after the save started');
  } finally { await t.stop(); }
});

for (const [kind, list] of [['an empty', []], ['a partial', ['ui-small']]] as const) {
  test(`a channel saved before this with ${kind} work-type list loads, shows no list, and starts every registry work type, including one added later`, async () => {
    const registry = registryCopy();
    const t = await live(registry);
    try {
      // The record as main saved it: with its own list of work types to start.
      const db = t.database();
      const row = db.prepare("SELECT body FROM intake_channels WHERE id='factory'").get() as { body: string };
      db.prepare("UPDATE intake_channels SET body=? WHERE id='factory'").run(JSON.stringify({ ...JSON.parse(row.body), startWork: list }));
      const listed = (await t.rpc<{ channels: Record<string, unknown>[] }>('channels.list')).channels.find(c => c.id === 'factory')!;
      assert.ok(!('startWork' in listed), 'the old list is not shown or kept');

      addWork(registry, ADDED, ['light']);
      t.ageCaches();
      await startsEvery(t, registry, { name: 'factory' });

      // Saved again from the page, the record no longer carries the list.
      await t.setChannel({ area: 'Factory views, saved again' });
      const body = JSON.parse((db.prepare("SELECT body FROM intake_channels WHERE id='factory'").get() as { body: string }).body) as Record<string, unknown>;
      assert.ok(!('startWork' in body));
    } finally { await t.stop(); }
  });
}

test('a save that still sends a work-type list is refused: there is no per-channel work-type setting', async () => {
  const t = await setup({}, {});
  try {
    await assert.rejects(t.saveChannel({ startWork: ['chore'] } as Partial<ChannelInput>), (e: { issues?: unknown }) => /Unrecognized key: \\?"startWork/.test(JSON.stringify(e.issues)));
    // The record is as it was: still savable, and still with no list.
    await t.setChannel({ area: 'Factory views' });
  } finally { await t.stop(); }
});

test('with every work type allowed, the ceiling, the caps, owner-only, the start window and the seal still refuse', async () => {
  const registry = registryCopy();
  const t = await live(registry, { ceiling: { seats: ['ui-author', 'chores-reviews'], permissionMode: 'accept-edits', pullRequest: 'draft' } }, { typesafeApiKey: JEV_KEY });
  try {
    // The classifier is sure every message is a chore request, so only the rules below hold a start back.
    t.http.control.respond = call => (call.path === '/v1/systemone' ? Response.json({ model: 'jev-1.14.0', answers: {
      work: { type: 'choice', choice: 'chore', confidence: 0.97, probabilities: { chore: 0.97, 'ui-small': 0.03 } },
      intent: { type: 'choice', choice: 'request', confidence: 0.97, probabilities: { request: 0.97, question: 0.02, chatter: 0.01 } },
      needs_decision: { type: 'noul', noul: 0.02 }, production: { type: 'noul', noul: 0.01 },
    }, usage: { input_tokens: 40, output_tokens: 0 } }) : undefined);
    const none = async (content: string, why: RegExp, m: Record<string, unknown> = {}) => {
      const before = t.world.spawns.length;
      const { reply } = await said(t, content, m);
      assert.match(reply, why, `${content}: ${reply}`);
      assert.equal(t.world.spawns.length, before, `${content} started nothing`);
    };
    // The ceiling: a work type whose seat the channel's ceiling does not reach has no route.
    await none('Sort the incoming bug reports #triage', /^\*\*No route\.\*\*/);
    // Owner-only.
    await none('Fix the dated marketing test #chore', /^\*\*Dry run\.\*\* Only the owner's messages start runs/, { author: { id: AK } });
    // No work tag is needed (NM-3854): a request with none of its own starts on the classifier's route, checked below like any other.
    await none('Fix the dated marketing test #dry', /^\*\*Dry run\.\*\* #dry was given/);
    // The start window: sent before starting had been on for a minute.
    await none('Fix the dated marketing test #chore', /^\*\*Not started\.\*\* It was sent before starting runs from Discord had been on for a minute/, { id: t.idSentAt(-60_000) });
    // The seal: a message it changed starts nothing.
    await none('Fix the dated marketing test, log at http://127.0.0.1:3000/log #chore', /^\*\*Dry run\.\*\* This message has a link or text the bot redacts, so it cannot start a run\./);
    // The caps: runs at once for the channel, then runs a day per person.
    await t.setChannel({ runsAtOnce: 0 });
    await none('Fix the dated marketing test #chore', /^\*\*Not started\.\*\* #factory already has 0 runs going, its most at once/);
    await t.setChannel({ runsAtOnce: 5, perUserDailyCap: 0 });
    await none('Fix the dated marketing test #chore', /^\*\*Not started\.\*\* You have used today's 0 runs in #factory/);
    // And with the caps open again, the same channel starts that work.
    await t.setChannel({ perUserDailyCap: 5 });
    const before = t.world.spawns.length;
    await said(t, 'Fix the dated marketing test #chore');
    assert.equal(t.world.spawns.length, before + 1);
  } finally { await t.stop(); }
});
