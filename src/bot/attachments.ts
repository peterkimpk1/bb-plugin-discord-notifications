/**
 * Attachments on a Discord request: which are fetched, from where and how. From Discord's developer
 * documentation, read 2026-12-02 (discord/discord-api-docs, `developers/reference.mdx` and
 * `developers/resources/message.mdx`):
 *
 * - An attachment's `url` is on `cdn.discordapp.com`, the CDN base URL (Image Formatting, Image Base
 *   URL), and is signed: its `ex`, `is` and `hm` query parameters hold until a preset expiry (Image
 *   Data, Signed Attachment CDN URLs). The link is a secret while it lives: it is held in memory
 *   only until its download, never written to the database, never logged and never shown.
 * - `media.discordapp.net` is Discord's media host (Image Formatting, CDN Endpoints; the attachment
 *   `proxy_url`). Those two hosts, over https, are the only places a download goes, redirects included.
 * - `filename`, `size` and `content_type` are what the sender's client declared (Attachment Object).
 *   None of them decides anything: the size and the type come from the bytes received. The name is
 *   only shown, and refused when it carries path characters.
 *
 * Nothing fetched is executed, decoded or written to a file: the bytes are checked by their header
 * and kept in the plugin's database (`src/intake/images.ts`).
 */
import { z } from 'zod';
import { imageInfo, MAX_IMAGES, MAX_PIXELS, sniff, SNIFF_BYTES, type ImageInfo, type NewImage } from '../intake/images.ts';
import { Stopped } from '../lifecycle.ts';

export const ATTACHMENT_HOSTS: ReadonlySet<string> = new Set(['cdn.discordapp.com', 'media.discordapp.net']);
/** A redirect is followed only to Discord's own hosts, and only this many times. */
export const MAX_REDIRECTS = 3;
/** One image gets this long, from the request to its last byte. */
export const DOWNLOAD_MS = 30_000;
/** What the request asks for. The answer's own type header is not read either. */
const ACCEPT = 'image/png, image/jpeg, image/webp, image/gif';

const attachmentSchema = z.object({ filename: z.string(), url: z.string() });

/** A link the bot may fetch: https, on one of Discord's attachment hosts, with no user info or port. */
export function attachmentUrl(raw: string): URL | null {
  let url: URL;
  try { url = new URL(raw); } catch { return null; }
  if (url.protocol !== 'https:' || url.username || url.password || url.port) return null;
  return ATTACHMENT_HOSTS.has(url.hostname.toLowerCase()) ? url : null;
}

/**
 * A file name with path characters: a slash or backslash, a control character, or a name that is
 * only dots. Such an attachment is refused with a reply, whatever its bytes. A stored copy never
 * uses the sender's name, so this is the requirement, not the protection.
 */
export function hasPathCharacters(name: string): boolean {
  return /[/\\\u0000-\u001f\u007f]/.test(name) || /^\.+$/.test(name.trim());
}

/** Whether a message carries any attachment. Such a message is read even with no text: its bytes decide. */
export const carriesFile = (attachments: readonly unknown[] | undefined) => (attachments?.length ?? 0) > 0;

const nameOf = (raw: unknown) => (typeof raw === 'object' && raw !== null && typeof (raw as { filename?: unknown }).filename === 'string' ? (raw as { filename: string }).filename : '');

/**
 * What is recorded for each attachment when its message is admitted, in Discord's order, and the
 * links of those that wait to be downloaded, by position. The first ten wait unless their name or
 * link is refused; every other attachment is settled now and nothing is fetched for it.
 */
export function admitFiles(attachments: readonly unknown[] | undefined): { files: NewImage[]; links: Map<number, string> } {
  const links = new Map<number, string>();
  const files = (attachments ?? []).map((raw, position): NewImage => {
    const skipped = (reason: NewImage['reason']): NewImage => ({ position, name: nameOf(raw), state: 'skipped', reason });
    if (position >= MAX_IMAGES) return skipped('too-many');
    const a = attachmentSchema.safeParse(raw);
    if (!a.success) return skipped('failed');
    if (hasPathCharacters(a.data.filename)) return skipped('bad-name');
    const url = attachmentUrl(a.data.url);
    if (!url) return skipped('failed');
    links.set(position, url.href);
    return { position, name: a.data.filename, state: 'pending', reason: null };
  });
  return { files, links };
}

export type Fetched = { ok: true; data: Uint8Array; info: ImageInfo } | { ok: false; reason: 'too-large' | 'not-image' | 'oversize' | 'failed' };

/**
 * Downloads one image. Redirects are followed by hand, each checked like the first link. The
 * transfer is cut as soon as the bytes received pass `maxBytes`, or as soon as the first bytes are
 * not an image's signature. A `content-length` over the limit is the length the bytes would have, so
 * it is refused before they are read. Every failure is one of four fixed reasons: nothing a server or
 * the runtime says, which could quote the link, is passed on. Rejects with `Stopped` only when
 * `signal` aborts, so a stop leaves the image waiting.
 */
export async function fetchImage(source: string, o: { fetch: typeof fetch; maxBytes: number; signal: AbortSignal; timeoutMs?: number }): Promise<Fetched> {
  const signal = AbortSignal.any([o.signal, AbortSignal.timeout(o.timeoutMs ?? DOWNLOAD_MS)]);
  const failed: Fetched = { ok: false, reason: 'failed' };
  let url = attachmentUrl(source);
  try {
    for (let hop = 0; url; hop++) {
      const response = await o.fetch(url, { redirect: 'manual', signal, headers: { accept: ACCEPT } });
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
      let sniffed = false;
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        total += value.byteLength;
        if (total > o.maxBytes) { await reader.cancel().catch(() => undefined); return { ok: false, reason: 'too-large' }; }
        chunks.push(value);
        if (!sniffed && total >= SNIFF_BYTES) {
          sniffed = true;
          if (!sniff(join(chunks, total))) { await reader.cancel().catch(() => undefined); return { ok: false, reason: 'not-image' }; }
        }
      }
      const data = join(chunks, total);
      const info = imageInfo(data);
      if (!info) return { ok: false, reason: 'not-image' };
      if (info.width * info.height > MAX_PIXELS) return { ok: false, reason: 'oversize' };
      return { ok: true, data, info };
    }
    return failed;
  } catch {
    if (o.signal.aborted) throw new Stopped('stopped');
    return failed;
  }
}

function join(chunks: readonly Uint8Array[], total: number): Uint8Array {
  const data = new Uint8Array(total);
  let at = 0;
  for (const c of chunks) { data.set(c, at); at += c.byteLength; }
  return data;
}
