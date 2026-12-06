/**
 * Review read 6 of the cut (NM-3472, at cc031cc), and Peter's decision on it (NM-3587, A): one fix
 * round on its four findings. A test for each, at the production thresholds, through the fake
 * Discord gateway and the fake BB service. `proof/cut-read6.sh` runs this file against cc031cc with
 * these fakes, where every test fails.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createFakePluginHost } from '@get-bb/plugin-sdk/testing';
import { createSealer } from '../src/egress.ts';
import * as reading from '../src/intake/classify.ts';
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
const ASKED_DRY = /^\*\*Dry run\.\*\* #dry was given, so nothing was started\./;
const TAG_PLACE = /^\*\*Dry run\.\*\* It has a tag before its end, so nothing was started\./;
const NO_WORD = /^\*\*Dry run\.\*\* It has no word of your own\./;
const REFUSED = /^\*\*No route\.\*\* Nothing was started\./;
const REFUSED_OFF = /^\*\*No route\.\*\* This bot starts nothing\./;
const DRY_OFF = /^\*\*Dry run\.\*\* This bot starts nothing\./;
/** The line every reply to a message with a tag before its end carries. */
const notRead = (...names: string[]) => new RegExp(`Not read: [^\\n]*${names.map(n => n.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('[^\\n]*')}[^\\n]*\\. Tags are read only at the end of the message, each one whole with a space before it: \`Fix the login #chore\`, not \`Fix #chore the login\`\\.`);
/** Links only this machine or BB can open: main's sealer writes a label where each stood, and everything written inside goes with it. */
const LOCAL = ['https://localhost/log', 'http://127.0.0.1:3000/log', 'http://192.168.1.20/log', 'file:///tmp/build/log', 'https://demo.getbb.app/threads/example'];

test('what makes a start less likely is read from the message as typed: a #dry, a ceiling key, a specifier key, a forbidden word or an unreadable value inside a link the seal replaces still counts, with starting on and off (cut read 6, P0)', async () => {
  const dry = DRY_ALIASES.flatMap(alias => LOCAL.map(link => `Fix login ${link}${alias} #chore`));
  const ceiling = CEILING_KEYS.map((key, i) => [key, `Fix login ${LOCAL[i % LOCAL.length]}?${key}:none #chore`] as const);
  const misplaced = SPEC_KEYS.map((key, i) => [key, `Fix login ${LOCAL[i % LOCAL.length]}?${key}:other #chore`] as const);
  const t = await live();
  try {
    sure(t);
    const said: string[] = [];
    const ask = async (content: string, author?: string) => { const r = await reply(t, content, author); said.push(r.text); assert.equal(r.replies, 1, content); return r.text; };
    // Read 6's input, and every alias in every kind of link the seal replaces.
    assert.match(await ask('Fix login https://localhost/log#dry #chore'), ASKED_DRY);
    for (const content of dry) assert.match(await ask(content), ASKED_DRY, content);
    // Read 6's second input, and every key the channel ceiling owns.
    assert.match(await ask('Fix login https://localhost/log?pr:none #chore'), REFUSED);
    for (const [key, content] of ceiling) {
      const text = await ask(content);
      assert.match(text, REFUSED, content);
      assert.match(text, new RegExp(`a message cannot set ${key}; the channel ceiling decides it`), content);
    }
    // Every key of the grammar: it stands before the end, so it was not read, and the message starts nothing.
    for (const [key, content] of misplaced) {
      const text = await ask(content);
      assert.match(text, TAG_PLACE, content);
      assert.match(text, new RegExp(`not read, because tags count only at the end of the message: ${key}:`), content);
    }
    // The same for a work tag, for the words a Discord run may never act on, and for a key whose value the seal replaces.
    assert.match(await ask('Fix login https://localhost/log?#css #chore'), TAG_PLACE);
    for (const content of ['Fix login https://localhost/deploy/log #chore', 'Fix login http://127.0.0.1:3000/merge #chore', 'Fix login file:///tmp/production/log #chore']) {
      const text = await ask(content);
      assert.match(text, REFUSED, content);
      assert.match(text, /It asks for (?:deploy or release|merge|production)\. Merging, deploying, production, credentials and ceilings are done in BB, not from Discord\./, content);
    }
    const unreadable = await ask('Fix login #chore project:https://localhost/other');
    assert.match(unreadable, REFUSED);
    assert.match(unreadable, /project:\[local link\] is not a value I can read/);
    // A key written against a link the seal replaces: its value cannot be read in either text.
    assert.match(await ask('Fix login project:proj_other?https://localhost/x #chore'), REFUSED);
    // A link alone is no word of the owner's, whatever the seal writes in its place.
    for (const link of LOCAL) assert.match(await ask(`${link} #chore`), NO_WORD, link);
    // The owner is not the only sender these are read for.
    assert.match(await ask('Fix login https://localhost/log?pr:none #chore', AK), REFUSED);
    assert.equal(t.world.spawns.length, 0, 'nothing that was hidden inside a replaced link let a run start');
    // Whatever was read from the typed text, no reply carries any of it: each is made from the sealed text.
    for (const text of said) assert.doesNotMatch(text, /localhost|127\.0\.0\.1|192\.168|file:|getbb\.app/, text);
    // Control: the same message with nothing inside its link starts.
    for (const link of LOCAL) assert.match(await ask(`Fix login ${link} #chore`), STARTED, link);
    assert.equal(t.world.spawns.length, LOCAL.length);
  } finally { await t.stop(); }

  // With starting off the same messages are refused or flagged the same way: the reply is the one the same key gets in a link anyone can open.
  const o = await off();
  try {
    sure(o);
    for (const [key, content] of ceiling) {
      const text = (await reply(o, content)).text;
      assert.match(text, REFUSED_OFF, content);
      assert.match(text, new RegExp(`a message cannot set ${key}; the channel ceiling decides it`), content);
      assert.equal(text, (await reply(o, `Fix login https://example.test/log?${key}:none #chore`)).text, `${key}: in a local link reads as it does in a public one`);
    }
    for (const [key, content] of misplaced) {
      const text = (await reply(o, content)).text;
      assert.match(text, DRY_OFF, content);
      assert.match(text, new RegExp(`not read, because tags count only at the end of the message: ${key}:`), content);
    }
    assert.match((await reply(o, 'Fix login https://localhost/deploy/log #chore')).text, REFUSED_OFF);
    for (const content of dry) assert.match((await reply(o, content)).text, DRY_OFF, content);
    assert.equal(o.world.spawns.length, 0);
  } finally { await o.stop(); }

  // The reading itself, as both classification passes and the start gate make it (`readTwice`): the sealed text and the typed one.
  const { readTwice, TAGS_CHANGED } = reading as unknown as {
    readTwice(ctx: unknown, sealed: string, typed: string, channel: unknown): { parsed: ReturnType<typeof parseMessage>; askedDry: boolean; worded: boolean };
    TAGS_CHANGED: string;
  };
  const seal = createSealer(() => ({ secrets: [], bbHosts: ['demo.getbb.app'] }));
  const ctx = { registry: { work: { chore: [], 'ui-small': [] } }, seal };
  const twice = (typed: string) => readTwice(ctx, seal.text(typed), typed, { keywords: GRAMMAR.keywords });
  for (const content of dry) {
    assert.doesNotMatch(seal.text(content), /#dry/i, `the seal takes the #dry out of "${content}"`);
    assert.equal(twice(content).askedDry, true, content);
    assert.equal(twice(content).parsed.spec.dry, true, content);
  }
  for (const [key, content] of ceiling) assert.deepEqual(twice(content).parsed.problems, [`a message cannot set ${key}; the channel ceiling decides it`], content);
  for (const [key, content] of misplaced) assert.deepEqual(twice(content).parsed.misplaced, [`${key}:`], content);
  // A problem that quotes a typed value is sealed before it is carried.
  assert.deepEqual(twice('Fix login #chore project:https://localhost/other').parsed.problems, ['project:[local link] is not a value I can read']);
  // The tags are the sealed text's. Where the typed text reads another tag, nothing is taken from either.
  assert.deepEqual(twice('Fix login project:proj_other?https://localhost/x #chore').parsed.problems.includes(TAGS_CHANGED), false, 'a tag before the end is no tag in either text');
  assert.equal(readTwice(ctx, 'Fix login [redacted] #chore', 'Fix login project:proj_other #chore', { keywords: [] }).parsed.problems.includes(TAGS_CHANGED), true);
  assert.equal(readTwice(ctx, 'Fix login project:proj_npi #chore', 'Fix login project:proj_other #chore', { keywords: [] }).parsed.problems.includes(TAGS_CHANGED), true);
  // The floor reads the typed text: the seal's label is not the owner's word, in either text.
  assert.equal(twice('https://localhost/log #chore').worded, false);
  assert.equal(hasRequest(seal.text('https://localhost/log')), false);
  assert.equal(twice('Fix login https://localhost/log #chore').worded, true);
  // With nothing replaced, the two texts are one and the reading is the grammar's own.
  assert.deepEqual(twice('Fix the login #chore project:npi-manager').parsed, { ...parseMessage('Fix the login #chore project:npi-manager', GRAMMAR), keywordHits: [] });
});

/** Makes BB's machine list wait: `reached` resolves once a read of it is waiting, and `release` lets every read answer. */
function hold(t: Host) {
  let release!: () => void;
  let waiting = false;
  const wait = new Promise<void>(r => { release = r; });
  t.world.bb.hostsGate = () => { waiting = true; return wait; };
  return { reached: () => until(() => waiting), release: () => { t.world.bb.hostsGate = null; release(); } };
}

test('the start gate reads the message as typed again: a tag that became one while the request waited is a tag before the end, and nothing starts (cut read 6, P0)', async () => {
  const t = await live();
  try {
    sure(t);
    // `#extra` names nothing when the message arrives. While the start waits on BB, the registry gains that work type.
    const registry = JSON.parse(readFileSync(registryPath, 'utf8')) as { work: Record<string, string[]> };
    const grown = join(mkdtempSync(join(tmpdir(), 'registry-')), 'registry.json');
    writeFileSync(grown, JSON.stringify({ ...registry, work: { ...registry.work, extra: registry.work.chore } }));
    const held = hold(t);
    const m = t.send({ content: 'Fix https://localhost/log?#extra the login #chore' });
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
    // What the seal writes where a link or a secret stood.
    '[local link] #chore', '[BB link] #chore', '[local file] #chore', '[redacted] #chore', 'the [local link] #chore', 'PR [redacted] #chore',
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

test('the skill and the README say what read 6 changed: the typed text is what is checked, a key is the word and its colon, a wrapped word is a word, and every reply names a tag that was not read (NM-3587, A)', () => {
  const skill = readFileSync(new URL('../skills/discord-notifications/SKILL.md', import.meta.url), 'utf8').replace(/\s+/g, ' ');
  const readme = readFileSync(new URL('../README.md', import.meta.url), 'utf8').replace(/\s+/g, ' ');
  for (const text of [skill, readme]) {
    assert.match(text, /Whatever makes a start less likely is read from the message as it was typed/);
    assert.match(text, /A key is the word and its colon/);
    assert.match(text, /`project: other`/);
  }
  assert.match(skill, /`Fix login https:\/\/localhost\/log#dry #chore` is a dry run/);
  assert.match(skill, /`\[fix\] #chore` and "`Fix login` #chore" start a run too/);
  assert.match(skill, /Every reply to such a message says which/);
  assert.match(skill, /Every message the bot reads is held that way until it is settled/);
  // The reply the gate would give is the one sentence the first pass gives, and no reply says the floor judges the words.
  assert.doesNotMatch(skill + readme, /checks for an instruction|is an instruction word/i);
});
