/**
 * What a start needs to know about a BB Tasks task, read through the tasks plugin's RPC: which BB
 * project the task belongs to, and which threads attached to it are working now. Nothing here
 * writes to a task.
 */
import { z } from 'zod';
import type { BbPluginApi } from '@get-bb/plugin-sdk';

/** A task key as BB Tasks writes it: a tracker prefix, a dash and a number. */
export const TASK_KEY = /^[A-Z][A-Z0-9]{1,9}-\d{1,6}$/;
/**
 * What may stand between a key's prefix and its number in text someone typed or pasted: any dash
 * or minus sign, an underscore, a space, an invisible format character, or nothing. A run reads
 * `nm-7`, `NM‑7`, `NM−7` and `NM 7` as the task NM-7, so the check does too.
 */
const DASH = '\\p{Pd}\\u2212_';
const BETWEEN = `[\\s\\p{Cf}${DASH}]{0,3}`;
/** Anything shaped like a key, whatever its tracker: a reference, never a word of a request. */
export const KEY_SHAPED = new RegExp(`(?<![\\p{L}\\p{N}])[A-Za-z][A-Za-z0-9]{1,9}[${DASH}]\\d{1,6}(?![\\p{L}\\p{N}])`, 'gu');

/**
 * The one reader of task keys in a request's text, for the trackers that exist: `UTF-8` is not a
 * task. It reads a key in any case, with any dash, an underscore, a space or nothing before the
 * number, in prose and in code alike, and returns each as BB Tasks writes it (`NM-7`). The run gets
 * the whole request, so every task a reader could take from it is checked.
 */
export function taskKeysIn(text: string, prefixes: readonly string[]): string[] {
  const pattern = taskKeyPattern(prefixes);
  return pattern ? [...new Set([...text.matchAll(pattern)].map(m => `${m[1]!.toUpperCase()}-${m[2]!}`))] : [];
}

/** Matches a key of one of these trackers in any spelling; null when there are none. Group 1 is the prefix, group 2 the number. */
export function taskKeyPattern(prefixes: readonly string[]): RegExp | null {
  const known = [...new Set(prefixes.map(p => p.toUpperCase()))].filter(p => /^[A-Z][A-Z0-9]{1,9}$/.test(p)).sort((a, b) => b.length - a.length);
  return known.length ? new RegExp(`(?<![\\p{L}\\p{N}])(${known.join('|')})${BETWEEN}(\\d{1,6})(?![\\p{L}\\p{N}])`, 'giu') : null;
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
  // Read on every call, never cached: a start decides from it, and a tracker relinked a minute ago counts.
  const trackers = async (signal: AbortSignal) => (await call('listProjects', {}, projectsSchema, signal)).projects;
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
