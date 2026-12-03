/**
 * The Markdown the bot says in its thread. Wording only: FV-12's formatter turns it into Discord
 * messages. Every reply is a dry run: the bot starts nothing, and each reply says so.
 */
import { MAX_IMAGES, MAX_PIXELS, type SkipReason } from '../intake/images.ts';
import type { Candidate, Outcome, SeatRoute } from '../intake/route.ts';

const seatLine = (s: SeatRoute) => `${s.seat} (${s.model}, ${s.effort})`;
const bullets = (lines: string[]) => lines.map(l => `- ${l}`).join('\n');

/** The sender's own machine from their People record, or why they have none. */
export type MachineNote = { name: string } | { none: 'no-record' | 'no-machine' };
function machineLine(m: MachineNote): string {
  if ('name' in m) return `Machine: ${m.name}`;
  return m.none === 'no-record' ? 'Machine: none. You have no People record.' : 'Machine: none. Your People record names no machine.';
}

export const NOTHING_STARTED = 'This bot starts nothing.';

export function dryRoute(o: Extract<Outcome, { kind: 'route' }>, machine: MachineNote): string {
  return [
    `**Dry run.** ${NOTHING_STARTED}`,
    `Route: ${o.work} → ${o.seats.map(seatLine).join(' + ')}`,
    machineLine(machine),
    bullets(o.why),
  ].join('\n');
}

export function question(options: Candidate[], machine: MachineNote): string {
  return [
    '**Which is it?** Reply in this thread with the number.',
    ...options.map((c, i) => `${i + 1}. ${c.work} → ${c.seats.map(seatLine).join(' + ')}`),
    machineLine(machine),
    'Dry run: your answer shows the route and starts nothing.',
  ].join('\n');
}

/**
 * The same two options for a sender whose answer the bot would not read: only the owner's replies in
 * the owner's own threads are. It asks for nothing in the thread.
 */
export function twoRoutes(options: Candidate[], machine: MachineNote): string {
  return [
    `**Two possible routes.** Send it again in the channel with the one you mean, for example \`#${options[0]?.work ?? 'work'}\`.`,
    ...options.map((c, i) => `${i + 1}. ${c.work} → ${c.seats.map(seatLine).join(' + ')}`),
    machineLine(machine),
    `Dry run: ${NOTHING_STARTED}`,
  ].join('\n');
}

export function refused(why: string[]): string {
  return [`**No route.** ${NOTHING_STARTED}`, bullets(why)].join('\n');
}

export const pickAgain = (count: number) => `Reply with a number from 1 to ${count}, or post a new message in the channel.`;
/** The routing registry or BB's project list could not be read. Fixed text: never a path or an error body. */
export const setupUnavailable = `**No route.** The bot could not read its routing setup, so it cannot route this. ${NOTHING_STARTED} The owner can check the routing registry path in the plugin settings, then send it again.`;
/** A reply, a forward or a quote may carry someone else's words. Fixed text: nothing of the message is repeated. */
export const typedOnly = `**Not read.** The bot reads only a message you typed yourself. A Discord reply, a forwarded message or a quoted block is not read. Send it again as a plain message. ${NOTHING_STARTED}`;

/**
 * The one way a sender's file name goes into a reply. The name is untrusted text: one line, cut
 * short, shown as code so it can carry no link and no formatting. The formatter's sealer still runs
 * over the whole reply and no reply can ping (`allowed_mentions` is empty). Where a reply goes is
 * decided from gateway ids alone, so a name cannot change it.
 */
export function fileName(name: string): string {
  const line = name.replace(/[\u0000-\u001f\u007f-\u009f]/g, ' ').replace(/[\u200b-\u200f\u202a-\u202e\u2060-\u2069\ufeff]/g, '').replace(/`/g, '\'').replace(/\s+/g, ' ').trim();
  if (!line) return 'an attachment';
  return `\`${line.length > 80 ? `${line.slice(0, 79)}…` : line}\``;
}

const MIB = 1024 * 1024;
function skipWords(reason: SkipReason, maxBytes: number): string {
  switch (reason) {
    case 'too-large': return `too large (the limit is ${Math.floor(maxBytes / MIB)} MiB)`;
    case 'oversize': return `too many pixels (the limit is ${MAX_PIXELS / 1_000_000} megapixels)`;
    case 'not-image': return 'not an image type (PNG, JPEG, WebP or GIF)';
    case 'failed': return 'download failed';
    case 'lost': return 'not downloaded before the bot restarted; send it again';
    case 'busy': return 'too many images were waiting to download; send it again later';
    case 'no-room': return 'image storage is full';
    case 'bad-name': return 'its name has path characters';
    case 'too-many': return `more than ${MAX_IMAGES} files in one message`;
    case 'unread': return 'not read';
  }
}

/** The files the bot did not keep, each named with the reason in plain words. */
export function skipped(files: { name: string; reason: SkipReason }[], maxBytes: number): string {
  return [`**Skipped ${files.length === 1 ? '1 file' : `${files.length} files`}:**`, bullets(files.map(f => `${fileName(f.name)}: ${skipWords(f.reason, maxBytes)}`))].join('\n');
}
