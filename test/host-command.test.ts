/**
 * The host entry's `runCommand`, run for real in the SDK's host-entry harness: a command past its
 * deadline is stopped whole, with everything it started (NM-3472, cut read 2).
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { experimental_createHostEntryHarness } from '@get-bb/plugin-sdk/testing/host';
import entry from '../host.ts';

type Result = { exitCode: number | null; stdout: string; stderr: string; timedOut: boolean };
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));

/** Runs `command` through the host entry with `/bin/sh` as the login shell, in a directory of its own. */
async function withHost<T>(use: (run: (command: string, timeoutMs: number, signal?: AbortSignal) => Promise<Result>, dir: string) => Promise<T>): Promise<T> {
  const shell = process.env.SHELL;
  process.env.SHELL = '/bin/sh';
  const dir = mkdtempSync(join(tmpdir(), 'host-command-'));
  const harness = experimental_createHostEntryHarness(entry as never) as unknown as {
    experimental_call(method: string, input: unknown, options?: { signal?: AbortSignal }): Promise<Result>;
    dispose?(): Promise<void>;
  };
  try {
    return await use((command, timeoutMs, signal) => harness.experimental_call('runCommand', { command, cwd: dir, timeoutMs, env: { MARK: join(dir, 'mark') } }, signal ? { signal } : {}), dir);
  } finally {
    await harness.dispose?.();
    rmSync(dir, { recursive: true, force: true });
    if (shell === undefined) delete process.env.SHELL; else process.env.SHELL = shell;
  }
}

test('a command inside its deadline answers with its exit code and what it printed', async () => {
  await withHost(async run => {
    const ok = await run('echo out; echo err >&2; exit 3', 5000);
    assert.deepEqual(ok, { exitCode: 3, stdout: 'out\n', stderr: 'err\n', timedOut: false });
    // A child the shell waits for, inside the deadline, is waited for and read.
    const child = await run('sh -c \'sleep 0.2; echo child\'; echo parent', 5000);
    assert.deepEqual(child, { exitCode: 0, stdout: 'child\nparent\n', stderr: '', timedOut: false });
  });
});

test('a command past its deadline is stopped whole: the call answers at the deadline, and nothing the command started goes on to print or to write, whether the shell waited for it, left it in the background or shielded it from hangups (cut read 2, P1)', async () => {
  const descendants: [string, string][] = [
    // Read 2's case: the shell waits for a child that sleeps past the deadline and then leaves its marker.
    ['a child the shell waits for', 'sh -c \'sleep 1.7; echo marker; : > "$MARK"\''],
    ['a grandchild', 'sh -c "sh -c \'sleep 1.7; echo marker; : > \\"\\$MARK\\"\'"'],
    ['a background child the shell waits for', '(sleep 1.7; echo marker; : > "$MARK") & wait'],
    ['a background child the shell does not wait for, with the pipes it inherited', '(sleep 1.7; echo marker; : > "$MARK") & sleep 30'],
    ['a child shielded from hangups', 'nohup sh -c \'sleep 1.7; : > "$MARK"\' >/dev/null 2>&1 & sleep 30'],
    ['a child that ignores the polite signal', 'sh -c \'trap "" TERM INT HUP; sleep 1.7; echo marker; : > "$MARK"\''],
  ];
  for (const [name, command] of descendants) {
    await withHost(async (run, dir) => {
      const began = performance.now();
      const result = await run(`echo begun; ${command}`, 1000);
      const took = performance.now() - began;
      assert.equal(result.timedOut, true, name);
      assert.equal(result.exitCode, null, name);
      assert.ok(took >= 1000 && took < 1500, `${name}: answered at the deadline, after ${Math.round(took)} ms`);
      assert.equal(result.stdout, 'begun\n', `${name}: nothing printed after the deadline was read`);
      // Well past the moment the descendant would have left its marker.
      await sleep(1200);
      assert.equal(existsSync(join(dir, 'mark')), false, `${name}: left no marker after the deadline`);
    });
  }
});

test('a command that finishes and leaves a job behind it has the job stopped when the call answers: nothing works in the checkout after the answer', async () => {
  await withHost(async (run, dir) => {
    const result = await run('(sleep 0.6; : > "$MARK") >/dev/null 2>&1 & echo done', 5000);
    assert.deepEqual(result, { exitCode: 0, stdout: 'done\n', stderr: '', timedOut: false });
    await sleep(1000);
    assert.equal(existsSync(join(dir, 'mark')), false);
  });
});

test('a call the caller gives up is stopped whole too: its descendants leave no marker', async () => {
  await withHost(async (run, dir) => {
    const stop = new AbortController();
    const began = performance.now();
    const call = run('(sleep 1.2; : > "$MARK") & wait', 60_000, stop.signal).catch(() => null);
    await sleep(300);
    stop.abort();
    await call;
    assert.ok(performance.now() - began < 900, 'the call ended when it was given up');
    await sleep(1300);
    assert.equal(existsSync(join(dir, 'mark')), false);
  });
});

test('a command whose shell exited is reported by its exit and never as timed out: a job it left behind that holds its output past the deadline is killed, not waited for, and prints nothing more (cut read 3, P1)', async () => {
  const PATH_LINE = 'echo \'{"path":"/tmp"}\'';
  // Read 3's case at its 1 s deadline: the helper outlives the deadline and holds the shell's pipes.
  await withHost(async run => {
    const began = performance.now();
    const result = await run(`sleep 3 & ${PATH_LINE}; exit 0`, 1000);
    assert.deepEqual(result, { exitCode: 0, stdout: '{"path":"/tmp"}\n', stderr: '', timedOut: false });
    assert.ok(performance.now() - began < 1000, 'answered when the shell exited, before the deadline');
  });
  // The same class: whatever the shell left behind, and whatever its own exit code was.
  const left: [string, string, number][] = [
    ['a job that would print and write later', `(sleep 0.6; echo late; echo late >&2; : > "$MARK") & ${PATH_LINE}; exit 0`, 0],
    ['a job left by a child the shell waited for', `sh -c '(sleep 0.6; echo late; : > "$MARK") &'; ${PATH_LINE}; exit 0`, 0],
    ['a job shielded from hangups', `nohup sh -c 'sleep 0.6; echo late; : > "$MARK"' & ${PATH_LINE}; exit 0`, 0],
    ['a shell that failed', `(sleep 3; : > "$MARK") & ${PATH_LINE}; exit 7`, 7],
  ];
  for (const [name, command, code] of left) {
    await withHost(async (run, dir) => {
      const result = await run(command, 1000);
      assert.deepEqual(result, { exitCode: code, stdout: '{"path":"/tmp"}\n', stderr: '', timedOut: false }, name);
      // Well past the moment the job would have printed and left its marker.
      await sleep(1200);
      assert.equal(existsSync(join(dir, 'mark')), false, `${name}: the job was stopped when the call answered`);
    });
  }
  // A process that left the group holds the pipes for as long as it likes: the shell's exit is still the answer, and soon.
  await withHost(async run => {
    const began = performance.now();
    const result = await run(`perl -MPOSIX -e 'setsid(); sleep 4' & ${PATH_LINE}; exit 0`, 30_000);
    assert.deepEqual(result, { exitCode: 0, stdout: '{"path":"/tmp"}\n', stderr: '', timedOut: false });
    assert.ok(performance.now() - began < 3500, 'not held until the pipes closed');
  });
});

test('a shell killed by a signal before its deadline is reported as that, not as timed out', async () => {
  await withHost(async run => {
    assert.deepEqual(await run('echo begun; kill -TERM $$; sleep 5', 5000), { exitCode: null, stdout: 'begun\n', stderr: '', timedOut: false });
  });
});

test('a shell that exited before its deadline is reported by its exit, even when this process was too busy to see the exit until the deadline had passed', async () => {
  // Imported here: the proofs run this file on commits that have no such module.
  const { runCommand } = await import('../src/host/run.ts');
  const dir = mkdtempSync(join(tmpdir(), 'host-command-'));
  try {
    const call = runCommand({ shell: '/bin/sh', command: 'echo done; exit 0', cwd: dir, env: process.env, timeoutMs: 400, tail: 4000 }, new AbortController().signal);
    // The shell exits within milliseconds. This process does nothing until well past the deadline,
    // so the deadline's timer is due before the exit is seen.
    const until = performance.now() + 1500;
    while (performance.now() < until) { /* busy */ }
    assert.deepEqual(await call, { exitCode: 0, stdout: 'done\n', stderr: '', timedOut: false });
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
