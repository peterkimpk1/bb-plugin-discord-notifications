/** Small images with real headers, for tests: each format's signature and the header that gives its size. */
import { encodePng } from '../../src/discord/png.ts';

const bytes = (...parts: (string | number[])[]) => Uint8Array.from(parts.flatMap(p => (typeof p === 'string' ? [...p].map(c => c.charCodeAt(0)) : p)));
const u32be = (n: number) => [n >>> 24 & 255, n >>> 16 & 255, n >>> 8 & 255, n & 255];
const u16le = (n: number) => [n & 255, n >>> 8 & 255];
const u24le = (n: number) => [n & 255, n >>> 8 & 255, n >>> 16 & 255];
const u32le = (n: number) => [n & 255, n >>> 8 & 255, n >>> 16 & 255, n >>> 24 & 255];

/** A real 4×3 PNG. */
export const png = encodePng(4, 3, new Uint8Array(36).fill(90));
/** A PNG signature and an IHDR that says `width`×`height`. Nothing after it: no pixel is ever read. */
export const pngOf = (width: number, height: number) =>
  bytes([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], u32be(13), 'IHDR', u32be(width), u32be(height), [8, 2, 0, 0, 0], [0, 0, 0, 0], u32be(0), 'IEND', [0xae, 0x42, 0x60, 0x82]);
/** A 640×480 JPEG: SOI, a JFIF APP0, a baseline frame header, EOI. */
export const jpeg = bytes([0xff, 0xd8], [0xff, 0xe0, 0, 16], 'JFIF', [0, 1, 1, 0, 0, 1, 0, 1, 0, 0], [0xff, 0xc0, 0, 17, 8, 0x01, 0xe0, 0x02, 0x80, 3, 1, 0x22, 0, 2, 0x11, 1, 3, 0x11, 1], [0xff, 0xd9]);
/** A GIF frame: where it sits on the logical screen, its size, and whether it brings its own two-colour table. */
export interface GifFrame { left: number; top: number; width: number; height: number; table?: boolean }
/**
 * A GIF89a with a two-colour global table, a `screen`, and `frames` in order, each with one sub-block
 * of image data (a real 2×1 picture's). `extensions` puts a graphic control and a two-block comment
 * extension before every frame. `cut` drops that many bytes from the end.
 */
export function gifWith(screen: [number, number], frames: GifFrame[], o: { extensions?: boolean; cut?: number } = {}) {
  const extension = o.extensions ? [[0x21, 0xf9, 4, 0, 0, 0, 0, 0], [0x21, 0xfe, 3], 'abc', [2], 'de', [0]] : [];
  const parts = frames.flatMap(f => [
    ...extension, [0x2c], u16le(f.left), u16le(f.top), u16le(f.width), u16le(f.height),
    f.table ? [0x80, 0, 0, 0, 255, 255, 255] : [0], [2, 2, 0x04, 0x0a, 0],
  ]);
  const all = bytes('GIF89a', u16le(screen[0]), u16le(screen[1]), [0x80, 0, 0, 255, 255, 255, 0, 0, 0], ...parts, ';');
  return o.cut ? all.subarray(0, all.length - o.cut) : all;
}
/** A real 2×1 GIF. */
export const gif = gifWith([2, 1], [{ left: 0, top: 0, width: 2, height: 1 }]);
/** A 300×200 lossy WebP (VP8). */
export const webpLossy = bytes('RIFF', u32le(22), 'WEBP', 'VP8 ', u32le(10), [0x30, 0x01, 0x00], [0x9d, 0x01, 0x2a], u16le(300), u16le(200));
/** A 300×200 lossless WebP (VP8L). */
export const webpLossless = bytes('RIFF', u32le(17), 'WEBP', 'VP8L', u32le(5), [0x2f], u32le(299 | 199 << 14));
/** A 3000×2000 extended WebP (VP8X). */
export const webpExtended = bytes('RIFF', u32le(22), 'WEBP', 'VP8X', u32le(10), [0, 0, 0, 0], u24le(2999), u24le(1999));
