/**
 * Whether a run's evidence can leave as its bytes (NM-3461). Every string the plugin sends passes the
 * sealer (`egress.ts`), but a file's bytes do not: `seal.data` passes a `Uint8Array` as it is. So a
 * file is uploaded only when every text in it is text the sealer leaves as it is. Its bytes are never
 * changed, because a provenance record vouches for them as they are: a file that fails is withheld.
 *
 * - An HTML demo must be plain UTF-8, with no byte order mark, no NUL byte and no invalid sequence,
 *   which are how text hides from a check that reads UTF-8. Its text must pass the sealer as it is,
 *   with JavaScript escapes read (`\x2F`, `\/` and the `\u` forms), and as a reader sees it, without
 *   markup, comments or invisible characters. The sealer itself reads HTML entities and `%XX` escapes.
 * - Any other file (a PNG, a JPEG, a clip) is read byte for byte as Latin-1 with its NUL bytes dropped,
 *   so the sealer reads text in its metadata whether it is UTF-8 or UTF-16. A PNG's compressed text
 *   chunks are inflated and read the same way; one that cannot be read in full fails.
 *
 * Text drawn into the pictures themselves is not text here: the provenance check is what vouches for
 * them (`collect.ts`).
 */
import { inflateSync } from 'node:zlib';
import type { Sealer } from '../egress.ts';

/** The most text one compressed PNG chunk may hold; a chunk that inflates to more is not read, and fails. */
const MAX_CHUNK_TEXT = 1024 * 1024;
const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];

/** True when the sealer would leave every text in `bytes` as it is, so they can be uploaded unchanged. */
export function passesSealer(bytes: Uint8Array, contentType: string, seal: Sealer): boolean {
  const unchanged = (text: string) => seal.text(text) === text;
  if (contentType === 'text/html') {
    const text = strictUtf8(bytes);
    if (text === null) return false;
    const unescaped = unescapeJs(text);
    // Markup inside a word joins it on the screen; markup between blocks parts words.
    return [text, unescaped, visible(unescaped, ''), visible(unescaped, ' ')].every(unchanged);
  }
  const chunks = PNG_SIGNATURE.every((b, i) => bytes[i] === b) ? pngCompressedText(bytes) : [];
  return chunks !== null && [bytes, ...chunks].every(part => unchanged(latin1(part)));
}

/** The text of UTF-8 bytes with no byte order mark and no NUL; null for anything else. */
function strictUtf8(bytes: Uint8Array): string | null {
  // UTF-16 and UTF-32 marks are not UTF-8 and fail below; UTF-16 text without one holds NUL bytes.
  if (bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) return null;
  if (bytes.includes(0)) return null;
  try { return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes); } catch { return null; }
}

/** `text` with its JavaScript escapes read, again until none is left (an escape can be escaped). */
function unescapeJs(text: string): string {
  const once = (s: string) => s.replace(/\\(?:u\{([0-9A-Fa-f]{1,6})\}|u([0-9A-Fa-f]{4})|x([0-9A-Fa-f]{2})|(\/))/g,
    (match, braced?: string, u?: string, x?: string, slash?: string) => {
      if (slash) return '/';
      const code = parseInt(braced ?? u ?? x!, 16);
      return code <= 0x10ffff ? String.fromCodePoint(code) : match;
    });
  let out = text;
  for (let pass = 0; pass < 4; pass++) {
    const next = once(out);
    if (next === out) break;
    out = next;
  }
  return out;
}

/** What a reader of the page sees, each tag read as `joiner`: no comments, no tags, no invisible format characters. */
const visible = (html: string, joiner: string) =>
  html.replace(/<!--[\s\S]*?(?:-->|$)/g, joiner).replace(/<[^>]*>/g, joiner).replace(/\p{Cf}/gu, '');

/** Each byte as one character, with NUL bytes dropped so UTF-16 text reads as the text it is. */
const latin1 = (bytes: Uint8Array) => Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString('latin1').replace(/\0/g, '');

/**
 * The text of each compressed text chunk in a PNG (`zTXt`, and `iTXt` when compressed), inflated. Null
 * when the chunks cannot be walked, or one cannot be inflated within `MAX_CHUNK_TEXT`.
 */
function pngCompressedText(bytes: Uint8Array): Uint8Array[] | null {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const texts: Uint8Array[] = [];
  for (let at = PNG_SIGNATURE.length; at < bytes.length;) {
    if (at + 12 > bytes.length) return null;
    const start = at + 8;
    const end = start + view.getUint32(at);
    if (end + 4 > bytes.length) return null;
    const type = String.fromCharCode(...bytes.subarray(at + 4, start));
    const data = bytes.subarray(start, end);
    const keyword = data.indexOf(0);
    let packed: Uint8Array | null = null;
    if (type === 'zTXt') {
      if (keyword < 0) return null;
      packed = data.subarray(keyword + 2);
    } else if (type === 'iTXt' && keyword >= 0 && data[keyword + 1] === 1) {
      // Keyword, flag, method, then a language tag and a translated keyword, each ended by NUL.
      const language = data.indexOf(0, keyword + 3);
      const translated = language < 0 ? -1 : data.indexOf(0, language + 1);
      if (translated < 0) return null;
      packed = data.subarray(translated + 1);
    }
    if (packed) {
      try { texts.push(new Uint8Array(inflateSync(packed, { maxOutputLength: MAX_CHUNK_TEXT }))); } catch { return null; }
    }
    if (type === 'IEND') break;
    at = end + 4;
  }
  return texts;
}
