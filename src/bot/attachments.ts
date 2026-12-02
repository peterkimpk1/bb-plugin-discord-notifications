/**
 * Image attachments on a Discord request: which are fetched, from where and how. From Discord's
 * developer documentation, read 2026-12-02 (discord/discord-api-docs, `developers/reference.mdx`
 * and `developers/resources/message.mdx`):
 *
 * - An attachment's `url` is on `cdn.discordapp.com`, the CDN base URL (Image Formatting, Image Base
 *   URL), and is signed: its `ex`, `is` and `hm` query parameters hold until a preset expiry (Image
 *   Data, Signed Attachment CDN URLs). The link is a secret while it lives: it is never logged,
 *   never shown, and dropped from storage the moment its image is settled.
 * - `media.discordapp.net` is Discord's media host (Image Formatting, CDN Endpoints; the attachment
 *   `proxy_url`). Those two hosts, over https, are the only places a download goes, redirects included.
 * - `size` and `content_type` are what the sender's client declared (Attachment Object). A declared
 *   non-image is refused unread; for the rest only the bytes received count, for size and for type.
 *
 * Nothing fetched is executed, decoded or written to a file: the bytes are checked by their first
 * few and kept in the plugin's database (`src/intake/images.ts`).
 */
import { z } from 'zod';
import { MAX_IMAGES, sniff, type ImageKind, type NewImage } from '../intake/images.ts';
import { Stopped } from '../lifecycle.ts';

export const ATTACHMENT_HOSTS: ReadonlySet<string> = new Set(['cdn.discordapp.com', 'media.discordapp.net']);
/** A redirect is followed only to Discord's own hosts, and only this many times. */
export const MAX_REDIRECTS = 3;
/** One image gets this long, from the request to its last byte. */
export const DOWNLOAD_MS = 30_000;

const DECLARED_TYPES: ReadonlySet<string> = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/gif']);
const DECLARED_NAME = /\.(?:png|jpe?g|webp|gif)$/i;

const attachmentSchema = z.object({
  filename: z.string(),
  size: z.number().int().nonnegative(),
  url: z.string(),
  content_type: z.string().optional(),
});

/** A link the bot may fetch: https, on one of Discord's attachment hosts, with no user info or port. */
export function attachmentUrl(raw: string): URL | null {
  let url: URL;
  try { url = new URL(raw); } catch { return null; }
  if (url.protocol !== 'https:' || url.username || url.password || url.port) return null;
  return ATTACHMENT_HOSTS.has(url.hostname.toLowerCase()) ? url : null;
}

/** Whether an attachment says it is one of the four image types. Only a refusal is decided from this. */
function saysImage(a: z.infer<typeof attachmentSchema>): boolean {
  const type = a.content_type?.split(';')[0]?.trim().toLowerCase();
  return type ? DECLARED_TYPES.has(type) : DECLARED_NAME.test(a.filename);
}

/** Whether a message carries an attachment that says it is an image. Such a message is read even with no text. */
export function carriesImage(attachments: readonly unknown[] | undefined): boolean {
  return (attachments ?? []).some(raw => {
    const a = attachmentSchema.safeParse(raw);
    return a.success && saysImage(a.data);
  });
}

const nameOf = (raw: unknown) => (typeof raw === 'object' && raw !== null && typeof (raw as { filename?: unknown }).filename === 'string' ? (raw as { filename: string }).filename : '');

/**
 * What is recorded for each attachment when its message is admitted, in Discord's order. The first
 * ten that say they are images wait to be downloaded; every other attachment is settled now and
 * nothing is fetched for it.
 */
export function admitFiles(attachments: readonly unknown[] | undefined): NewImage[] {
  let images = 0;
  return (attachments ?? []).map((raw, position): NewImage => {
    const skipped = (reason: NewImage['reason']): NewImage => ({ position, name: nameOf(raw), state: 'skipped', reason, source: null, declaredBytes: null });
    const a = attachmentSchema.safeParse(raw);
    if (!a.success) return skipped('failed');
    if (!saysImage(a.data)) return skipped('not-image');
    if (++images > MAX_IMAGES) return skipped('too-many');
    const url = attachmentUrl(a.data.url);
    if (!url) return skipped('failed');
    return { position, name: a.data.filename, state: 'pending', reason: null, source: url.href, declaredBytes: a.data.size };
  });
}

export type Fetched = { ok: true; data: Uint8Array; kind: ImageKind } | { ok: false; reason: 'too-large' | 'not-image' | 'failed' };

/**
 * Downloads one image. Redirects are followed by hand, each checked like the first link. The
 * transfer is cut as soon as the bytes received pass `maxBytes`. Every failure is one of three
 * fixed reasons: nothing a server or the runtime says, which could quote the link, is passed on.
 * Rejects with `Stopped` only when `signal` aborts, so a stop leaves the image waiting.
 */
export async function fetchImage(source: string, o: { fetch: typeof fetch; maxBytes: number; signal: AbortSignal; timeoutMs?: number }): Promise<Fetched> {
  const signal = AbortSignal.any([o.signal, AbortSignal.timeout(o.timeoutMs ?? DOWNLOAD_MS)]);
  const failed: Fetched = { ok: false, reason: 'failed' };
  let url = attachmentUrl(source);
  try {
    for (let hop = 0; url; hop++) {
      const response = await o.fetch(url, { redirect: 'manual', signal, headers: { accept: [...DECLARED_TYPES].join(', ') } });
      if (response.status >= 300 && response.status < 400) {
        await response.body?.cancel().catch(() => undefined);
        const location = response.headers.get('location');
        let next: URL | null = null;
        try { next = location && hop < MAX_REDIRECTS ? attachmentUrl(new URL(location, url).href) : null; } catch { next = null; }
        url = next;
        continue;
      }
      if (!response.ok || !response.body) { await response.body?.cancel().catch(() => undefined); return failed; }
      const length = Number(response.headers.get('content-length') ?? NaN);
      if (Number.isFinite(length) && length > o.maxBytes) { await response.body.cancel().catch(() => undefined); return { ok: false, reason: 'too-large' }; }
      const reader = response.body.getReader();
      const chunks: Uint8Array[] = [];
      let total = 0;
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        total += value.byteLength;
        if (total > o.maxBytes) { await reader.cancel().catch(() => undefined); return { ok: false, reason: 'too-large' }; }
        chunks.push(value);
      }
      const data = new Uint8Array(total);
      let at = 0;
      for (const c of chunks) { data.set(c, at); at += c.byteLength; }
      const kind = sniff(data);
      return kind ? { ok: true, data, kind } : { ok: false, reason: 'not-image' };
    }
    return failed;
  } catch {
    if (o.signal.aborted) throw new Stopped('stopped');
    return failed;
  }
}
