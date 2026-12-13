import { test } from 'node:test';
import assert from 'node:assert/strict';
import { requestTitle, TITLE_MAX } from '../src/intake/title.ts';

const title = (text: string, task: string | null = null, channel = 'factory-test') => requestTitle({ text, channel, task });

test('a request is named by what it asks for, in its own words and sentence case', () => {
  assert.equal(title('Fix the dated marketing test #chore'), 'Fix the dated marketing test');
  assert.equal(title('fix the login redirect loop on staging'), 'Fix the login redirect loop on staging');
  assert.equal(title('Tidy the header spacing #ui-small'), 'Tidy the header spacing');
});

test('greetings, asking, thanks, mentions, links, code and tags are left out', () => {
  assert.equal(title('hey <@123456789012345678> can you please review PR 4519 for the stock page? thanks'), 'Review PR 4519 for the stock page');
  assert.equal(title('Could you see why `npm test` hangs in CI? https://example.com/a/b #chore task:NM-12', 'NM-12'), 'See why npm test hangs in CI (NM-12)');
  assert.equal(title('**Add** a ~~dark~~ mode toggle to <#123456789012345678> settings #dry'), 'Add a dark mode toggle to settings');
  assert.equal(title('i need you to add CSV export to the sales report pls'), 'Add CSV export to the sales report');
});

test('only the first sentence of the first line with words names it', () => {
  assert.equal(title('\n- Audit the cache keys. Then write up what you find.\nMore detail here.'), 'Audit the cache keys');
  assert.equal(title('```\nstack trace\n```\nWhy does the importer drop rows?'), 'Why does the importer drop rows');
});

test('a long request is cut to eight words, never on a dangling word', () => {
  assert.equal(title('Move the nightly sales import job to the new queue and retry failed batches'), 'Move the nightly sales import job');
  assert.ok(title('Make '.concat('verylongword '.repeat(20))).length <= TITLE_MAX);
});

test('the task key goes at the end, and the whole name stays under the limit', () => {
  assert.equal(title('Fix the dated marketing test task:NM-3854 #chore', 'NM-3854'), 'Fix the dated marketing test (NM-3854)');
  const long = title('Reconcile supercalifragilistic inventory adjustments against warehouse counts quarterly', 'NM-123456');
  assert.ok(long.length <= TITLE_MAX, long);
  assert.match(long, /\(NM-123456\)$/);
  assert.equal(title('Fix it', 'not a key'), 'Fix it in #factory-test');
});

test('a request too thin to name is named by its words and its channel, and one with none by its channel alone', () => {
  assert.equal(title('help'), 'Help in #factory-test');
  assert.equal(title('fix login #chore'), 'Fix login in #factory-test');
  assert.equal(title('#chore'), 'Request in #factory-test');
  assert.equal(title('<@123456789012345678> https://x.dev'), 'Request in #factory-test');
  assert.equal(title('', null, 'Weird name!!'), 'Request in #Weird-name');
});

test('no name is a number the plugin chose', () => {
  for (const text of ['', 'ok', 'Fix the build', '#ui']) assert.doesNotMatch(title(text), /\b\d{5,}\b/);
});

test('a link, a path, an address or a key is never part of a name, whatever its shape', () => {
  assert.equal(title('Fix the layout shown in media.example.test/v/clip.mp4?hdnts=exp=1~hmac=0f1e #chore'), 'Fix the layout shown');
  assert.equal(title('Fix login [local link] for ops@example.test #chore'), 'Fix login in #factory-test');
  assert.equal(title('Rotate abcdefghijklmnop0123456789abcdef in the vault'), 'Rotate in the vault');
  assert.equal(title('Check ftp://files.example.test/x and /Users/peter/notes/todo.md now'), 'Check and now');
});
