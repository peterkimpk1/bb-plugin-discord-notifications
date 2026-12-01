import { deflateSync } from 'node:zlib';

/**
 * Synthetic screenshots for the sample post and the preview: a small app
 * window drawn into an RGB PNG, with no image library. `after` adds a filter
 * bar and highlights a row, so a before and after pair visibly differs.
 */

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(bytes: Uint8Array): number {
  let c = 0xffffffff;
  for (const b of bytes) c = CRC_TABLE[(c ^ b) & 0xff]! ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function chunk(type: string, data: Uint8Array): Uint8Array {
  const out = new Uint8Array(12 + data.length);
  const view = new DataView(out.buffer);
  view.setUint32(0, data.length);
  out.set(new TextEncoder().encode(type), 4);
  out.set(data, 8);
  view.setUint32(8 + data.length, crc32(out.subarray(4, 8 + data.length)));
  return out;
}

export function encodePng(width: number, height: number, rgb: Uint8Array): Uint8Array {
  const header = new Uint8Array(13);
  const view = new DataView(header.buffer);
  view.setUint32(0, width);
  view.setUint32(4, height);
  header.set([8, 2, 0, 0, 0], 8);
  const raw = new Uint8Array((width * 3 + 1) * height);
  for (let y = 0; y < height; y++) raw.set(rgb.subarray(y * width * 3, (y + 1) * width * 3), y * (width * 3 + 1) + 1);
  const parts = [new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', header), chunk('IDAT', deflateSync(raw)), chunk('IEND', new Uint8Array())];
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) { out.set(p, at); at += p.length; }
  return out;
}

type Rgb = readonly [number, number, number];

export function syntheticScreenshot(variant: 'before' | 'after', width = 960, height = 600): Uint8Array {
  const px = new Uint8Array(width * height * 3);
  const rect = (x0: number, y0: number, w: number, h: number, [r, g, b]: Rgb) => {
    // Whole pixels only: a fractional x would land a colour on the wrong channel.
    const x = Math.round(x0), y = Math.round(y0), x1 = Math.round(x0 + w), y1 = Math.round(y0 + h);
    for (let yy = Math.max(0, y); yy < Math.min(height, y1); yy++) {
      for (let xx = Math.max(0, x); xx < Math.min(width, x1); xx++) {
        const i = (yy * width + xx) * 3;
        px[i] = r; px[i + 1] = g; px[i + 2] = b;
      }
    }
  };
  const page: Rgb = [246, 247, 249];
  const ink: Rgb = [203, 208, 216];
  const accent: Rgb = [88, 101, 242];
  rect(0, 0, width, height, page);
  rect(0, 0, width, 48, [32, 34, 37]);
  rect(16, 16, 96, 16, [120, 126, 136]);
  rect(0, 48, 200, height - 48, [236, 238, 242]);
  for (let i = 0; i < 6; i++) rect(24, 80 + i * 40, 140, 14, i === 1 ? accent : ink);
  let top = 80;
  if (variant === 'after') {
    rect(224, top, width - 248, 44, [255, 255, 255]);
    for (let i = 0; i < 4; i++) rect(236 + i * 120, top + 12, 104, 20, i === 0 ? accent : [226, 229, 234]);
    top += 60;
  }
  for (let c = 0; c < 3; c++) {
    rect(224 + c * ((width - 248) / 3), top, (width - 248) / 3 - 16, 88, [255, 255, 255]);
    rect(240 + c * ((width - 248) / 3), top + 20, 80, 12, ink);
    rect(240 + c * ((width - 248) / 3), top + 44, 120, 24, c === 2 && variant === 'after' ? [35, 165, 90] : [150, 156, 166]);
  }
  top += 112;
  rect(224, top, width - 248, height - top - 24, [255, 255, 255]);
  for (let r = 0; r < 8 && top + 16 + r * 36 < height - 48; r++) {
    if (variant === 'after' && r === 2) rect(224, top + 8 + r * 36, width - 248, 32, [232, 235, 253]);
    for (let c = 0; c < 4; c++) rect(240 + c * 150, top + 18 + r * 36, c === 0 ? 120 : 90, 12, ink);
  }
  return encodePng(width, height, px);
}
