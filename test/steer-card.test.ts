/**
 * The pure parts of FV-16 (NM-3459): which link a card may carry for a task's GitHub issue, which
 * words keep a steering reply out of a run, what a button's id can name, and what run text a card shows.
 */
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { asksApproval, bbLink, cardBody, cardKeep, decodeButton, encodeButton, gitHubIssueUrl, mirrorIssues } from '../src/bot/card.ts';
import { seal } from './fakes/seal.ts';

test('a GitHub issue link is kept only as the issue\'s own page on github.com', () => {
  assert.equal(gitHubIssueUrl('https://github.com/octo-org/octo-repo/issues/4242'), 'https://github.com/octo-org/octo-repo/issues/4242');
  // What a link carries beyond the issue's page is dropped: a query, a fragment, user info.
  assert.equal(gitHubIssueUrl('https://tok@github.com/octo-org/octo-repo/issues/7?token=abc#frag'), 'https://github.com/octo-org/octo-repo/issues/7');
  for (const bad of [
    'http://github.com/octo-org/octo-repo/issues/1',
    'https://github.com.evil.example/octo-org/octo-repo/issues/1',
    'https://peter.getbb.app/projects/p/threads/thr_1',
    'https://github.com/octo-org/octo-repo/pull/1',
    'https://github.com/octo-org/issues/1',
    'https://github.com/octo-org/octo-repo/issues/0',
    'https://github.com/octo-org/octo-repo/issues/abc',
    'javascript:alert(1)',
    'not a url',
  ]) assert.equal(gitHubIssueUrl(bad), null, bad);
});

test('a reply that asks to merge, deploy, approve or touch production is told to do it in BB', () => {
  for (const text of ['Merge the PR', 'merging is fine now', 'deploy it', 'Ship the deployment', 'push to production', 'run it on prod', 'approve the migration', 'PROD is ready'])
    assert.equal(asksApproval(text), true, text);
  for (const text of ['Also update the README', 'Rename the emerge helper', 'Make the product page faster', 'Use the productive path', ''])
    assert.equal(asksApproval(text), false, text);
});

test('the tracker mirror\'s cache names an issue for a task, and only a well-formed one counts', () => {
  const dir = mkdtempSync(join(tmpdir(), 'steer-card-'));
  const path = join(dir, 'mirror-cache.json');
  writeFileSync(path, JSON.stringify({ schemaVersion: 1, items: { 'NM-8': { issue: 4242 }, 'NM-9': { issue: 'x' }, 'NM-10': { issue: -3 } } }));
  const issues = mirrorIssues(() => ({ path, repo: 'octo-org/octo-repo' }));
  assert.equal(issues.issueFor('NM-8'), 'https://github.com/octo-org/octo-repo/issues/4242');
  for (const key of ['NM-9', 'NM-10', 'NM-11', 'nm-8']) assert.equal(issues.issueFor(key), null, key);
  assert.equal(mirrorIssues(() => ({ path, repo: 'octo-org/octo-repo/extra' })).issueFor('NM-8'), null);
  assert.equal(mirrorIssues(() => ({ path, repo: '' })).issueFor('NM-8'), null);
  assert.equal(mirrorIssues(() => ({ path: join(dir, 'missing.json'), repo: 'octo-org/octo-repo' })).issueFor('NM-8'), null);
  assert.equal(mirrorIssues(() => ({ path: 'relative/mirror-cache.json', repo: 'octo-org/octo-repo' })).issueFor('NM-8'), null);
  writeFileSync(path, '{ not json');
  assert.equal(issues.issueFor('NM-8'), null);
});

test('a button names Stop or one option of one BB interaction, and nothing else', () => {
  assert.deepEqual(decodeButton(encodeButton({ kind: 'stop' })), { kind: 'stop' });
  const pick = { kind: 'pick' as const, interactionId: 'int_01JABCDEF', option: 3 };
  assert.deepEqual(decodeButton(encodeButton(pick)!), pick);
  assert.equal(encodeButton({ kind: 'pick', interactionId: 'x'.repeat(90), option: 0 }), null, 'too long for a Discord custom id');
  assert.equal(encodeButton({ kind: 'pick', interactionId: 'has spaces', option: 0 }), null);
  for (const bad of ['', 'bbsteer:', 'bbsteer:stop:1', 'bbsteer:pick:int_1', 'bbsteer:pick:int_1:-1', 'bbsteer:pick:int_1:99', 'bbsteer:pick:in t:1', 'other:stop'])
    assert.equal(decodeButton(bad), null, bad);
});

test('an option label is run text: a bare token in it never reaches a button', () => {
  // Built in two halves so no scanner takes the fixture for a real credential.
  const token = 'Zq8xT2vLm9Rk4Yp7' + 'Wc1Nb6Hd3Gf5Js0A';
  const option = (label: string, i: number) => ({ label, customId: encodeButton({ kind: 'pick', interactionId: 'int_q1', option: i })!, picked: false });
  const body = cardBody({
    title: 'Fix the marketing test', taskKey: null, status: 'needs_input', issue: null, pullRequest: null,
    prompt: `Which key, ${token}?`, notes: [], options: [option(`Use ${token}`, 0), option('Keep the old one', 1)],
    open: true, stop: true, level: 'full', at: 0, bb: null,
  }, seal);
  const labels = body.components.flatMap(row => row.components).map(b => b.label);
  assert.deepEqual(labels, ['Use [redacted]', 'Keep the old one', 'Stop']);
  assert.ok(!JSON.stringify(body).includes(token), 'not in the description either');
});

test('a card links to its pull request and its BB thread, and to nothing else (NM-3887)', () => {
  const view = (over: Record<string, unknown> = {}) => ({
    title: 'Fix the marketing test', taskKey: null, status: 'pr_ready' as const, issue: null, prompt: null, notes: [], options: [],
    pullRequest: 'https://github.com/octo-org/octo-repo/pull/42', bb: 'https://peter.getbb.app/projects/proj_1/threads/thr_1',
    open: false, stop: false, level: 'full' as const, at: 0, ...over,
  });
  const buttons = (v: ReturnType<typeof view>) => cardBody(v, seal).components.flatMap(row => row.components);
  assert.deepEqual(buttons(view()), [
    { type: 2, style: 5, label: 'Open PR', url: 'https://github.com/octo-org/octo-repo/pull/42' },
    { type: 2, style: 5, label: 'Open in BB', url: 'https://peter.getbb.app/projects/proj_1/threads/thr_1' },
  ]);
  assert.deepEqual(cardKeep(view()), ['https://peter.getbb.app/projects/proj_1/threads/thr_1']);
  // A summary channel gets the same links: they are typed values, not run text.
  assert.equal(buttons(view({ level: 'summary' })).length, 2);
  // Links come after Stop, on a row of their own.
  assert.deepEqual(cardBody(view({ stop: true, status: 'working', pullRequest: null }), seal).components.map(row => row.components.map(b => b.label)), [['Stop'], ['Open in BB']]);
  // Nothing but a GitHub pull request and an https BB page becomes a button; a token never rides along.
  assert.deepEqual(buttons(view({ pullRequest: 'https://evil.example/pull/1', bb: null })), []);
  assert.deepEqual(buttons(view({ pullRequest: null, bb: 'http://peter.getbb.app/threads/thr_1' })), []);
  assert.equal(bbLink('https://user:pw@peter.getbb.app/threads/thr_1?token=abc#x'), 'https://peter.getbb.app/threads/thr_1');
  assert.equal(bbLink('javascript:alert(1)'), null);
  assert.deepEqual(cardKeep(view({ bb: null })), []);
});
