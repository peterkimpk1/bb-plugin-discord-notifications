/**
 * Review read 5 of the cut (NM-3472, at c0b1f51), and Peter's decision on it (NM-3578, A): tags
 * are read only at the end of the message, what makes a start less likely counts anywhere, and
 * nothing reads Markdown. A test for each of read 5's three findings and for the rule itself, at
 * the production thresholds. `proof/cut-read5.sh` runs this file against c0b1f51 with these fakes,
 * where every test fails.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createFakePluginHost } from '@get-bb/plugin-sdk/testing';
import * as grammar from '../src/intake/parse.ts';
import { hostSetup, JEV_KEY, until, type Host } from './fakes/host.ts';

const { hasRequest, parseMessage } = grammar;
// Read here so the file loads on a commit that has no `asksDry`: there every use of it fails its test.
const asksDry = (text: string) => (grammar as unknown as { asksDry(text: string): boolean }).asksDry(text);
const setup = hostSetup(createFakePluginHost as never);
const live = () => setup(
  { discordStarts: true, startsAtOnce: 20, startsPerDay: 100, typesafeApiKey: JEV_KEY },
  { startWork: ['chore', 'ui-small'], runsAtOnce: 20, perUserDailyCap: 100, channelDailyCap: 100 },
  { live: true },
);
const stateOf = (t: Host, id: string) => t.rows<{ state: string; detail: string }>('SELECT state, detail FROM bot_messages WHERE id=?', id)[0];
/** Sends a message and waits for it to settle: its one reply, and the state it was left in. */
const reply = async (t: Host, content: string) => {
  const m = t.send({ content });
  await until(() => !['queued', 'handling', undefined].includes(stateOf(t, m)?.state), 8000).catch(() => undefined);
  await until(() => t.repliesIn(m).length >= 1).catch(() => assert.fail(`"${content}" got no reply: ${stateOf(t, m)?.state} ${stateOf(t, m)?.detail}`));
  return { m, text: t.repliesIn(m)[0]!, replies: t.repliesIn(m).length, state: stateOf(t, m)?.state };
};
/** The classifier is sure every message is a chore request, so nothing here is held back by its doubt. */
const jevSure = () => Response.json({ model: 'jev-1.14.0', answers: {
  work: { type: 'choice', choice: 'chore', confidence: 0.97, probabilities: { chore: 0.97, 'ui-small': 0.03 } },
  intent: { type: 'choice', choice: 'request', confidence: 0.97, probabilities: { request: 0.97, question: 0.02, chatter: 0.01 } },
  needs_decision: { type: 'noul', noul: 0.02 }, production: { type: 'noul', noul: 0.01 },
}, usage: { input_tokens: 40, output_tokens: 0 } });
const sure = (t: Host) => { t.http.control.respond = call => (call.path === '/v1/systemone' ? jevSure() : undefined); };
const GRAMMAR = { workKeys: ['chore', 'ui-small'], keywords: [{ word: 'css', work: 'ui-small' }] };
const STARTED = /^\*\*Started\.\*\* chore → /;
const ASKED_DRY = /^\*\*Dry run\.\*\* #dry was given, so nothing was started\./;
const TAG_PLACE = /^\*\*Dry run\.\*\* It has a tag before its end, so nothing was started\. Tags are read only at the end of the message, each one whole with a space before it: `Fix the login #chore`, not `Fix #chore the login`\./;
const NO_TAG = /^\*\*Dry run\.\*\* It carries no work tag, so nothing was started\./;
const NO_WORD = /^\*\*Dry run\.\*\* It has no word of your own\./;
const REFUSED = /^\*\*No route\.\*\* Nothing was started\./;

test('#dry counts wherever it is typed: between two links whose titles hold brackets, inside a link, a title, brackets or code, against punctuation or another token, the message is a dry run (cut read 5, P0)', async () => {
  // Read 5's input: the brackets in the two titles hid the `#dry` between them.
  const READ_5 = '[first](https://example.test/one "open [") #dry [second](https://example.test/two "close ]") Login #chore';
  const dry = [
    READ_5,
    // Between two links, with nothing odd in either.
    '[first](https://example.test/one) #dry [second](https://example.test/two) Login #chore',
    // Inside a link: its label, its destination, its title, and a title with an escaped quote.
    'Login fix [notes #dry](https://example.test/fixture) #chore',
    'Login fix [notes](https://example.test/fixture#dry) #chore',
    'Login fix [notes](https://example.test/fixture "#dry") #chore',
    'Login fix [notes](https://example.test/fixture "see \\"quoted) #dry here") #chore',
    'Login fix <https://example.test/fixture#dry> #chore',
    // Inside brackets and inside code.
    '[#dry] Login fix #chore', 'Login fix [wip #dry] #chore', 'Login [a [nested #dry] label] fix #chore',
    'Login fix `#dry` #chore', 'Login fix `one #dry two` #chore', 'Login fix\n```\n#dry\n```\n#chore', 'Login fix ```#dry``` #chore',
    // Against punctuation, emphasis, a quote mark, or another token.
    'Login fix (#dry) #chore', 'Login fix #dry, #chore', 'Login fix #dry. #chore', 'Login fix "#dry" #chore', 'Login fix **#dry** #chore', 'Login fix ~~#dry~~ #chore',
    'Login#dry fix #chore', 'Login fix see:#dry #chore', 'Login fix #chore#dry', 'Login fix #dry#chore',
    // In the run of tags at the end, before it, and first of all.
    'Login fix #chore #dry', 'Login fix #dry #chore', '#dry Login fix #chore', 'Login fix #chore project:npi-manager #dry',
    // Every spelling.
    'Login fix #DRY #chore', 'Login fix #chore #dry-run', 'Login fix #Dry-Run #chore', 'Login fix #chore #dryrun', 'Login fix #dry_run #chore', 'Login fix #dry-cleaning #chore',
  ];
  for (const text of dry) assert.equal(parseMessage(text, GRAMMAR).spec.dry, true, `"${text}" asks for a dry run`);
  for (const text of dry) assert.equal(asksDry(text), true, `"${text}" asks for a dry run`);
  // Another word that begins the same way is not `#dry`.
  for (const text of ['Login fix #drywall #chore', 'Login fix #dryer #chore', 'Login fix #dry2 #chore', 'dry run the login fix #chore', 'Login fix # dry #chore', 'Login fix #chore']) {
    assert.equal(asksDry(text), false, `"${text}" does not ask for a dry run`);
  }

  const t = await live();
  try {
    sure(t);
    for (const content of dry) {
      const r = await reply(t, content);
      assert.match(r.text, ASKED_DRY, content);
      assert.equal(r.replies, 1, content);
    }
    // Written against a key of the grammar it is still seen, and the key's value is refused before anything else is said.
    assert.equal(asksDry('Login fix project:#dry #chore'), true);
    assert.match((await reply(t, 'Login fix project:#dry #chore')).text, REFUSED);
    assert.equal(t.world.spawns.length, 0, 'no message that holds #dry anywhere started a run');
    // Control: read 5's message without its `#dry` is an ordinary request and starts.
    assert.match((await reply(t, '[first](https://example.test/one "open [") [second](https://example.test/two "close ]") Login #chore')).text, STARTED);
    assert.equal(t.world.spawns.length, 1);
  } finally { await t.stop(); }
});

test('tags are read only at the end of the message: a tag inside a link, a title with an escaped quote, brackets or code, or anywhere before the last word, is not read and starts nothing (cut read 5, P1; read 4)', async () => {
  // Every one of these holds a work tag or a specifier somewhere before its end, and none at its end.
  const before: [string, string[]][] = [
    // Read 5's input: the escaped quote and the parenthesis in the title.
    ['Login [notes](https://example.test/fixture "see \\"quoted) words #chore here")', ['#chore']],
    // Read 4's input, and the rest of its class.
    ['Login [reference #chore label](https://example.test/fixture)', ['#chore']],
    ['Login [work:chore see](https://example.test/fixture)', ['work:']],
    ['Login fix [notes](https://example.test/fixture "#chore")', ['#chore']],
    ['Login [a [nested #chore] label](https://example.test/fixture)', ['#chore']],
    ['Login [reference label](https://example.test/a(b(c)) "#chore")', ['#chore']],
    ['[wip #chore] Login fix', ['#chore']],
    ['Login fix [project:other task:NM-9 seat:codex model:opus effort:max work:chore] today', ['seat:', 'model:', 'effort:', 'project:', 'task:', 'work:']],
    ['Login fix `#chore`', ['#chore']],
    ['Login fix\n```\n#chore project:other\n```', ['#chore', 'project:']],
    // A tag in the middle, a tag first, and a tag with something written against it at the end.
    ['Fix #chore the login', ['#chore']],
    ['#chore Fix the login', ['#chore']],
    ['Fix the login #chore.', ['#chore']],
    ['Fix the login (#chore)', ['#chore']],
    ['Fix the login #chore please', ['#chore']],
    ['Fix the login #css now', ['#css']],
  ];
  for (const [text, misplaced] of before) {
    const parsed = parseMessage(text, GRAMMAR);
    assert.deepEqual(parsed.spec, { dry: false }, `"${text}" names no work, project, task or seat`);
    assert.deepEqual([...parsed.misplaced].sort(), [...misplaced].sort(), `"${text}" reports what was not read`);
    assert.equal(parsed.text, text, `"${text}" is the request, as typed`);
    assert.deepEqual(parsed.problems, [], text);
  }
  // The run of tags at the end is read, and only the run: it ends at the first token that is not a whole tag.
  const read = (text: string) => { const { spec, text: request, misplaced, problems } = parseMessage(text, GRAMMAR); return { spec, request, misplaced, problems }; };
  assert.deepEqual(read('Fix the login #chore'), { spec: { dry: false, work: 'chore', workFrom: 'tag' }, request: 'Fix the login', misplaced: [], problems: [] });
  // Several tags at the end, in any order, on any line.
  assert.deepEqual(read('Fix the login #chore project:npi-manager task:nm-7 seat:Claude model:opus effort:max'),
    { spec: { dry: false, work: 'chore', workFrom: 'tag', project: 'npi-manager', task: 'NM-7', seat: 'claude', model: 'opus', effort: 'max' }, request: 'Fix the login', misplaced: [], problems: [] });
  assert.deepEqual(read('Fix the login\ntask:NM-7\n#css').spec, { dry: false, work: 'ui-small', workFrom: 'keyword', task: 'NM-7' });
  assert.deepEqual(read('Fix the login work:chore').spec, { dry: false, work: 'chore', workFrom: 'tag' });
  // A run broken by one word: only what follows the word is read, and the tag before it is reported.
  assert.deepEqual(read('Fix the login #chore please project:npi-manager'),
    { spec: { dry: false, project: 'npi-manager' }, request: 'Fix the login #chore please', misplaced: ['#chore'], problems: [] });
  // A message that is only tags is its run and no request.
  assert.deepEqual(read('#chore project:npi-manager'), { spec: { dry: false, work: 'chore', workFrom: 'tag', project: 'npi-manager' }, request: '', misplaced: [], problems: [] });
  assert.equal(hasRequest(read('#chore project:npi-manager').request), false);
  // Everything before the run is the request, links and code included, and it is read for words as typed.
  assert.deepEqual(read('Fix [the login](https://example.test/fixture) in `auth.ts` #chore'),
    { spec: { dry: false, work: 'chore', workFrom: 'tag' }, request: 'Fix [the login](https://example.test/fixture) in `auth.ts`', misplaced: [], problems: [] });

  const t = await live();
  try {
    sure(t);
    for (const [content] of before) {
      const r = await reply(t, content);
      assert.match(r.text, TAG_PLACE, content);
      assert.match(r.text, /not read, because tags count only at the end of the message: /, content);
      assert.equal(r.replies, 1, content);
    }
    // A run broken by a word has no work tag in it, and says where the tag went.
    assert.match((await reply(t, 'Fix the login #chore please project:npi-manager')).text, TAG_PLACE);
    // Only tags: no word of the owner's own.
    for (const content of ['#chore', '#chore work:chore', 'work:chore']) assert.match((await reply(t, content)).text, NO_WORD, content);
    // No tag at all: the classifier is sure, and nothing starts.
    assert.match((await reply(t, 'Fix the login')).text, NO_TAG);
    assert.equal(t.world.spawns.length, 0, 'nothing started without a work tag at the end');
    // The same words with the tag after the last word start, whatever stands before it.
    for (const content of ['Fix the login #chore', 'Login [reference label](https://example.test/fixture) #chore', 'Fix the login in `auth.ts` work:chore', 'Fix the login\n#chore']) {
      assert.match((await reply(t, content)).text, STARTED, content);
    }
    assert.equal(t.world.spawns.length, 4);
  } finally { await t.stop(); }
});

test('a tag written against a link is not a tag, and a specifier before the end is never passed over: a link glued to project: or to #chore starts nothing (cut read 5, P1)', async () => {
  const glued = [
    // Read 5's second input: the link made `#chore` look whole.
    'Login #chore[notes](https://example.test/fixture)',
    // The same class: anything written against a tag at the end.
    'Login fix #chore[1]', 'Login fix #chore`x`', 'Login fix #chore,', 'Login fix #chore;', 'Login fix #chore!', 'Login fix #chore)', 'Login fix "#chore"', 'Login fix #chore/ui-small',
    // A specifier before the end, whole or glued, with a good work tag after it.
    'Login project:proj_other[notes](https://example.test/fixture) fix #chore',
    'Login project:proj_other fix #chore', 'Login fix (project:proj_other) #chore', 'Login [task:NM-9 notes](https://example.test/fixture) #chore', 'Login `seat:codex` fix #chore',
    'Login fix [notes](https://example.test/fixture "model:opus") #chore', 'Login fix https://example.test/?q=effort:max #chore',
  ];
  for (const text of glued) {
    const parsed = parseMessage(text, GRAMMAR);
    // Up to the first specifier case, the work tag is the one written against something: it is not read.
    if (glued.indexOf(text) < glued.indexOf('Login project:proj_other[notes](https://example.test/fixture) fix #chore')) assert.equal(parsed.spec.work, undefined, `"${text}" names no work`);
    assert.ok(parsed.misplaced.length >= 1, `"${text}" reports the tag that was not read`);
    assert.equal(parsed.spec.project, undefined, text);
    assert.equal(parsed.spec.task, undefined, text);
    assert.equal(parsed.spec.seat, undefined, text);
  }
  // A key the channel ceiling owns is refused wherever it stands, and so is a key at the end with a value it cannot have.
  const refused: [string, RegExp][] = [
    // Read 5's first input: the link made `project:proj_npi` look whole. The whole token is the value, and it cannot be read.
    ['Login #chore project:proj_npi[notes](https://example.test/fixture)', /project:proj_npi\[notes\]\(https:\/\/example\.test\/fixture\) is not a value I can read/],
    ['Login fix work:chore[notes](https://example.test/fixture)', /work:chore\[notes\]\(https:\/\/example\.test\/fixture\) is not a value I can read/],
    ['Login fix #chore project:#47', /project:#47 is not a value I can read/],
    // The same token straight before a good tag: it is where the run ended, and it is refused there too.
    ['Login project:proj_other[notes](https://example.test/fixture) #chore', /project:proj_other\[notes\]\(https:\/\/example\.test\/fixture\) is not a value I can read/],
    ['Login fix [mode:plan](https://example.test/fixture) #chore', /a message cannot set mode; the channel ceiling decides it/],
    ['Login fix `pr:ready` #chore', /a message cannot set pr; the channel ceiling decides it/],
    ['Login fix (deploy:now) #chore', /a message cannot set deploy; the channel ceiling decides it/],
    ['Login fix #chore permission:full', /a message cannot set permission; the channel ceiling decides it/],
    ['Login fix #chore task:hello', /task:hello is not a task key like NM-123/],
    ['Login [see project:other](https://example.test/fixture) #chore task:hello', /task:hello is not a task key like NM-123/],
  ];
  for (const [text, problem] of refused) {
    const parsed = parseMessage(text, GRAMMAR);
    assert.match(parsed.problems.join('\n'), problem, text);
    assert.equal(parsed.spec.project, undefined, text);
  }

  const t = await live();
  try {
    sure(t);
    for (const content of glued) {
      const r = await reply(t, content);
      assert.match(r.text, TAG_PLACE, content);
      assert.equal(r.replies, 1, content);
    }
    for (const [content, problem] of refused) {
      const r = await reply(t, content);
      assert.match(r.text, REFUSED, content);
      assert.match(r.text, problem, content);
    }
    assert.equal(t.world.spawns.length, 0, 'no tag written against something else, and no specifier before the end, started a run');
  } finally { await t.stop(); }
});

test('the floor reads the request before the tags as typed: a word in a link, in brackets or in code is the owner\'s word, and a reference is still not one (NM-3578, A)', () => {
  const request = (text: string) => parseMessage(text, GRAMMAR).text;
  // Words, wherever they were typed.
  for (const text of ['Fix the login #chore', '```\nfix the red button\n```\n#chore', '`fix the red button` #chore', '[Build log](https://example.test/logs/47) is red #chore',
    '[notes](https://example.test/fixture "see the words here") #chore', 'constructor cleanup #chore', '__proto__ toString hasOwnProperty #chore']) {
    assert.equal(hasRequest(request(text)), true, `"${text}" has a word of the owner's own`);
  }
  // Mentions, links written out and references, with the labels that name them, as read 4 confirmed.
  for (const text of ['#chore', '<@111111111111111111> #chore', 'https://example.test/logs/47 #chore', '<https://example.test/logs/47> #chore', '[Build log](https://example.test/logs/47) #chore',
    'NM-9 #chore', 'PR 47 #chore', 'Pull request:#47 #chore', 'pull request,#47 #chore', 'Issue:#47 #chore', '(PR #47) #chore', 'PR#47 #chore', '#47:pull request #chore', 'commit abc1234 #chore', 'nm 9 #chore']) {
    assert.equal(hasRequest(request(text)), false, `"${text}" has no word of the owner's own`);
  }
});

test('the skill, the README and the replies say the rule: tags at the end, opt-outs anywhere, and no Markdown is read (NM-3578, A)', () => {
  const skill = readFileSync(new URL('../skills/discord-notifications/SKILL.md', import.meta.url), 'utf8').replace(/\s+/g, ' ');
  const readme = readFileSync(new URL('../README.md', import.meta.url), 'utf8').replace(/\s+/g, ' ');
  const parser = readFileSync(new URL('../src/intake/parse.ts', import.meta.url), 'utf8');
  for (const text of [skill, readme]) {
    assert.match(text, /Tags are read only at the end of the message/);
    assert.match(text, /`Fix the login #chore`, not `Fix #chore the login`/);
    assert.match(text, /`#dry` counts wherever it is typed/);
    assert.doesNotMatch(text, /inside code, square brackets or a link is never read|taken out first|takes those spans out/i);
  }
  assert.match(skill, /The plugin does not read Markdown/);
  // The scanner is gone, not patched.
  assert.doesNotMatch(parser, /opaqueSpans|closingParenthesis|WRITTEN_LINK|TAKEN_OUT|function pieces/);
});
