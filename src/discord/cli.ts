import { isAbsolute, join } from 'node:path';
import type { Sealer } from '../egress.ts';
import type { BbPluginApi, PluginCliContext } from '@get-bb/plugin-sdk';
import { buildPreview, PREVIEW_KINDS, type PreviewImage, type PreviewKind } from './preview.ts';
import { buildSample, FIRST_SAMPLE, SAMPLE_MARK } from './sample.ts';
import type { DiscordDelivery } from './delivery.ts';
import { NOTIFICATIONS } from './delivery.ts';

export { PREVIEW_KINDS };

/** File access for `preview`: the invoking machine's files in BB, or the local disk in the script. */
export interface PreviewIo {
  read(path: string): Promise<Uint8Array | null>;
  write(path: string, text: string): Promise<void>;
  resolve(path: string): string;
}

const TYPES: Record<string, string> = { png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp', svg: 'image/svg+xml' };

function base(path: string): string {
  return path.split(/[\\/]/).pop() ?? path;
}

function dir(path: string): string {
  const i = Math.max(path.lastIndexOf('/'), path.lastIndexOf('\\'));
  return i <= 0 ? (i === 0 ? '/' : '.') : path.slice(0, i);
}

export interface PreviewArgs {
  file: string;
  event: PreviewKind;
  /** `path` or `path#alt text`, as with `gh pr comment --attach`. */
  images: string[];
  out: string | undefined;
  channel: 'forum' | 'text';
  seal: Sealer;
  at?: number;
}

/** Writes `payloads.json` and `preview.html`; posts nothing. */
export async function runPreview(args: PreviewArgs, io: PreviewIo) {
  const file = io.resolve(args.file);
  const source = await io.read(file);
  if (!source) throw new Error(`Cannot read ${args.file}`);
  const images: PreviewImage[] = [];
  for (const spec of args.images) {
    const hash = spec.indexOf('#');
    const path = io.resolve(hash >= 0 ? spec.slice(0, hash) : spec);
    const name = base(path);
    const ext = (/\.([A-Za-z0-9]+)$/.exec(name)?.[1] ?? '').toLowerCase();
    images.push({
      fileName: name, contentType: TYPES[ext] ?? 'application/octet-stream', data: await io.read(path),
      alt: hash >= 0 ? spec.slice(hash + 1) : name.replace(/\.[^.]+$/, '').replace(/[-_]+/g, ' '),
    });
  }
  const out = io.resolve(args.out ?? `${dir(file)}/${base(file).replace(/\.[^.]+$/, '')}-discord-preview`);
  const input = { source: new TextDecoder().decode(source), kind: args.event, images, seal: args.seal, channel: args.channel, at: args.at ?? Date.now() };
  const build = () => buildPreview(input, `Discord preview: ${base(file)}`);
  const jsonPath = `${out}/payloads.json`;
  const htmlPath = `${out}/preview.html`;
  await io.write(jsonPath, build().json);
  // Built again for the second file: nothing written is text that was sealed before a wait.
  const preview = build();
  await io.write(htmlPath, preview.html);
  return {
    payloads: jsonPath, html: htmlPath,
    operations: preview.operations.map(o => ({ step: o.step, operation: o.operation, files: o.payload.files.map(f => f.filename) })),
  };
}

export interface SampleDeps {
  configured(): boolean;
  /** Read only. Builds before the claim table kept the sample's mark here, written after the enqueue. */
  kv: { get<T>(key: string): Promise<T | undefined> };
  delivery: DiscordDelivery;
  flush(): Promise<void>;
  seal: Sealer;
  now?: () => number;
  wait?: (ms: number) => Promise<void>;
  id: string;
}

export interface SampleMark { at: string; eventId: string }

/**
 * Posts one sample message through the plugin's own webhook setting, then
 * edits it once. Refuses a second run unless `again` is set, so a rollout
 * step cannot post twice by accident. The sample is queued and its claim is
 * written in one database transaction, so there is never a queued sample
 * without a claim, and the claim stays after the outbox has pruned the rows.
 * The first sample also has fixed row ids, so of two runs started together
 * only one queues anything.
 */
export async function runSample(again: boolean, deps: SampleDeps): Promise<{ exitCode: number; report: Record<string, unknown> }> {
  if (!deps.configured()) {
    return { exitCode: 1, report: { error: 'Set the secret webhook URL in BB Settings > Discord Notifications and enable notifications first.' } };
  }
  const now = deps.now ?? Date.now;
  // A sample an earlier build marked in the key-value store still counts: it becomes the claim.
  const mark = await deps.kv.get<SampleMark>(SAMPLE_MARK);
  const inherited = typeof mark?.eventId === 'string' ? { eventId: mark.eventId, at: Number.isFinite(Date.parse(mark.at)) ? Date.parse(mark.at) : now() } : null;
  const sample = buildSample(deps.id, now(), deps.seal, again ? undefined : FIRST_SAMPLE);
  // Nothing is awaited from here until the sample is queued and claimed, in one transaction.
  const taken = deps.delivery.postOnce(SAMPLE_MARK, again, inherited, sample.eventId, sample.lane, NOTIFICATIONS, sample.payloads, sample.images, now());
  if (!taken.queued) {
    const previous = taken.previous;
    return {
      exitCode: 1,
      report: {
        error: previous ? `A sample was already queued at ${new Date(previous.at).toISOString()}. Pass --again to post another.` : 'A sample was already queued. Pass --again to post another.',
        previous: deps.delivery.queue.status(previous?.eventId ?? sample.eventId),
      },
    };
  }
  const wait = deps.wait ?? (ms => new Promise(r => setTimeout(r, ms)));
  const deadline = now() + 90_000;
  let rows = deps.delivery.queue.status(sample.eventId);
  while (rows.some(r => r.status === 'pending') && now() < deadline) {
    await deps.flush();
    rows = deps.delivery.queue.status(sample.eventId);
    if (rows.some(r => r.status === 'pending')) await wait(500);
  }
  const failed = rows.some(r => r.status === 'failed');
  const pending = rows.some(r => r.status === 'pending');
  return {
    exitCode: failed ? 1 : 0,
    report: {
      sample: sample.eventId,
      steps: rows.map((r, i) => ({ step: i === 0 ? 'post message with card, body and two screenshots' : 'edit the same message to a later status', status: r.status, error: r.error })),
      ...(pending ? { note: 'Still pending: the delivery worker will retry. Check `bb discord-notifications status`.' } : {}),
    },
  };
}

/**
 * Preview file access through BB: paths resolve against the caller's working
 * directory and are read and written on the calling thread's machine.
 */
export async function sdkPreviewIo(bb: Pick<BbPluginApi, 'sdk'>, ctx: PluginCliContext): Promise<PreviewIo> {
  let hostId: string | undefined;
  if (ctx.threadId) {
    try {
      const { environmentId } = await bb.sdk.threads.get({ threadId: ctx.threadId });
      if (environmentId) hostId = (await bb.sdk.environments.get({ environmentId })).hostId;
    } catch { hostId = undefined; }
  }
  return {
    resolve: path => (isAbsolute(path) || !ctx.cwd ? path : join(ctx.cwd, path)),
    async read(path) {
      try {
        const file = await bb.sdk.files.read({ ...(hostId ? { hostId } : {}), path });
        if (!('content' in file)) return null;
        return file.contentEncoding === 'base64' ? new Uint8Array(Buffer.from(file.content, 'base64')) : new TextEncoder().encode(file.content);
      } catch { return null; }
    },
    async write(path, text) {
      await bb.sdk.files.write({ ...(hostId ? { hostId } : {}), path, content: text, createParents: true });
    },
  };
}
