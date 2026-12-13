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
 * reply goes into is a summary line too (`threadName`), in every channel: it is made of the task
 * key, the work type and the message's digits, never of the channel's name or the request's words.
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
import type { PullRequestLimit } from '../intake/channels.ts';
import { MAX_IMAGES, MAX_PIXELS, type SkipReason } from '../intake/images.ts';
import type { Candidate, Outcome, SeatRoute } from '../intake/route.ts';
import { REDACTED, shownId } from './starts.ts';
import { effortShown } from '../intake/seat-rules.ts';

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
export type DryWhy = 'not-owner' | 'asked-dry' | 'redacted' | 'no-request' | 'tag-place' | 'unaddressed' | 'thread' | 'thread-run';
const DRY_WHY: Record<DryWhy, string> = {
  'no-request': 'It has no word of your own. Tags, mentions, links and references are not a request: a number, a key or a commit id, with the words that name it (PR 47, issue #47). Nothing was started. Send it again with at least one word of your own; a short title is enough.',
  'tag-place': 'It has a tag before its end, so nothing was started. Tags are read only at the end of the message, each one whole with a space before it: `Fix the login #chore`, not `Fix #chore the login`. The route below was picked without the tags that were not read; send the message again with every tag after the last word.',
  unaddressed: 'It neither mentions me nor names its work in a tag, so nothing was started. In a channel where I read every message, a run starts from a message that mentions me or ends with a work tag such as #ui. The route below is the one I would pick; send it again mentioning me, or with a tag after the last word.',
  'not-owner': 'Only the owner\'s messages start runs, so nothing was started.',
  'asked-dry': '#dry was given, so nothing was started.',
  redacted: REDACTED,
  thread: 'A reply in a thread starts nothing; only a new message in the channel can start a run.',
  'thread-run': 'Nothing here reaches this thread\'s run, and a reply in a thread starts nothing. Continue the run in BB, or post a new message in the channel.',
};

/**
 * Why a spawn command (`spawn.ts`) started nothing before the start gate was asked. Every one starts
 * nothing and sends nothing to the run the thread follows.
 */
export type SpawnWhy = 'off' | 'no-run' | 'no-tag' | 'tag-place' | 'no-request' | 'asked-dry' | 'redacted' | 'approval';
const SPAWN_WHY: Record<SpawnWhy, string> = {
  off: 'Spawning runs from Discord is off, so nothing was started and nothing was sent to the run.',
  'no-run': 'This thread has no run of yours that BB confirmed to spawn from, so nothing was started.',
  'no-tag': 'A spawn needs a work tag at its end, such as #ui, so nothing was started. For example: `spawn Add the card tests #ui`.',
  'tag-place': 'It has a tag before its end, so nothing was started. Tags are read only at the end of the message: `spawn Add the card tests #ui effort:high`.',
  'no-request': 'A spawn needs a request in your own words before its tags, so nothing was started.',
  'asked-dry': '#dry was given, so nothing was started.',
  redacted: 'Part of your message was removed before anything read it, so nothing was started. Send it again without the secret or the link only this machine opens.',
  approval: 'Merging, deploying, approving and anything that touches production are not done from Discord, so nothing was started. Do it in BB.',
};

/** Where a tag goes, said wherever a tag before the end was not read. */
const TAG_PLACE = 'Tags are read only at the end of the message, each one whole with a space before it: `Fix the login #chore`, not `Fix #chore the login`.';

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
  'kind-unsure': '**Which kind of work is this?** I am not sure enough to pick, so nothing was started.',
  'answer-resend': 'To start it, send it again in the channel with the hashtag of the one you mean. A number replied here shows that route and starts nothing.',
  'answer-dry-off': `Your answer shows the route. ${NOTHING_STARTED}`,
  'answer-dry-on': 'Your answer shows the route and starts nothing.',
  'answer-paired': 'Paired work starts in BB, not from Discord, so your answer shows the route and starts nothing.',
  'two-routes': '**Two possible routes.** Send it again in the channel with the hashtag of the one you mean.',
  'possible-routes': '**Possible routes.** Send it again in the channel with the hashtag of the one you mean.',
  'routes-dry-off': `Dry run: ${NOTHING_STARTED}`,
  'routes-dry-on': `Dry run: ${DRY_WHY['not-owner']}`,
  'routes-dry-resend': `Dry run: ${NOTHING_WAS_STARTED}`,
  'no-route-off': `**No route.** ${NOTHING_STARTED}`,
  'no-route-on': `**No route.** ${NOTHING_WAS_STARTED}`,
  'reason-in-bb': REASON_IN_BB,
  'not-started': `**Not started.** ${REASON_IN_BB}`,
  started: '**Started.**',
  'follow-in-bb': 'Nothing more is posted here: follow the run in BB.',
  'reply-here': 'When the run finishes, its final reply is posted here; until then, follow the run in BB.',
  'run-finished': '**Finished.** This channel shows summaries only, so the run\'s final reply is in BB.',
  'run-failed': '**Failed.** The run stopped with an error. What happened is in BB.',
  'not-confirmed': '**Not confirmed.** BB did not confirm the start, and reading BB did not show its thread. It will not be started again. It counts as a run going, and holds its task, until BB shows its thread or you clear it; waiting does not free it.',
  'bb-refused': '**Not started.** BB did not start the thread, and reading BB showed none for this request. Nothing is running for it. Send the request again to try once more.',
  'setup-off': `**No route.** The bot could not read its routing setup, so it cannot route this. ${NOTHING_STARTED} The owner can check the routing registry path in the plugin settings, then send it again.`,
  'setup-on': `**No route.** The bot could not read its routing setup, so it cannot route this. ${NOTHING_WAS_STARTED} The owner can check the routing registry path in the plugin settings, then send it again.`,
  'typed-off': `**Not read.** The bot reads only a message you typed yourself. A Discord reply, a forwarded message or a quoted block is not read. Send it again as a plain message. ${NOTHING_STARTED}`,
  'typed-on': `**Not read.** The bot reads only a message you typed yourself. A Discord reply, a forwarded message or a quoted block is not read. Send it again as a plain message. ${NOTHING_WAS_STARTED}`,
  reach: 'Mention the bot in your answer or any new message; here it reads only messages that mention it.',
  'not-read': `Not read: a tag before the end of the message. ${TAG_PLACE}`,
  // Steering a run from its Discord thread (FV-16, `steer.ts`).
  'steer-sent': 'Sent to the run as your next message.',
  'steer-sent-text': 'Sent to the run as your next message, without its images. Add images in BB.',
  'steer-answered': 'Sent to the run as your answer.',
  'steer-finished': 'This run has finished, so nothing was sent. Continue it in BB, or post a new message in the channel.',
  'steer-approval': 'Merging, deploying, approving and anything that touches production are not done from Discord, so nothing was sent. Do it in BB.',
  'steer-approval-waiting': 'This run is waiting on an approval, which is never given from Discord, so nothing was sent. Do it in BB.',
  'steer-question': 'This run is waiting on a question, so nothing was sent. Pick an option on the card, or answer it in BB.',
  'steer-redacted': 'Part of your reply was removed before anything read it, so nothing was sent. Send it again without the secret or the link only this machine opens, or continue in BB.',
  'steer-images': 'Images do not reach a run from Discord, so nothing was sent. Add them in BB.',
  'steer-unread': 'BB could not be read, so nothing was sent. Try again, or continue in BB.',
  'steer-refused': 'BB did not take it, so nothing was sent. Try again, or continue in BB.',
  'steer-unknown': 'BB did not answer in time, so it may or may not have reached the run. Check the run in BB before you send it again.',
  // Spawning a run from a run's Discord thread (FV-44, `spawn.ts`).
  spawned: '**Spawned.** It has a Discord thread of its own.',
  'spawned-unthreaded': '**Spawned.** Its Discord thread could not be opened, so follow it in BB.',
  ...Object.fromEntries((Object.keys(SPAWN_WHY) as SpawnWhy[]).map(w => [`spawn-${w}`, `**Not spawned.** ${SPAWN_WHY[w]}`])) as Record<`spawn-${SpawnWhy}`, string>,
} as const;
type Fixed = keyof typeof FIXED;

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
  /**
   * A Discord thread the bot opened, as a link: Discord's ids for its server and the thread, both
   * snowflakes. `to` says which: a spawned run's own thread, or the thread it was spawned from.
   */
  | { link: ThreadLink };

/**
 * What a Discord thread under a request is named from: the request's work type and task key, when it
 * has them, and the message's own Discord ID. Never the channel's name, which someone wrote.
 */
export interface ThreadLabel { work: string | null; task: string | null; messageId: string }

/**
 * A Discord thread the bot opened: Discord's ids for its server and the thread. `to` says which: a
 * spawned run's own thread, or the thread it was spawned from.
 */
export interface ThreadLink { guildId: string; threadId: string; to: 'child' | 'parent' }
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
    if ('clearStart' in l) return /^\d{17,20}$/.test(l.clearStart) ? [`If BB has no such thread, clear it with \`bb discord-notifications clear-start ${l.clearStart}\`.`] : [];
    if ('seatCheck' in l) return NAME.test(l.seatCheck.seat) && NAME.test(l.seatCheck.provider) ? [seatCheck(l.seatCheck)] : [];
    if ('hashtag' in l) return NAME.test(l.hashtag) ? [`A hashtag is \`#\` and the name, for example \`#${l.hashtag}\`.`] : ['A hashtag is `#` and the name.'];
    if ('link' in l) {
      const link = jumpLink(l.link);
      return link ? [l.link.to === 'child' ? `Thread: ${link}` : `Spawned from: ${link}`] : [];
    }
    if ('thread' in l) {
      const task = summaryTask(l.thread.task);
      const work = l.thread.work && NAME.test(l.thread.work) ? l.thread.work : 'request';
      return [['Discord', task, work, /^\d{1,20}$/.test(l.thread.messageId) ? l.thread.messageId.slice(-6) : null].filter(Boolean).join(' ')];
    }
    return Number.isSafeInteger(l.pick) && l.pick > 0 ? [`Reply with a number from 1 to ${l.pick}, or post a new message in the channel.`] : [];
  }).join('\n');
}

/**
 * The name of the Discord thread under a request, the same in a full and a summary channel: one
 * summary line, so it holds nothing but fixed words and typed values. Discord allows 100 characters;
 * the longest this can be is far shorter.
 */
export const threadName = (label: ThreadLabel): string => renderSummary([{ thread: label }]);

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

export function dryRoute(o: Extract<Outcome, { kind: 'route' }>, machine: MachineNote, why: DryWhy | null = null, r: Reach = null): Reply {
  return join(
    fixed(why ? `dry-${why}` : 'dry-off'),
    routeLine(o),
    fullOnly(machineLine(machine), bullets(o.why)),
    why && DRY_ASKS_FOR_MESSAGE[why] ? reach(r) : join(),
  );
}

/**
 * What a question says its answer does. No answer starts a run: `resend` says the request sent again
 * with its tag starts it, which holds only when every kind the question lists runs on one seat.
 * `paired`: one of them needs seats working together, which starts only in BB.
 */
export type AnswerDoes = 'resend' | 'dry' | 'paired';
function answerLine(does: AnswerDoes, live: boolean, options: Candidate[], r: Reach): Reply {
  if (does === 'resend') {
    const example = `${r ? `${r.mention} ` : ''}#${options[0]?.work ?? 'work'}`;
    return { full: [`To start it, send it again in the channel with the tag of the one you mean, for example \`${example}\`. A number replied here shows that route and starts nothing.`], summary: [{ say: 'answer-resend' }, ...hashtagOf(options)] };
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
export function unsure(options: Candidate[], plain: (work: string) => string, machine: MachineNote, r: Reach = null, does: AnswerDoes = 'resend'): Reply {
  return join(
    fixed('kind-unsure'),
    reach(r),
    ...options.map((c, i) => ({ full: [`${i + 1}. ${plain(c.work)} (\`#${c.work}\`)`], summary: [{ option: i + 1, route: { work: c.work, seats: [] } }] })),
    fullOnly(machineLine(machine)),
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
    fullOnly(machineLine(machine)),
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
    { full: [`**${two ? 'Two possible routes.' : 'Possible routes.'}** Send it again in the channel with the one you mean, for example \`${example}\`.`], summary: [{ say: two ? 'two-routes' : 'possible-routes' }, ...hashtagOf(options)] },
    reach(r),
    ...options.map((c, i) => ({ full: [`${i + 1}. ${c.work} → ${c.seats.map(seatLine).join(' + ')}`], summary: [{ option: i + 1, route: routeOf(c) }] })),
    fullOnly(machineLine(machine)),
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
 * runs it with. The pull-request limit is said to be what it is: a line in the brief. The machine,
 * the thread's name and its id are full-only.
 */
/**
 * `replies`: the run's final reply will be posted in this thread when it finishes (FV-40,
 * `run-replies.ts`). Without it the reply says, as on main, that nothing more is posted.
 */
/**
 * `moved`: why the run is on another provider or model than the seat's own (FV-42, `fallback.ts`):
 * then the first line names the seat routed to, the model that runs and why, in one line.
 */
export function started(s: { work: string; seat: string; model: string; effort: string; hostId: string; task: string | null; title: string; threadId: string; permissionMode: string; pullRequest: PullRequestLimit; replies?: boolean; moved?: string | null }): Reply {
  const first = s.moved
    ? `**Started.** ${s.work} → ${s.seat}, moved to ${s.model} (${s.effort}) ${s.moved}, on your machine ${shownId(s.hostId)}.`
    : `**Started.** ${s.work} → ${s.seat} (${s.model}, ${s.effort}) on your machine ${shownId(s.hostId)}.`;
  return join(
    { full: [first], summary: [{ say: 'started' }, { route: { work: s.work, seats: [s.seat] } }] },
    taskLine(s.task),
    fullOnly(
      `BB thread: ${s.title} (${shownId(s.threadId)})`,
      `It is an ordinary BB thread with the ${s.permissionMode} permission mode. Its brief asks it to ${PR_WORDS[s.pullRequest]} and stop there; nothing enforces that.`,
    ),
    fixed(s.replies ? 'reply-here' : 'follow-in-bb'),
  );
}

/** A spawn command that started nothing before the start gate was asked (`spawn.ts`). One that asks for the command again says how it reaches the bot. */
export const spawnRefused = (why: SpawnWhy, r: Reach = null): Reply =>
  join(fixed(`spawn-${why}`), why === 'no-tag' || why === 'tag-place' || why === 'no-request' || why === 'redacted' ? reach(r) : join());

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
      ? { full: [`**Spawned.** ${route}, in its own thread: ${link}`], summary: [{ say: 'spawned' }, { route: { work: s.work, seats: [s.seat] } }, { link: s.link! }] }
      : { full: [`**Spawned.** ${route}. Its Discord thread could not be opened, so follow it in BB.`], summary: [{ say: 'spawned-unthreaded' }, { route: { work: s.work, seats: [s.seat] } }] },
    taskLine(s.task),
  );
}

/** The first message in a spawned run's own thread: where it was spawned from, then what started. */
export function childStarted(started_: Reply, from: ThreadLink): Reply {
  const link = jumpLink(from);
  return join(link ? { full: [`Spawned from ${link}`], summary: [{ link: from }] } : join(), started_);
}

/**
 * A finished run's final reply (FV-40). The full form is the run's own text, already redacted,
 * capped and given its pull request line by `run-replies.ts`; a summary channel, which shows nothing
 * anyone wrote, gets a fixed line in its place.
 */
export const runFinished = (markdown: string): Reply => ({ full: [markdown], summary: [{ say: 'run-finished' }] });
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
  full: [`**Not confirmed.** BB did not confirm the start, and reading BB did not show its thread. It may still have started on your machine ${shownId(s.hostId)}. It will not be started again. It counts as a run going${s.task ? `, and holds ${s.task},` : ''} until BB shows its thread or you clear it; waiting does not free it. Look in BB for the thread "${s.title}". If there is none, clear it with \`bb discord-notifications clear-start ${s.requestId}\`.${s.check ? ` ${seatCheck(s.check)}` : ''}`],
  summary: [{ say: 'not-confirmed' }, { task: s.task }, { clearStart: s.requestId }, ...(s.check ? [{ seatCheck: s.check }] : [])],
});
/** Made of the registry's seat name and BB's provider id, both typed values. */
export const seatCheck = (c: { seat: string; provider: string }) =>
  `If BB refused it, the ${c.seat} seat may name a service tier or effort BB no longer takes for ${shownId(c.provider)}: change the seat on the Seats page.`;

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
