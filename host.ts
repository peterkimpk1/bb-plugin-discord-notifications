/**
 * Runs on a BB machine. Its one handler runs a project's environment command (`src/bot/workspace.ts`)
 * in the project's checkout on this machine, through the login shell, and returns its exit code and
 * the end of what it printed. It is called only for a run this plugin started, with a command from
 * the plugin's own settings: never text from a message.
 */
import { spawn } from 'node:child_process';
import { experimental_defineHostEntry } from '@get-bb/plugin-sdk';
import { hostContract, OUTPUT_TAIL } from './src/host/contract.ts';

/** The machine's environment without BB's own context variables; the command gets only the ones passed. */
const inherited = () => Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('BB_')));
const loginShell = () => (process.env.SHELL && /^\/[A-Za-z0-9/._-]+$/.test(process.env.SHELL) ? process.env.SHELL : '/bin/sh');

export default experimental_defineHostEntry({
  contract: hostContract,
  handlers: {
    runCommand: ({ command, cwd, env, timeoutMs }, context) => new Promise(resolve => {
      let stdout = '';
      let stderr = '';
      let timedOut = false;
      let settled = false;
      const child = spawn(loginShell(), ['-lc', command], { cwd, env: { ...inherited(), ...env }, stdio: ['ignore', 'pipe', 'pipe'] });
      const stop = () => { child.kill('SIGTERM'); setTimeout(() => child.kill('SIGKILL'), 5000).unref(); };
      const timer = setTimeout(() => { timedOut = true; stop(); }, timeoutMs);
      context.signal.addEventListener('abort', stop, { once: true });
      const finish = (exitCode: number | null, error?: string) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        context.signal.removeEventListener('abort', stop);
        resolve({ exitCode, stdout, stderr: error ? `${stderr}\n${error}`.slice(-OUTPUT_TAIL) : stderr, timedOut });
      };
      child.stdout.on('data', (chunk: Buffer) => { stdout = (stdout + chunk.toString('utf8')).slice(-OUTPUT_TAIL); });
      child.stderr.on('data', (chunk: Buffer) => { stderr = (stderr + chunk.toString('utf8')).slice(-OUTPUT_TAIL); });
      child.on('error', e => finish(null, e.message));
      child.on('close', code => finish(code));
    }),
  },
});
