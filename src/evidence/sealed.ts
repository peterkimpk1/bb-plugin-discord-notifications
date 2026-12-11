/**
 * Whether a run's evidence can leave as its bytes (NM-3461). Every string the plugin sends passes the
 * sealer (`egress.ts`), and a run's own text also passes the run-text rules (`redactRunText`, NM-3737),
 * but a file's bytes pass neither: `seal.data` passes a `Uint8Array` as it is. So a file is uploaded
 * only when every text in it is text both would leave as it is. Its bytes are never changed, because a
 * provenance record vouches for them as they are: a file that fails is withheld.
 *
 * - An HTML demo must be plain UTF-8, with no byte order mark, no NUL byte and no invalid sequence,
 *   which are how text hides from a check that reads UTF-8. Its text must pass as it is, with
 *   JavaScript escapes read (`\x2F`, `\/` and the `\u` forms), and as a reader sees it, without markup,
 *   comments or invisible characters. Both checks read HTML entities and `%XX` escapes themselves.
 *   A base64 `data:` URI of an image, a font or a sound is set aside from that text only when its
 *   bytes are what its type says (`MEDIA`); those bytes are then checked as a file of their own.
 * - Any other file (a PNG, a JPEG, a clip) is read byte for byte as Latin-1 with its NUL bytes dropped,
 *   so the sealer reads text in its metadata whether it is UTF-8 or UTF-16. The run-text rules read
 *   its runs of printable text (`PRINTABLE_RUN`) and each PNG text chunk, inflated when compressed. A
 *   PNG whose chunks cannot be read in full, or that goes on after its end, fails.
 *
 * Text drawn into the pictures themselves is not text here: the provenance check is what vouches for
 * them (`collect.ts`).
 */
import { inflateSync } from 'node:zlib';
import { redactRunText } from '../discord/safety.ts';
import type { Sealer } from '../egress.ts';

/** The most text one compressed PNG chunk may hold; a chunk that inflates to more is not read, and fails. */
const MAX_CHUNK_TEXT = 1024 * 1024;
const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
/**
 * Where metadata text sits in a binary file: sixteen or more printable characters in a row, long enough
 * for every token, webhook, DSN and signed link the run-text rules know. Random bytes, as compressed
 * pictures are, make about one run that long per 8 MiB; at twelve they make fifty, and one in about
 * thirteen thousand such runs reads to the rules as a link with a query.
 */
const PRINTABLE_RUN = /[\t\n\r\x20-\x7e]{16,}/g;

const ascii = (bytes: Uint8Array, at: number, text: string) => [...text].every((c, i) => bytes[at + i] === c.charCodeAt(0));
const signed = (bytes: Uint8Array, start: readonly number[]) => start.every((b, i) => bytes[i] === b);
const png = (b: Uint8Array) => signed(b, PNG_SIGNATURE);
const woff = (b: Uint8Array) => ascii(b, 0, 'wOFF');
const woff2 = (b: Uint8Array) => ascii(b, 0, 'wOF2');
const ttf = (b: Uint8Array) => signed(b, [0, 1, 0, 0]) || ascii(b, 0, 'true');
const otf = (b: Uint8Array) => ascii(b, 0, 'OTTO');
/** The `data:` types set aside as media, each with the start its bytes must have. SVG is text and is not here. */
const MEDIA: Record<string, (bytes: Uint8Array) => boolean> = {
  'image/png': png,
  'image/jpeg': b => signed(b, [0xff, 0xd8, 0xff]),
  'image/gif': b => ascii(b, 0, 'GIF87a') || ascii(b, 0, 'GIF89a'),
  'image/webp': b => ascii(b, 0, 'RIFF') && ascii(b, 8, 'WEBP'),
  'font/woff': woff, 'application/font-woff': woff, 'application/x-font-woff': woff,
  'font/woff2': woff2, 'application/font-woff2': woff2, 'application/x-font-woff2': woff2,
  'font/ttf': ttf, 'application/x-font-ttf': ttf,
  'font/otf': otf, 'application/x-font-opentype': otf,
  'audio/mpeg': b => ascii(b, 0, 'ID3') || (b[0] === 0xff && (b[1]! & 0xe0) === 0xe0),
  'audio/ogg': b => ascii(b, 0, 'OggS'),
  'audio/wav': b => ascii(b, 0, 'RIFF') && ascii(b, 8, 'WAVE'),
};
/** A base64 `data:` URI, with a charset at most before `;base64`. */
const DATA_URI = /(data:([a-z0-9.+-]+\/[a-z0-9.+-]+)(?:;charset=[a-z0-9_-]+)?;base64,)([A-Za-z0-9+/]*={0,2})/gi;

/** True when the sealer and the run-text rules would leave every text in `bytes` as it is, so they can be uploaded unchanged. */
export function passesSealer(bytes: Uint8Array, contentType: string, seal: Sealer): boolean {
  return contentType === 'text/html' ? htmlPasses(bytes, seal) : filePasses(bytes, seal);
}

/** Text that the sealer and the run-text rules both leave as it is. */
const textPasses = (text: string, seal: Sealer) => seal.text(text) === text && redactRunText(text) === text;

function htmlPasses(bytes: Uint8Array, seal: Sealer): boolean {
  const text = strictUtf8(bytes);
  if (text === null) return false;
  const unescaped = unescapeJs(text);
  const media = new Map<string, Uint8Array>();
  // Markup inside a word joins it on the screen; markup between blocks parts words.
  const views = [text, unescaped, visible(unescaped, ''), visible(unescaped, ' ')].map(view => withoutMedia(view, media));
  return views.every(view => view !== null && textPasses(view, seal)) && [...media.values()].every(file => filePasses(file, seal));
}

/**
 * `text` with the payload of each media `data:` URI taken out, its bytes added to `media`. Null when
 * a URI names a media type its bytes are not, or its base64 is not canonical.
 */
function withoutMedia(text: string, media: Map<string, Uint8Array>): string | null {
  let valid = true;
  const out = text.replace(DATA_URI, (match, head: string, type: string, payload: string) => {
    const is = MEDIA[type.toLowerCase()];
    if (!is) return match;
    const data = new Uint8Array(Buffer.from(payload, 'base64'));
    if (payload.length % 4 !== 0 || Buffer.from(data).toString('base64') !== payload || !is(data)) valid = false;
    else media.set(payload, data);
    return head;
  });
  return valid ? out : null;
}

/**
 * A screenshot, a clip or a media `data:` URI's bytes: the sealer reads them whole, and the run-text
 * rules read their printable runs and, in a PNG, each text chunk.
 */
function filePasses(bytes: Uint8Array, seal: Sealer): boolean {
  const stream = latin1(bytes);
  if (seal.text(stream) !== stream) return false;
  const chunks = png(bytes) ? pngText(bytes) : [];
  if (chunks === null) return false;
  return [...chunks, (stream.match(PRINTABLE_RUN) ?? []).join('\n')].every(text => textPasses(text, seal));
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
 * Each text chunk of a PNG as text, its keyword first (`DB_PASS: …` reads as the pair it is), inflated
 * when compressed. Null when the chunks cannot be walked to `IEND` and the file's end, or a compressed
 * one cannot be inflated within `MAX_CHUNK_TEXT`.
 */
function pngText(bytes: Uint8Array): string[] | null {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const texts: string[] = [];
  const inflate = (packed: Uint8Array) => Buffer.from(inflateSync(packed, { maxOutputLength: MAX_CHUNK_TEXT }));
  for (let at = PNG_SIGNATURE.length; ;) {
    if (at + 12 > bytes.length) return null;
    const start = at + 8;
    const end = start + view.getUint32(at);
    if (end + 4 > bytes.length) return null;
    const type = String.fromCharCode(...bytes.subarray(at + 4, start));
    const data = Buffer.from(bytes.buffer, bytes.byteOffset + start, end - start);
    const keyword = data.indexOf(0);
    try {
      if (type === 'tEXt' || type === 'zTXt' || type === 'iTXt') {
        if (keyword < 0) return null;
        const key = data.subarray(0, keyword).toString('latin1');
        if (type === 'tEXt') texts.push(`${key}: ${data.subarray(keyword + 1).toString('latin1')}`);
        else if (type === 'zTXt') texts.push(`${key}: ${inflate(data.subarray(keyword + 2)).toString('latin1')}`);
        else {
          // Keyword, flag, method, then a language tag and a translated keyword, each ended by NUL.
          const language = data.indexOf(0, keyword + 3);
          const translated = language < 0 ? -1 : data.indexOf(0, language + 1);
          if (translated < 0) return null;
          const body = data.subarray(translated + 1);
          const words = (part: Buffer) => new TextDecoder('utf-8', { fatal: true }).decode(part);
          texts.push(`${key}: ${words(data[keyword + 1] === 1 ? inflate(body) : body)}`, words(data.subarray(keyword + 3, translated)).replace(/\0/g, ' '));
        }
      }
    } catch { return null; }
    at = end + 4;
    // Nothing may follow the end: bytes after it would be read by no one but Discord's viewers.
    if (type === 'IEND') return at === bytes.length ? texts : null;
  }
}
