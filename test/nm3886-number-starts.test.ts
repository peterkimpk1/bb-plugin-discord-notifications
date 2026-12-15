/**
 * NM-3886, part 1: the owner's typed number under "Which kind of work is this?" starts the run.
 *
 * The request stays the owner's original channel message: the start record, the thread, the card and
 * the archive are keyed by it, as for any start. The number is the message that asks for the start and
 * holds the claim. So a run starts at most once per request: across two numbers typed at once, a
 * number typed again, a crash after the spawn call, and a reload. Driven through the fake gateway,
 * the fake Discord HTTP side and the fake BB: nothing here reaches Discord or BB.
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createFakePluginHost } from '@get-bb/plugin-sdk/testing';
import { BOT_USER } from './fakes/discord.ts';
import { AK, CH, hostSetup, JEV_KEY, nextId, until, type Host } from './fakes/host.ts';

const setup = hostSetup(createFakePluginHost as never);
const live = (settings: Record<string, string | number | boolean> = {}, extra = {}) =>
  setup({ discordStarts: true, typesafeApiKey: JEV_KEY, ...settings }, {}, { live: true, ...extra });
const jev = (chore: number, ui: number) => Response.json({ model: 'jev-1.14.0', answers: {
  work: { type: 'choice', choice: 'chore', confidence: chore, probabilities: { chore, 'ui-small': ui } },
  intent: { type: 'choice', choice: 'request', confidence: 0.97, probabilities: { request: 0.97, question: 0.02, chatter: 0.01 } },
  needs_decision: { type: 'noul', noul: 0.02 }, production: { type: 'noul', noul: 0.01 },
}, usage: { input_tokens: 40, output_tokens: 0 } });
/** The classifier cannot tell a chore from a small UI change, so an untagged message gets the question. */
const unsure = (t: Host) => { t.http.control.respond = call => (call.path === '/v1/systemone' ? jev(0.52, 0.46) : undefined); };
const stateOf = (t: Host, id: string) => t.rows<{ state: string; detail: string }>('SELECT state, detail FROM bot_messages WHERE id=?', id)[0];
const settled = (t: Host, id: string) => until(() => !['queued', 'handling', undefined].includes(stateOf(t, id)?.state), 8000);
const ticks = (ms = 150) => new Promise(resolve => setTimeout(resolve, ms));
const starts = (t: Host) => t.rows<{ request_id: string; state: string; work: string; run_thread_id: string | null }>('SELECT request_id, state, work, run_thread_id FROM bot_starts');
interface SpawnArgs { title: string; providerId: string; model: string; input: { text: string }[]; pluginMetadata: { discordRequest: string } }
const spawned = (t: Host) => t.world.spawns as SpawnArgs[];

/** The owner's untagged request, and the question the bot asks under it. */
async function ask(t: Host, content = 'Tidy the login page spacing') {
  unsure(t);
  const q = t.send({ content });
  await settled(t, q);
  await until(() => t.repliesIn(q).length === 1);
  assert.equal(stateOf(t, q)!.state, 'asked');
  return q;
}
const answer = (t: Host, q: string, content: string, author?: string) => t.send({ content, channel_id: q, ...(author ? { author: { id: author } } : {}) });

test('the question says a number starts it, and the owner\'s number starts the picked work once, under the original request', async () => {
  const t = await live();
  try {
    const q = await ask(t);
    const question = t.repliesIn(q)[0]!;
    assert.match(question, /^\*\*Which kind of work is this\?\*\* I could not tell, so nothing was started\./);
    assert.match(question, /Reply with its number to start it\./);
    assert.doesNotMatch(question, /only shows the route/);
    assert.match(t.rows<{ choice: string }>('SELECT choice FROM bot_threads WHERE discord_thread_id=?', q)[0]!.choice, /"starts":true/);
    assert.equal(spawned(t).length, 0);

    const n = answer(t, q, '2');
    await settled(t, n);
    assert.equal(stateOf(t, n)!.state, 'started', stateOf(t, n)!.detail);
    assert.equal(spawned(t).length, 1);
    const args = spawned(t)[0]!;
    // The request is the original message: the run gets its words, and every record is keyed by it.
    assert.match(args.input[0]!.text, /Tidy the login page spacing/);
    assert.equal(args.pluginMetadata.discordRequest, q);
    assert.deepEqual(starts(t).map(s => [s.request_id, s.state, s.work]), [[q, 'confirmed', 'ui-small']]);
    await until(() => t.repliesIn(q).length === 2);
    assert.match(t.repliesIn(q)[1]!, /^\*\*Started\.\*\* ui-small → ui-author/);
    // The thread the question opened is the run's thread: its archive row carries the run, so its card and final reply go there.
    await until(() => t.rows('SELECT 1 FROM bot_run_archives WHERE discord_id=? AND run_id=?', q, t.world.bb.threads[0]!.id).length === 1);
    // The question is answered.
    assert.equal(t.rows<{ choice: string | null }>('SELECT choice FROM bot_threads WHERE discord_thread_id=?', q)[0]!.choice, null);

    // The number typed again starts nothing more.
    const again = answer(t, q, '1');
    await settled(t, again);
    await ticks();
    assert.equal(spawned(t).length, 1);
    assert.equal(starts(t).length, 1);
  } finally { await t.stop(); }
});

test('two numbers typed at once start one run', async () => {
  const t = await live();
  try {
    const q = await ask(t);
    // BB holds the first spawn call, so the second number is decided while the first start is still in flight.
    let release!: () => void;
    t.world.bb.hold = new Promise<void>(resolve => { release = resolve; });
    const a = answer(t, q, '1');
    const b = answer(t, q, '2');
    await until(() => spawned(t).length >= 1);
    await ticks(200);
    release();
    await settled(t, a);
    await settled(t, b);
    await ticks();
    assert.equal(spawned(t).length, 1);
    assert.deepEqual(starts(t).map(s => [s.request_id, s.state]), [[q, 'confirmed']]);
  } finally { await t.stop(); }
});

test('a crash after the spawn call starts nothing again: the number handled again reads BB', async () => {
  const t = await live();
  let dead: (() => Promise<void>) | undefined;
  try {
    const q = await ask(t);
    // BB creates the thread and never answers.
    t.world.bb.spawn = 'hang';
    const n = answer(t, q, '1');
    await until(() => spawned(t).length === 1);
    assert.deepEqual(starts(t).map(s => [s.request_id, s.state]), [[q, 'sent']]);
    // The owner cannot clear a start while the number that made it is still being handled.
    assert.match(await t.cli(['clear-start', q]), /still being made/);
    assert.deepEqual(starts(t).map(s => s.state), ['sent']);
    t.world.bb.spawn = 'ok';
    dead = await t.crash();
    await settled(t, n);
    assert.equal(stateOf(t, n)!.state, 'started', stateOf(t, n)!.detail);
    assert.equal(spawned(t).length, 1, 'no second spawn call');
    assert.deepEqual(starts(t).map(s => [s.request_id, s.state, s.run_thread_id]), [[q, 'confirmed', t.world.bb.threads[0]!.id]]);
    assert.equal(t.rows<{ choice: string | null }>('SELECT choice FROM bot_threads WHERE discord_thread_id=?', q)[0]!.choice, null);
  } finally { await dead?.(); await t.stop(); }
});

test('after a reload the number starts nothing and says to send the request again', async () => {
  const t = await live();
  try {
    const q = await ask(t);
    await t.restart();
    await t.online();
    await t.pastSlack();
    unsure(t);
    const n = answer(t, q, '1');
    await settled(t, n);
    assert.equal(stateOf(t, n)!.state, 'refused', stateOf(t, n)!.detail);
    await until(() => t.repliesIn(q).length === 2);
    assert.match(t.repliesIn(q)[1]!, /^\*\*Not started\.\*\*[\s\S]*send it again/);
    assert.equal(spawned(t).length, 0);
    assert.deepEqual(starts(t), []);
  } finally { await t.stop(); }
});

test('only the owner\'s own number counts: someone else\'s starts nothing and gets no reply', async () => {
  const t = await live();
  try {
    const q = await ask(t);
    const n = answer(t, q, '1', AK);
    await ticks(300);
    assert.equal(spawned(t).length, 0);
    assert.equal(t.repliesIn(q).length, 1, 'nothing was said to it');
    assert.ok(!stateOf(t, n) || stateOf(t, n)!.state === 'ignored');
    // The owner's number still starts it.
    const mine = answer(t, q, '1');
    await settled(t, mine);
    assert.equal(stateOf(t, mine)!.state, 'started', stateOf(t, mine)!.detail);
    assert.equal(spawned(t).length, 1);
  } finally { await t.stop(); }
});

test('a number that is not an option, and a request the seal changed, start nothing', async () => {
  const t = await live();
  try {
    const q = await ask(t);
    const miss = answer(t, q, '7');
    await settled(t, miss);
    assert.equal(stateOf(t, miss)!.state, 'asked');
    assert.equal(spawned(t).length, 0);

    // What the seal took out of the request could have been what stops a start: its question says
    // the answer starts nothing, and the number starts nothing.
    const sealed = await ask(t, 'Tidy the login page spacing https://localhost/log');
    assert.match(t.repliesIn(sealed)[0]!, /Your answer shows the route and starts nothing\./);
    const n = answer(t, sealed, '1');
    await settled(t, n);
    await until(() => t.repliesIn(sealed).length === 2);
    assert.match(t.repliesIn(sealed)[1]!, /^\*\*Dry run\.\*\* A reply in a thread starts nothing/);
    assert.equal(spawned(t).length, 0);
    assert.deepEqual(starts(t), []);
  } finally { await t.stop(); }
});

test('with starting off the answer is a dry run, as before', async () => {
  const t = await setup({ discordStarts: false, typesafeApiKey: JEV_KEY });
  try {
    unsure(t);
    const q = t.send({ content: 'Tidy the login page spacing' });
    await settled(t, q);
    await until(() => t.repliesIn(q).length === 1);
    assert.match(t.repliesIn(q)[0]!, /starts nothing/);
    const n = answer(t, q, '1');
    await settled(t, n);
    await until(() => t.repliesIn(q).length === 2);
    assert.match(t.repliesIn(q)[1]!, /^\*\*Dry run\.\*\* This bot starts nothing\./);
  } finally { await t.stop(); }
});

// Review read 1 of this change, P0: a pick reads the stored request without the roles it mentioned,
// so a work-type role before the end, which stops a start, was not seen again when a number answered.
test('a number never starts a request whose question said its answer starts nothing: a work-type role before the end', async () => {
  const GUILD = '710000000000000001';
  const BOT_ROLE = '710000000000000002';
  const bit = (n: number) => 1n << BigInt(n);
  interface Role { id: string; name: string; position: number; mentionable: boolean; managed: boolean; permissions: string }
  const t = await live({}, { rolesTickMs: 20 });
  try {
    const roles: Role[] = [
      { id: GUILD, name: '@everyone', position: 0, mentionable: false, managed: false, permissions: String(bit(10) | bit(16) | bit(35) | bit(38) | bit(6)) },
      { id: BOT_ROLE, name: 'factory-bot', position: 10, mentionable: false, managed: true, permissions: String(bit(28)) },
    ];
    const asGateway = (r: Role) => ({ id: r.id, name: r.name, permissions: r.permissions, position: r.position, managed: r.managed, ...(r.id === BOT_ROLE ? { tags: { bot_id: BOT_USER.id } } : {}) });
    // The bot makes one role per work type, as it does in a server that lets it; the classifier is unsure.
    t.http.control.respond = call => {
      if (call.path === '/v1/systemone') return jev(0.52, 0.46);
      if (!/^\/guilds\/\d+\/(roles|members)/.test(call.path)) return undefined;
      if (call.method === 'GET') return Response.json(roles);
      if (call.method === 'POST' && /^\/guilds\/\d+\/roles$/.test(call.path)) {
        const role: Role = { id: nextId(), name: String((call.body as { name: string }).name), position: 1, mentionable: true, managed: false, permissions: '0' };
        roles.push(role);
        t.gw.dispatch('GUILD_ROLE_CREATE', { guild_id: GUILD, role: asGateway(role) });
        return Response.json(role);
      }
      return Response.json({ message: 'no' }, { status: 403 });
    };
    t.gw.dispatch('GUILD_CREATE', { id: GUILD, name: 'Acme', owner_id: '710000000000000009', roles: roles.map(asGateway), channels: [{ id: CH, type: 0, name: 'factory', position: 0 }], members: [{ user: { id: BOT_USER.id }, roles: [BOT_ROLE] }] });
    await until(() => roles.some(r => r.name === 'chore'), 8000);
    const chore = roles.find(r => r.name === 'chore')!.id;

    const q = t.send({ content: `<@&${chore}> Tidy the login page spacing`, mention_roles: [chore], guild_id: GUILD });
    await settled(t, q);
    await until(() => t.repliesIn(q).length === 1);
    assert.match(t.repliesIn(q)[0]!, /Your answer shows the route and starts nothing\./);
    assert.doesNotMatch(t.repliesIn(q)[0]!, /to start it/);
    assert.doesNotMatch(t.rows<{ choice: string }>('SELECT choice FROM bot_threads WHERE discord_thread_id=?', q)[0]!.choice, /"starts"/);
    const n = answer(t, q, '2');
    await settled(t, n);
    await until(() => t.repliesIn(q).length === 2);
    assert.match(t.repliesIn(q)[1]!, /^\*\*Dry run\.\*\* A reply in a thread starts nothing/);
    assert.equal(spawned(t).length, 0);
    assert.deepEqual(starts(t), []);
  } finally { await t.stop(); }
});
