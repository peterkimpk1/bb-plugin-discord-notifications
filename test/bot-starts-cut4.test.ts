/**
 * Review read 4 of the cut (NM-3472, at 5eadfcc), and Peter's decision on it (NM-3574, A): a test
 * for each finding, at the production thresholds and for the whole class the finding belongs to.
 * `proof/cut-read4.sh` runs this file against 5eadfcc with these fakes, where the first three tests
 * fail. The finding about an exit seen after the deadline is in `test/host-command.test.ts`, and
 * what the workspace does with such a result is in `test/workspace.test.ts`.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createFakePluginHost } from '@get-bb/plugin-sdk/testing';
import { hasRequest, parseMessage } from '../src/intake/parse.ts';
import { hostSetup, JEV_KEY, until, type Host } from './fakes/host.ts';

const setup = hostSetup(createFakePluginHost as never);
const live = () => setup(
  { discordStarts: true, startsAtOnce: 20, startsPerDay: 60, typesafeApiKey: JEV_KEY },
  { startWork: ['chore', 'ui-small'], runsAtOnce: 20, perUserDailyCap: 60, channelDailyCap: 60 },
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
const NO_TAG = /^\*\*Dry run\.\*\* It carries no work tag, so nothing was started\./;
const NO_WORD = /^\*\*Dry run\.\*\* It has no word of your own\./;

test('a tag or a specifier inside a link, square brackets or code is never read: a link label that holds #chore starts nothing, and the same tag typed outside the link does (cut read 4, P1)', async () => {
  // Nothing in these is a tag or a specifier of the message: each stands inside a link, brackets or code.
  const inside = [
    // Read 4's input.
    'Login [reference #chore label](https://example.test/fixture)',
    'Login [see work:chore](https://example.test/fixture)',
    'Login fix [notes](https://example.test/fixture "#chore")',
    'Login fix [notes](<https://example.test/fixture> \'work:chore\')',
    'Login [a [nested #chore] label](https://example.test/fixture)',
    'Login [reference label](https://example.test/fixture (see #chore))',
    'Login [reference label](https://example.test/a(b(c)) "#chore")',
    'Login [reference label](https://example.test/fixture "closes) early #chore")',
    'Login [reference label](https://example.test/fixture \'it (was) here) work:chore\')',
    '[wip #chore] Login fix',
    'Login fix [#dry project:other task:NM-9 seat:codex model:opus effort:max work:chore]',
    'Login fix `#chore`',
    'Login fix `work:chore #dry project:other`',
    'Login fix\n```\n#chore project:other\n```',
    'Login fix https://example.test/fixture#chore <https://example.test/fixture#chore>',
  ];
  for (const text of inside) {
    const parsed = parseMessage(text, GRAMMAR);
    assert.deepEqual(parsed.spec, { dry: false }, `"${text}" names no work, project, task or seat, and is not dry`);
    assert.deepEqual(parsed.problems, [], text);
    assert.equal(parsed.text, text, `"${text}" is kept as typed`);
  }
  // The same tags in the message's own text are read, wherever a link, brackets or code stands beside them.
  for (const [text, kept] of [
    ['Login [reference label](https://example.test/fixture) #chore', 'Login [reference label](https://example.test/fixture)'],
    ['#chore Login [reference #ui-small label](https://example.test/fixture)', 'Login [reference #ui-small label](https://example.test/fixture)'],
    ['Login `fix()` #chore', 'Login `fix()`'],
    ['Login [unclosed #chore', 'Login [unclosed'],
    // A parenthesis that does not follow a closing bracket directly is the owner's own text.
    ['Login [reference label] (see the log) #chore', 'Login [reference label] (see the log)'],
    ['Login [reference label](https://example.test/fixture) (see #chore)', 'Login [reference label](https://example.test/fixture) (see'],
  ] as const) {
    const parsed = parseMessage(text, GRAMMAR);
    assert.equal(parsed.spec.work, 'chore', text);
    assert.equal(parsed.text, kept, text);
  }
  // A key written straight against a link, brackets or code has a value that is never read. It is refused, not passed over.
  for (const [text, problem] of [
    ['Login fix #chore project:[other](https://example.test/fixture)', /^project: is followed by code, brackets or a link/],
    ['Login fix #chore seat:`codex`', /^seat: is followed by code, brackets or a link/],
    ['Login fix #chore task:[NM-9]', /^task: is followed by code, brackets or a link/],
    ['Login fix #chore mode:[plan]', /^a message cannot set mode; the channel ceiling decides it$/],
  ] as const) {
    const parsed = parseMessage(text, GRAMMAR);
    assert.equal(parsed.problems.length, 1, text);
    assert.match(parsed.problems[0]!, problem, text);
  }

  const t = await live();
  try {
    sure(t);
    for (const content of [inside[0]!, inside[2]!, inside[4]!, inside[6]!, 'Login fix `#chore`', 'Login fix\n```\n#chore\n```']) {
      const r = await reply(t, content);
      assert.match(r.text, NO_TAG, content);
      assert.equal(r.replies, 1, content);
    }
    assert.equal(t.world.spawns.length, 0, 'no tag inside a link, brackets or code started a run');
    // A specifier inside a link does not send the run anywhere: the tag outside it starts the channel's own project.
    const outside = await reply(t, 'Login [reference label project:proj_other #dry](https://example.test/fixture) #chore');
    assert.match(outside.text, /^\*\*Started\.\*\* chore → /);
    assert.equal(t.world.spawns.length, 1);
    // And a key cut short by a link starts nothing.
    const cut = await reply(t, 'Login fix #chore project:[other](https://example.test/fixture)');
    assert.doesNotMatch(cut.text, /^\*\*Started\.\*\*/);
    assert.match(cut.text, /project: is followed by code, brackets or a link/);
    assert.equal(t.world.spawns.length, 1);
  } finally { await t.stop(); }
});

test('a label written against its reference is part of the reference, whatever joins them: Pull request:#47 with a tag starts nothing, and neither does a link whose title holds words (cut read 4, P1, still open from read 3)', async () => {
  const nothing = [
    // Read 4's input, and the same two-word label joined to its number every other way.
    'Pull request:#47', 'pull request,#47', 'Pull request(#47)', 'Pull request#47', 'pull requests:#47-#49', 'Pull request/PR 47', 'Merge\nrequest:#4', 'merge request:!4',
    'the pull request:#47', 'GitHub pull request:#47', '#47:pull request', '#47/merge requests',
    // One-word labels, joined the same ways.
    'Issue:#47', 'issue:47', 'PR:#47', 'PR#47', 'PR(#47)', 'PR,#47', '(PR #47)', '(PR:#47)', 'the PR:#47', 'PR:#47 and issue:#48', 'commit:abc1234',
    // A link is taken out whole, with its destination and its title; so is anything in square brackets, and code.
    '[Fix the login](https://example.test/47)', '[Fix the login](https://example.test/47 "Fix the login")', '[Fix the login](<https://example.test/47> \'Fix the login\')',
    '[a [nested] label](https://example.test/47)', '[Fix the login]', 'PR [Fix the login](https://example.test/47 "Fix the login")', '`Fix the login` [Fix the login]',
  ];
  for (const text of nothing) assert.equal(hasRequest(text), false, `"${text}" has no word of the owner's own`);
  const words = [
    'Pull request:#47 Login fix', 'Login fix, pull request:#47', 'PR:#47 Login fix', 'Login [reference label](https://example.test/fixture)', '[Build log](https://example.test/logs/47) is red',
    'pull the request:#47', 'Pull requests are slow', 'pull request', 'request:#47 pull',
  ];
  for (const text of words) assert.equal(hasRequest(text), true, `"${text}" has a word of the owner's own`);

  const t = await live();
  try {
    sure(t);
    for (const content of ['Pull request:#47 #chore', 'pull request,#47 #chore', 'Pull request(#47) #chore', 'Pull request#47 #chore', 'Issue:#47 #chore', '(PR #47) #chore', 'PR#47 #chore', 'PR,#47 #chore', '#47:pull request #chore',
      '[Fix the login](https://example.test/47 "Fix the login") #chore']) {
      const r = await reply(t, content);
      assert.match(r.text, NO_WORD, content);
      assert.equal(r.replies, 1, content);
    }
    // `pr:` is a key the channel ceiling owns, as on main: `PR:#47` is refused by the grammar before the floor is asked.
    const ceiling = await reply(t, 'PR:#47 #chore');
    assert.match(ceiling.text, /a message cannot set pr; the channel ceiling decides it/);
    assert.doesNotMatch(ceiling.text, /^\*\*Started\.\*\*/);
    assert.equal(t.world.spawns.length, 0, 'no reference started a run, however its label was joined to it');
    // The same reference with a title of the owner's own starts, as before.
    assert.match((await reply(t, 'Pull request:#47 Login fix #chore')).text, /^\*\*Started\.\*\* chore → /);
    assert.equal(t.world.spawns.length, 1);
  } finally { await t.stop(); }
});

test('a word every object inherits is a word like any other: constructor, toString, __proto__ and hasOwnProperty in a request, a tag or a specifier never throw and never name a work type or a seat (cut read 4, P1)', async () => {
  const INHERITED = ['constructor', 'toString', '__proto__', 'hasOwnProperty', 'valueOf', 'isPrototypeOf', '__defineGetter__'];
  // The floor: first word, later word, and beside a label or a reference.
  for (const word of INHERITED) {
    for (const text of [word, `${word} cleanup`, `cleanup ${word}`, `Login ${word} fix`, `${word} request #47 fix`, `pull ${word}`, `${word} ${word}`]) {
      assert.equal(hasRequest(text), true, `"${text}" has a word of the owner's own`);
    }
    // After the first half of a two-word label it is still not the second half.
    assert.equal(hasRequest(`pull ${word} #47`), true, word);
    assert.equal(parseMessage(`Login fix #${word}`, GRAMMAR).spec.work, undefined, `#${word} is no work tag`);
  }

  const t = await live();
  try {
    sure(t);
    // Read 4's input, and each word first and later: an ordinary request, started.
    const requests = ['constructor cleanup #chore', 'cleanup constructor #chore', 'toString cleanup #chore', 'cleanup toString #chore', '__proto__ cleanup #chore', 'cleanup __proto__ #chore',
      'hasOwnProperty cleanup #chore', 'cleanup hasOwnProperty #chore', 'toString __proto__ hasOwnProperty constructor #chore'];
    for (const content of requests) {
      const r = await reply(t, content);
      assert.match(r.text, /^\*\*Started\.\*\* chore → /, content);
      assert.equal(r.state, 'started', content);
    }
    assert.equal(t.world.spawns.length, requests.length);
    // As a work type or a seat the word names nothing: one reply that says so, and no start.
    for (const word of ['constructor', '__proto__', 'toString', 'hasOwnProperty']) {
      for (const [content, why] of [
        // The reply is Markdown, where `__proto__` shows as a bold `proto`.
        [`Login fix work:${word}`, new RegExp(`work (${word}|\\*\\*${word.replaceAll('_', '')}\\*\\*) is not in the registry`, 'i')],
        [`Login fix #chore seat:${word}`, new RegExp(`seat (${word}|\\*\\*${word.replaceAll('_', '')}\\*\\*) is not in the registry`, 'i')],
      ] as const) {
        const r = await reply(t, content);
        assert.match(r.text, why, content);
        assert.doesNotMatch(r.text, /^\*\*Started\.\*\*/, content);
        assert.equal(r.replies, 1, content);
        assert.notEqual(r.state, 'failed', `${content}: answered, not crashed (${stateOf(t, r.m)?.detail})`);
      }
      // As a hashtag it is no work tag: the message carries none.
      assert.match((await reply(t, `Login fix #${word}`)).text, NO_TAG, word);
    }
    assert.equal(t.world.spawns.length, requests.length, 'no inherited word named a work type or a seat');
    assert.deepEqual(t.rows<{ n: number }>("SELECT COUNT(*) AS n FROM bot_messages WHERE state='failed'"), [{ n: 0 }], 'no message failed');
  } finally { await t.stop(); }
});

test('no table keyed by a word from a message, a setting or another system is read through its prototype (cut read 4, P1, the class)', async () => {
  const { own } = await import('../src/own.ts');
  const { checkDispatch, shapeOf, floorFor, validateRegistry } = await import('../src/intake/registry.ts');
  const { loginProblem } = await import('../src/bot/logins.ts');
  const table = { chore: 1 };
  for (const key of ['constructor', 'toString', '__proto__', 'hasOwnProperty', 'valueOf']) {
    assert.equal(own(table, key), undefined, key);
    assert.equal(own(undefined, key), undefined, key);
  }
  assert.equal(own(table, 'chore'), 1);
  // A table that does hold such a key gives its own entry.
  assert.equal(own(JSON.parse('{"__proto__":2,"constructor":3}') as Record<string, number>, '__proto__'), 2);

  const reg = {
    version: 1, effortOrder: ['high', 'max'], pools: { claude: 'Claude' },
    seats: { claude: { provider: 'claude-code', model: 'opus', effort: 'high', pool: 'claude', subagents: false as const } },
    work: { chore: ['claude'] },
  };
  for (const word of ['constructor', '__proto__', 'toString']) {
    assert.deepEqual(checkDispatch(reg, word, 'chore', 'opus', 'high'), [`seat ${word} is not in the registry`]);
    assert.deepEqual(checkDispatch(reg, 'claude', word, 'opus', 'high'), [`work ${word} is not in the registry`]);
    assert.equal(shapeOf(reg, word, word), 'one-thread');
    assert.equal(floorFor({ ...reg, effortFloorByWork: { chore: 'max' } }, word), null);
    // A registry that names a pool, a seat or a work type it does not hold is refused, whatever the name.
    assert.ok(validateRegistry({ ...reg, seats: { claude: { ...reg.seats.claude, pool: word } } }).some(p => p.includes(`unknown pool ${word}`)), word);
    assert.ok(validateRegistry({ ...reg, work: { chore: [word] } }).some(p => p.includes(`seat ${word} does not exist`)), word);
    assert.ok(validateRegistry({ ...reg, effortByWork: { [word]: 'high' } }).some(p => p.includes('work does not exist')), word);
    assert.match(loginProblem(null, { provider: word, seat: 'claude', work: 'chore' }) ?? '', /which uses its provider/, word);
  }
  // And nothing in the plugin's source asks a table with `in`, where the answer includes what the table inherits.
  const sources = ['src/intake/parse.ts', 'src/intake/registry.ts', 'src/intake/route.ts', 'src/intake/classify.ts', 'src/bot/intake.ts', 'src/bot/starts.ts', 'src/bot/logins.ts', 'src/bot/workspace.ts'];
  for (const path of sources) {
    const code = readFileSync(new URL(`../${path}`, import.meta.url), 'utf8').split('\n').filter(line => !/^\s*(\*|\/\/|\/\*)/.test(line)).join('\n');
    assert.doesNotMatch(code, /\b\w+\)? in (?:reg\.|LABEL|KNOWN|[a-z]+\.(?:work|seats|pools)\b)/, `${path} asks a table with "in"`);
    assert.doesNotMatch(code, /\b(?:reg|registry|r)\.(?:work|seats|pools|effortByWork|effortFloorByWork)\??\.?\[/, `${path} reads a registry table by index`);
  }
});

test('the skill and the README say what the tokenizer and the command runner do (cut read 4)', () => {
  const skill = readFileSync(new URL('../skills/discord-notifications/SKILL.md', import.meta.url), 'utf8').replace(/\s+/g, ' ');
  const readme = readFileSync(new URL('../README.md', import.meta.url), 'utf8').replace(/\s+/g, ' ');
  assert.match(skill, /A tag or a specifier inside code, square brackets or a link is never read/);
  assert.match(skill, /an exit the plugin sees after the deadline is a timeout, whatever its exit code/i);
  assert.match(readme, /inside code, square brackets or a link/);
  for (const text of [skill, readme]) assert.doesNotMatch(text, /used as an instruction|instruction position|read as an instruction|says what to do/i);
});
