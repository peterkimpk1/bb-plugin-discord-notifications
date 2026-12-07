/**
 * The Markdown the bot says in its thread. Wording only: FV-12's formatter turns it into Discord
 * messages.
 *
 * With starting runs off, every reply is the dry run it always was and says the bot starts nothing.
 * With it on, the owner's own message can start one ordinary BB thread; every other reply says why
 * nothing was started. No reply says a pull-request limit or any other line of the brief is
 * enforced: the run has the permission mode it was started with, and the brief is only a brief.
 * No reply repeats anything a run wrote. What a reply about a start is made of is fixed words and
 * typed values (`starts.ts`): a thread, a machine or a project is named by its id, never by a name
 * or title BB or anyone else wrote.
 */
import type { PullRequestLimit } from '../intake/channels.ts';
import { MAX_IMAGES, MAX_PIXELS, type SkipReason } from '../intake/images.ts';
import type { Candidate, Outcome, SeatRoute } from '../intake/route.ts';
import { REDACTED, shownId } from './starts.ts';

const seatLine = (s: SeatRoute) => `${s.seat} (${s.model}, ${s.effort})`;
const bullets = (lines: string[]) => lines.map(l => `- ${l}`).join('\n');
const sentence = (s: string) => `${s.charAt(0).toUpperCase()}${s.slice(1)}${/[.!?]$/.test(s) ? '' : '.'}`;

/**
 * The sender's own machine from their People record, named by its BB id, or why they have none; with
 * each login a seat shown would need there. The name BB has for the machine is BB's text and is not
 * repeated.
 */
export type MachineNote = { hostId: string; logins?: string[] } | { none: 'no-record' | 'no-machine' };
function machineLine(m: MachineNote): string {
  if ('hostId' in m) return [`Machine: ${shownId(m.hostId)}`, ...(m.logins ?? []).map(l => `Login: ${sentence(l)}`)].join('\n');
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
export type DryWhy = 'not-owner' | 'asked-dry' | 'redacted' | 'no-request' | 'tag-place' | 'no-tag' | 'thread' | 'thread-run';
const DRY_WHY: Record<DryWhy, string> = {
  'no-request': 'It has no word of your own. Tags, mentions, links and references are not a request: a number, a key or a commit id, with the words that name it (PR 47, issue #47). Nothing was started. Send it again with at least one word of your own; a short title is enough.',
  'tag-place': 'It has a tag before its end, so nothing was started. Tags are read only at the end of the message, each one whole with a space before it: `Fix the login #chore`, not `Fix #chore the login`. The route below was picked without the tags that were not read; send the message again with every tag after the last word.',
  'no-tag': 'It carries no work tag, so nothing was started. A run starts only from a message that names its work itself, in a tag at its end such as #ui or work:ui: `Fix the login #ui`. The route below is the one I would pick; send the message again with the tag of the work you mean after the last word.',
  'not-owner': 'Only the owner\'s messages start runs, so nothing was started.',
  'asked-dry': '#dry was given, so nothing was started.',
  redacted: REDACTED,
  thread: 'A reply in a thread starts nothing. Post a new message in the channel to start a run.',
  'thread-run': 'Nothing here reaches this thread\'s run, and a reply in a thread starts nothing. Continue the run in BB, or post a new message in the channel.',
};

/**
 * `reply`, with what is said in every reply to a message that has a tag before its end, whatever
 * else the reply is: which tags and keys were not read, and where a tag goes. A route says it in
 * its own lines. `misplaced` is the grammar's list: registry keys, channel keywords and keys of the
 * grammar, never a value.
 */
export const withNotRead = (reply: string, misplaced: string[]) => (misplaced.length === 0 ? reply
  : `${reply}\n\nNot read: ${misplaced.join(', ')}. Tags are read only at the end of the message, each one whole with a space before it: \`Fix the login #chore\`, not \`Fix #chore the login\`.`);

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
 * The owner's question when starting is on, worded for someone who does not know the work types:
 * what each kind of work is, in plain words. No answer starts a run: the request is sent again with
 * its tag.
 */
export function unsure(options: Candidate[], plain: (work: string) => string, machine: MachineNote): string {
  return [
    '**Which kind of work is this?** I am not sure enough to pick, so nothing was started.',
    ...options.map((c, i) => `${i + 1}. ${plain(c.work)} (\`#${c.work}\`)`),
    machineLine(machine),
    `To start it, send it again in the channel with the tag of the one you mean, for example \`#${options[0]?.work ?? 'work'}\`. A number replied here shows that route and starts nothing.`,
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
 * The one thing the bot says about a run: that it started, as what, and which BB thread it is. Fixed
 * words over typed values: the route's registry keys, the machine's id, the task key BB Tasks gave,
 * the name the plugin itself gave the thread (channel label, work key, task key and message digits)
 * and BB's id for it. No name or title BB or anyone else wrote. The permission mode is the one BB
 * runs it with. The pull-request limit is said to be what it is: a line in the brief.
 */
export function started(s: { work: string; seat: string; model: string; effort: string; hostId: string; task: string | null; title: string; threadId: string; permissionMode: string; pullRequest: PullRequestLimit }): string {
  return [
    `**Started.** ${s.work} → ${s.seat} (${s.model}, ${s.effort}) on your machine ${shownId(s.hostId)}.`,
    ...(s.task ? [`Task: ${s.task}`] : []),
    `BB thread: ${s.title} (${shownId(s.threadId)})`,
    `It is an ordinary BB thread with the ${s.permissionMode} permission mode. Its brief asks it to ${PR_WORDS[s.pullRequest]} and stop there; nothing enforces that.`,
    'Nothing more is posted here: follow the run in BB.',
  ].join('\n');
}

/** BB did not answer the start, and reading BB did not show the thread. */
export const unconfirmed = (s: { hostId: string; title: string; task: string | null; requestId: string }) =>
  `**Not confirmed.** BB did not confirm the start, and reading BB did not show its thread. It may still have started on your machine ${shownId(s.hostId)}. It will not be started again. It counts as a run going${s.task ? `, and holds ${s.task},` : ''} until BB shows its thread or you clear it; waiting does not free it. Look in BB for the thread "${s.title}". If there is none, clear it with \`bb discord-notifications clear-start ${s.requestId}\`.`;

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
