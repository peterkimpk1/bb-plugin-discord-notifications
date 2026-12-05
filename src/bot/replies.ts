/**
 * The Markdown the bot says in its thread. Wording only: FV-12's formatter turns it into Discord
 * messages.
 *
 * With starting runs off, every reply is the dry run it always was and says the bot starts nothing.
 * With it on, the owner's own message can start one ordinary BB thread; every other reply says why
 * nothing was started. No reply says a pull-request limit or any other line of the brief is
 * enforced: the run has the permission mode it was started with, and the brief is only a brief.
 */
import type { PullRequestLimit } from '../intake/channels.ts';
import { MAX_IMAGES, MAX_PIXELS, type SkipReason } from '../intake/images.ts';
import type { Candidate, Outcome, SeatRoute } from '../intake/route.ts';

const seatLine = (s: SeatRoute) => `${s.seat} (${s.model}, ${s.effort})`;
const bullets = (lines: string[]) => lines.map(l => `- ${l}`).join('\n');
const sentence = (s: string) => `${s.charAt(0).toUpperCase()}${s.slice(1)}${/[.!?]$/.test(s) ? '' : '.'}`;

/**
 * The sender's own machine from their People record, or why they have none; with each login a seat
 * shown would need there.
 */
export type MachineNote = { name: string; logins?: string[] } | { none: 'no-record' | 'no-machine' };
function machineLine(m: MachineNote): string {
  if ('name' in m) return [`Machine: ${m.name}`, ...(m.logins ?? []).map(l => `Login: ${sentence(l)}`)].join('\n');
  return m.none === 'no-record' ? 'Machine: none. You have no People record.' : 'Machine: none. Your People record names no machine.';
}

export const NOTHING_STARTED = 'This bot starts nothing.';
const NOTHING_WAS_STARTED = 'Nothing was started.';
/** What a reply says about starting, by whether starting runs from Discord is on. */
export const nothing = (live: boolean) => (live ? NOTHING_WAS_STARTED : NOTHING_STARTED);

/**
 * Why a route was shown and not started, when starting runs is on. With it off there is no reason
 * to give: the bot starts nothing at all.
 */
export type DryWhy = 'not-owner' | 'asked-dry' | 'no-request' | 'thread' | 'thread-run';
const DRY_WHY: Record<DryWhy, string> = {
  'no-request': 'It asks for nothing in words, only mentions, tags, links or task keys, so nothing was started. Say what to do.',
  'not-owner': 'Only the owner\'s messages start runs, so nothing was started.',
  'asked-dry': '#dry was given, so nothing was started.',
  thread: 'A reply in a thread starts nothing. Post a new message in the channel to start a run.',
  'thread-run': 'Nothing here reaches this thread\'s run, and a reply in a thread starts nothing. Continue the run in BB, or post a new message in the channel.',
};

export function dryRoute(o: Extract<Outcome, { kind: 'route' }>, machine: MachineNote, why: DryWhy | null = null): string {
  return [
    why ? `**Dry run.** ${DRY_WHY[why]}` : `**Dry run.** ${NOTHING_STARTED}`,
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
 * The owner's question when the answer starts the run, worded for someone who does not know the
 * work types: what each kind of work is, in plain words, and that answering starts it.
 */
export function startQuestion(options: Candidate[], plain: (work: string) => string, machine: MachineNote): string {
  return [
    '**Which kind of work is this?** I am not sure enough to pick, so I will not guess. Reply here with the number.',
    ...options.map((c, i) => `${i + 1}. ${plain(c.work)} (${c.work})`),
    machineLine(machine),
    'Your answer starts the run.',
  ].join('\n');
}

/**
 * The same two options for a sender whose answer the bot would not read: only the owner's replies in
 * the owner's own threads are. It asks for nothing in the thread.
 */
export function twoRoutes(options: Candidate[], machine: MachineNote, live = false): string {
  return [
    `**Two possible routes.** Send it again in the channel with the one you mean, for example \`#${options[0]?.work ?? 'work'}\`.`,
    ...options.map((c, i) => `${i + 1}. ${c.work} → ${c.seats.map(seatLine).join(' + ')}`),
    machineLine(machine),
    live ? `Dry run: ${DRY_WHY['not-owner']}` : `Dry run: ${NOTHING_STARTED}`,
  ].join('\n');
}

export function refused(why: string[], live = false): string {
  return [`**No route.** ${nothing(live)}`, bullets(why)].join('\n');
}

/** A route the gate did not start. The reason first, then the route it would have taken. */
export function notStarted(why: string, o: Extract<Outcome, { kind: 'route' }>): string {
  return [`**Not started.** ${sentence(why)}`, `Route: ${o.work} → ${o.seats.map(seatLine).join(' + ')}`].join('\n');
}

const PR_WORDS: Record<PullRequestLimit, string> = {
  none: 'commit on its branch and open no pull request',
  draft: 'open a draft pull request at most',
  ready: 'open a ready pull request at most',
};

/**
 * The run as it was started. The permission mode is the one BB runs it with. The pull-request limit
 * is said to be what it is: a line in the brief.
 */
export function started(s: { work: string; seat: string; model: string; effort: string; machine: string; title: string; permissionMode: string; pullRequest: PullRequestLimit }): string {
  return [
    `**Started.** ${s.work} → ${s.seat} (${s.model}, ${s.effort}) on ${s.machine}.`,
    `Thread: ${s.title}`,
    `It is an ordinary BB thread with the ${s.permissionMode} permission mode. Its brief asks it to ${PR_WORDS[s.pullRequest]} and stop there; nothing enforces that.`,
    'Its closing reply will be posted here when it ends its turn.',
  ].join('\n');
}

/** BB did not answer the start, and reading BB did not show the thread. */
export const unconfirmed = (machine: string, maxRunMinutes: number, requestId: string) =>
  `**Not confirmed.** BB did not confirm the start, and reading BB did not show it. It may still have started on ${machine}. It will not be started again. It keeps its place among the runs going, and holds its task, until BB shows it or you clear it; waiting does not free it. If it appears, it is stopped ${maxRunMinutes} minutes after it was sent, and its result is posted here. If BB has no such thread, clear it with \`bb discord-notifications clear-start ${requestId}\`.`;

/** A start that was not confirmed at first, found in BB later. */
export const startedLate = (title: string, machine: string) =>
  `**Started after all.** BB now shows the run: ${title} on ${machine}. Its closing reply will be posted here when it ends its turn.`;

/** A request whose start was already made. Nothing new was started. */
export const alreadyStarted = (title: string) => `**Already started.** This request already has its run: ${title}. Nothing new was started.`;

/** Where a run stands when its turn ends. */
export type RunEnd = 'done' | 'failed' | 'stopped' | 'timed-out' | 'cleared' | 'gone';
export interface PullRequestNote { number: number; url: string; state: string; checks: string | null }

/** The run's closing reply, with how it ended and its pull request. The reply is the agent's own text. */
export function runResult(r: { end: RunEnd; reply: string | null; maxRunMinutes: number; pullRequest: PullRequestNote | null }): string {
  const head = {
    done: '**Done.** The run ended its turn.',
    failed: '**Failed.** The run stopped with an error. Open it in BB to see why.',
    stopped: '**Stopped.** The run was stopped before it finished its turn.',
    'timed-out': `**Stopped.** The run reached its longest run time, ${r.maxRunMinutes} minutes, and the plugin stopped it.`,
    cleared: '**Stopped.** This start had been cleared as one that never happened. BB showed its thread afterwards, so the plugin stopped it.',
    gone: '**Ended.** BB no longer has this run\'s thread: it was deleted there. It no longer counts as a run going.',
  }[r.end];
  if (r.end === 'gone') return head;
  const pr = r.pullRequest
    ? `Pull request: [#${r.pullRequest.number}](${r.pullRequest.url}) (${r.pullRequest.state}${r.pullRequest.checks ? `, checks ${r.pullRequest.checks}` : ''})`
    : 'Pull request: none yet';
  return [head, pr, '', r.reply?.trim() ? r.reply.trim() : '_The run left no closing reply._'].join('\n');
}

/** The run asked a question in BB. `detail` is the run's own text. */
export const runAsks = (detail: string) => ['**Waiting for you in BB.** The run asked:', '', detail.trim(), '', 'Answer it in BB. A reply here does not reach the run.'].join('\n');

export const pickAgain = (count: number) => `Reply with a number from 1 to ${count}, or post a new message in the channel.`;
/** The routing registry or BB's project list could not be read. Fixed text: never a path or an error body. */
export const setupUnavailable = (live = false) => `**No route.** The bot could not read its routing setup, so it cannot route this. ${nothing(live)} The owner can check the routing registry path in the plugin settings, then send it again.`;
/** A reply, a forward or a quote may carry someone else's words. Fixed text: nothing of the message is repeated. */
export const typedOnly = (live = false) => `**Not read.** The bot reads only a message you typed yourself. A Discord reply, a forwarded message or a quoted block is not read. Send it again as a plain message. ${nothing(live)}`;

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
