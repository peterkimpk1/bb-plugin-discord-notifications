/**
 * Runs one command on this machine with a deadline, for the host entry (`host.ts`).
 *
 * The command is started as the leader of its own process group, so the shell and everything it
 * starts can be signalled together. Whenever the call answers, the whole group is killed at once
 * with SIGKILL: at the deadline, when the caller gives up, and when the shell has exited and left
 * something running behind it. So once the call has answered, no part of the command goes on
 * working in the checkout. Signalling only the shell would leave its children running, and its pipes
 * open, for as long as they liked.
 *
 * The result is the shell's own exit, seen in time. A shell whose exit this process handled before
 * the deadline has its exit code, whatever it left behind and whoever still holds its pipes: what
 * it left is killed, and what the shell printed is read to the end. The pipes closing decides
 * nothing.
 *
 * Every other command is reported as timed out, with no exit code. The deadline is read off a
 * monotonic clock at the moment the exit is handled, so it does not depend on which of the two, the
 * exit or the deadline's timer, this process got to first. A process too busy to notice an exit
 * until after the deadline cannot say the command finished in time, and does not: an exit code 0
 * seen late is a timeout like any other, and what the command printed is not a result.
 *
 * The group is signalled more than once, a few milliseconds apart, because one signal can miss a
 * process that was being forked as it was sent.
 *
 * What this cannot reach: a process that leaves the group on purpose, by starting its own session,
 * as a daemon does. Whatever such a process prints after the answer is not read: the call closes
 * its ends of the pipes.
 */
import { spawn } from 'node:child_process';
import { performance } from 'node:perf_hooks';

/** When the group is signalled again after it was killed, in ms: see `killGroup`. */
const AGAIN_MS = [10, 40, 150];
/** How long the call waits, after the shell exited, for pipes something outside its group still holds. */
const DRAIN_MS = 500;

export interface CommandResult { exitCode: number | null; stdout: string; stderr: string; timedOut: boolean }

export function runCommand(
  run: { shell: string; command: string; cwd: string; env: Record<string, string | undefined>; timeoutMs: number; tail: number },
  signal: AbortSignal,
): Promise<CommandResult> {
  return new Promise(resolve => {
    let stdout = '';
    let stderr = '';
    let settled = false;
    const started = performance.now();
    /** Whether the deadline has passed, by a clock that only goes forward. */
    const overdue = () => performance.now() - started >= run.timeoutMs;
    // `detached` makes the shell a session and group leader: its pid is the group's id.
    const child = spawn(run.shell, ['-lc', run.command], { cwd: run.cwd, env: run.env, stdio: ['ignore', 'pipe', 'pipe'], detached: true });
    /** Signals every process in the command's group now. A group with no member left is not an error. */
    const signalGroup = () => {
      if (child.pid === undefined) return;
      try { process.kill(-child.pid, 'SIGKILL'); } catch { try { child.kill('SIGKILL'); } catch { /* already gone */ } }
    };
    /**
     * Kills the group, and signals it again a few times straight after: a process being forked at the
     * instant the group is signalled can be missed by that signal, and is a member by the next.
     */
    const killGroup = () => {
      signalGroup();
      for (const ms of AGAIN_MS) setTimeout(signalGroup, ms).unref();
    };
    let waiting: ReturnType<typeof setTimeout> | undefined;
    const finish = (exitCode: number | null, timedOut: boolean, error?: string) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      clearTimeout(waiting);
      signal.removeEventListener('abort', stop);
      // Whatever is still in the group goes now, however the call ended.
      killGroup();
      // Nothing printed from here on is read, whoever still holds the other end.
      child.stdout.destroy();
      child.stderr.destroy();
      resolve({ exitCode, stdout, stderr: error ? `${stderr}\n${error}`.slice(-run.tail) : stderr, timedOut });
    };
    /** The caller gave up: the call answers now. */
    const stop = () => finish(null, false);
    // The deadline: the call answers timed out now, and `finish` kills the group.
    const timer = setTimeout(() => finish(null, true), run.timeoutMs);
    if (signal.aborted) stop();
    else signal.addEventListener('abort', stop, { once: true });
    child.stdout.on('data', (chunk: Buffer) => { if (!settled) stdout = (stdout + chunk.toString('utf8')).slice(-run.tail); });
    child.stderr.on('data', (chunk: Buffer) => { if (!settled) stderr = (stderr + chunk.toString('utf8')).slice(-run.tail); });
    child.on('error', e => finish(null, false, e.message));
    child.on('exit', code => {
      if (settled) return;
      clearTimeout(timer);
      // An exit handled after the deadline is a timeout, whatever its code and even if the timer
      // has not run yet: this process cannot tell a command that finished in time from one that did not.
      if (overdue()) { finish(null, true); return; }
      // The shell is done in time, and this is its result. What it left running is stopped now, which closes
      // the pipes they held, so `close` follows with everything the shell printed. A process outside
      // the group can hold a pipe open for good: the call waits for it no longer than `DRAIN_MS`.
      killGroup();
      waiting = setTimeout(() => finish(code, false), DRAIN_MS);
      child.once('close', () => finish(code, false));
    });
  });
}
