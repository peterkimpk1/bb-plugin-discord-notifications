/**
 * The per-project environment step (`src/bot/workspace.ts`) and the host entry that runs its command
 * on a machine (`host.ts`).
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { experimental_createHostEntryHarness } from '@get-bb/plugin-sdk/testing/host';
import hostEntry from '../host.ts';
import { createSealer } from '../src/egress.ts';
import { commandEnv, parseProjectEnvironments, printedPath, WORKSPACE_MIGRATIONS, workspaceOperations } from '../src/bot/workspace.ts';
import type { Db } from '../src/db.ts';

const seal = createSealer(() => ({ secrets: ['tsk-secret-value-0123456789'], bbHosts: [] }));
const report = () => { const steps: string[] = []; const logs: string[] = []; return { steps, logs, step: (s: string) => { steps.push(s); }, log: (s: string) => { logs.push(s); } }; };

function ops(answer: (input: { command: string; cwd: string; env: Record<string, string> }) => { exitCode: number | null; stdout: string; stderr: string; timedOut: boolean }, paths: Set<string>, config = '{"proj_npi":{"command":"make-worktree","needsTask":true}}') {
  const db = new Database(':memory:') as unknown as Db;
  for (const sql of WORKSPACE_MIGRATIONS) db.exec(sql);
  const calls: { input: unknown; hostId: string }[] = [];
  const o = workspaceOperations({
    db, seal, environments: () => parseProjectEnvironments(config),
    host: { call: async (_m, input, options) => { calls.push({ input, hostId: options.hostId }); return answer(input as never); } },
    pathsExist: async (_host, path) => paths.has(path),
  });
  return { o, calls };
}
const ctx = (over: Partial<Parameters<ReturnType<typeof workspaceOperations>['create']>[0]> = {}) => ({
  projectId: 'proj_npi', hostId: 'host_mini', checkout: '/Users/peter/npi-manager', threadId: 'thr_abc123', pathKey: 'pk_1', branch: 'discord-chore',
  task: 'NM-3472', request: '1234567890', signal: new AbortController().signal, report: report(), ...over,
});

test('the printed path is the last JSON line naming an absolute path; anything else is not a path', () => {
  assert.equal(printedPath('> npm noise\n{"path":"/Volumes/Lexar/wt/nm-1-thr_a","volumeUuid":"u"}\r\n'), '/Volumes/Lexar/wt/nm-1-thr_a');
  assert.equal(printedPath('{"path":"/first"}\n{"path":"/second"}\n'), '/second');
  assert.equal(printedPath('{"path":"relative/dir"}\n'), null);
  assert.equal(printedPath('path=/tmp\n'), null);
  assert.equal(printedPath('{"other":1}\n'), null);
});

test('the setting is empty for BB\'s own worktree, a map per project otherwise, and an unreadable value is an error', () => {
  assert.deepEqual(parseProjectEnvironments(''), {});
  assert.deepEqual(parseProjectEnvironments('{"proj_npi":{"command":"x"}}'), { proj_npi: { command: 'x', needsTask: false, timeoutMinutes: 20 } });
  assert.ok(parseProjectEnvironments('{nope') instanceof Error);
  assert.ok(parseProjectEnvironments('{"proj_npi":{"command":"x","shell":"bash"}}') instanceof Error);
  assert.deepEqual(commandEnv({ threadId: 'thr_a', projectId: 'proj_npi', pathKey: 'pk', branch: 'b', task: null, request: null }).BB_TASK_NUMBER, '');
});

test('the command runs once per launch on the run\'s machine, in the project\'s checkout, and a repeated create reuses its path', async () => {
  const path = '/Volumes/Lexar/npi-manager/worktrees/nm-3472-thr_abc123';
  const { o, calls } = ops(() => ({ exitCode: 0, stdout: `${JSON.stringify({ path })}\n`, stderr: '', timedOut: false }), new Set([path]));
  assert.deepEqual(await o.create(ctx()), { status: 'created', path, ownsPath: false });
  assert.deepEqual(calls.map(c => [c.hostId, (c.input as { cwd: string }).cwd, (c.input as { env: Record<string, string> }).env.BB_TASK_NUMBER]), [['host_mini', '/Users/peter/npi-manager', '3472']]);
  assert.deepEqual(await o.create(ctx()), { status: 'created', path, ownsPath: false });
  assert.equal(calls.length, 1, 'BB repeating the create after a restart does not run the command again');
});

test('every way the command can fail is a failed create with a sealed reason, and a project without a command is not offered', async () => {
  const cases: [string, ReturnType<Parameters<typeof ops>[0]>, Set<string>, RegExp][] = [
    ['exit', { exitCode: 2, stdout: '', stderr: 'Use a task/thread name and exact commit SHA tsk-secret-value-0123456789', timedOut: false }, new Set(), /exited with 2: Use a task\/thread name/],
    ['timeout', { exitCode: null, stdout: '', stderr: '', timedOut: true }, new Set(), /did not finish within 20 minutes/],
    // Read 4: a result marked timed out is a timeout, whatever else it carries. Its exit code and the path it printed are not used.
    ['timeout with a path', { exitCode: 0, stdout: '{"path":"/Users/peter/trees/late"}\n', stderr: '', timedOut: true }, new Set(['/Users/peter/trees/late']), /did not finish within 20 minutes/],
    ['timeout with a path and no code', { exitCode: null, stdout: '{"path":"/Users/peter/trees/late"}\n', stderr: '', timedOut: true }, new Set(['/Users/peter/trees/late']), /did not finish within 20 minutes/],
    ['no path', { exitCode: 0, stdout: 'done\n', stderr: '', timedOut: false }, new Set(), /printed no JSON line with an absolute "path"/],
    ['missing', { exitCode: 0, stdout: '{"path":"/nowhere"}\n', stderr: '', timedOut: false }, new Set(), /does not exist on the machine: \/nowhere/],
  ];
  for (const [name, answer, paths, why] of cases) {
    const { o } = ops(() => answer, paths);
    const r = await o.create(ctx());
    assert.equal(r.status, 'failed', name);
    assert.match((r as { message: string }).message, why, name);
    assert.doesNotMatch((r as { message: string }).message, /tsk-secret-value/, `${name}: sealed`);
  }
  const { o, calls } = ops(() => cases[0]![1], new Set());
  assert.match((await o.create(ctx({ task: null })) as { message: string }).message, /needs a task key/);
  assert.equal(calls.length, 0);
  assert.deepEqual(o.validate('proj_npi', null), { action: 'refuse', message: 'This project\'s environment command needs a task key' });
  assert.deepEqual(o.availability('proj_other'), { status: 'unavailable', message: 'This project has no environment command in the Discord Notifications settings' });
  assert.deepEqual(ops(() => cases[0]![1], new Set(), '{bad').o.availability('proj_npi').status, 'unavailable');
});

test('the host entry runs the command in the given directory with the given variables, without BB\'s own, and stops it at its deadline', async () => {
  const harness = experimental_createHostEntryHarness(hostEntry);
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'discord-host-')));
  process.env.BB_HOST_SECRET_FOR_TEST = 'inherited';
  try {
    const r = await harness.experimental_call('runCommand', {
      command: 'printf "%s|%s|%s\\n" "$BB_THREAD_ID" "${BB_HOST_SECRET_FOR_TEST:-none}" "$(pwd -P)"; echo \'{"path":"/tmp/x"}\'',
      cwd: dir, env: { BB_THREAD_ID: 'thr_abc123' }, timeoutMs: 20_000,
    });
    assert.equal(r.exitCode, 0);
    assert.match(r.stdout, new RegExp(`thr_abc123\\|none\\|${dir.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`));
    assert.equal(printedPath(r.stdout), '/tmp/x');
    const slow = await harness.experimental_call('runCommand', { command: 'sleep 10', cwd: dir, env: {}, timeoutMs: 1000 });
    assert.equal(slow.timedOut, true);
  } finally {
    delete process.env.BB_HOST_SECRET_FOR_TEST;
    await harness.experimental_dispose();
  }
});

test('a machine that never answers for the command is told to stop it: thirty seconds past the command\'s own deadline the call is given up, and the create fails (cut read 2)', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const db = new Database(':memory:') as unknown as Db;
  for (const sql of WORKSPACE_MIGRATIONS) db.exec(sql);
  let asked: { timeoutMs: number; signal: AbortSignal } | null = null;
  const o = workspaceOperations({
    db, seal, environments: () => parseProjectEnvironments('{"proj_npi":{"command":"make-worktree"}}'),
    // The machine takes the call and never answers it.
    host: { call: (_m, input, options) => { asked = { timeoutMs: (input as { timeoutMs: number }).timeoutMs, signal: options.signal }; return new Promise(() => undefined); } },
    pathsExist: async () => false,
  });
  const creating = o.create(ctx());
  await new Promise(r => setImmediate(r));
  assert.equal(asked!.timeoutMs, 20 * 60_000, 'the machine was given the command\'s deadline');
  // Up to the command's deadline and a little past it, the machine's own answer is waited for.
  t.mock.timers.tick(20 * 60_000 + 29_000);
  await new Promise(r => setImmediate(r));
  assert.equal(asked!.signal.aborted, false);
  t.mock.timers.tick(1_000);
  const r = await creating;
  assert.equal(r.status, 'failed');
  assert.match((r as { message: string }).message, /did not finish within 20 minutes, and the machine did not say so; it was told to stop it/);
  assert.equal(asked!.signal.aborted, true, 'giving the call up tells the machine to kill the command\'s process group');
});
