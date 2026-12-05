/**
 * Runs one command on this machine with a deadline, for the host entry (`host.ts`).
 *
 * The command is started as the leader of its own process group, so the shell and everything it
 * starts can be signalled together. Whenever the call answers, the whole group is killed at once
 * with SIGKILL: at the deadline, when the caller gives up, and when the command has finished and
 * left something running behind it. So once the call has answered, no part of the command goes on
 * working in the checkout. Signalling only the shell would leave its children running, and its pipes
 * open, for as long as they liked.
 *
 * What this cannot reach: a process that leaves the group on purpose, by starting its own session,
 * as a daemon does. Whatever such a process prints after the answer is not read: the call closes
 * its ends of the pipes.
 */
import { spawn } from 'node:child_process';

export interface CommandResult { exitCode: number | null; stdout: string; stderr: string; timedOut: boolean }

export function runCommand(
  run: { shell: string; command: string; cwd: string; env: Record<string, string | undefined>; timeoutMs: number; tail: number },
  signal: AbortSignal,
): Promise<CommandResult> {
  return new Promise(resolve => {
    let stdout = '';
    let stderr = '';
    let settled = false;
    // `detached` makes the shell a session and group leader: its pid is the group's id.
    const child = spawn(run.shell, ['-lc', run.command], { cwd: run.cwd, env: run.env, stdio: ['ignore', 'pipe', 'pipe'], detached: true });
    /** Kills every process still in the command's group. A group with no member left is not an error. */
    const killGroup = () => {
      if (child.pid === undefined) return;
      try { process.kill(-child.pid, 'SIGKILL'); } catch { try { child.kill('SIGKILL'); } catch { /* already gone */ } }
    };
    const finish = (exitCode: number | null, timedOut: boolean, error?: string) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal.removeEventListener('abort', stop);
      // Whatever is still in the group goes now, however the call ended.
      killGroup();
      // Nothing printed from here on is read, whoever still holds the other end.
      child.stdout.destroy();
      child.stderr.destroy();
      resolve({ exitCode, stdout, stderr: error ? `${stderr}\n${error}`.slice(-run.tail) : stderr, timedOut });
    };
    /** The deadline passed or the caller gave up: the call answers now, without waiting for the pipes. */
    const end = (timedOut: boolean) => finish(null, timedOut);
    const stop = () => end(false);
    const timer = setTimeout(() => end(true), run.timeoutMs);
    if (signal.aborted) stop();
    else signal.addEventListener('abort', stop, { once: true });
    child.stdout.on('data', (chunk: Buffer) => { if (!settled) stdout = (stdout + chunk.toString('utf8')).slice(-run.tail); });
    child.stderr.on('data', (chunk: Buffer) => { if (!settled) stderr = (stderr + chunk.toString('utf8')).slice(-run.tail); });
    child.on('error', e => finish(null, false, e.message));
    // The shell has exited and every copy of its pipes is closed: nothing of the command holds them.
    child.on('close', code => finish(code, false));
  });
}
