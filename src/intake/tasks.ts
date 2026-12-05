/**
 * What a start needs to know about a BB Tasks task, read through the tasks plugin's RPC: which BB
 * project the task belongs to, and which threads attached to it are working now. Nothing here
 * writes to a task.
 *
 * A request names its task one way only: the `task:` tag. Nothing reads task keys out of prose.
 */
import { z } from 'zod';
import type { BbPluginApi } from '@get-bb/plugin-sdk';

/**
 * A task key as BB Tasks writes it: a tracker prefix, a dash and a number. The prefix is what
 * BB Tasks accepts for a tracker (a letter, then letters and digits, ten characters at most, so `X`
 * is one). The one definition: the tag, the thread's name and the environment command all use it,
 * and whether such a task exists is BB Tasks' answer, never this pattern's.
 */
export const TASK_KEY = /^[A-Z][A-Z0-9]{0,9}-\d{1,9}$/;

export interface TaskFacts {
  key: string;
  taskId: string;
  /** The BB project its tracker project is linked to, or null when it is linked to none. */
  bbProjectId: string | null;
  /** Attached threads that are starting or working right now. */
  working: { threadId: string; title: string }[];
}

export interface TaskSource {
  /** Null when there is no such task. Throws when the tasks plugin cannot be read. */
  facts(key: string, signal: AbortSignal): Promise<TaskFacts | null>;
}

const projectsSchema = z.object({ projects: z.array(z.object({ id: z.string(), prefix: z.string(), linkedBbProjectId: z.string().nullable() }).passthrough()) });
const taskSchema = z.object({ task: z.object({ id: z.string(), projectId: z.string(), key: z.string() }).passthrough().nullable() });
const threadsSchema = z.object({
  taskThreads: z.array(z.object({ threadId: z.string(), title: z.string(), liveStatus: z.string() }).passthrough()),
});
/** BB Tasks' live states for an attached thread. These two mean the thread is running now. */
const WORKING = new Set(['starting', 'working']);

export function bbTaskSource(bb: Pick<BbPluginApi, 'sdk'>): TaskSource {
  const call = <T>(method: string, input: unknown, outputSchema: z.ZodType<T>, signal: AbortSignal) =>
    bb.sdk.plugins.callRpc({ pluginId: 'tasks', method, input: input as never, outputSchema, signal }) as Promise<T>;
  return {
    // Read on every call, never cached: a start decides from it, and a tracker relinked a minute ago counts.
    async facts(key, signal) {
      const { task } = await call('getTaskByKey', { taskKey: key }, taskSchema, signal);
      if (!task) return null;
      const tracker = (await call('listProjects', {}, projectsSchema, signal)).projects.find(p => p.id === task.projectId) ?? null;
      const { taskThreads } = await call('listTaskThreads', { taskId: task.id }, threadsSchema, signal);
      return {
        key, taskId: task.id, bbProjectId: tracker?.linkedBbProjectId ?? null,
        working: taskThreads.filter(t => WORKING.has(t.liveStatus)).map(t => ({ threadId: t.threadId, title: t.title })),
      };
    },
  };
}
