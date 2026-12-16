/**
 * FV-70 (NM-3938): the project environment command on BB's environment provider API 2. `create` gets
 * the environment, not the thread. BB names the thread's branch `<prefix><slug(title)>-<threadId>`
 * and links the thread to the environment only after create returns, so the command's thread is read
 * from the end of `branchName()`, asked for only when the command is about to run.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';
import { createSealer } from '../src/egress.ts';
import { parseProjectEnvironments, threadOfBranch, WORKSPACE_MIGRATIONS, workspaceOperations } from '../src/bot/workspace.ts';
import type { Db } from '../src/db.ts';

const seal = createSealer(() => ({ secrets: [], bbHosts: [] }));
const signal = new AbortController().signal;

function setup() {
  const db = new Database(':memory:') as unknown as Db;
  for (const sql of WORKSPACE_MIGRATIONS) db.exec(sql);
  const calls: Record<string, string>[] = [];
  const path = '/Volumes/Lexar/wt/nm-7-thr_b';
  const o = workspaceOperations({
    db, seal, environments: () => parseProjectEnvironments('{"proj_npi":{"command":"make-worktree"}}'),
    host: { call: async (_m, input) => { calls.push((input as { env: Record<string, string> }).env); return { exitCode: 0, stdout: `{"path":"${path}"}\n`, stderr: '', timedOut: false }; } },
    pathsExist: async (_h, p) => p === path,
  });
  return { o, calls, path };
}
const base = { projectId: 'proj_npi', hostId: 'host_mini', checkout: '/Users/peter/npi-manager', pathKey: 'pk_7', task: 'NM-7', request: null, signal, report: { step() {}, log() {} } };

test('the command\'s thread is the id at the end of the branch BB names; a branch with none runs nothing', async () => {
  assert.equal(threadOfBranch('fix-the-export-thr_cnuuzb9vg7'), 'thr_cnuuzb9vg7');
  assert.equal(threadOfBranch('peter/discord-fix-the-export-thr_b'), 'thr_b');
  // A thread with no title: the prefix, then the id.
  assert.equal(threadOfBranch('thr_b'), 'thr_b');
  assert.equal(threadOfBranch('peter/thr_b'), 'thr_b');
  // BB names an environment made with no thread after the environment.
  assert.throws(() => threadOfBranch('my-env-env_123'), /does not end in a thread id/);
  assert.throws(() => threadOfBranch('thr_b-fix'), /does not end in a thread id/);
  assert.throws(() => threadOfBranch('fixthr_b'), /does not end in a thread id/);

  const { o, calls } = setup();
  const failed = await o.create({ ...base, threadId: async () => threadOfBranch('env_9'), branch: async () => 'env_9' });
  assert.equal(failed.status, 'failed');
  assert.match((failed as { message: string }).message, /^BB could not say which thread or branch the environment is for: the branch BB named, env_9, does not end in a thread id/);
  assert.deepEqual(calls, [], 'the command did not run');
});

test('the branch and thread are asked for only when the command runs, and not at all when the printed path is reused', async () => {
  const { o, calls, path } = setup();
  let asks = 0;
  const branch = async () => { asks++; return 'discord-fix-thr_b'; };
  const lazy = { threadId: async () => threadOfBranch(await branch()), branch };
  assert.deepEqual(await o.create({ ...base, ...lazy }), { status: 'created', path, ownsPath: false });
  assert.equal(asks, 2);
  assert.equal(calls[0]!.BB_THREAD_ID, 'thr_b');
  assert.equal(calls[0]!.BB_BRANCH_NAME, 'discord-fix-thr_b');
  assert.deepEqual(await o.create({ ...base, ...lazy }), { status: 'created', path, ownsPath: false });
  assert.equal(asks, 2, 'a create BB repeats reuses the path without asking');
  assert.equal(calls.length, 1, 'the command ran once');
});
