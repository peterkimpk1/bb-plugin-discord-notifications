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
 * a route's work and seat names, a task key, a count or a fixed reason, each checked for its shape.
 * Nothing else can reach a summary channel: no reason in words, machine, BB title, link, file name or
 * anything else someone wrote, whatever a reply's full form holds. The name of the Discord thread a
 * reply goes into is a summary line too (`threadName`), in every channel: the request's name
 * (`requestTitle`), made of the request's own words. They are already in the channel, on the message
 * the thread is opened on, and the outbox seals the name like every other text it sends. The words
 * typed at the bot (`words.ts`) show two more typed values: a run's request title, the name of its
 * Discord thread, only in the channel the run started from; and the name the owner entered on a
 * People record, only when it is shaped like a name.
 *
 * A summary still says how to act on it. Where a reply asks for the request again with its work
 * named, the summary says the work is named with a hashtag and shows one (`hashtag`).
 *
 * Every reply that asks for a message (an answer, a new request, the same one again) says, in a
 * channel that answers only when mentioned, that the message has to mention the bot (`Reach`).
 * No reply repeats anything a run wrote. What a reply about a start is made of is fixed words and
 * typed values (`starts.ts`): a thread, a machine or a project is named by its id, never by a name
 * or title BB or anyone else wrote.
 */
import { MAX_IMAGES, MAX_PIXELS, type SkipReason } from '../intake/images.ts';
import type { Candidate, Outcome, SeatRoute } from '../intake/route.ts';
import { REDACTED, shownId } from './starts.ts';
import { effortShown } from '../intake/seat-rules.ts';
import { LIMITS } from '../discord/limits.ts';
import { renderCountLine, renderRunLine, renderWorkloadLine, type CountLine, type RunLine, type WorkloadLine } from './words.ts';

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
const REASON_IN_BB = 'The reason is in the plugin log in BB.';

/**
 * Why a route was shown and not started, when starting runs is on. With it off there is no reason
 * to give: the bot starts nothing at all.
 */
export type DryWhy = 'not-owner' | 'asked-dry' | 'redacted' | 'no-request' | 'tag-place' | 'unaddressed' | 'thread' | 'thread-run';
const DRY_WHY: Record<DryWhy, string> = {
  'no-request': 'I need a few words of your own. Send it again with a short description.',
  'tag-place': 'Tags go at the end: `Fix the login #chore`. Send it again.',
  unaddressed: 'To start it, send it again mentioning me or ending with a work tag such as `#ui`.',
  'not-owner': 'You are not set up to start runs. Ask the owner.',
  'asked-dry': 'You added `#dry`.',
  redacted: REDACTED,
  thread: 'A reply in a thread starts nothing. Post a new message in the channel.',
  'thread-run': 'This does not reach the run. Continue it in BB, or post a new message in the channel.',
};

/**
 * Why a spawn command (`spawn.ts`) started nothing before the start gate was asked. Every one starts
 * nothing and sends nothing to the run the thread follows.
 */
export type SpawnWhy = 'off' | 'no-run' | 'tag-place' | 'no-request' | 'asked-dry' | 'redacted' | 'approval';
const SPAWN_WHY: Record<SpawnWhy, string> = {
  off: 'Spawning from Discord is off.',
  'no-run': 'This thread has no confirmed run of yours to spawn from.',
  'tag-place': 'Tags go at the end: `spawn Add the card tests #ui effort:high`.',
  'no-request': 'Say what to spawn in your own words, before the tags.',
  'asked-dry': 'You added `#dry`.',
  redacted: 'I removed a secret or private link from your message. Send it again without it.',
  approval: 'Merging, deploying and approving happen in BB, not from Discord.',
};

/** Where a tag goes, said wherever a tag before the end was not read. */
const TAG_PLACE = 'Tags go at the end, each after a space: `Fix the login #chore`.';

/**
 * Every sentence a summary channel can be shown. A summary line names one of these or carries a
 * typed value; nothing builds summary text any other way.
 */
const FIXED = {
  'dry-off': `**Dry run.** ${NOTHING_STARTED}`,
  ...Object.fromEntries((Object.keys(DRY_WHY) as DryWhy[]).map(w => [`dry-${w}`, `**Dry run.** ${DRY_WHY[w]}`])) as Record<`dry-${DryWhy}`, string>,
  which: '**Which is it?** Reply here with the number.',
  'which-dry': 'Dry run: your answer shows the route and starts nothing.',
  kind: '**Which kind of work is this?** Reply here with its number.',
  'kind-unsure': '**Which kind of work is this?** I could not tell, so nothing was started.',
  'answer-start': 'Reply with its number to start it.',
  'answer-resend': 'To start it, send it again in the channel with that hashtag. A number here only shows the route.',
  'answer-dry-off': `Your answer shows the route. ${NOTHING_STARTED}`,
  'answer-dry-on': 'Your answer shows the route and starts nothing.',
  'answer-paired': 'Paired work starts in BB, so your answer only shows the route.',
  'two-routes': '**Two possible routes.** Send it again with the hashtag of the one you mean.',
  'possible-routes': '**Possible routes.** Send it again with the hashtag of the one you mean.',
  'routes-dry-off': `Dry run: ${NOTHING_STARTED}`,
  'routes-dry-on': `Dry run: ${DRY_WHY['not-owner']}`,
  'routes-dry-resend': `Dry run: ${NOTHING_WAS_STARTED}`,
  'no-route-off': `**No route.** ${NOTHING_STARTED}`,
  'no-route-on': `**No route.** ${NOTHING_WAS_STARTED}`,
  'reason-in-bb': REASON_IN_BB,
  'not-started': `**Not started.** ${REASON_IN_BB}`,
  started: '**Started.**',
  'follow-in-bb': 'Follow it in BB.',
  'reply-here': 'I will post the result here.',
  'run-finished': '**Finished.** The reply is in BB.',
  'run-failed': '**Failed.** The run stopped with an error. Details are in BB.',
  // The harness seat (NM-3936, `harness.ts`): a question answered, or a request scoped, in its thread.
  'seat-answering': '**Looking into it.** I will answer here. Nothing was started.',
  'seat-scoping': '**A few questions first.** I will ask them here. Nothing was started yet.',
  'seat-answered': '**Answered.** This channel shows summaries only, so the answer is in BB.',
  'seat-scoped': '**Scoped.** The scoped request is in BB. This channel shows summaries only, so `start` here starts nothing.',
  'seat-reply': 'Nothing was sent: the message you replied to would not reach the harness. Send it here as a plain message.',
  'seat-busy': 'I am still answering your last message. Send this again once the answer is here.',
  'seat-unseen': 'The scoped request was not shown here in full, so nothing was started. Read it in BB.',
  'seat-start': 'Reply `start` here to start it as written. Anything else goes on with the conversation.',
  'seat-nothing': 'There is no scoped request to start yet. Answer the questions above first.',
  'seat-failed': '**Failed.** I could not answer. Details are in BB.',
  'not-confirmed': '**Not confirmed.** BB did not confirm the start, and I will not retry it. It holds its task until BB shows the thread or you clear it.',
  'bb-refused': '**Not started.** BB refused the start, and nothing is running. Send it again to retry.',
  'setup-off': `**No route.** I could not read the routing setup. ${NOTHING_STARTED} The owner can check the registry path in plugin settings.`,
  'setup-on': `**No route.** I could not read the routing setup. ${NOTHING_WAS_STARTED} The owner can check the registry path in plugin settings.`,
  'typed-off': `**Not read.** I read no forward or quote, and a reply only if it mentions me. Mention me, or send a plain message. ${NOTHING_STARTED}`,
  'typed-on': `**Not read.** I read no forward or quote, and a reply only if it mentions me. Mention me, or send a plain message. ${NOTHING_WAS_STARTED}`,
  'reply-deleted': 'The message you replied to was deleted, so the run has your request alone.',
  'reply-unreadable': 'I could not read the message you replied to, so the run has your request alone.',
  reach: 'In the channel I read only messages that mention me.',
  'not-read': `Not read: a tag before the end. ${TAG_PLACE}`,
  // Steering a run from its Discord thread (FV-16, `steer.ts`).
  'steer-sent': 'Sent to the run.',
  'steer-sent-text': 'Sent to the run without its images. Add images in BB.',
  'steer-answered': 'Sent as your answer.',
  'steer-finished': 'This run has finished. Continue it in BB, or post a new message in the channel.',
  'steer-approval': 'Merging, deploying and approving happen in BB, so nothing was sent.',
  'steer-approval-waiting': 'This run waits on an approval, so nothing was sent. Give it in BB.',
  'steer-question': 'This run waits on a question, so nothing was sent. Pick an option on the card, or answer in BB.',
  'steer-redacted': 'I removed a secret or private link from your reply, so nothing was sent. Send it again without it.',
  'steer-reply': 'Nothing was sent: the message you replied to would not reach the run. Send it here as a plain message.',
  'steer-images': 'Images do not reach a run from Discord, so nothing was sent. Add them in BB.',
  'steer-unread': 'I could not read BB, so nothing was sent. Try again.',
  'steer-refused': 'BB did not take it, so nothing was sent. Try again.',
  'steer-unknown': 'BB did not answer in time. Check the run in BB before you send it again.',
  // Spawning a run from a run's Discord thread (FV-44, `spawn.ts`).
  // Retry on a failed or stopped run's card (NM-3888).
  retried: '**Retried.** The new run has its own thread.',
  'retried-unthreaded': '**Retried.** Its thread could not be opened, so follow it in BB.',
  'not-retried': `**Not retried.** ${REASON_IN_BB}`,
  // A suggested next action pressed on a finished run's card (NM-3896).
  followed: '**Follow-up started.** It has its own thread.',
  'followed-unthreaded': '**Follow-up started.** Its thread could not be opened, so follow it in BB.',
  spawned: '**Spawned.** It has its own thread.',
  'spawned-unthreaded': '**Spawned.** Its thread could not be opened, so follow it in BB.',
  ...Object.fromEntries((Object.keys(SPAWN_WHY) as SpawnWhy[]).map(w => [`spawn-${w}`, `**Not spawned.** ${SPAWN_WHY[w]}`])) as Record<`spawn-${SpawnWhy}`, string>,
  // The words typed at the bot (FV-60, FV-67, `words.ts`).
  'help-ask': '**Ask:** post what you need and mention me, such as `Fix the login copy #chore`. I start a run or ask which kind of work it is.',
  'help-steer': '**Steer:** reply in a run\'s thread to send it a message. Answer its questions with the buttons on its card.',
  'help-stop': '**Stop:** press Stop on the run\'s card. Mention me with `status`, `mine` or `workload` to see what is going.',
  'status-all': '**Open runs from Discord.**',
  'status-own': '**Your open runs from Discord.**',
  'status-none-all': '**Open runs from Discord.** None right now.',
  'status-none-own': '**Your open runs from Discord.** None right now.',
  'mine-head': '**Your last runs from Discord.**',
  'mine-none-capped': '**Your last runs from Discord.** None among the newest starts I read.',
  'words-capped': 'Only the newest starts from Discord were read; older ones are not counted.',
  'mine-none': '**Your last runs from Discord.** You have started none from Discord in the last 30 days.',
  'workload-all': '**Workload.** Open runs and pull requests per person.',
  'workload-own': '**Your workload.** Open runs and pull requests.',
  'workload-off': '**Workload.** Factory did not answer, so nothing was counted. Check that the Factory plugin is running.',
  'workload-partial': 'Some sources could not be read, so their counts show as unknown.',
  'workload-hidden': 'Runs started in someone\'s own BB are not visible here, which is not the same as idle.',
} as const;
type Fixed = keyof typeof FIXED;
/**
 * The longest a fixed reply may be, in characters. One line on a desktop and about three on a phone.
 * `test/reply-length.test.ts` holds every fixed sentence to it, so wording cannot grow back.
 */
export const MAX_FIXED_REPLY = 140;
/** Every fixed sentence the bot can say, by its key: for the length test. */
export const FIXED_REPLIES: Readonly<Record<string, string>> = FIXED;

/** One line of a summary: a fixed sentence or a typed value. */
export type SummaryLine =
  | { say: Fixed }
  | { route: RouteName }
  | { option: number; route: RouteName }
  | { task: string | null }
  /** The reasons files were not kept, without their names; the size limit in bytes. */
  | { skippedFiles: SkipReason[]; maxBytes: number }
  /** How many options a question had, for the answer that was not one of them. */
  | { pick: number }
  /** The request a start was made for (its Discord message ID), for the command that clears a start BB never showed. */
  | { clearStart: string }
  /** How a work type is named in a message: `#` and its name. The example is one of the options listed. */
  | { hashtag: string }
  /** The name of the Discord thread a reply goes into. */
  | { thread: ThreadLabel }
  /** The seat of an unconfirmed start on a provider other than Claude Code and Codex, to check on the Seats page. */
  | { seatCheck: { seat: string; provider: string } }
  /** A run's line for `status` or `mine` (`words.ts`). */
  | { runLine: RunLine }
  /** A person's line for `workload` (`words.ts`). */
  | { workloadLine: WorkloadLine }
  /** A count after a word's lines: more runs, runs in other channels, runs BB could not read, more people. */
  | { countLine: CountLine }
  /** A blank line: ends a list, so the line after it is not read as part of its last item. */
  | { gap: true }
  /** How many messages of context a start from a reply or a thread left out because the seal changed them (NM-3934). */
  | { leftOut: number }
  /**
   * A Discord thread the bot opened, as a link: Discord's ids for its server and the thread, both
   * snowflakes. `to` says which: a spawned run's own thread, or the thread it was spawned from.
   */
  | { link: ThreadLink };

/** What a Discord thread under a request is named: the request's name (`requestTitle`). */
export interface ThreadLabel { title: string }

/**
 * A Discord thread the bot opened: Discord's ids for its server and the thread. `to` says which: a
 * spawned run's own thread, or the thread it was spawned from.
 */
export interface ThreadLink { guildId: string; threadId: string; to: 'child' | 'parent' | 'retried' | 'followed' }
const SNOWFLAKE = /^\d{17,20}$/;
/** The link Discord opens a thread with, made of two snowflakes and nothing else; null for any other value. */
export const jumpLink = (t: { guildId: string; threadId: string }): string | null =>
  SNOWFLAKE.test(t.guildId) && SNOWFLAKE.test(t.threadId) ? `https://discord.com/channels/${t.guildId}/${t.threadId}` : null;

/** The only way summary lines become text. A value not shaped as its kind is left out or named as unnamed. */
export function renderSummary(lines: SummaryLine[]): string {
  return lines.flatMap(l => {
    if ('say' in l) return [FIXED[l.say]];
    if ('option' in l) return Number.isSafeInteger(l.option) && l.option > 0 ? [`${l.option}. ${summaryRoute(l.route)}`] : [];
    if ('route' in l) return [`Route: ${summaryRoute(l.route)}`];
    if ('task' in l) { const t = summaryTask(l.task); return t ? [`Task: ${t}`] : []; }
    if ('skippedFiles' in l) {
      const reasons = l.skippedFiles.filter(r => SKIP_REASONS.includes(r));
      const max = Number.isSafeInteger(l.maxBytes) && l.maxBytes > 0 ? l.maxBytes : 0;
      return reasons.length ? [`**Skipped ${reasons.length === 1 ? '1 file' : `${reasons.length} files`}:**`, bullets(reasons.map(r => skipWords(r, max)))] : [];
    }
    if ('clearStart' in l) return /^\d{17,20}$/.test(l.clearStart) ? [`If BB has no such thread: \`bb discord-notifications clear-start ${l.clearStart}\`.`] : [];
    if ('leftOut' in l) return Number.isSafeInteger(l.leftOut) && l.leftOut > 0 ? [leftOutLine(l.leftOut)] : [];
    if ('seatCheck' in l) return NAME.test(l.seatCheck.seat) && NAME.test(l.seatCheck.provider) ? [seatCheck(l.seatCheck)] : [];
    if ('hashtag' in l) return NAME.test(l.hashtag) ? [`A hashtag is \`#\` and the name, for example \`#${l.hashtag}\`.`] : ['A hashtag is `#` and the name.'];
    if ('link' in l) {
      const link = jumpLink(l.link);
      return link ? [l.link.to === 'child' ? `Thread: ${link}` : l.link.to === 'retried' ? `Retry of: ${link}` : l.link.to === 'followed' ? `Follow-up of: ${link}` : `Spawned from: ${link}`] : [];
    }
    if ('thread' in l) return [l.thread.title.replace(/\s+/g, ' ').trim().slice(0, LIMITS.threadName) || 'Request'];
    if ('runLine' in l) return [renderRunLine(l.runLine)];
    if ('workloadLine' in l) return [renderWorkloadLine(l.workloadLine)];
    if ('countLine' in l) { const c = renderCountLine(l.countLine); return c ? [c] : []; }
    if ('gap' in l) return [''];
    return Number.isSafeInteger(l.pick) && l.pick > 0 ? [`Reply with a number from 1 to ${l.pick}, or post a new message in the channel.`] : [];
  }).join('\n');
}

/**
 * The name of the Discord thread under a request, the same in a full and a summary channel: one
 * summary line, on one line and within Discord's 100 characters.
 */
export const threadName = (label: ThreadLabel): string => renderSummary([{ thread: label }]);

/**
 * A word's reply (`words.ts`): typed lines only, so the full form is the summary form. `notRead`: the
 * sources Factory named as not read, said by name only in the full form.
 */
export function wordReply(given: SummaryLine[], notRead: string[] = []): Reply {
  // A line after a list would be read as part of its last item: a gap ends the list first.
  const listed = (l: SummaryLine) => 'runLine' in l || 'workloadLine' in l;
  const lines = given.flatMap((l, i): SummaryLine[] => (i > 0 && listed(given[i - 1]!) && !listed(l) ? [{ gap: true }, l] : [l]));
  const full = renderSummary(lines).split('\n');
  if (notRead.length) full.push(`Not read: ${notRead.join('; ')}`.replace(/\s+/g, ' ').slice(0, MAX_FIXED_REPLY));
  return { full, summary: lines };
}

export function render(reply: Reply, level: 'full' | 'summary'): string {
  return level === 'full' ? reply.full.join('\n') : renderSummary(reply.summary);
}

const seatLine = (s: SeatRoute) => `${s.seat} (${s.model}, ${effortShown(s.effort)})`;
const bullets = (lines: string[]) => lines.map(l => `- ${l}`).join('\n');
const sentence = (s: string) => `${s.charAt(0).toUpperCase()}${s.slice(1)}${/[.!?]$/.test(s) ? '' : '.'}`;
const routeOf = (o: { work: string; seats: { seat: string }[] }): RouteName => ({ work: o.work, seats: o.seats.map(s => s.seat) });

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

/**
 * How a message reaches the bot where this reply is posted: in a channel that answers only when
 * mentioned, `mention` names the bot (`@factory-bot`, or `the bot` before its name is known); where
 * it reads every message, null. Discord sends the bot the text of an unmentioned message only with
 * the Message Content intent, so an answer or a new request without the mention is never read there.
 */
export type Reach = { mention: string } | null;
export const reachOf = (mentionOnly: boolean, bot: string | null): Reach => (mentionOnly ? { mention: bot ? `@${bot}` : 'the bot' } : null);
const reach = (r: Reach): Reply => r
  ? { full: [`In the channel I read only messages that mention ${r.mention}.`], summary: [{ say: 'reach' }] }
  : { full: [], summary: [] };

/** Joins reply pieces in order. */
const join = (...parts: Reply[]): Reply => ({ full: parts.flatMap(p => p.full), summary: parts.flatMap(p => p.summary) });
/** A line both forms show: fixed text, so the summary can name it. */
const fixed = (key: Fixed): Reply => ({ full: [FIXED[key]], summary: [{ say: key }] });
const fullOnly = (...lines: string[]): Reply => ({ full: lines, summary: [] });
const summaryOnly = (...lines: SummaryLine[]): Reply => ({ full: [], summary: lines });
const taskLine = (task: string | null): Reply => (task ? { full: [`Task: ${task}`], summary: [{ task }] } : { full: [], summary: [] });
const routeLine = (o: { work: string; seats: SeatRoute[] }): Reply => ({ full: [`Route: ${o.work} → ${o.seats.map(seatLine).join(' + ')}`], summary: [{ route: routeOf(o) }] });
/**
 * Whether a dry reason sends the sender back to write a message: the same one again, or a new one.
 * Every reason says which, so none can be added without it. One that does carries the line that
 * says how a message reaches the bot here (`reach`): in a channel that answers only a mention, a
 * message sent as the reply asks, without the mention, would never be read.
 */
const DRY_ASKS_FOR_MESSAGE: Record<DryWhy, boolean> = {
  redacted: true, 'no-request': true, 'tag-place': true, unaddressed: true, thread: true, 'thread-run': true,
  'not-owner': false, 'asked-dry': false,
};

/**
 * `reply`, with what is said in every reply to a message that has a tag before its end, whatever
 * else the reply is: which tags and keys were not read, and where a tag goes. A route says it in
 * its own lines. `misplaced` is the grammar's list: registry keys, channel keywords and keys of the
 * grammar, never a value. A summary says that a tag was not read and where one goes, in fixed words:
 * a channel's keyword is something someone wrote, and a summary names none.
 */
export const withNotRead = (reply: Reply, misplaced: string[]): Reply => (misplaced.length === 0 ? reply
  : join(reply, { full: ['', `Not read: ${misplaced.join(', ')}. ${TAG_PLACE}`], summary: [{ say: 'not-read' }] }));

/**
 * A route's reply for a message with a tag before its end. Its full form already says which tags
 * were not read, in the route's reasons; a summary shows no reason, so it gets the fixed line. Not
 * when the reply's first sentence is that very thing (`tag-place`).
 */
export const notReadInSummary = (reply: Reply, misplaced: string[], why: DryWhy | null): Reply => (misplaced.length === 0 || why === 'tag-place' ? reply
  : join(reply, summaryOnly({ say: 'not-read' })));

/**
 * The machine and the routing reasons are detail for someone checking the route: they are shown for
 * a dry run that was asked for (`#dry`) and while the bot starts nothing, and left out of every
 * reply that only says why a request did not start.
 */
export function dryRoute(o: Extract<Outcome, { kind: 'route' }>, machine: MachineNote, why: DryWhy | null = null, r: Reach = null, misplaced: string[] = []): Reply {
  const detail = why === null || why === 'asked-dry';
  return join(
    fixed(why ? `dry-${why}` : 'dry-off'),
    // Which tags were not read: the one detail a sender needs to send it again right.
    why === 'tag-place' && misplaced.length ? fullOnly(`Not read: ${misplaced.join(', ')}.`) : join(),
    routeLine(o),
    detail ? fullOnly(machineLine(machine), bullets(o.why)) : join(),
    why && DRY_ASKS_FOR_MESSAGE[why] ? reach(r) : join(),
  );
}

/**
 * What a question says its answer does. `start`: the owner's number, typed in the thread under their
 * own channel request, starts it (NM-3886), which holds only when every kind the question lists runs
 * on one seat. `resend`: no answer starts it here, and the request sent again with its tag does.
 * `paired`: one of them needs seats working together, which starts only in BB.
 */
export type AnswerDoes = 'start' | 'resend' | 'dry' | 'paired';
function answerLine(does: AnswerDoes, live: boolean, options: Candidate[], r: Reach): Reply {
  if (does === 'start') return fixed('answer-start');
  if (does === 'resend') {
    const example = `${r ? `${r.mention} ` : ''}#${options[0]?.work ?? 'work'}`;
    return { full: [`To start it, send it again in the channel with its tag, for example \`${example}\`. A number here only shows the route.`], summary: [{ say: 'answer-resend' }, ...hashtagOf(options)] };
  }
  if (does === 'dry') return fixed(live ? 'answer-dry-on' : 'answer-dry-off');
  return fixed('answer-paired');
}

/** The summary's example of a hashtag: the first option's, when there is one. */
const hashtagOf = (options: Candidate[]): SummaryLine[] => (options[0] ? [{ hashtag: options[0].work }] : []);

export function question(options: Candidate[], machine: MachineNote, r: Reach = null, does: AnswerDoes = 'dry'): Reply {
  return join(
    fixed('which'),
    reach(r),
    ...options.map((c, i) => ({ full: [`${i + 1}. ${c.work} → ${c.seats.map(seatLine).join(' + ')}`], summary: [{ option: i + 1, route: routeOf(c) }] })),
    fullOnly(machineLine(machine)),
    does === 'dry' ? fixed('which-dry') : answerLine(does, true, options, r),
  );
}

/**
 * The owner's question when starting is on, worded for someone who does not know the work types:
 * what each kind of work is, in plain words. No answer starts a run: the request is sent again with
 * its tag, and the question says so only when every kind it lists runs on one seat.
 */
export function unsure(options: Candidate[], plain: (work: string) => string, r: Reach = null, does: AnswerDoes = 'resend'): Reply {
  return join(
    fixed('kind-unsure'),
    reach(r),
    ...options.map((c, i) => ({ full: [`${i + 1}. ${plain(c.work)} (\`#${c.work}\`)`], summary: [{ option: i + 1, route: { work: c.work, seats: [] } }] })),
    answerLine(does, true, options, r),
  );
}

/**
 * The question when nothing read what the request means: no hashtag, keyword or learned rule picked
 * the work, and no classifier answered. It lists the registry's kinds of work this channel's ceiling
 * allows, in plain words, and names no classifier and no setting, so a plain request never ends
 * without a way on. No answer starts a run; it says sending the request again with its tag does only
 * when every kind it lists runs on one seat.
 */
export function pickKind(options: Candidate[], plain: (work: string) => string, machine: MachineNote, does: AnswerDoes, live: boolean, r: Reach = null): Reply {
  return join(
    fixed('kind'),
    reach(r),
    ...options.map((c, i) => ({ full: [`${i + 1}. ${plain(c.work)} (${c.work})`], summary: [{ option: i + 1, route: { work: c.work, seats: [] } }] })),
    live ? join() : fullOnly(machineLine(machine)),
    answerLine(does, live, options, r),
  );
}

/**
 * The same options for a sender whose answer the bot would not read: only the owner's replies in
 * the owner's own threads are. It asks for the request again, in the channel, with the work named.
 * `resend`: the sender may start runs (a collaborator, NM-3455) and every option runs on one seat, so
 * the request sent again with its tag starts it; it does not say only the owner's messages start runs.
 */
export function twoRoutes(options: Candidate[], machine: MachineNote, live = false, r: Reach = null, resend = false): Reply {
  const two = options.length === 2;
  const example = `${r ? `${r.mention} ` : ''}#${options[0]?.work ?? 'work'}`;
  return join(
    { full: [`**${two ? 'Two possible routes.' : 'Possible routes.'}** Send it again with the one you mean, for example \`${example}\`.`], summary: [{ say: two ? 'two-routes' : 'possible-routes' }, ...hashtagOf(options)] },
    reach(r),
    ...options.map((c, i) => ({ full: [`${i + 1}. ${c.work} → ${c.seats.map(seatLine).join(' + ')}`], summary: [{ option: i + 1, route: routeOf(c) }] })),
    live ? join() : fullOnly(machineLine(machine)),
    fixed(resend ? 'routes-dry-resend' : live ? 'routes-dry-on' : 'routes-dry-off'),
  );
}

/**
 * `route`: the work and seats a refusal was for, when the router gives them (a seat on a provider
 * other than Claude Code and Codex): the summary names them as a route line, as every other reply
 * about a seat does, and the full reply's reasons already name the seat (review read 4 of PR #18,
 * finding 2). Without it the reply is main's.
 */
export function refused(why: string[], live = false, r: Reach = null, route?: RouteName): Reply {
  return join(fixed(live ? 'no-route-on' : 'no-route-off'), fullOnly(bullets(why)), ...(route ? [summaryOnly({ route })] : []), summaryOnly({ say: 'reason-in-bb' }), reach(r));
}

/**
 * A route the gate did not start. The reason first, then the route it would have taken. It names no
 * task, and neither does a dry route: a `task:` tag's value is the message's until BB Tasks has given
 * the task, and only a start that went ahead has it (`started`, `unconfirmed`).
 */
export function notStarted(why: string, o: Extract<Outcome, { kind: 'route' }>, r: Reach = null): Reply {
  return join(fullOnly(`**Not started.** ${sentence(why)}`), summaryOnly({ say: 'not-started' }), routeLine(o), reach(r));
}

/**
 * The one thing the bot says about a start: that it started, as what, and its task. Fixed words over
 * typed values: the route's registry keys and the task key BB Tasks gave. No name or title BB or
 * anyone else wrote. The Discord thread already carries the run's name, and the run's card carries
 * its state, so the reply repeats neither, and says nothing of the machine, the BB thread's id or
 * the permission mode: those are in BB.
 *
 * `replies`: the run's final reply will be posted in this thread when it finishes (FV-40,
 * `run-replies.ts`). Without it the reply says to follow the run in BB.
 *
 * `moved`: why the run is on another provider or model than the seat's own (FV-42, `fallback.ts`):
 * then the first line names the seat routed to, the model that runs and why, in one line.
 */
export function started(s: { work: string; seat: string; model: string; effort: string; task: string | null; replies?: boolean; moved?: string | null }): Reply {
  const first = s.moved
    ? `**Started.** ${s.work} → ${s.seat}, moved to ${s.model} (${s.effort}) ${s.moved}.`
    : `**Started.** ${s.work} → ${s.seat} (${s.model}, ${s.effort}).`;
  return join(
    { full: [first], summary: [{ say: 'started' }, { route: { work: s.work, seats: [s.seat] } }] },
    taskLine(s.task),
    fixed(s.replies ? 'reply-here' : 'follow-in-bb'),
  );
}

/** A spawn command that started nothing before the start gate was asked (`spawn.ts`). One that asks for the command again says how it reaches the bot. */
export const spawnRefused = (why: SpawnWhy, r: Reach = null): Reply =>
  join(fixed(`spawn-${why}`), why === 'tag-place' || why === 'no-request' || why === 'redacted' ? reach(r) : join());

/**
 * What a spawn command started, said in the thread it was typed in: the route and what runs it, and
 * the link to the child's own Discord thread, or that it has none. Fixed words over typed values, and
 * no BB link. `moved` as in `started`.
 */
export function spawned(s: { work: string; seat: string; model: string; effort: string; task: string | null; moved?: string | null; link: ThreadLink | null }): Reply {
  const route = s.moved ? `${s.work} → ${s.seat}, moved to ${s.model} (${s.effort}) ${s.moved}` : `${s.work} → ${s.seat} (${s.model}, ${s.effort})`;
  const link = s.link && jumpLink(s.link);
  return join(
    link
      ? { full: [`**Spawned.** ${route}: ${link}`], summary: [{ say: 'spawned' }, { route: { work: s.work, seats: [s.seat] } }, { link: s.link! }] }
      : { full: [`**Spawned.** ${route}. Its thread could not be opened, so follow it in BB.`], summary: [{ say: 'spawned-unthreaded' }, { route: { work: s.work, seats: [s.seat] } }] },
    taskLine(s.task),
  );
}

/** The first message in a spawned or retried run's own thread: where it came from, then what started. */
export function childStarted(started_: Reply, from: ThreadLink): Reply {
  const link = jumpLink(from);
  return join(link ? { full: [from.to === 'retried' ? `Retry of ${link}` : from.to === 'followed' ? `Follow-up of ${link}` : `Spawned from ${link}`], summary: [{ link: from }] } : join(), started_);
}

/**
 * What a Retry press started, said in the thread of the run it retries (NM-3888): the route and what
 * runs it, and the link to the new run's own Discord thread, or that it has none. As `spawned`.
 */
export function retried(s: { work: string; seat: string; model: string; effort: string; task: string | null; moved?: string | null; link: ThreadLink | null }): Reply {
  const route = s.moved ? `${s.work} → ${s.seat}, moved to ${s.model} (${s.effort}) ${s.moved}` : `${s.work} → ${s.seat} (${s.model}, ${s.effort})`;
  const link = s.link && jumpLink(s.link);
  return join(
    link
      ? { full: [`**Retried.** ${route}: ${link}`], summary: [{ say: 'retried' }, { route: { work: s.work, seats: [s.seat] } }, { link: s.link! }] }
      : { full: [`**Retried.** ${route}. Its thread could not be opened, so follow it in BB.`], summary: [{ say: 'retried-unthreaded' }, { route: { work: s.work, seats: [s.seat] } }] },
    taskLine(s.task),
  );
}

/**
 * What a suggested next action started on a finished run's card (NM-3896), said in that run's
 * thread: the route and the link to the follow-up's own Discord thread, or that it has none. As `retried`.
 */
export function followed(s: { work: string; seat: string; model: string; effort: string; task: string | null; moved?: string | null; link: ThreadLink | null }): Reply {
  const route = s.moved ? `${s.work} → ${s.seat}, moved to ${s.model} (${s.effort}) ${s.moved}` : `${s.work} → ${s.seat} (${s.model}, ${s.effort})`;
  const link = s.link && jumpLink(s.link);
  return join(
    link
      ? { full: [`**Follow-up started.** ${route}: ${link}`], summary: [{ say: 'followed' }, { route: { work: s.work, seats: [s.seat] } }, { link: s.link! }] }
      : { full: [`**Follow-up started.** ${route}. Its thread could not be opened, so follow it in BB.`], summary: [{ say: 'followed-unthreaded' }, { route: { work: s.work, seats: [s.seat] } }] },
    taskLine(s.task),
  );
}

/** A suggested next action that started nothing before it was routed: why, in the words a typed request's refusal uses. */
export const notFollowed = (why: string): Reply => join(fullOnly(`**Not started.** ${sentence(why)}`), summaryOnly({ say: 'not-started' }));

/** A Retry press that started nothing: why, in one line. A summary channel gets the fixed line. */
export const notRetried = (why: string): Reply =>
  join(fullOnly(`**Not retried.** ${sentence(why.replace(/; send it again(?: in the channel)?$/, '; press Retry again'))}`), summaryOnly({ say: 'not-retried' }));

/**
 * A finished run's final reply (FV-40). The full form is the run's own text, already redacted,
 * capped and given its pull request line by `run-replies.ts`; a summary channel, which shows nothing
 * anyone wrote, gets a fixed line in its place.
 */
export const runFinished = (markdown: string): Reply => ({ full: [markdown], summary: [{ say: 'run-finished' }] });
/** What the harness seat says when it takes a message on (`harness.ts`): fixed lines in both forms. */
export const seatTaken = (kind: 'answer' | 'scope'): Reply => fixed(kind === 'answer' ? 'seat-answering' : 'seat-scoping');
/** The harness seat's answer: its text in full, a fixed line in a summary. One with a scoped request says how to start it. */
export const seatAnswer = (markdown: string, scoped: boolean): Reply => ({ full: [markdown], summary: [{ say: scoped ? 'seat-scoped' : 'seat-answered' }] });
export const SEAT_START = FIXED['seat-start'];
export const seatNothing = (): Reply => fixed('seat-nothing');
export const seatBusy = (): Reply => fixed('seat-busy');
export const seatReply = (): Reply => fixed('seat-reply');
export const seatUnseen = (): Reply => fixed('seat-unseen');
export const seatFailed = (): Reply => fixed('seat-failed');
/** A run that ended in an error: a fixed line in both forms, never the run's text. */
export const runFailed = (): Reply => fixed('run-failed');
/** What a reply in a run's Discord thread came to when steering is on (`steer.ts`): a fixed line in both forms. */
export type Steered = Extract<Fixed, `steer-${string}`>;
export const steered = (key: Steered): Reply => fixed(key);

/**
 * BB did not answer the start, and reading BB did not show the thread. `check` is the seat of a
 * start on a provider other than Claude Code and Codex: its tier and effort were checked against BB
 * when the seat was saved, not at the start, so if BB refused it the reply names the seat to fix on
 * the Seats page. Claude Code and Codex starts are answered as on main.
 */
export const unconfirmed = (s: { hostId: string; title: string; task: string | null; requestId: string; check?: { seat: string; provider: string } | null }): Reply => ({
  full: [`**Not confirmed.** BB did not confirm the start, and I will not retry it. It may still be running on ${shownId(s.hostId)}${s.task ? `, and it holds ${s.task}` : ''}. Look in BB for "${s.title}". If it is not there, clear it with \`bb discord-notifications clear-start ${s.requestId}\`.${s.check ? ` ${seatCheck(s.check)}` : ''}`],
  summary: [{ say: 'not-confirmed' }, { task: s.task }, { clearStart: s.requestId }, ...(s.check ? [{ seatCheck: s.check }] : [])],
});
const leftOutLine = (n: number) => `Left out ${n === 1 ? '1 message' : `${n} messages`} of context that held a secret or private link.`;

/**
 * What a start from a reply or a thread could not give its run (NM-3934): the message replied to
 * when it was gone, and how many messages of context the seal changed. Fixed lines, and a count.
 */
export function contextNotes(n: { replied: 'deleted' | 'unreadable' | null; leftOut: number }): Reply {
  return join(
    n.replied ? fixed(n.replied === 'deleted' ? 'reply-deleted' : 'reply-unreadable') : join(),
    n.leftOut > 0 ? { full: [leftOutLine(n.leftOut)], summary: [{ leftOut: n.leftOut }] } : join(),
  );
}

/** Made of the registry's seat name and BB's provider id, both typed values. */
export const seatCheck = (c: { seat: string; provider: string }) =>
  `If BB refused it, the ${c.seat} seat may name a tier or effort BB no longer takes for ${shownId(c.provider)}. Change it on the Seats page.`;

/** BB answered the start with an error, and reading BB showed no thread from this request. */
export const bbRefused = (r: Reach = null): Reply => join(fixed('bb-refused'), reach(r));

export const pickAgain = (count: number, r: Reach = null): Reply => join(
  { full: [`Reply with a number from 1 to ${count}, or post a new message in the channel.`], summary: [{ pick: count }] },
  reach(r),
);
/** The routing registry or BB's project list could not be read. Fixed text: never a path or an error body. */
export const setupUnavailable = (live = false, r: Reach = null): Reply => join(fixed(live ? 'setup-on' : 'setup-off'), reach(r));
/** A reply, a forward or a quote may carry someone else's words. Fixed text: nothing of the message is repeated. */
export const typedOnly = (live = false, r: Reach = null): Reply => join(fixed(live ? 'typed-on' : 'typed-off'), reach(r));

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
const SKIP_REASONS: readonly SkipReason[] = ['too-large', 'oversize', 'not-image', 'failed', 'lost', 'busy', 'no-room', 'bad-name', 'too-many', 'unread'];
/** The reasons whose words ask for the message again (`skipWords`). */
const SKIP_ASKS_FOR_MESSAGE: ReadonlySet<SkipReason> = new Set(['lost', 'busy']);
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

/**
 * The files the bot did not keep, each named with the reason in plain words. A summary channel gets
 * the reasons without the names: a file name is something the sender wrote.
 */
export function skipped(files: { name: string; reason: SkipReason }[], maxBytes: number, r: Reach = null): Reply {
  return join({
    full: [`**Skipped ${files.length === 1 ? '1 file' : `${files.length} files`}:**`, bullets(files.map(f => `${fileName(f.name)}: ${skipWords(f.reason, maxBytes)}`))],
    summary: [{ skippedFiles: files.map(f => f.reason), maxBytes }],
  }, files.some(f => SKIP_ASKS_FOR_MESSAGE.has(f.reason)) ? reach(r) : join());
}

/** Whether a reply already carries the line that says how a message reaches the bot here. */
export const saysReach = (reply: Reply): boolean => reply.summary.some(l => 'say' in l && l.say === 'reach');
