/**
 * Review read 6 of the cut (NM-3472, at cc031cc), and Peter's decision on it (NM-3587, A): one fix
 * round on its four findings. A test for each, at the production thresholds, through the fake
 * Discord gateway and the fake BB service. `proof/cut-read6.sh` runs this file against cc031cc with
 * these fakes, where every test fails.
 *
 * The first finding's fix was replaced after read 7 (NM-3610, A): a message the sealer changed
 * starts nothing, so what stood inside a replaced link no longer has to be read. Its two tests
 * hold what they held, that nothing inside such a link lets a run start, by the new rule.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createFakePluginHost } from '@get-bb/plugin-sdk/testing';
import { hasRequest, parseMessage } from '../src/intake/parse.ts';
import { AK, hostSetup, JEV_KEY, registryPath, until, type Host } from './fakes/host.ts';

const setup = hostSetup(createFakePluginHost as never);
const LIMITS = { startWork: ['chore', 'ui-small'], runsAtOnce: 20, perUserDailyCap: 100, channelDailyCap: 100 };
const live = () => setup({ discordStarts: true, startsAtOnce: 20, startsPerDay: 100, typesafeApiKey: JEV_KEY }, LIMITS, { live: true });
const off = () => setup({ discordStarts: false, typesafeApiKey: JEV_KEY }, LIMITS);
const stateOf = (t: Host, id: string) => t.rows<{ state: string; detail: string }>('SELECT state, detail FROM bot_messages WHERE id=?', id)[0];
/** Sends a message and waits for it to settle: its one reply, and the state it was left in. */
const reply = async (t: Host, content: string, author?: string) => {
  const m = t.send(author ? { content, author: { id: author } } : { content });
  await until(() => !['queued', 'handling', undefined].includes(stateOf(t, m)?.state), 8000).catch(() => undefined);
  await until(() => t.repliesIn(m).length >= 1).catch(() => assert.fail(`"${content}" got no reply: ${stateOf(t, m)?.state} ${stateOf(t, m)?.detail}`));
  return { m, text: t.repliesIn(m)[0]!, replies: t.repliesIn(m).length, state: stateOf(t, m)?.state };
};
const jev = (chore: number, ui: number) => Response.json({ model: 'jev-1.14.0', answers: {
  work: { type: 'choice', choice: 'chore', confidence: chore, probabilities: { chore, 'ui-small': ui } },
  intent: { type: 'choice', choice: 'request', confidence: 0.97, probabilities: { request: 0.97, question: 0.02, chatter: 0.01 } },
  needs_decision: { type: 'noul', noul: 0.02 }, production: { type: 'noul', noul: 0.01 },
}, usage: { input_tokens: 40, output_tokens: 0 } });
/** The classifier is sure every message is a chore request, so nothing here is held back by its doubt. */
const sure = (t: Host) => { t.http.control.respond = call => (call.path === '/v1/systemone' ? jev(0.97, 0.03) : undefined); };
/** The classifier cannot tell a chore from a small UI change, so every untagged message gets the question. */
const unsure = (t: Host) => { t.http.control.respond = call => (call.path === '/v1/systemone' ? jev(0.52, 0.46) : undefined); };

const GRAMMAR = { workKeys: ['chore', 'ui-small'], keywords: [{ word: 'css', work: 'ui-small' }] };
const DRY_ALIASES = ['#dry', '#dry-run', '#dry_run', '#dryrun'];
const CEILING_KEYS = ['permission', 'permissions', 'mode', 'ceiling', 'pr', 'merge', 'deploy', 'release', 'production', 'prod', 'cap'];
const SPEC_KEYS = ['seat', 'model', 'effort', 'project', 'task', 'work'];
const STARTED = /^\*\*Started\.\*\* chore → /;
const REDACTED = /^\*\*Dry run\.\*\* This message has a link or text the bot redacts, so it cannot start a run\. Send it again without that part\./;
const TAG_PLACE = /^\*\*Dry run\.\*\* It has a tag before its end, so nothing was started\./;
const NO_WORD = /^\*\*Dry run\.\*\* It has no word of your own\./;
const REFUSED = /^\*\*No route\.\*\* Nothing was started\./;
const REFUSED_OFF = /^\*\*No route\.\*\* This bot starts nothing\./;
const DRY_OFF = /^\*\*Dry run\.\*\* This bot starts nothing\./;
/** The line every reply to a message with a tag before its end carries. */
const notRead = (...names: string[]) => new RegExp(`Not read: [^\\n]*${names.map(n => n.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('[^\\n]*')}[^\\n]*\\. Tags are read only at the end of the message, each one whole with a space before it: \`Fix the login #chore\`, not \`Fix #chore the login\`\\.`);
/** Links only this machine or BB can open: main's sealer writes a label where each stood, and everything written inside goes with it. */
const LOCAL = ['https://localhost/log', 'http://127.0.0.1:3000/log', 'http://192.168.1.20/log', 'file:///tmp/build/log', 'https://demo.getbb.app/threads/example'];

test('nothing typed inside a link the seal replaces lets a run start: a #dry, a ceiling key, a specifier key, a forbidden word or a value in a local link, with starting on and off (cut read 6, P0; NM-3610, A)', async () => {
  const hidden = [
    // Read 6's two inputs.
    'Fix login https://localhost/log#dry #chore', 'Fix login https://localhost/log?pr:none #chore',
    // Every alias in every kind of link the seal replaces, every key the channel ceiling owns, and every key of the grammar.
    ...DRY_ALIASES.flatMap(alias => LOCAL.map(link => `Fix login ${link}${alias} #chore`)),
    ...CEILING_KEYS.map((key, i) => `Fix login ${LOCAL[i % LOCAL.length]}?${key}:none #chore`),
    ...SPEC_KEYS.map((key, i) => `Fix login ${LOCAL[i % LOCAL.length]}?${key}:other #chore`),
    // A work tag, the words a Discord run may never act on, a key whose value is such a link, and the link with nothing in it.
    'Fix login https://localhost/log?#css #chore', 'Fix login https://localhost/deploy/log #chore', 'Fix login http://127.0.0.1:3000/merge #chore', 'Fix login file:///tmp/production/log #chore',
    'Fix login #chore project:https://localhost/other', 'Fix login project:proj_other?https://localhost/x #chore',
    ...LOCAL.map(link => `Fix login ${link} #chore`), ...LOCAL.map(link => `${link} #chore`),
  ];
  const t = await live();
  try {
    sure(t);
    for (const content of hidden) {
      const r = await reply(t, content);
      assert.match(r.text, REDACTED, content);
      assert.equal(r.replies, 1, content);
      // The reply is made from the sealed text: none of the link is in it.
      assert.doesNotMatch(r.text, /localhost|127\.0\.0\.1|192\.168|file:|getbb\.app/, content);
      assert.equal(t.rows<{ changed: number }>('SELECT seal_changed AS changed FROM bot_messages WHERE id=?', r.m)[0]!.changed, 1, content);
    }
    assert.equal(t.world.spawns.length, 0, 'nothing that held a replaced link started a run');
    // Control: the same message with a link anyone can open starts.
    assert.match((await reply(t, 'Fix login https://example.test/log #chore')).text, STARTED);
    assert.equal(t.world.spawns.length, 1);
  } finally { await t.stop(); }

  // With starting off the same messages route as a dry run, from the sealed text, as before.
  const o = await off();
  try {
    sure(o);
    for (const content of hidden) assert.match((await reply(o, content)).text, DRY_OFF, content);
    assert.equal(o.world.spawns.length, 0);
  } finally { await o.stop(); }
});

/** Makes BB's machine list wait: `reached` resolves once a read of it is waiting, and `release` lets every read answer. */
function hold(t: Host) {
  let release!: () => void;
  let waiting = false;
  const wait = new Promise<void>(r => { release = r; });
  t.world.bb.hostsGate = () => { waiting = true; return wait; };
  return { reached: () => until(() => waiting), release: () => { t.world.bb.hostsGate = null; release(); } };
}

test('the start gate reads the grammar again: a tag that became one while the request waited is a tag before the end, and nothing starts (cut read 6, P0)', async () => {
  const t = await live();
  try {
    sure(t);
    // `#extra` names nothing when the message arrives. While the start waits on BB, the registry gains that work type.
    const registry = JSON.parse(readFileSync(registryPath, 'utf8')) as { work: Record<string, string[]> };
    const grown = join(mkdtempSync(join(tmpdir(), 'registry-')), 'registry.json');
    writeFileSync(grown, JSON.stringify({ ...registry, work: { ...registry.work, extra: registry.work.chore } }));
    const held = hold(t);
    const m = t.send({ content: 'Fix #extra the login #chore' });
    await held.reached();
    await t.harness.behavior.setSettings({ registryPath: grown });
    held.release();
    await until(() => t.repliesIn(m).length >= 1);
    assert.match(t.repliesIn(m)[0]!, /^\*\*Not started\.\*\* It has a tag before its end, and tags are read only at the end of the message\./);
    assert.equal(t.world.spawns.length, 0);
  } finally { await t.stop(); }
});

test('a key with a space after its colon is still the key: `project: other` before the end is not read and starts nothing, and `permission: plan` is refused (cut read 6, P1)', async () => {
  const gaps = [' ', '  ', '\t', '\n'];
  for (const key of CEILING_KEYS) for (const gap of gaps) {
    const text = `Fix login ${key}:${gap}plan #chore`;
    assert.deepEqual(parseMessage(text, GRAMMAR).problems, [`a message cannot set ${key}; the channel ceiling decides it`], JSON.stringify(text));
  }
  for (const key of SPEC_KEYS) for (const gap of gaps) {
    const text = `Fix login ${key}:${gap}other #chore`;
    const parsed = parseMessage(text, GRAMMAR);
    assert.deepEqual(parsed.misplaced, [`${key}:`], JSON.stringify(text));
    assert.deepEqual(parsed.spec, { dry: false, work: 'chore', workFrom: 'tag' }, JSON.stringify(text));
  }
  // In the run at the end, a key and a value with a space between them are two tokens and neither is a tag: the run ends there.
  for (const key of SPEC_KEYS) {
    const parsed = parseMessage(`Fix login #chore ${key}: other`, GRAMMAR);
    assert.deepEqual(parsed.spec, { dry: false }, key);
    assert.deepEqual([...parsed.misplaced].sort(), ['#chore', `${key}:`].sort(), key);
  }
  // A key with nothing after it, at the end or before a tag.
  assert.deepEqual(parseMessage('Fix login #chore project:', GRAMMAR).misplaced.sort(), ['#chore', 'project:']);
  assert.deepEqual(parseMessage('Fix login project: #chore', GRAMMAR).misplaced, ['project:']);
  assert.deepEqual(parseMessage('Fix login pr:', GRAMMAR).problems, ['a message cannot set pr; the channel ceiling decides it']);
  // Only the key itself: the same letters inside a longer word, or with no colon, are words.
  for (const text of ['Fix the subproject: login #chore', 'Fix the project login #chore', 'Fix the project : login #chore', 'Reformat: the login #chore', 'Fix the upr: login #chore']) {
    const parsed = parseMessage(text, GRAMMAR);
    assert.deepEqual([parsed.problems, parsed.misplaced], [[], []], text);
  }

  const t = await live();
  try {
    sure(t);
    // Read 6's two inputs.
    assert.match((await reply(t, 'Fix login project: other #chore')).text, TAG_PLACE);
    assert.match((await reply(t, 'Fix login permission: plan #chore')).text, REFUSED);
    for (const key of SPEC_KEYS) {
      const r = await reply(t, `Fix login ${key}: other #chore`);
      assert.match(r.text, TAG_PLACE, key);
      assert.match(r.text, new RegExp(`not read, because tags count only at the end of the message: ${key}:`), key);
      assert.match((await reply(t, `Fix login #chore ${key}: other`)).text, TAG_PLACE, key);
    }
    for (const key of CEILING_KEYS) {
      const r = await reply(t, `Fix login ${key}: plan #chore`);
      assert.match(r.text, REFUSED, key);
      assert.match(r.text, new RegExp(`a message cannot set ${key}; the channel ceiling decides it`), key);
    }
    assert.equal(t.world.spawns.length, 0, 'no key with a space after its colon was passed over');
    // Control: the word without its colon is a word, and the message starts.
    assert.match((await reply(t, 'Fix login for the project #chore')).text, STARTED);
  } finally { await t.stop(); }
});

test('a short request in brackets, quotes or code has the owner\'s words in it: `[fix] #chore` starts a run, and a wrapped reference still does not (cut read 6, P1)', async () => {
  const request = (text: string) => parseMessage(text, GRAMMAR).text;
  const words = [
    // Read 6's two inputs.
    '[fix] #chore', '`Fix login` #chore',
    // Every wrapping a word is typed in.
    '"fix" #chore', '\'fix\' #chore', '(fix) #chore', '{fix} #chore', '<fix> #chore', '“fix” #chore', '«fix» #chore', '**[fix]** #chore', '```fix``` #chore', '``fix`` #chore',
    '[fix login] #chore', '["fix"] #chore', '`fix`. #chore', '[fix]: #chore', '[Fix the login](https://example.test/fixture) #chore', '[logs] [NM-9](https://example.test/t/9) #chore',
    // A link's label is the owner's text: with two words in it, the first stands apart from the link and is a word.
    '[Login page](https://example.test/fixture) #chore',
  ];
  for (const text of words) assert.equal(hasRequest(request(text)), true, `"${text}" has a word of the owner's own`);
  // A reference is no word however it is wrapped, and neither is the label beside one.
  const references = [
    '[#47] #chore', '`#47` #chore', '`NM-9` #chore', '[NM-9] #chore', '"NM-9" #chore', '[PR 47] #chore', '`PR #47` #chore', '"pull request #47" #chore', '[pull request] #47 #chore', '[v2] #chore',
    '`abc1234` #chore', '[deadbeefcafe] #chore', '[https://example.test/x] #chore', '`https://example.test/x` #chore', '[<@111111111111111111>] #chore', '[src/app/page.tsx:12] #chore',
    '[notes](https://example.test/fixture) #chore', '[`47`] #chore', '<47> #chore', '[] #chore', '`` #chore', '"" #chore',
  ];
  for (const text of references) assert.equal(hasRequest(request(text)), false, `"${text}" has no word of the owner's own`);

  const t = await live();
  try {
    sure(t);
    for (const content of words) assert.match((await reply(t, content)).text, STARTED, content);
    assert.equal(t.world.spawns.length, words.length);
    for (const content of references) assert.match((await reply(t, content)).text, NO_WORD, content);
    assert.equal(t.world.spawns.length, words.length, 'no wrapped reference started a run');
  } finally { await t.stop(); }
});

test('every reply to a message with a tag before its end says so: the question, the two routes, a refusal and a route, with starting on and off (cut read 6, P1)', async () => {
  const CSS = notRead('#css');
  const o = await off();
  try {
    unsure(o);
    // Read 6's input: the owner's question, with starting off.
    const question = await reply(o, 'Please #css fix spacing');
    assert.match(question.text, /^\*\*Which is it\?\*\* Reply in this thread with the number\./);
    assert.match(question.text, CSS);
    // The same message from someone whose answer is not read.
    const two = await reply(o, 'Please #css fix spacing', AK);
    assert.match(two.text, /^\*\*Two possible routes\.\*\*/);
    assert.match(two.text, CSS);
    // A refusal, with a tag and a key before the end.
    const refusal = await reply(o, 'Please #css fix spacing project:other pr:none');
    assert.match(refusal.text, REFUSED_OFF);
    assert.match(refusal.text, notRead('#css', 'project:'));
    // The answer to the question shows a route, and the route says it too.
    o.send({ content: '1', channel_id: question.m });
    await until(() => o.repliesIn(question.m).length === 2);
    assert.match(o.repliesIn(question.m)[1]!, /not read, because tags count only at the end of the message: #css/);
    sure(o);
    const route = await reply(o, 'Please #css fix the spacing');
    assert.match(route.text, DRY_OFF);
    assert.match(route.text, /not read, because tags count only at the end of the message: #css/);
    // A message with every tag at its end is told nothing of the kind.
    unsure(o);
    for (const content of ['Please fix the spacing', 'Please fix the spacing pr:none']) assert.doesNotMatch((await reply(o, content)).text, /Not read|not read/, content);
  } finally { await o.stop(); }

  const t = await live();
  try {
    unsure(t);
    const question = await reply(t, 'Please #css fix spacing');
    assert.match(question.text, /^\*\*Which kind of work is this\?\*\* I am not sure enough to pick, so nothing was started\./);
    assert.match(question.text, CSS);
    const two = await reply(t, 'Please #css fix spacing', AK);
    assert.match(two.text, /^\*\*Two possible routes\.\*\*/);
    assert.match(two.text, CSS);
    const refusal = await reply(t, 'Please #css fix spacing seat: codex mode: plan');
    assert.match(refusal.text, REFUSED);
    assert.match(refusal.text, notRead('#css', 'seat:'));
    sure(t);
    assert.match((await reply(t, 'Please #css fix the spacing')).text, TAG_PLACE);
    assert.equal(t.world.spawns.length, 0);
  } finally { await t.stop(); }
});

test('the skill and the README say what read 6 changed and still holds: a key is the word and its colon, a wrapped word is a word, and every reply names a tag that was not read (NM-3587, A)', () => {
  const skill = readFileSync(new URL('../skills/discord-notifications/SKILL.md', import.meta.url), 'utf8').replace(/\s+/g, ' ');
  const readme = readFileSync(new URL('../README.md', import.meta.url), 'utf8').replace(/\s+/g, ' ');
  for (const text of [skill, readme]) {
    assert.match(text, /A key is the word and its colon/);
    assert.match(text, /`project: other`/);
  }
  assert.match(skill, /`\[fix\] #chore` and "`Fix login` #chore" start a run too/);
  assert.match(skill, /Every reply to such a message says which/);
  assert.doesNotMatch(skill + readme, /checks for an instruction|is an instruction word/i);
});
