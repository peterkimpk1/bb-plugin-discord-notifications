/**
 * Review read 7 of the cut (NM-3472, at dd112c9), and Peter's decision on it (NM-3610, A): a
 * message the sealer changed never starts a run, refusals name only the key, and the two-copy
 * reading and the typed-text map are removed. A test for each of read 7's seven findings and for
 * the rule, at the production thresholds, through the fake Discord gateway and the fake BB service.
 * `proof/cut-read7.sh` runs this file against dd112c9 with these fakes, where every test fails.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createFakePluginHost } from '@get-bb/plugin-sdk/testing';
import { MIGRATIONS } from '../src/db.ts';
import { hasRequest, parseMessage } from '../src/intake/parse.ts';
import { AK, BOT_TOKEN, hostSetup, JEV_KEY, until, type Host } from './fakes/host.ts';

const setup = hostSetup(createFakePluginHost as never);
const LIMITS = { startWork: ['chore', 'ui-small'], runsAtOnce: 20, perUserDailyCap: 100, channelDailyCap: 100 };
const live = (settings: Record<string, string | number | boolean> = {}) => setup({ discordStarts: true, startsAtOnce: 20, startsPerDay: 100, typesafeApiKey: JEV_KEY, ...settings }, LIMITS, { live: true });
const off = () => setup({ discordStarts: false, typesafeApiKey: JEV_KEY }, LIMITS);
const stateOf = (t: Host, id: string) => t.rows<{ state: string; detail: string }>('SELECT state, detail FROM bot_messages WHERE id=?', id)[0];
const changedOf = (t: Host, id: string) => t.rows<{ changed: number | null }>('SELECT seal_changed AS changed FROM bot_messages WHERE id=?', id)[0]!.changed;
const settled = (t: Host, id: string) => until(() => !['queued', 'handling', undefined].includes(stateOf(t, id)?.state), 8000);
/** Sends a message and waits for it to settle: its one reply, and the state it was left in. */
const reply = async (t: Host, content: string, author?: string) => {
  const m = t.send(author ? { content, author: { id: author } } : { content });
  await settled(t, m).catch(() => undefined);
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
/**
 * Every sentence and name the plugin wrote: each Discord call (replies and thread names), each log
 * line, what the ledger says of each message (the grammar's problems, what was not read, why it was
 * routed or refused) and how each message settled. Not the stored message and its parsed tags,
 * which the ledger keeps as data, sealed.
 */
const written = (t: Host) => JSON.stringify([
  t.http.calls.filter(c => c.host === 'discord.com').map(c => c.body ?? null), t.logs,
  t.rows<{ parse: string; outcome: string; title: string | null }>('SELECT parse, outcome, title FROM intake_messages').map(r => {
    const parse = JSON.parse(r.parse) as { problems: string[]; misplaced?: string[] };
    return [parse.problems, parse.misplaced, (JSON.parse(r.outcome) as { why?: string[] }).why, r.title];
  }),
  t.rows('SELECT state, detail FROM bot_messages'),
]);
/** Makes BB's machine list wait: `reached` resolves once a read of it is waiting, and `release` lets every read answer. */
function hold(t: Host) {
  let release!: () => void;
  let waiting = false;
  const wait = new Promise<void>(r => { release = r; });
  t.world.bb.hostsGate = () => { waiting = true; return wait; };
  return { reached: () => until(() => waiting), release: () => { t.world.bb.hostsGate = null; release(); } };
}

const GRAMMAR = { workKeys: ['chore', 'ui-small'], keywords: [{ word: 'css', work: 'ui-small' }] };
const STARTED = /^\*\*Started\.\*\* chore → /;
const SAID = 'This message has a link or text the bot redacts, so it cannot start a run. Send it again without that part.';
const REDACTED = new RegExp(`^\\*\\*Dry run\\.\\*\\* ${SAID.replace(/[.]/g, '\\.')}`);
const NO_WORD = /^\*\*Dry run\.\*\* It has no word of your own\./;
const REFUSED = /^\*\*No route\.\*\* Nothing was started\./;
const DRY_OFF = /^\*\*Dry run\.\*\* This bot starts nothing\./;
const NOT_READ = (...names: string[]) => new RegExp(`\\n\\nNot read: ${names.join(', ')}\\. Tags are read only at the end of the message, each one whole with a space before it: \`Fix the login #chore\`, not \`Fix #chore the login\`\\.`);

test('a message the sealer changed never starts a run, whatever it changed: the reply is fixed words, and the same message without that part starts (NM-3610, A; cut read 7)', async () => {
  const t = await live();
  try {
    sure(t);
    const changed = [
      // A link only this machine or BB opens, with and without a `#dry` inside it.
      'Fix login https://localhost/log#dry #chore', 'Fix login https://localhost/log #chore', 'Fix login http://127.0.0.1:3000/log #chore', 'Fix login http://192.168.1.20/log #chore',
      'Fix login file:///tmp/build/log #chore', 'Fix login https://demo.getbb.app/threads/example #chore', 'Fix login demo.getbb.app/threads/example #chore',
      // A credential by its shape, a home path, a signed link, and a secret the plugin is configured with.
      'Fix login with Bearer abcdefghijklmnop0123456789 #chore', 'Fix login https://user:fixturepass@example.test/log #chore',
      'Fix login in /Users/peter/notes/todo.md #chore', 'Fix login https://cdn.discordapp.com/attachments/1/2/build.zip?ex=65f0&is=65e0&hm=0f1e2d3c4b5a69788796a5b4c3d2e1f0 #chore',
      `Fix login ${JEV_KEY} #chore`, `Fix login ${BOT_TOKEN} #chore`,
    ];
    for (const content of changed) {
      const r = await reply(t, content);
      assert.match(r.text, REDACTED, content);
      assert.equal(r.replies, 1, content);
      assert.equal(changedOf(t, r.m), 1, `"${content}" is recorded as changed`);
    }
    // Read 7's inputs, and the same with no tag after the word: a value after a credential word is taken out. The word
    // itself is one a Discord run may never act on, so these are refused before any route is shown.
    for (const content of ['Fix login #chore password: task:review_fixture_123', 'Fix login #chore password: project:fixture/123', 'Fix login password: fixture_value_479 #chore']) {
      const r = await reply(t, content);
      assert.match(r.text, /^\*\*No route\.\*\* Nothing was started\.\n\n- It asks for credentials\./, content);
      assert.equal(changedOf(t, r.m), 1, `"${content}" is recorded as changed`);
    }
    assert.equal(t.world.spawns.length, 0, 'no message the sealer changed started a run');
    // The reply says nothing of what was taken out, or where.
    assert.doesNotMatch(written(t), /localhost|127\.0\.0\.1|192\.168|getbb\.app|fixture_value_479|abcdefghijklmnop|fixturepass|notes\/todo|hm=0f1e|review_fixture_123|fixture\/123/);
    assert.ok(!written(t).includes(JEV_KEY) && !written(t).includes(BOT_TOKEN));
    // An unchanged message starts, and its brief holds the text: the stored text is the typed one.
    const typed = 'Fix the login at https://example.test/log?sha=release-2026-12-04 with <@222222222222222222>,\nthen tidy `auth.ts` #chore';
    const r = await reply(t, typed);
    assert.match(r.text, STARTED);
    assert.equal(changedOf(t, r.m), 0);
    assert.equal(t.world.spawns.length, 1);
    const brief = (t.world.spawns[0] as { input: { text?: string }[] }).input[0]!.text!;
    assert.ok(brief.includes(`> ${typed.replace('\n', '\n> ')}\n`), 'the brief quotes the stored text whole');
    // The same message with the part the sealer changes left out starts too.
    assert.match((await reply(t, 'Fix login #chore')).text, STARTED);
  } finally { await t.stop(); }

  // With starting off such a message routes as a dry run, as it did.
  const o = await off();
  try {
    sure(o);
    assert.match((await reply(o, 'Fix login https://localhost/log#dry #chore')).text, DRY_OFF);
    assert.match((await reply(o, 'Fix login with Bearer abcdefghijklmnop0123456789 #chore')).text, DRY_OFF);
  } finally { await o.stop(); }
});

test('whether the sealer changed a message is stored with it, and a row with no record of it starts nothing: at the first reading and at the start gate (NM-3610, A)', async () => {
  // The statement is appended: every earlier one is where it was, and it is the last of this pull
  // request's 33. The mention pull request's own statements come after it.
  assert.equal(MIGRATIONS[32], 'ALTER TABLE bot_messages ADD COLUMN seal_changed INTEGER');
  assert.equal(MIGRATIONS.filter(sql => /seal_changed/.test(sql)).length, 1);
  const t = await live();
  try {
    sure(t);
    // A row from before the upgrade has no value. One message is held at the start's read of BB, so the next waits in the queue.
    const held = hold(t);
    const first = t.send({ content: 'Tidy the fixture records #chore' });
    await held.reached();
    const second = t.send({ content: 'Fix the login #chore' });
    await until(() => stateOf(t, second)?.state === 'queued');
    assert.equal(changedOf(t, second), 0);
    t.database().prepare('UPDATE bot_messages SET seal_changed=NULL WHERE id=?').run(second);
    // The first passed its first reading unchanged. Its record says otherwise by the time the gate reads it: nothing starts.
    t.database().prepare('UPDATE bot_messages SET seal_changed=1 WHERE id=?').run(first);
    held.release();
    await settled(t, first);
    await settled(t, second);
    await until(() => t.repliesIn(first).length >= 1 && t.repliesIn(second).length >= 1);
    assert.equal(t.repliesIn(first)[0]!.split('\n')[0], `**Not started.** ${SAID}`);
    assert.match(t.repliesIn(second)[0]!, REDACTED);
    assert.equal(t.world.spawns.length, 0);
    // Sent again, each is recorded and starts.
    assert.match((await reply(t, 'Fix the login #chore')).text, STARTED);
  } finally { await t.stop(); }
});

test('a refusal names the key and never the value: no reply, log line or ledger outcome repeats what a message holds, whoever sent it and with starting on or off (cut read 7, P0)', async () => {
  // Each value is a word nothing else here would write.
  const refusals: [string, RegExp][] = [
    ['Fix login #chore project:zzprojectvalue', /- project: names no BB project/],
    ['Fix login #chore seat:zzseatvalue', /- seat: names no seat in the registry \(/],
    ['Fix login work:zzworkvalue', /- work: names no work type in the registry \(/],
    ['Fix login #chore model:zzmodelvalue', /- model: names no registry model \(/],
    ['Fix login #chore effort:zzeffortvalue', /- effort: names no effort level; the levels are /],
    ['Fix login #chore task:zztaskvalue', /- task: has a value that is not a task key like NM-123/],
    ['Fix login #chore project:zzbad/value', /- project: has a value I cannot read/],
    ['Fix login #chore task:zzbad/value', /- task: has a value I cannot read/],
    ['Fix login #chore seat:zzfirstvalue seat:zzsecondvalue', /- seat: is given twice with two values; give it once/],
    ['Fix login pr:zzceilingvalue #chore', /- a message cannot set pr; the channel ceiling decides it/],
  ];
  const VALUES = /zz[a-z]+value|zzbad|ZZ-404|zz-404/i;
  for (const run of [live, off]) {
    const t = await run();
    try {
      sure(t);
      // Read 7's inputs first: the sealer redacts the value, and nothing brings it back, for the owner or a collaborator.
      for (const content of ['Fix login #chore password: task:review_fixture_123', 'Fix login #chore password: project:fixture/123']) for (const author of [undefined, AK]) {
        const r = await reply(t, content, author);
        assert.doesNotMatch(r.text, /review_fixture_123|fixture\/123|task:|project:/, content);
      }
      assert.doesNotMatch(JSON.stringify([written(t), t.rows('SELECT text, parse, outcome FROM intake_messages')]), /review_fixture_123|fixture\/123/, 'a redacted value is in no reply, log line or ledger column');
      for (const [content, says] of refusals) for (const author of [undefined, AK]) {
        const r = await reply(t, content, author);
        assert.match(r.text, /^\*\*No route\.\*\*/, content);
        assert.match(r.text, says, content);
      }
      // A task BB Tasks does not have is named by its tag.
      if (run === live) assert.match((await reply(t, 'Fix login #chore task:ZZ-404')).text, /^\*\*Not started\.\*\* The task: tag names no task in BB Tasks\./);
      else assert.match((await reply(t, 'Fix login #chore task:ZZ-404')).text, DRY_OFF);
      assert.doesNotMatch(written(t), VALUES);
      assert.equal(t.world.spawns.length, 0);
    } finally { await t.stop(); }
  }
  // The grammar's own problems, with no bot around them.
  for (const [text] of refusals) assert.doesNotMatch(JSON.stringify(parseMessage(text, GRAMMAR).problems), VALUES, text);
});

test('a number is a reference inside anything a word may be wrapped in: `«NM 47» #chore` and `[Widget “47”] #chore` have no word of the owner\'s own (cut read 7, P1)', async () => {
  // Every opening and closing mark the floor reads past around a word.
  const pairs: [string, string][] = [['(', ')'], ['[', ']'], ['{', '}'], ['<', '>'], ['"', '"'], ['\'', '\''], ['`', '`'], ['“', '”'], ['‘', '’'], ['«', '»'], ['*', '*'], ['**', '**'], ['_', '_'], ['~~', '~~'], ['|', '|']];
  const request = (text: string) => parseMessage(text, GRAMMAR).text;
  const references = ['«NM 47» #chore', '[Widget “47”] #chore'];
  for (const [open, close] of pairs) {
    // A wrapped word is a word, so the number's name is one only because the number is seen for what it is.
    assert.equal(hasRequest(`${open}fix${close}`), true, `${open}fix${close} is a word`);
    references.push(`${open}NM 47${close} #chore`, `NM ${open}47${close} #chore`, `${open}NM${close} ${open}47${close} #chore`, `${open}47${close} #chore`, `${open}2.3.1${close}. #chore`);
    for (const [inner, outer] of pairs) references.push(`${open}Widget ${inner}47${outer}${close} #chore`);
  }
  for (const text of references) assert.equal(hasRequest(request(text)), false, `"${text}" has no word of the owner's own`);

  const t = await live();
  try {
    sure(t);
    for (const content of references.slice(0, 2)) assert.match((await reply(t, content)).text, NO_WORD, content);
    for (const content of ['«NM 47» #chore', '(Widget “47”) #chore', '“NM «47»” #chore', '`build` `47` #chore']) assert.match((await reply(t, content)).text, NO_WORD, content);
    assert.equal(t.world.spawns.length, 0);
    // Control: one more word, and it is a request.
    assert.match((await reply(t, '«Fix NM 47» #chore')).text, STARTED);
  } finally { await t.stop(); }
});

test('a link is one token whatever is typed in it, and the sealer\'s label is not taken out of it: `https://example.test/logs/[redacted]output #chore` has no word (cut read 7, P1)', async () => {
  const links = ['https://example.test/logs/[redacted]output #chore', 'https://example.test/[local link]/output #chore'.replace(' link', '-link'), 'example.test/logs/[BB-link]output #chore', 'https://example.test/logs/[redacted]output/[redacted]more #chore'];
  for (const text of links) assert.equal(hasRequest(parseMessage(text, GRAMMAR).text), false, text);
  const t = await live();
  try {
    sure(t);
    // The owner typed the label, so the sealer changed nothing; the floor reads the link as one reference.
    for (const content of links) {
      const r = await reply(t, content);
      assert.match(r.text, NO_WORD, content);
      assert.equal(changedOf(t, r.m), 0, content);
    }
    assert.equal(t.world.spawns.length, 0);
  } finally { await t.stop(); }
});

test('a tag the sealer takes out of the run at the end starts nothing: with `work:chore` a configured secret, `Fix login work:chore #chore` is a changed message (cut read 7, P1)', async () => {
  // The classifier's key is one of the plugin's secrets, and here it is spelled like a tag.
  const t = await live({ typesafeApiKey: 'work:chore' });
  try {
    sure(t);
    for (const content of ['Fix login work:chore #chore', 'Fix login #chore work:chore', 'Fix login work:chore']) {
      const r = await reply(t, content);
      assert.match(r.text, REDACTED, content);
      assert.equal(changedOf(t, r.m), 1, content);
    }
    assert.equal(t.world.spawns.length, 0);
    assert.match((await reply(t, 'Fix login #chore')).text, STARTED);
  } finally { await t.stop(); }
});

test('nothing keeps a message as typed apart from the stored text: no map, no eviction, no second reading, and a settled message leaves only its row (cut read 7, P1 twice)', async () => {
  const source = (path: string) => readFileSync(new URL(`../src/${path}`, import.meta.url), 'utf8');
  const all = ['bot/intake.ts', 'bot/starts.ts', 'bot/store.ts', 'bot/replies.ts', 'intake/classify.ts', 'intake/route.ts', 'intake/parse.ts', 'intake/brief.ts', 'intake/service.ts'].map(source).join('\n');
  assert.doesNotMatch(all, /readTwice|TAGS_CHANGED|interface Against|: Against\b|TYPED_HELD|asTyped|quoteAsTyped|\.worded\b|worded:|SEAL_LABELS/);
  // The intake holds signed image links in memory by message, and nothing of a message's text.
  assert.doesNotMatch(source('bot/intake.ts'), /const typed\b|typed\.(?:get|set|delete)|envelope\.text\)/);
  assert.doesNotMatch(source('bot/starts.ts') + source('bot/intake.ts'), /ask\.request\b/);

  // A backlog behind a message that is being classified changes nothing about it: there is nothing to age out.
  const t = await live();
  try {
    let open!: () => void;
    const gate = new Promise<void>(r => { open = r; });
    let waiting = 0;
    t.http.control.respond = call => {
      if (call.path !== '/v1/systemone') return undefined;
      waiting++;
      return waiting === 1 ? gate.then(() => jev(0.97, 0.03)) : jev(0.97, 0.03);
    };
    const typed = 'Fix the login in `auth.ts` #chore';
    const m = t.send({ content: typed });
    await until(() => waiting === 1);
    const backlog = Array.from({ length: 520 }, () => t.send({ content: 'Backlog message #dry', author: { id: AK } }));
    await until(() => stateOf(t, backlog.at(-1)!)?.state === 'queued', 30_000);
    open();
    await settled(t, m);
    // It started, on the stored text. (Its reply waits its turn behind the backlog, so the run is what is read here.)
    assert.equal(t.world.spawns.length, 1);
    assert.ok((t.world.spawns[0] as { input: { text?: string }[] }).input[0]!.text!.includes(`> ${typed}\n`), 'the brief is the stored text');
    // Settled, a message keeps no text: its row has no body, whichever way it settled.
    await settled(t, backlog[0]!);
    assert.deepEqual(t.rows('SELECT body FROM bot_messages WHERE id IN (?,?)', m, backlog[0]!), [{ body: null }, { body: null }]);
    // The rest of the backlog has served: it is taken off the queue so the stop below has nothing to work through.
    t.database().prepare("UPDATE bot_messages SET state='ignored', detail='test backlog', body=NULL WHERE state='queued'").run();
  } finally { await t.stop(); }
});

test('a reply made before the message is classified names a tag that was not read too: a wrong answer to the question, a message that is not read at all, and a routing setup that cannot be read (cut read 7, P1)', async () => {
  for (const run of [live, off]) {
    const t = await run();
    try {
      unsure(t);
      const question = await reply(t, 'Please #css fix spacing');
      assert.match(question.text, NOT_READ('#css'));
      // Read 7's input: a plain message in the question's thread, not one of the numbers.
      t.send({ content: 'Please #css use option one', channel_id: question.m });
      await until(() => t.repliesIn(question.m).length === 2);
      assert.match(t.repliesIn(question.m)[1]!, /^Reply with a number from 1 to 2, or post a new message in the channel\./);
      assert.match(t.repliesIn(question.m)[1]!, NOT_READ('#css'));
      // A key with a space after its colon, and one the grammar knows without any registry.
      t.send({ content: 'project: other then #css', channel_id: question.m });
      await until(() => t.repliesIn(question.m).length === 3);
      assert.match(t.repliesIn(question.m)[2]!, NOT_READ('project:'));
      // An answer with nothing misplaced is told nothing of the kind.
      t.send({ content: 'the first one', channel_id: question.m });
      await until(() => t.repliesIn(question.m).length === 4);
      assert.doesNotMatch(t.repliesIn(question.m)[3]!, /Not read/);
      // A message with a quoted block is settled when it arrives and never read: its one reply names the tag as well.
      const quoted = await reply(t, '> see the note above\nPlease #css fix spacing project: other #chore');
      assert.match(quoted.text, /^\*\*Not read\.\*\* The bot reads only a message you typed yourself\./);
      assert.match(quoted.text, NOT_READ('#css', 'project:'));
      assert.doesNotMatch((await reply(t, '> see the note above\nPlease fix spacing #css')).text, /Not read:/);
      // The routing setup cannot be read: the reply is made before any classification.
      await t.harness.behavior.setSettings({ registryPath: '/nonexistent/registry.json' });
      const down = await reply(t, 'Please #css fix spacing project: other #chore');
      assert.match(down.text, /^\*\*No route\.\*\* The bot could not read its routing setup/);
      assert.match(down.text, NOT_READ('#css', 'project:'));
      assert.doesNotMatch((await reply(t, 'Please fix spacing #css')).text, /Not read/);
      assert.equal(t.world.spawns.length, 0);
    } finally { await t.stop(); }
  }
});
