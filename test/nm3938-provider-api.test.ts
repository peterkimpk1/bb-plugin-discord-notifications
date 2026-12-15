/**
 * FV-70 (NM-3938): the project environment command on BB's environment provider API 2. `create` gets
 * the environment, not the thread: the command's thread is the one BB lists in the environment, and
 * its branch is BB's `branchName()`, asked for only when the command is about to run.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';
import { createSealer } from '../src/egress.ts';
import { parseProjectEnvironments, threadOf, WORKSPACE_MIGRATIONS, workspaceOperations } from '../src/bot/workspace.ts';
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

test('the command\'s thread is the first one BB lists in the environment; an environment with none runs nothing', async () => {
  const asked: unknown[] = [];
  const threads = (rows: { id: string; createdAt: number }[]) => ({ list: async (args: unknown) => { asked.push(args); return rows as never; } });
  assert.equal(await threadOf(threads([{ id: 'thr_b', createdAt: 2 }, { id: 'thr_a', createdAt: 1 }]), 'env_1', signal), 'thr_a');
  assert.deepEqual(asked[0], { environmentId: 'env_1', includeHidden: true, limit: 50, signal });
  await assert.rejects(threadOf(threads([]), 'env_2', signal), /environment env_2 has no thread/);

  const { o, calls } = setup();
  const failed = await o.create({ ...base, threadId: () => threadOf(threads([]), 'env_2', signal), branch: async () => 'b' });
  assert.equal(failed.status, 'failed');
  assert.match((failed as { message: string }).message, /^BB could not say which thread or branch the environment is for: environment env_2 has no thread/);
  assert.deepEqual(calls, [], 'the command did not run');
});

test('the branch and thread are asked for only when the command runs, and not at all when the printed path is reused', async () => {
  const { o, calls, path } = setup();
  let asks = 0;
  const lazy = { threadId: async () => { asks++; return 'thr_b'; }, branch: async () => { asks++; return 'discord-thr_b'; } };
  assert.deepEqual(await o.create({ ...base, ...lazy }), { status: 'created', path, ownsPath: false });
  assert.equal(asks, 2);
  assert.equal(calls[0]!.BB_THREAD_ID, 'thr_b');
  assert.equal(calls[0]!.BB_BRANCH_NAME, 'discord-thr_b');
  assert.deepEqual(await o.create({ ...base, ...lazy }), { status: 'created', path, ownsPath: false });
  assert.equal(asks, 2, 'a create BB repeats reuses the path without asking');
  assert.equal(calls.length, 1, 'the command ran once');
});
