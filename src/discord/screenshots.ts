import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { z } from 'zod';
import type { BbPluginApi } from '@get-bb/plugin-sdk';
import type { ScreenshotInput } from './types.ts';

/**
 * A run's screenshots: the images attached to its BB task, and the files its
 * `visual-render` attestation names by SHA-256. Bytes are read once, here,
 * and travel with the queued message; nothing is ever linked.
 */
export interface TaskImage {
  id: string;
  fileName: string;
  mime: string;
  sizeBytes: number;
  createdAt: string;
  /** The BB thread whose comment added it; absent or null when no comment names one. */
  threadId?: string | null;
}

export interface TaskImageSource {
  list(taskKey: string, signal: AbortSignal): Promise<TaskImage[]>;
  read(attachmentId: string, signal: AbortSignal): Promise<Uint8Array>;
}

const RASTER = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp']);

export interface CollectOptions {
  taskKey: string;
  /** SHA-256 values a `visual-render` attestation recorded. */
  attestedSha256: readonly string[];
  /** Images larger than this are not downloaded; the formatter skips them with a note. */
  maxFileBytes: number;
  limit?: number;
}

function alt(fileName: string, attested: boolean): string {
  const words = fileName.replace(/\.[A-Za-z0-9]+$/, '').replace(/[-_]+/g, ' ').trim() || 'screenshot';
  return attested ? `Rendered result recorded by the visual-render check: ${words}` : `Screenshot: ${words}`;
}

function label(fileName: string): ScreenshotInput['label'] {
  const name = fileName.toLowerCase();
  return /(?:^|[^a-z])before(?:[^a-z]|$)/.test(name) ? 'before' : /(?:^|[^a-z])after(?:[^a-z]|$)/.test(name) ? 'after' : null;
}

export async function collectScreenshots(source: TaskImageSource, options: CollectOptions, signal: AbortSignal): Promise<{ shots: ScreenshotInput[]; images: Map<string, Uint8Array> }> {
  const attested = new Set(options.attestedSha256.map(s => s.toLowerCase()));
  const listed = (await source.list(options.taskKey, signal))
    .filter(a => RASTER.has(a.mime.toLowerCase()))
    .sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt));
  const images = new Map<string, Uint8Array>();
  const found: { shot: ScreenshotInput; attested: boolean }[] = [];
  for (const a of listed.slice(0, options.limit ?? 10)) {
    if (a.sizeBytes > options.maxFileBytes) {
      found.push({ attested: false, shot: { ref: `attachment:${a.id}`, fileName: a.fileName, contentType: a.mime, bytes: a.sizeBytes, alt: alt(a.fileName, false), label: label(a.fileName) } });
      continue;
    }
    let data: Uint8Array | null = null;
    try { data = await source.read(a.id, signal); } catch { data = null; }
    const sha = data ? createHash('sha256').update(data).digest('hex') : null;
    const isAttested = !!sha && attested.has(sha);
    if (sha && data) { images.set(sha, data); attested.delete(sha); }
    found.push({ attested: isAttested, shot: { ref: sha ?? `attachment:${a.id}`, fileName: a.fileName, contentType: a.mime, bytes: data ? data.length : null, alt: alt(a.fileName, isAttested), label: label(a.fileName) } });
  }
  // An attested image that is not on the task cannot be read here; say so rather than drop it silently.
  for (const sha of attested) {
    found.push({ attested: true, shot: { ref: `missing:${sha}`, fileName: `visual-render-${sha.slice(0, 12)}.png`, contentType: 'image/png', bytes: null, alt: 'Rendered result recorded by the visual-render check', label: null } });
  }
  found.sort((x, y) => Number(y.attested) - Number(x.attested));
  return { shots: found.map(f => f.shot), images };
}

const attachmentSchema = z.object({ id: z.string(), fileName: z.string(), mime: z.string(), sizeBytes: z.number(), isImage: z.boolean(), createdAt: z.string(), commentId: z.string().nullable().optional() });
const commentsSchema = z.object({ comments: z.array(z.object({ id: z.string(), threadId: z.string().nullable().optional() }).passthrough()) });

/**
 * Lists through the tasks plugin's RPC, as the Factory plugin does, and reads
 * bytes with `bb tasks attachment get`, the supported download path.
 */
export function bbTaskImageSource(bb: Pick<BbPluginApi, 'sdk'>, cli = process.env.BB_CLI || 'bb'): TaskImageSource {
  return {
    async list(taskKey, signal) {
      const { task } = await bb.sdk.plugins.callRpc({ pluginId: 'tasks', method: 'getTaskByKey', input: { taskKey }, signal,
        outputSchema: z.object({ task: z.object({ id: z.string() }).passthrough().nullable() }) });
      if (!task) return [];
      const { attachments } = await bb.sdk.plugins.callRpc({ pluginId: 'tasks', method: 'listAttachments', input: { taskId: task.id }, signal,
        outputSchema: z.object({ attachments: z.array(attachmentSchema.passthrough()) }) });
      // Who added each file: the thread that wrote the comment it came with.
      const { comments } = await bb.sdk.plugins.callRpc({ pluginId: 'tasks', method: 'listComments', input: { taskId: task.id }, signal, outputSchema: commentsSchema });
      const by = new Map(comments.map(c => [c.id, c.threadId ?? null]));
      return attachments.filter(a => a.isImage).map(a => ({ id: a.id, fileName: a.fileName, mime: a.mime, sizeBytes: a.sizeBytes, createdAt: a.createdAt, threadId: a.commentId ? by.get(a.commentId) ?? null : null }));
    },
    async read(attachmentId, signal) {
      if (!/^[0-9A-Za-z]{10,40}$/.test(attachmentId)) throw new Error('Invalid attachment id');
      const dir = await mkdtemp(join(tmpdir(), 'bb-discord-shot-'));
      try {
        const out = join(dir, 'image');
        await new Promise<void>((resolve, reject) => {
          execFile(cli, ['tasks', 'attachment', 'get', attachmentId, '--out', out, '--json'], { signal, timeout: 60_000, maxBuffer: 1 << 20 },
            error => (error ? reject(new Error('bb tasks attachment get failed')) : resolve()));
        });
        return new Uint8Array(await readFile(out));
      } finally { await rm(dir, { recursive: true, force: true }); }
    },
  };
}
