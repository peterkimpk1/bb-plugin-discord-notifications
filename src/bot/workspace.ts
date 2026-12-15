/**
 * Where a run started from Discord works. By default it is BB's own new worktree, as a thread
 * started in BB gets. A project can name its own environment command instead (the plugin setting
 * `projectEnvironments`): the command runs on the run's machine, in the project's checkout there,
 * and prints the path to work in as JSON. npi-manager uses this for its external worktrees.
 *
 * The command runs inside BB's own environment step, through the environment provider registered
 * here, after BB has created the thread. So the spawn stays one call (`starts.ts`), the command knows
 * the thread's id, and a failure shows on the thread in BB, as any environment failure does.
 *
 * The provider is on BB's environment provider API 2 (NM-3938): `create` gets the environment, not
 * the thread, and asks BB for the branch name (`branchName()`). BB names a thread's branch
 * `<prefix><slug(title)>-<threadId>`, so the thread's id is read from its end: BB links the thread to
 * the environment only after `create` returns, so no list of the environment's threads has it yet.
 * The path belongs to the project's tooling (`ownsPath: false`), so BB runs no setup
 * there and nothing calls `setup(path)`; and the path is known only once the command printed it, so
 * there is no `locate()`.
 */
import { z } from 'zod';
import type { BbPluginApi } from '@get-bb/plugin-sdk';
import type { Db } from '../db.ts';
import type { Sealer } from '../egress.ts';
import { hostContract } from '../host/contract.ts';
import { TASK_KEY } from '../intake/tasks.ts';
import { own } from '../own.ts';
import { bounded, Stopped } from '../lifecycle.ts';

/** The environment provider's id. Provider ids are unique across running plugins. */
export const ENVIRONMENT_PROVIDER_ID = 'discord-project-command';

export const projectEnvironmentSchema = z.object({
  /** Run with the machine's login shell in the project's checkout. Its last line of output is `{"path": "/absolute/path"}`. */
  command: z.string().trim().min(1).max(4000),
  /** The command names its worktree after the task, so a request with no task key is not started in this project. */
  needsTask: z.boolean().default(false),
  timeoutMinutes: z.number().int().min(1).max(60).default(20),
}).strict();
export type ProjectEnvironment = z.infer<typeof projectEnvironmentSchema>;
export const projectEnvironmentsSchema = z.record(z.string().regex(/^proj_[a-z0-9]+$/), projectEnvironmentSchema);
export type ProjectEnvironments = z.infer<typeof projectEnvironmentsSchema>;

/** The setting's value. Empty: every project uses BB's own worktree. Unreadable: an Error, and nothing starts. */
export function parseProjectEnvironments(raw: string | undefined): ProjectEnvironments | Error {
  if (!raw || !raw.trim()) return {};
  try {
    const parsed = projectEnvironmentsSchema.safeParse(JSON.parse(raw));
    return parsed.success ? parsed.data : new Error('The projects\' environment setting is not valid');
  } catch {
    return new Error('The projects\' environment setting is not JSON');
  }
}

/** What the spawn passes the provider. Typed fields only; never message text. */
export const workspaceInputsSchema = z.object({
  task: z.string().regex(TASK_KEY).nullable().default(null),
  request: z.string().regex(/^\d{1,20}$/).nullable().default(null),
});

/** Appended to the plugin's one migration list. Never edit a shipped statement. */
export const WORKSPACE_MIGRATIONS: string[] = [
  // The path each launch's command printed, so a create BB repeats after a restart reuses it.
  `CREATE TABLE bot_workspaces (path_key TEXT PRIMARY KEY, host_id TEXT NOT NULL, path TEXT NOT NULL, created_at INTEGER NOT NULL)`,
];

/** The last line of output that is a JSON object naming an absolute path. */
export function printedPath(stdout: string): string | null {
  const lines = stdout.replace(/\r/g, '').split('\n').map(l => l.trim()).filter(Boolean).reverse();
  for (const l of lines) {
    if (!l.startsWith('{')) continue;
    try {
      const value = JSON.parse(l) as { path?: unknown };
      if (typeof value.path === 'string' && value.path.startsWith('/') && !value.path.includes('\0') && value.path.length <= 4096) return value.path;
    } catch { /* not this line */ }
  }
  return null;
}

/** The variables the command gets. A task key `NM-3472` gives `BB_TASK_KEY=NM-3472` and `BB_TASK_NUMBER=3472`. */
export function commandEnv(c: { threadId: string; projectId: string; pathKey: string; branch: string; task: string | null; request: string | null }) {
  return {
    BB_THREAD_ID: c.threadId, BB_PROJECT_ID: c.projectId, BB_PATH_KEY: c.pathKey, BB_BRANCH_NAME: c.branch,
    BB_TASK_KEY: c.task ?? '', BB_TASK_NUMBER: c.task ? c.task.split('-')[1]! : '', DISCORD_REQUEST_ID: c.request ?? '',
  };
}

type HostClient = { call(method: 'runCommand', input: z.input<typeof hostContract.runCommand.input>, options: { hostId: string; signal: AbortSignal }): Promise<z.output<typeof hostContract.runCommand.output>> };

export interface WorkspaceDeps {
  db: Db;
  seal: Sealer;
  environments(): ProjectEnvironments | Error;
  host: HostClient;
  pathsExist(hostId: string, path: string, signal: AbortSignal): Promise<boolean>;
  now?: () => number;
}

const tail = (text: string, lines = 6) => text.replace(/\r/g, '').split('\n').filter(l => l.trim()).slice(-lines).join('\n');

/**
 * The provider's operations, separate from registration so tests can call them. `create` is
 * idempotent for its `pathKey`: a path already printed for it, and still there, is returned without
 * running the command again.
 */
export function workspaceOperations(d: WorkspaceDeps) {
  const now = d.now ?? Date.now;
  const configFor = (projectId: string): ProjectEnvironment | string => {
    const all = d.environments();
    if (all instanceof Error) return all.message;
    return own(all, projectId) ?? 'This project has no environment command in the Discord Notifications settings';
  };
  return {
    availability(projectId: string) {
      const c = configFor(projectId);
      return typeof c === 'string' ? { status: 'unavailable' as const, message: c } : { status: 'available' as const };
    },
    validate(projectId: string, task: string | null) {
      const c = configFor(projectId);
      if (typeof c === 'string') return { action: 'refuse' as const, message: c };
      if (c.needsTask && !task) return { action: 'refuse' as const, message: 'This project\'s environment command needs a task key' };
      return { action: 'accept' as const };
    },
    async create(ctx: {
      projectId: string; hostId: string; checkout: string; pathKey: string;
      /** The thread the environment is for, and the branch name: asked for only when the command is about to run. */
      threadId: string | (() => Promise<string>); branch: string | (() => Promise<string>);
      task: string | null; request: string | null; signal: AbortSignal; report: { step(text: string): void; log(text: string): void };
    }): Promise<{ status: 'created'; path: string; ownsPath: false } | { status: 'failed'; message: string }> {
      const failed = (message: string) => ({ status: 'failed' as const, message: d.seal.text(message).slice(0, 1000) });
      const c = configFor(ctx.projectId);
      if (typeof c === 'string') return failed(c);
      if (c.needsTask && !ctx.task) return failed('This project\'s environment command needs a task key');
      const known = d.db.prepare('SELECT path FROM bot_workspaces WHERE path_key=? AND host_id=?').get(ctx.pathKey, ctx.hostId) as { path: string } | undefined;
      if (known && await d.pathsExist(ctx.hostId, known.path, ctx.signal).catch(() => false)) return { status: 'created', path: known.path, ownsPath: false };
      let result: Awaited<ReturnType<HostClient['call']>>;
      // The machine kills the command's whole process group at the deadline (`src/host/run.ts`). This
      // side waits a little longer for its answer and then gives the call up, which tells the machine
      // to kill the group too: a machine that never answers does not leave the command running unasked.
      const timeoutMs = c.timeoutMinutes * 60_000;
      let threadId: string, branch: string;
      try {
        threadId = typeof ctx.threadId === 'string' ? ctx.threadId : await ctx.threadId();
        branch = typeof ctx.branch === 'string' ? ctx.branch : await ctx.branch();
      } catch (error) {
        if (ctx.signal.aborted) throw error;
        return failed(`BB could not say which thread or branch the environment is for: ${error instanceof Error ? error.message : String(error)}`);
      }
      ctx.report.step('Running the project\'s environment command');
      const call = new AbortController();
      try {
        result = await bounded(d.host.call('runCommand', {
          command: c.command, cwd: ctx.checkout, timeoutMs,
          env: commandEnv({ threadId, projectId: ctx.projectId, pathKey: ctx.pathKey, branch, task: ctx.task, request: ctx.request }),
        }, { hostId: ctx.hostId, signal: AbortSignal.any([ctx.signal, call.signal]) }), ctx.signal, timeoutMs + HOST_ANSWER_MS);
      } catch (error) {
        call.abort();
        if (error instanceof Stopped && error.reason === 'deadline') return failed(`The environment command did not finish within ${c.timeoutMinutes} minutes, and the machine did not say so; it was told to stop it`);
        return failed(`The environment command could not be run on the machine: ${error instanceof Error ? error.message : String(error)}`);
      }
      if (result.stderr.trim()) ctx.report.log(d.seal.text(tail(result.stderr)));
      if (result.timedOut) return failed(`The environment command did not finish within ${c.timeoutMinutes} minutes`);
      if (result.exitCode !== 0) return failed(`The environment command exited with ${result.exitCode ?? 'a signal'}: ${tail(result.stderr) || tail(result.stdout)}`);
      const path = printedPath(result.stdout);
      if (!path) return failed('The environment command printed no JSON line with an absolute "path"');
      if (!await d.pathsExist(ctx.hostId, path, ctx.signal).catch(() => false)) return failed(`The path the environment command printed does not exist on the machine: ${path}`);
      d.db.prepare('INSERT INTO bot_workspaces(path_key,host_id,path,created_at) VALUES(?,?,?,?) ON CONFLICT(path_key) DO UPDATE SET host_id=excluded.host_id, path=excluded.path')
        .run(ctx.pathKey, ctx.hostId, path, now());
      // The project's own tooling owns its worktrees: BB does not delete the path when the environment retires.
      return { status: 'created', path, ownsPath: false };
    },
  };
}

const HOST_MS = 10_000;
/** How long past the command's deadline this side waits for the machine to say the command timed out. */
const HOST_ANSWER_MS = 30_000;

/**
 * The thread an environment is for, from the branch BB names for it: `<prefix><slug(title)>-<threadId>`,
 * or `<prefix><threadId>` with no title (`PluginEnvironmentProviderSteps.branchName`). An environment made with no thread gets a branch
 * named after the environment, and no command run: the command is named after the thread.
 */
export function threadOfBranch(branch: string): string {
  // `<prefix><id>` when the thread has no title: the id may follow the prefix with no dash.
  const id = /(?<![A-Za-z0-9])(thr_[A-Za-z0-9]+)$/.exec(branch)?.[1];
  if (!id) throw new Error(`the branch BB named, ${branch}, does not end in a thread id, and the command is named after the thread`);
  return id;
}

/** Registers the provider. A project with no command never offers it. */
export function registerWorkspaceProvider(bb: Pick<BbPluginApi, 'experimental_environments' | 'hosts' | 'sdk'>, d: Omit<WorkspaceDeps, 'host' | 'pathsExist'>) {
  const host = bb.hosts.experimental_client({ contract: hostContract });
  const ops = workspaceOperations({
    ...d,
    host: host as unknown as HostClient,
    pathsExist: async (hostId, path, signal) => {
      const r = await bounded(bb.sdk.hosts.pathsExist({ hostId, paths: [path], signal }), signal, HOST_MS);
      return own(r.existence, path) === true;
    },
  });
  bb.experimental_environments.register({
    apiVersion: 2,
    id: ENVIRONMENT_PROVIDER_ID,
    displayName: 'Project environment command',
    description: 'Runs the project\'s environment command from the Discord Notifications settings on the machine, and works in the path it prints.',
    icon: 'Terminal',
    requires: { projectCheckout: true },
    inputs: workspaceInputsSchema,
    availability: ({ project }) => ops.availability(project.id),
    validate: ({ project, inputs }) => ops.validate(project.id, inputs.task),
    create: ctx => ops.create({
      projectId: ctx.project.id, hostId: ctx.host.id, checkout: ctx.projectCheckout.path, pathKey: ctx.pathKey,
      // BB names the branch once the thread's title settles, so it is asked for as late as it can be.
      threadId: async () => threadOfBranch(await ctx.branchName()),
      branch: () => ctx.branchName(),
      task: ctx.inputs.task, request: ctx.inputs.request, signal: ctx.signal, report: ctx.report,
    }),
    // Nothing to remove: the path belongs to the project's tooling, which cleans it up.
    remove: async () => ({ status: 'removed' }),
  });
}
