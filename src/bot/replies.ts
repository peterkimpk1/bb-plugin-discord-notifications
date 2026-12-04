/**
 * The Markdown the bot says in its thread. Wording only: FV-12's formatter turns it into Discord
 * messages.
 *
 * With starting runs off, every reply is the dry run it always was and says the bot starts nothing.
 * With it on, the owner's own message can start one ordinary BB thread; every other reply says why
 * nothing was started. No reply says a pull-request limit or any other line of the brief is
 * enforced: the run has the permission mode it was started with, and the brief is only a brief.
 *
 * A reply is a list of lines, and each line says where it may be shown (`render`). A summary channel
 * gets the state, the route, the task key and the pull request number: never a reason, a machine, a
 * link, the run's own words or anything else someone wrote. A plain string line is full-only, so a
 * line nobody marked stays out of a summary channel.
 */
import type { Level, PullRequestLimit } from '../intake/channels.ts';
import type { Candidate, Outcome, SeatRoute } from '../intake/route.ts';

/** A plain string shows only in a full channel; `both` shows everywhere; `summary` only in a summary channel. */
export type Line = string | { both: string } | { summary: string };
export type Reply = Line[];
const both = (text: string): Line => ({ both: text });
const summary = (text: string): Line => ({ summary: text });

export function render(reply: Reply, level: Level): string {
  return reply.flatMap(l => (typeof l === 'string' ? (level === 'full' ? [l] : []) : 'both' in l ? [l.both] : level === 'summary' ? [l.summary] : [])).join('\n');
}

/** Where a reason went in a summary channel, which shows none. */
const REASON_IN_BB = 'This channel shows summaries only; the reason is in the plugin\'s log in BB.';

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
  'no-request': 'It asks for nothing in words, only mentions or tags, so nothing was started. Say what to do.',
  'not-owner': 'Only the owner\'s messages start runs, so nothing was started.',
  'asked-dry': '#dry was given, so nothing was started.',
  thread: 'A reply in a thread starts nothing. Post a new message in the channel to start a run.',
  'thread-run': 'Nothing here reaches this thread\'s run, and a reply in a thread starts nothing. Continue the run in BB, or post a new message in the channel.',
};

const taskLine = (task: string | null): Line[] => (task ? [both(`Task: ${task}`)] : []);
const routeLine = (o: { work: string; seats: SeatRoute[] }) => both(`Route: ${o.work} → ${o.seats.map(seatLine).join(' + ')}`);
/**
 * In a channel that answers only when mentioned, an answer in the thread has to mention the bot too:
 * Discord sends the bot the text of an unmentioned message only with the Message Content intent.
 */
export type Hint = string | null;
export const mentionHint = (bot: string | null) => `Mention ${bot ? `@${bot}` : 'the bot'} in your answer; here I read only messages that mention me.`;
const hintLine = (hint: Hint): Line[] => (hint ? [both(hint)] : []);

export function dryRoute(o: Extract<Outcome, { kind: 'route' }>, machine: MachineNote, why: DryWhy | null = null): Reply {
  return [
    both(why ? `**Dry run.** ${DRY_WHY[why]}` : `**Dry run.** ${NOTHING_STARTED}`),
    routeLine(o),
    ...taskLine(o.task),
    machineLine(machine),
    bullets(o.why),
  ];
}

export function question(options: Candidate[], machine: MachineNote, hint: Hint = null): Reply {
  return [
    both('**Which is it?** Reply in this thread with the number.'),
    ...hintLine(hint),
    ...options.map((c, i) => both(`${i + 1}. ${c.work} → ${c.seats.map(seatLine).join(' + ')}`)),
    machineLine(machine),
    both('Dry run: your answer shows the route and starts nothing.'),
  ];
}

/**
 * The owner's question when the answer starts the run, worded for someone who does not know the
 * work types: what each kind of work is, in plain words, and that answering starts it.
 */
export function startQuestion(options: Candidate[], plain: (work: string) => string, machine: MachineNote, hint: Hint = null): Reply {
  return [
    both('**Which kind of work is this?** I am not sure enough to pick, so I will not guess. Reply here with the number.'),
    ...hintLine(hint),
    ...options.map((c, i) => both(`${i + 1}. ${plain(c.work)} (${c.work})`)),
    machineLine(machine),
    both('Your answer starts the run.'),
  ];
}

/**
 * The question when nothing read what the request means: no hashtag, keyword or learned rule picked
 * the work, and no classifier answered. It lists the kinds of work this channel takes, in plain words,
 * and names no classifier and no setting, so a plain request never ends without a way on.
 */
export function pickKind(options: Candidate[], plain: (work: string) => string, machine: MachineNote, starts: boolean, hint: Hint = null): Reply {
  return [
    both('**Which kind of work is this?** Reply here with its number.'),
    ...hintLine(hint),
    ...options.map((c, i) => both(`${i + 1}. ${plain(c.work)} (${c.work})`)),
    machineLine(machine),
    both(starts ? 'Your answer starts the run.' : `Your answer shows the route. ${NOTHING_STARTED}`),
  ];
}

/**
 * The same options for a sender whose answer the bot would not read: only the owner's replies in
 * the owner's own threads are. It asks for nothing in the thread.
 */
export function twoRoutes(options: Candidate[], machine: MachineNote, live = false): Reply {
  const head = options.length === 2 ? 'Two possible routes.' : 'Possible routes.';
  return [
    both(`**${head}** Send it again in the channel with the one you mean, for example \`#${options[0]?.work ?? 'work'}\`.`),
    ...options.map((c, i) => both(`${i + 1}. ${c.work} → ${c.seats.map(seatLine).join(' + ')}`)),
    machineLine(machine),
    both(live ? `Dry run: ${DRY_WHY['not-owner']}` : `Dry run: ${NOTHING_STARTED}`),
  ];
}

export function refused(why: string[], live = false): Reply {
  return [both(`**No route.** ${nothing(live)}`), bullets(why), summary(REASON_IN_BB)];
}

/** A route the gate did not start. The reason first, then the route it would have taken. */
export function notStarted(why: string, o: Extract<Outcome, { kind: 'route' }>): Reply {
  return [`**Not started.** ${sentence(why)}`, summary(`**Not started.** ${REASON_IN_BB}`), routeLine(o), ...taskLine(o.task)];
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
export function started(s: { work: string; seat: string; model: string; effort: string; machine: string; title: string; task: string | null; permissionMode: string; pullRequest: PullRequestLimit }): Reply {
  return [
    both(`**Started.** ${s.work} → ${s.seat} (${s.model}, ${s.effort}) on ${s.machine}.`),
    both(`Thread: ${s.title}`),
    ...taskLine(s.task),
    both(`It is an ordinary BB thread with the ${s.permissionMode} permission mode. Its brief asks it to ${PR_WORDS[s.pullRequest]} and stop there; nothing enforces that.`),
    'Its closing reply will be posted here when it ends its turn.',
    summary('How it ended and its pull request will be posted here when it ends its turn.'),
  ];
}

/** BB did not answer the start, and reading BB did not show the thread. */
export const unconfirmed = (machine: string, maxRunMinutes: number): Reply =>
  [both(`**Not confirmed.** BB did not confirm the start, and reading BB did not show it. It may still have started on ${machine}. It will not be started again. Until BB shows it, it counts toward the caps for a day; if it appears, it is stopped ${maxRunMinutes} minutes after it was sent, and its result is posted here.`)];

/** BB answered the start with an error, and reading BB showed no thread from this request. */
export const bbRefused: Reply = [both('**Not started.** BB did not start the thread, and reading BB showed none for this request. Nothing is running for it. Send the request again to try once more.')];

/** A start that was not confirmed at first, found in BB later. */
export const startedLate = (title: string, machine: string): Reply =>
  [both(`**Started after all.** BB now shows the run: ${title} on ${machine}. Its result will be posted here when it ends its turn.`)];

/** A request whose start was already made. Nothing new was started. */
export const alreadyStarted = (title: string): Reply => [both(`**Already started.** This request already has its run: ${title}. Nothing new was started.`)];

/** Where a run stands when its turn ends. */
export type RunEnd = 'done' | 'failed' | 'stopped' | 'timed-out';
export interface PullRequestNote { number: number; url: string; state: string; checks: string | null }

/**
 * The run's closing reply, with how it ended and its pull request. The reply is the agent's own text,
 * so a summary channel gets the state, the task key and the pull request's number without its link,
 * whose address names the repository.
 */
export function runResult(r: { end: RunEnd; reply: string | null; maxRunMinutes: number; pullRequest: PullRequestNote | null; task?: string | null }): Reply {
  const head = {
    done: '**Done.** The run ended its turn.',
    failed: '**Failed.** The run stopped with an error. Open it in BB to see why.',
    stopped: '**Stopped.** The run was stopped before it finished its turn.',
    'timed-out': `**Stopped.** The run reached its longest run time, ${r.maxRunMinutes} minutes, and the plugin stopped it.`,
  }[r.end];
  const pr = r.pullRequest;
  const state = pr ? ` (${pr.state}${pr.checks ? `, checks ${pr.checks}` : ''})` : '';
  return [
    both(head),
    ...(r.task ? [summary(`Task: ${r.task}`)] : []),
    pr ? `Pull request: [#${pr.number}](${pr.url})${state}` : both('Pull request: none yet'),
    ...(pr ? [summary(`Pull request: #${pr.number}${state}`)] : []),
    '',
    r.reply?.trim() ? r.reply.trim() : '_The run left no closing reply._',
    summary('Its closing reply is in BB: this channel shows summaries only.'),
  ];
}

/** The run asked a question in BB. `detail` is the run's own text, which a summary channel does not show. */
export const runAsks = (detail: string): Reply => [
  '**Waiting for you in BB.** The run asked:', '', detail.trim(), '',
  summary('**Waiting for you in BB.** The run asked a question.'),
  both('Answer it in BB. A reply here does not reach the run.'),
];

export const pickAgain = (count: number, hint: Hint = null): Reply => [both(`Reply with a number from 1 to ${count}, or post a new message in the channel.`), ...hintLine(hint)];
/** The routing registry or BB's project list could not be read. Fixed text: never a path or an error body. */
export const setupUnavailable = (live = false): Reply => [both(`**No route.** The bot could not read its routing setup, so it cannot route this. ${nothing(live)} The owner can check the routing registry path in the plugin settings, then send it again.`)];
/** A reply, a forward or a quote may carry someone else's words. Fixed text: nothing of the message is repeated. */
export const typedOnly = (live = false): Reply => [both(`**Not read.** The bot reads only a message you typed yourself. A Discord reply, a forwarded message or a quoted block is not read. Send it again as a plain message. ${nothing(live)}`)];
