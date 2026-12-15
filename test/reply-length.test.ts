/**
 * Wordiness guard (NM-3880). Every fixed sentence Claudia can say in Discord fits `MAX_FIXED_REPLY`
 * characters on one line, and the replies built from them stay short: a start is said in at most
 * three lines. A reply that needs more room is detail, and detail goes in BB or behind `#dry`.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { FIXED_REPLIES, MAX_FIXED_REPLY, dryRoute, reachOf, render, started, type DryWhy } from '../src/bot/replies.ts';
import { PRIVATE_NOTES } from '../src/bot/steer.ts';
import { CHOICE_NOTES } from '../src/bot/choice.ts';

test(`every fixed bot reply is one line of at most ${MAX_FIXED_REPLY} characters`, () => {
  const all = { ...FIXED_REPLIES, ...Object.fromEntries(Object.entries(PRIVATE_NOTES).map(([k, v]) => [`button-${k}`, v])), ...Object.fromEntries(Object.entries(CHOICE_NOTES).map(([k, v]) => [`choice-${k}`, v])) };
  assert.ok(Object.keys(all).length > 50, 'the table was read');
  const long = Object.entries(all).filter(([, text]) => text.length > MAX_FIXED_REPLY || text.includes('\n'));
  assert.deepEqual(long.map(([key, text]) => `${key} (${text.length}): ${text}`), []);
});

test('a start is said in at most three lines, and names no machine, thread id or permission mode', () => {
  const reply = render(started({ work: 'general', seat: 'general', model: 'claude-sonnet-5-5', effort: 'high', task: 'NM-12', replies: true }), 'full');
  assert.deepEqual(reply.split('\n'), ['**Started.** general → general (claude-sonnet-5-5, high).', 'Task: NM-12', 'I will post the result here.']);
});

test('a reply that says why a request did not start is at most three lines; routing detail shows only for a dry run someone asked for', () => {
  const route = { kind: 'route' as const, work: 'chore', seats: [{ seat: 'chores-reviews', model: 'gpt-6.2-sol', effort: 'high' }], task: null, why: ['Jev reads chore (97%)'] };
  const whys: Record<DryWhy, true> = { redacted: true, 'no-request': true, 'tag-place': true, unaddressed: true, 'not-owner': true, 'asked-dry': true, thread: true, 'thread-run': true };
  for (const why of Object.keys(whys) as DryWhy[]) {
    const full = render(dryRoute(route as never, { hostId: 'host_peter' }, why, reachOf(true, 'Claudia')), 'full');
    if (why === 'asked-dry') { assert.match(full, /Machine: `host_peter`/, why); continue; }
    assert.ok(full.split('\n').length <= 3, `${why}: ${full}`);
    assert.doesNotMatch(full, /Machine:|Jev reads/, why);
  }
});
