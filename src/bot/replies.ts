/**
 * The Markdown the bot says in its thread. Wording only: FV-12's formatter turns it into Discord
 * messages. Every reply is a dry run: the bot starts nothing, and each reply says so.
 */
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
