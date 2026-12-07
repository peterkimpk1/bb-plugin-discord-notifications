/**
 * The one call the server makes on a machine through this plugin's host entry (`host.ts`): run a
 * project's environment command there and hand back what it printed. Shared by both sides.
 */
import { defineRpcContract } from '@get-bb/plugin-sdk';
import { z } from 'zod';

/** The most of each stream kept, from the end. A path is printed last. */
export const OUTPUT_TAIL = 64 * 1024;

export const hostContract = defineRpcContract({
  runCommand: {
    input: z.object({
      command: z.string().min(1).max(4000),
      cwd: z.string().min(1).max(4096),
      env: z.record(z.string().regex(/^[A-Z][A-Z0-9_]{0,63}$/), z.string().max(400)),
      timeoutMs: z.number().int().min(1000).max(60 * 60_000),
    }).strict(),
    output: z.object({ exitCode: z.number().int().nullable(), stdout: z.string(), stderr: z.string(), timedOut: z.boolean() }).strict(),
  },
});
