/**
 * The Markdown the bot says in its thread. Wording only: FV-12's formatter turns it into Discord
 * messages.
 *
 * With starting runs off, every reply is the dry run it always was and says the bot starts nothing.
 * With it on, the owner's own message can start one ordinary BB thread; every other reply says why
 * nothing was started. No reply says a pull-request limit or any other line of the brief is
 * enforced: the run has the permission mode it was started with, and the brief is only a brief.
 *
 * A reply has two forms. `full` is free Markdown, for a channel that shows everything. `summary` is
 * for a channel that shows summaries only, and it is not text: it is a list of typed lines, and
 * `renderSummary` is the only way one becomes text. A summary line is a fixed sentence of this file,
 * a route's work and seat names, a task key or a pull request number, each checked for its shape.
 * Nothing else can reach a summary channel: no reason, machine, BB title, link, run output or
 * anything else someone wrote, whatever a reply's full form holds.
 *
 * Every reply that asks for a message (an answer, a new request, the same one again) says, in a
 * channel that answers only when mentioned, that the message has to mention the bot (`Reach`).
 */
import type { PullRequestLimit } from '../intake/channels.ts';
import type { Candidate, Outcome, SeatRoute } from '../intake/route.ts';

export interface Reply { full: string[]; summary: SummaryLine[] }

/** A work or seat name, as the registry spells them. */
const NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
/** A BB Tasks key. */
const TASK = /^[A-Z][A-Z0-9]{0,9}-\d{1,7}$/;
/** A name a summary may show, or a placeholder for one that is not shaped like a registry name. */
export const summaryName = (name: string) => (NAME.test(name) ? name : '(unnamed)');
export const summaryTask = (task: string | null | undefined): string | null => (task && TASK.test(task) ? task : null);
export interface RouteName { work: string; seats: string[] }
export const summaryRoute = (r: RouteName) => `${summaryName(r.work)}${r.seats.length ? ` → ${r.seats.map(summaryName).join(' + ')}` : ''}`;

export const NOTHING_STARTED = 'This bot starts nothing.';
const NOTHING_WAS_STARTED = 'Nothing was started.';
/** What a reply says about starting, by whether starting runs from Discord is on. */
export const nothing = (live: boolean) => (live ? NOTHING_WAS_STARTED : NOTHING_STARTED);
/** Where a reason went in a summary channel, which shows none. */
const REASON_IN_BB = 'This channel shows summaries only; the reason is in the plugin\'s log in BB.';

/**
 * Why a route was shown and not started, when starting runs is on. With it off there is no reason
 * to give: the bot starts nothing at all.
 */
export type DryWhy = 'not-owner' | 'asked-dry' | 'no-request' | 'thread' | 'thread-run' | 'starts-nothing';
const DRY_WHY: Record<DryWhy, string> = {
  'no-request': 'It asks for nothing in words, only mentions, tags, links or task keys, so nothing was started. Say what to do.',
  'not-owner': 'Only the owner\'s messages start runs, so nothing was started.',
  'asked-dry': '#dry was given, so nothing was started.',
  thread: 'A reply in a thread starts nothing; only a new message in the channel can start a run.',
  'thread-run': 'Nothing here reaches this thread\'s run, and a reply in a thread starts nothing. Continue the run in BB, or post a new message in the channel.',
  'starts-nothing': 'This channel starts no work yet, so nothing was started. Its work types are set on the Channels page.',
};

/**
 * Every sentence a summary channel can be shown. A summary line names one of these or carries a
 * typed value; nothing builds summary text any other way.
 */
const FIXED = {
  'dry-off': `**Dry run.** ${NOTHING_STARTED}`,
  ...Object.fromEntries((Object.keys(DRY_WHY) as DryWhy[]).map(w => [`dry-${w}`, `**Dry run.** ${DRY_WHY[w]}`])) as Record<`dry-${DryWhy}`, string>,
  which: '**Which is it?** Reply in this thread with the number.',
  'which-dry': 'Dry run: your answer shows the route and starts nothing.',
  kind: '**Which kind of work is this?** Reply here with its number.',
  'kind-unsure': '**Which kind of work is this?** I am not sure enough to pick, so I will not guess. Reply here with the number.',
  'answer-starts': 'Your answer starts the run.',
  'answer-dry-off': `Your answer shows the route. ${NOTHING_STARTED}`,
  'answer-dry-on': 'Your answer shows the route and starts nothing.',
  'answer-starts-nothing': 'This channel starts no work yet, so your answer shows the route and starts nothing. Its work types are set on the Channels page.',
  'answer-starts-other': 'This channel does not start every one of these, so your answer shows the route and starts nothing.',
  'two-routes': '**Two possible routes.** Send it again in the channel with the one you mean.',
  'possible-routes': '**Possible routes.** Send it again in the channel with the one you mean.',
  'routes-dry-off': `Dry run: ${NOTHING_STARTED}`,
  'routes-dry-on': `Dry run: ${DRY_WHY['not-owner']}`,
  'no-route-off': `**No route.** ${NOTHING_STARTED}`,
  'no-route-on': `**No route.** ${NOTHING_WAS_STARTED}`,
  'reason-in-bb': REASON_IN_BB,
  'not-started': `**Not started.** ${REASON_IN_BB}`,
  started: '**Started.**',
  'report-later': 'How it ended and its pull request will be posted here when it ends its turn.',
  'not-confirmed': '**Not confirmed.** BB did not confirm the start, and reading BB did not show it. It will not be started again. It keeps its place among the runs going, and holds its task, until BB shows it or you clear it; if it did start, its result is posted here.',
  'bb-refused': '**Not started.** BB did not start the thread, and reading BB showed none for this request. Nothing is running for it. Send the request again to try once more.',
  'started-late': '**Started after all.** BB now shows the run. Its result will be posted here when it ends its turn.',
  'already-started': '**Already started.** This request already has its run. Nothing new was started.',
  done: '**Done.** The run ended its turn.',
  failed: '**Failed.** The run stopped with an error. Open it in BB to see why.',
  stopped: '**Stopped.** The run was stopped before it finished its turn.',
  'timed-out': '**Stopped.** The run reached its longest run time, and the plugin stopped it.',
  cleared: '**Stopped.** This start had been cleared as one that never happened. BB showed its thread afterwards, so the plugin stopped it.',
  gone: '**Ended.** BB no longer has this run\'s thread: it was deleted there. It no longer counts as a run going.',
  'no-pull-request': 'Pull request: none yet',
  'reply-in-bb': 'Its closing reply is in BB: this channel shows summaries only.',
  asks: '**Waiting for you in BB.** The run asked a question.',
  'answer-in-bb': 'Answer it in BB. A reply here does not reach the run.',
  'setup-off': `**No route.** The bot could not read its routing setup, so it cannot route this. ${NOTHING_STARTED} The owner can check the routing registry path in the plugin settings, then send it again.`,
  'setup-on': `**No route.** The bot could not read its routing setup, so it cannot route this. ${NOTHING_WAS_STARTED} The owner can check the routing registry path in the plugin settings, then send it again.`,
  'typed-off': `**Not read.** The bot reads only a message you typed yourself. A Discord reply, a forwarded message or a quoted block is not read. Send it again as a plain message. ${NOTHING_STARTED}`,
  'typed-on': `**Not read.** The bot reads only a message you typed yourself. A Discord reply, a forwarded message or a quoted block is not read. Send it again as a plain message. ${NOTHING_WAS_STARTED}`,
  reach: 'Mention the bot in your answer or any new message; here it reads only messages that mention it.',
} as const;
type Fixed = keyof typeof FIXED;

/** One line of a summary: a fixed sentence or a typed value. */
export type SummaryLine =
  | { say: Fixed }
  | { route: RouteName }
  | { option: number; route: RouteName }
  | { task: string | null }
  | { pullRequest: number }
  /** How many options a question had, for the answer that was not one of them. */
  | { pick: number }
  /** The request a start was made for (its Discord message ID), for the command that clears a start BB never showed. */
  | { clearStart: string };

/** The only way summary lines become text. A value not shaped as its kind is left out or named as unnamed. */
export function renderSummary(lines: SummaryLine[]): string {
  return lines.flatMap(l => {
    if ('say' in l) return [FIXED[l.say]];
    if ('option' in l) return Number.isSafeInteger(l.option) && l.option > 0 ? [`${l.option}. ${summaryRoute(l.route)}`] : [];
    if ('route' in l) return [`Route: ${summaryRoute(l.route)}`];
    if ('task' in l) { const t = summaryTask(l.task); return t ? [`Task: ${t}`] : []; }
    if ('pullRequest' in l) return Number.isSafeInteger(l.pullRequest) && l.pullRequest > 0 ? [`Pull request: #${l.pullRequest}`] : [];
    if ('clearStart' in l) return /^\d{17,20}$/.test(l.clearStart) ? [`If BB has no such thread, clear it with \`bb discord-notifications clear-start ${l.clearStart}\`.`] : [];
    return Number.isSafeInteger(l.pick) && l.pick > 0 ? [`Reply with a number from 1 to ${l.pick}, or post a new message in the channel.`] : [];
  }).join('\n');
}

export function render(reply: Reply, level: 'full' | 'summary'): string {
  return level === 'full' ? reply.full.join('\n') : renderSummary(reply.summary);
}

const seatLine = (s: SeatRoute) => `${s.seat} (${s.model}, ${s.effort})`;
const bullets = (lines: string[]) => lines.map(l => `- ${l}`).join('\n');
const sentence = (s: string) => `${s.charAt(0).toUpperCase()}${s.slice(1)}${/[.!?]$/.test(s) ? '' : '.'}`;
const routeOf = (o: { work: string; seats: { seat: string }[] }): RouteName => ({ work: o.work, seats: o.seats.map(s => s.seat) });

/**
 * The sender's own machine from their People record, or why they have none; with each login a seat
 * shown would need there.
 */
export type MachineNote = { name: string; logins?: string[] } | { none: 'no-record' | 'no-machine' };
function machineLine(m: MachineNote): string {
  if ('name' in m) return [`Machine: ${m.name}`, ...(m.logins ?? []).map(l => `Login: ${sentence(l)}`)].join('\n');
  return m.none === 'no-record' ? 'Machine: none. You have no People record.' : 'Machine: none. Your People record names no machine.';
}

/**
 * How a message reaches the bot where this reply is posted: in a channel that answers only when
 * mentioned, `mention` names the bot (`@factory-bot`, or `the bot` before its name is known); where
 * it reads every message, null. Discord sends the bot the text of an unmentioned message only with
 * the Message Content intent, so an answer or a new request without the mention is never read there.
 */
export type Reach = { mention: string } | null;
export const reachOf = (mentionOnly: boolean, bot: string | null): Reach => (mentionOnly ? { mention: bot ? `@${bot}` : 'the bot' } : null);
const reach = (r: Reach): Reply => r
  ? { full: [`Mention ${r.mention} in your answer or any new message; here I read only messages that mention me.`], summary: [{ say: 'reach' }] }
  : { full: [], summary: [] };

/** Joins reply pieces in order. */
const join = (...parts: Reply[]): Reply => ({ full: parts.flatMap(p => p.full), summary: parts.flatMap(p => p.summary) });
/** A line both forms show: fixed text, so the summary can name it. */
const fixed = (key: Fixed): Reply => ({ full: [FIXED[key]], summary: [{ say: key }] });
const fullOnly = (...lines: string[]): Reply => ({ full: lines, summary: [] });
const summaryOnly = (...lines: SummaryLine[]): Reply => ({ full: [], summary: lines });
const taskLine = (task: string | null): Reply => (task ? { full: [`Task: ${task}`], summary: [{ task }] } : { full: [], summary: [] });
const routeLine = (o: { work: string; seats: SeatRoute[] }): Reply => ({ full: [`Route: ${o.work} → ${o.seats.map(seatLine).join(' + ')}`], summary: [{ route: routeOf(o) }] });
/** Whether a dry reason sends the sender back to write a message. */
const ASKS_FOR_MESSAGE: ReadonlySet<DryWhy> = new Set(['no-request', 'thread', 'thread-run']);

export function dryRoute(o: Extract<Outcome, { kind: 'route' }>, machine: MachineNote, why: DryWhy | null = null, r: Reach = null): Reply {
  return join(
    fixed(why ? `dry-${why}` : 'dry-off'),
    routeLine(o),
    taskLine(o.task),
    fullOnly(machineLine(machine), bullets(o.why)),
    why && ASKS_FOR_MESSAGE.has(why) ? reach(r) : join(),
  );
}

/** What a question says its answer does. */
export type AnswerDoes = 'starts' | 'dry' | { startsNothing: true; channel: string } | { startsOnly: string[]; channel: string };
function answerLine(does: AnswerDoes, live: boolean): Reply {
  if (does === 'starts') return fixed('answer-starts');
  if (does === 'dry') return fixed(live ? 'answer-dry-on' : 'answer-dry-off');
  if ('startsNothing' in does) {
    return { full: [`#${does.channel} starts no work yet, so your answer shows the route and starts nothing. Its work types are set on the Channels page.`], summary: [{ say: 'answer-starts-nothing' }] };
  }
  return { full: [`#${does.channel} starts only ${listOf(does.startsOnly)}, so your answer shows the route and starts nothing.`], summary: [{ say: 'answer-starts-other' }] };
}

export function question(options: Candidate[], machine: MachineNote, r: Reach = null, does: AnswerDoes = 'dry'): Reply {
  return join(
    fixed('which'),
    reach(r),
    ...options.map((c, i) => ({ full: [`${i + 1}. ${c.work} → ${c.seats.map(seatLine).join(' + ')}`], summary: [{ option: i + 1, route: routeOf(c) }] })),
    fullOnly(machineLine(machine)),
    does === 'dry' ? fixed('which-dry') : answerLine(does, true),
  );
}

/**
 * The owner's question when the answer starts the run, worded for someone who does not know the
 * work types: what each kind of work is, in plain words, and that answering starts it.
 */
export function startQuestion(options: Candidate[], plain: (work: string) => string, machine: MachineNote, r: Reach = null): Reply {
  return join(
    fixed('kind-unsure'),
    reach(r),
    ...options.map((c, i) => ({ full: [`${i + 1}. ${plain(c.work)} (${c.work})`], summary: [{ option: i + 1, route: { work: c.work, seats: [] } }] })),
    fullOnly(machineLine(machine)),
    fixed('answer-starts'),
  );
}

/**
 * The question when nothing read what the request means: no hashtag, keyword or learned rule picked
 * the work, and no classifier answered. It lists the kinds of work this channel takes, in plain words,
 * and names no classifier and no setting, so a plain request never ends without a way on. It says the
 * answer starts the run only when this channel starts every kind it lists.
 */
export function pickKind(options: Candidate[], plain: (work: string) => string, machine: MachineNote, does: AnswerDoes, live: boolean, r: Reach = null): Reply {
  return join(
    fixed('kind'),
    reach(r),
    ...options.map((c, i) => ({ full: [`${i + 1}. ${plain(c.work)} (${c.work})`], summary: [{ option: i + 1, route: { work: c.work, seats: [] } }] })),
    fullOnly(machineLine(machine)),
    answerLine(does, live),
  );
}

/**
 * The same options for a sender whose answer the bot would not read: only the owner's replies in
 * the owner's own threads are. It asks for the request again, in the channel, with the work named.
 */
export function twoRoutes(options: Candidate[], machine: MachineNote, live = false, r: Reach = null): Reply {
  const two = options.length === 2;
  const example = `${r ? `${r.mention} ` : ''}#${options[0]?.work ?? 'work'}`;
  return join(
    { full: [`**${two ? 'Two possible routes.' : 'Possible routes.'}** Send it again in the channel with the one you mean, for example \`${example}\`.`], summary: [{ say: two ? 'two-routes' : 'possible-routes' }] },
    reach(r),
    ...options.map((c, i) => ({ full: [`${i + 1}. ${c.work} → ${c.seats.map(seatLine).join(' + ')}`], summary: [{ option: i + 1, route: routeOf(c) }] })),
    fullOnly(machineLine(machine)),
    fixed(live ? 'routes-dry-on' : 'routes-dry-off'),
  );
}

export function refused(why: string[], live = false, r: Reach = null): Reply {
  return join(fixed(live ? 'no-route-on' : 'no-route-off'), fullOnly(bullets(why)), summaryOnly({ say: 'reason-in-bb' }), reach(r));
}

/** A route the gate did not start. The reason first, then the route it would have taken. */
export function notStarted(why: string, o: Extract<Outcome, { kind: 'route' }>, r: Reach = null): Reply {
  return join(fullOnly(`**Not started.** ${sentence(why)}`), summaryOnly({ say: 'not-started' }), routeLine(o), taskLine(o.task), reach(r));
}

const PR_WORDS: Record<PullRequestLimit, string> = {
  none: 'commit on its branch and open no pull request',
  draft: 'open a draft pull request at most',
  ready: 'open a ready pull request at most',
};

/**
 * The run as it was started. The permission mode is the one BB runs it with. The pull-request limit
 * is said to be what it is: a line in the brief. The machine and the BB title are full-only.
 */
export function started(s: { work: string; seat: string; model: string; effort: string; machine: string; title: string; task: string | null; permissionMode: string; pullRequest: PullRequestLimit }): Reply {
  return join(
    { full: [`**Started.** ${s.work} → ${s.seat} (${s.model}, ${s.effort}) on ${s.machine}.`], summary: [{ say: 'started' }, { route: { work: s.work, seats: [s.seat] } }] },
    fullOnly(`Thread: ${s.title}`),
    taskLine(s.task),
    fullOnly(
      `It is an ordinary BB thread with the ${s.permissionMode} permission mode. Its brief asks it to ${PR_WORDS[s.pullRequest]} and stop there; nothing enforces that.`,
      'Its closing reply will be posted here when it ends its turn.',
    ),
    summaryOnly({ say: 'report-later' }),
  );
}

/** BB did not answer the start, and reading BB did not show the thread. */
export const unconfirmed = (machine: string, maxRunMinutes: number, requestId: string): Reply => ({
  full: [`**Not confirmed.** BB did not confirm the start, and reading BB did not show it. It may still have started on ${machine}. It will not be started again. It keeps its place among the runs going, and holds its task, until BB shows it or you clear it; waiting does not free it. If it appears, it is stopped ${maxRunMinutes} minutes after it was sent, and its result is posted here. If BB has no such thread, clear it with \`bb discord-notifications clear-start ${requestId}\`.`],
  summary: [{ say: 'not-confirmed' }, { clearStart: requestId }],
});

/** BB answered the start with an error, and reading BB showed no thread from this request. */
export const bbRefused = (r: Reach = null): Reply => join(fixed('bb-refused'), reach(r));

/** A start that was not confirmed at first, found in BB later. */
export const startedLate = (title: string, machine: string): Reply => ({
  full: [`**Started after all.** BB now shows the run: ${title} on ${machine}. Its result will be posted here when it ends its turn.`],
  summary: [{ say: 'started-late' }],
});

/** A request whose start was already made. Nothing new was started. */
export const alreadyStarted = (title: string): Reply => ({
  full: [`**Already started.** This request already has its run: ${title}. Nothing new was started.`],
  summary: [{ say: 'already-started' }],
});

/** Where a run stands when its turn ends. */
export type RunEnd = 'done' | 'failed' | 'stopped' | 'timed-out' | 'cleared' | 'gone';
export interface PullRequestNote { number: number; url: string; state: string; checks: string | null }

/**
 * The run's closing reply, with how it ended and its pull request. The reply is the agent's own text,
 * so a summary channel gets how it ended, the task key and the pull request's number: not its link,
 * whose address names the repository, nor its state.
 */
export function runResult(r: { end: RunEnd; reply: string | null; maxRunMinutes: number; pullRequest: PullRequestNote | null; task?: string | null }): Reply {
  const head = r.end === 'timed-out'
    ? { full: [`**Stopped.** The run reached its longest run time, ${r.maxRunMinutes} minutes, and the plugin stopped it.`], summary: [{ say: 'timed-out' as const }] }
    : fixed(r.end);
  if (r.end === 'gone') return head;
  const pr = r.pullRequest;
  const state = pr ? ` (${pr.state}${pr.checks ? `, checks ${pr.checks}` : ''})` : '';
  return join(
    head,
    summaryOnly(...(r.task ? [{ task: r.task }] : [])),
    pr ? { full: [`Pull request: [#${pr.number}](${pr.url})${state}`], summary: [{ pullRequest: pr.number }] } : fixed('no-pull-request'),
    fullOnly('', r.reply?.trim() ? r.reply.trim() : '_The run left no closing reply._'),
    summaryOnly({ say: 'reply-in-bb' }),
  );
}

/** The run asked a question in BB. `detail` is the run's own text, which a summary channel does not show. */
export const runAsks = (detail: string): Reply => join(
  fullOnly('**Waiting for you in BB.** The run asked:', '', detail.trim(), ''),
  summaryOnly({ say: 'asks' }),
  fixed('answer-in-bb'),
);

export const pickAgain = (count: number, r: Reach = null): Reply => join(
  { full: [`Reply with a number from 1 to ${count}, or post a new message in the channel.`], summary: [{ pick: count }] },
  reach(r),
);
/** The routing registry or BB's project list could not be read. Fixed text: never a path or an error body. */
export const setupUnavailable = (live = false, r: Reach = null): Reply => join(fixed(live ? 'setup-on' : 'setup-off'), reach(r));
/** A reply, a forward or a quote may carry someone else's words. Fixed text: nothing of the message is repeated. */
export const typedOnly = (live = false, r: Reach = null): Reply => join(fixed(live ? 'typed-on' : 'typed-off'), reach(r));

const listOf = (items: string[]) => (items.length < 2 ? items.join('') : `${items.slice(0, -1).join(', ')} and ${items.at(-1)}`);
