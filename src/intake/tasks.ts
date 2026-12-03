/**
 * What a start needs to know about a BB Tasks task, read through the tasks plugin's RPC: which BB
 * project the task belongs to, and which threads attached to it are working now. Nothing here
 * writes to a task.
 */
import { z } from 'zod';
import type { BbPluginApi } from '@get-bb/plugin-sdk';

/** A task key as BB Tasks writes it: a tracker prefix, a dash and a number. */
export const TASK_KEY = /^[A-Z][A-Z0-9]{1,9}-\d{1,6}$/;
const TASK_IN_TEXT = /(?<![A-Za-z0-9-])([A-Z][A-Z0-9]{1,9}-\d{1,6})(?![A-Za-z0-9-])/g;
/** Code spans are never read: a key inside a log line or a command is not the task the request is about. */
const CODE = /```[\s\S]*?(?:```|$)|`[^`\n]*`/g;

/**
 * The task keys a request names in its prose, for trackers that exist: `UTF-8` is not a task. With
 * `prefixes` null (the tracker list could not be read) every key-shaped word counts, so a start fails
 * closed instead of missing a task some other run holds.
 */
export function taskKeysIn(text: string, prefixes: readonly string[] | null): string[] {
  const known = prefixes && new Set(prefixes);
  const keys = [...text.replace(CODE, ' ').matchAll(TASK_IN_TEXT)].map(m => m[1]!).filter(k => !known || known.has(k.split('-')[0]!));
  return [...new Set(keys)];
}

export interface TaskFacts {
  key: string;
  taskId: string;
  /** The BB project its tracker project is linked to, or null when it is linked to none. */
  bbProjectId: string | null;
  /** Every thread attached to the task. */
  threadIds: string[];
  /** Attached threads that are starting or working right now. */
  working: { threadId: string; title: string }[];
}

export interface TaskSource {
  /** Tracker prefixes, such as `NM`. */
  prefixes(signal: AbortSignal): Promise<string[]>;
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
  let projects: { at: number; list: z.infer<typeof projectsSchema>['projects'] } | null = null;
  async function trackers(signal: AbortSignal) {
    if (projects && Date.now() - projects.at < 60_000) return projects.list;
    projects = { at: Date.now(), list: (await call('listProjects', {}, projectsSchema, signal)).projects };
    return projects.list;
  }
  return {
    async prefixes(signal) { return (await trackers(signal)).map(p => p.prefix); },
    async facts(key, signal) {
      const { task } = await call('getTaskByKey', { taskKey: key }, taskSchema, signal);
      if (!task) return null;
      const tracker = (await trackers(signal)).find(p => p.id === task.projectId) ?? null;
      const { taskThreads } = await call('listTaskThreads', { taskId: task.id }, threadsSchema, signal);
      return {
        key, taskId: task.id, bbProjectId: tracker?.linkedBbProjectId ?? null,
        threadIds: taskThreads.map(t => t.threadId),
        working: taskThreads.filter(t => WORKING.has(t.liveStatus)).map(t => ({ threadId: t.threadId, title: t.title })),
      };
    },
  };
}
