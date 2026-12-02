/**
 * The `preview` command without BB: formats a Markdown file into Discord
 * payloads and writes payloads.json and preview.html. It posts nothing.
 *
 *   node scripts/discord-preview.ts --file <markdown> [--event <kind>] [--image <path>[#alt]]... [--out <dir>] [--channel forum|text]
 *   node scripts/discord-preview.ts --synthetic-screenshots <dir>   write a synthetic before and after pair
 */
import { createSealer } from '../src/egress.ts';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { PREVIEW_KINDS, runPreview } from '../src/discord/cli.ts';
import { syntheticScreenshot } from '../src/discord/png.ts';
import type { PreviewKind } from '../src/discord/preview.ts';

const { values } = parseArgs({
  options: {
    file: { type: 'string' }, event: { type: 'string', default: 'reply' }, image: { type: 'string', multiple: true, default: [] },
    out: { type: 'string' }, channel: { type: 'string', default: 'forum' }, 'bb-host': { type: 'string', multiple: true, default: [] },
    at: { type: 'string' }, 'synthetic-screenshots': { type: 'string' },
  },
});

if (values['synthetic-screenshots']) {
  const dir = resolve(values['synthetic-screenshots']);
  mkdirSync(dir, { recursive: true });
  for (const variant of ['before', 'after'] as const) writeFileSync(`${dir}/dashboard-${variant}.png`, syntheticScreenshot(variant));
  console.log(`Wrote ${dir}/dashboard-before.png and ${dir}/dashboard-after.png`);
  process.exit(0);
}
if (!values.file) throw new Error('Pass --file <markdown>');
if (!(PREVIEW_KINDS as readonly string[]).includes(values.event!)) throw new Error(`--event is one of ${PREVIEW_KINDS.join(', ')}`);
if (values.channel !== 'forum' && values.channel !== 'text') throw new Error('--channel is forum or text');

const result = await runPreview({
  file: values.file, event: values.event as PreviewKind, images: values.image!, out: values.out,
  channel: values.channel, seal: createSealer(() => ({ secrets: [], bbHosts: values['bb-host']! })), ...(values.at ? { at: Date.parse(values.at) } : {}),
}, {
  resolve: path => resolve(path),
  async read(path) { try { return new Uint8Array(readFileSync(path)); } catch { return null; } },
  async write(path, text) { mkdirSync(dirname(path), { recursive: true }); writeFileSync(path, text); },
});
console.log(JSON.stringify(result, null, 2));
