/**
 * The Markdown the bot says in its thread. Wording only: FV-12's formatter turns it into Discord
 * messages. No BB link ever appears; a task is named by key and a pull request by number.
 */
import type { Candidate, Outcome, SeatRoute } from '../intake/route.ts';

const seatLine = (s: SeatRoute) => `${s.seat} (${s.model}, ${s.effort})`;
const bullets = (lines: string[]) => lines.map(l => `- ${l}`).join('\n');

export type NotLive = 'channel-dry' | 'not-owner' | 'asked-dry' | 'starts-off';
const NOT_LIVE: Record<NotLive, string> = {
  'channel-dry': 'This channel is in dry run, so nothing started.',
  'starts-off': 'Starting runs from Discord is off in the plugin settings, so nothing started.',
  'not-owner': 'Only the owner\'s messages start runs. Yours stay a dry run, so nothing started.',
  'asked-dry': '#dry was given, so nothing started.',
};

/** The sender's own machine, or why they have none. A run never borrows anyone else's. */
export type MachineNote = { name: string } | { none: 'no-record' | 'no-machine' };
function machineLine(m: MachineNote): string {
  if ('name' in m) return `Machine: ${m.name}`;
  return m.none === 'no-record' ? 'Machine: none. You have no People record, so a run of yours has nowhere to go.' : 'Machine: none. Your People record names no machine.';
}

export function dryRoute(o: Extract<Outcome, { kind: 'route' }>, why: NotLive, machine: MachineNote): string {
  return [
    `**Dry run.** ${NOT_LIVE[why]}`,
    `Route: ${o.work} → ${o.seats.map(seatLine).join(' + ')}`,
    machineLine(machine),
    bullets(o.why),
  ].join('\n');
}

export function question(options: Candidate[], live: boolean, machine: MachineNote): string {
  return [
    '**Which is it?** Reply in this thread with the number.',
    ...options.map((c, i) => `${i + 1}. ${c.work} → ${c.seats.map(seatLine).join(' + ')}`),
    machineLine(machine),
    live ? 'Your answer starts the run.' : 'Dry run: your answer shows the route and starts nothing.',
  ].join('\n');
}

export function refused(why: string[]): string {
  return ['**Not started.**', bullets(why)].join('\n');
}

export function started(o: Extract<Outcome, { kind: 'route' }>, seat: SeatRoute, task: string | null, machine: string): string {
  return [
    `**Started** on ${machine}. ${o.work} → ${seatLine(seat)}`,
    task ? `Task: ${task}` : 'Task: the run names it once it has one.',
    'It has the same permissions as a BB thread. Its brief asks it to stop at a ready pull request.',
    'Reply in this thread to add to the same run.',
  ].join('\n');
}

export function continued(seat: { model: string; effort: string }): string {
  return `**Sent to the run** (${seat.model}, ${seat.effort}).`;
}

export const pickAgain = (count: number) => `Reply with a number from 1 to ${count}, or post a new message in the channel.`;
export const dryFollowUp = '**Dry run.** This channel is in dry run, so your reply did not reach the run.';
/** The routing registry or BB's project list could not be read. Fixed text: never a path or an error body. */
export const setupUnavailable = '**Not started.** The bot could not read its routing setup, so it cannot route this. Nothing ran. The owner can check the routing registry path in the plugin settings, then send it again.';
export const dryReply = '**Dry run.** #dry was given, so your reply did not reach the run.';
export const startsOffFollowUp = '**Not sent.** Starting runs from Discord is off in the plugin settings, so your reply did not reach the run.';
export const notTyped = (why: string) => `**Not started.** Discord starts a run only from your own typed text, and ${why}. Type the request as plain text.`;

export interface RunReport {
  failed: boolean;
  taskKey: string | null;
  pullRequest: { number: number; state: 'open' | 'draft' | 'merged' | 'closed'; checks: string } | null;
}

export function stopped(r: RunReport): string {
  const task = r.taskKey ? `Task ${r.taskKey}` : 'No task named yet';
  const pr = r.pullRequest
    ? `PR #${r.pullRequest.number} (${r.pullRequest.state === 'open' ? 'ready for review' : r.pullRequest.state}, checks ${r.pullRequest.checks})`
    : 'no pull request yet';
  return [
    r.failed ? '**The run failed.** Open BB to see why.' : '**The run stopped.**',
    `${task} · ${pr}`,
  ].join('\n');
}

/** A Discord-started run asked a question in BB. `detail` is the run's own text. */
export function runAsks(detail: string): string {
  return ['**The run is asking you something.** Answer it in BB. A reply here reaches the run as a new message.', '', detail].join('\n');
}
