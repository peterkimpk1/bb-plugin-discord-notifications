/**
 * Runs on a BB machine. Its one handler runs a project's environment command (`src/bot/workspace.ts`)
 * in the project's checkout on this machine, through the login shell, and returns its exit code and
 * the end of what it printed. It is called only for a run this plugin started, with a command from
 * the plugin's own settings: never text from a message.
 */
import { experimental_defineHostEntry } from '@get-bb/plugin-sdk';
import { hostContract, OUTPUT_TAIL } from './src/host/contract.ts';
import { runCommand } from './src/host/run.ts';

/** The machine's environment without BB's own context variables; the command gets only the ones passed. */
const inherited = () => Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('BB_')));
const loginShell = () => (process.env.SHELL && /^\/[A-Za-z0-9/._-]+$/.test(process.env.SHELL) ? process.env.SHELL : '/bin/sh');

export default experimental_defineHostEntry({
  contract: hostContract,
  handlers: {
    // In its own process group, killed whole at the deadline or when the caller gives up (`src/host/run.ts`).
    runCommand: ({ command, cwd, env, timeoutMs }, context) =>
      runCommand({ shell: loginShell(), command, cwd, env: { ...inherited(), ...env }, timeoutMs, tail: OUTPUT_TAIL }, context.signal),
  },
});
