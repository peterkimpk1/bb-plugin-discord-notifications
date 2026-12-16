/**
 * Steering a run from its Discord thread (FV-16, NM-3459). Off until `discordSteering` is on; with
 * it off nothing here reads BB, writes to Discord or answers a press, and a reply in a run's thread
 * gets the dry reply it always did.
 *
 * With it on, each run this plugin started from Discord, while it is going, has one card in the
 * Discord thread the bot opened for it (`card.ts`): its state, its task's GitHub issue, its pull
 * request, its steps from the todo list BB keeps for it (at most five, NM-3889), the question it
 * waits on with an option per button, and Stop. The card is one message,
 * edited in place, and an edit goes out only when what it shows changed: a burst of changes waits
 * `debounceMs` after the last one and becomes one edit, and a newer card replaces an edit still
 * waiting (a rate limit included, which the outbox waits out through `limiter.ts`). A run that
 * finished before it had a card never gets one. The run's starter is mentioned only when the run
 * waits on an approval decision (Peter, 2026-12-14): an approval request, or a question about
 * merging, deploying or production. Neither gets a button, so the mention is a message of its own
 * with a link that opens the run in BB, once per request. A question, a ready run and a failed one
 * ping no one.
 *
 * The owner acts on their own runs. While collaborators may start runs (NM-3455, `mayReply`), a
 * collaborator acts on the run they started, and the owner on it too. Only in the run's thread, with intake not paused, the channel
 * record still pointing where the thread is and the person still on its list (`allowed`, read again
 * from the settings of that moment right before every call to BB):
 * - Their typed reply in the thread goes to the run as the next message (`threads.send`,
 *   `steer-if-active`), or answers the question it waits on when that takes text. Anyone else's
 *   reply, an edit and a reply to a finished run send nothing (`gate.ts` and `reply`).
 * - Stop ends the run, once, and the card says who stopped it. A pick answers the question once;
 *   the buttons lock and name who answered. Anyone else pressing gets a line only they see.
 * - A reply asking to merge, deploy, approve or touch production, and any approval the run waits
 *   on, stay in BB: nothing is sent and the reply says to do it in BB.
 * - Retry, on the card of a run that failed or was stopped (NM-3888), starts the run's request again
 *   as a new run, once per run. Steering only takes the press; intake starts it through the start
 *   gate (`BotIntake.retry`), keyed by the press's own id.
 *
 * A press is answered within Discord's three seconds, before any call to BB: a deferred update, or
 * the private refusal. A press whose answer Discord did not take does nothing, and a press while
 * intake is paused gets no answer at all. Each call to BB is claimed before it is made
 * (`discord_claims`), so a press or a reply handled again never repeats one. A claim is given back
 * only when BB refused the call: after a deadline or a shutdown BB may still make it, so it stays.
 */
import { z } from 'zod';
import type { Db } from '../db.ts';
import type { Sealer } from '../egress.ts';
import type { DiscordDelivery } from '../discord/delivery.ts';
import type { OutgoingRow } from '../discord/queue.ts';
import type { DiscordPayload, RunStatus } from '../discord/types.ts';
import type { InteractionAnswer } from '../discord/webhook.ts';
import { gitHubPullUrl } from '../discord/safety.ts';
import type { Intake } from '../intake/service.ts';
import { bounded, Stopped } from '../lifecycle.ts';
import { bbThreadUrl } from '../notification.ts';
import { ADDRESS_REVIEW, asksApproval, bbLink, cardBody, cardKeep, cardSteps, decodeButton, encodeButton, MAX_NEXT, MAX_OPTIONS, MAX_QUESTIONS, nextDigest, proposedNext, retryClaim, runText, type CardNext, type CardOption, type CardSteps, type CardView } from './card.ts';
import { allowed, mayReply, type Envelope, type GateView } from './gate.ts';
import * as say from './replies.ts';
import { BOT, replyLane } from './seam.ts';
import { AT_REST, isGone, type StartStore } from './starts.ts';
import { runName } from '../intake/title.ts';
import { createHash } from 'node:crypto';
import type { BotStore, BoundThread, Settled } from './store.ts';

/** What steering calls in BB, each only when called. */
export interface SteerSource {
  get(input: { threadId: string }): Promise<unknown>;
  interactions(input: { threadId: string }): Promise<unknown>;
  resolve(input: { threadId: string; interactionId: string; resolution: { kind: 'user_answer'; answers: Record<string, { selected: string[]; freeText?: string }> } }): Promise<unknown>;
  send(input: { threadId: string; input: { type: 'text'; text: string; mentions: [] }[]; mode: 'steer-if-active' }): Promise<unknown>;
  stop(input: { threadId: string }): Promise<unknown>;
  /** The pull request on an environment's branch: its row from the GitHub PR Status plugin. */
  pullRequest(input: { environmentId: string }): Promise<unknown>;
  /** The thread's last assistant text (`threads.output`): where a finished run's `Next:` lines are read (NM-3896). */
  output?(input: { threadId: string }): Promise<unknown>;
  /** BB's status of one thread (`status.get`), read for the run's todo list, `pendingTodos`: the steps on its card (NM-3889). */
  steps?(input: { threadId: string }): Promise<unknown>;
}

export interface SteerDeps {
  db: Db;
  seal: Sealer;
  store: Pick<BotStore, 'thread'>;
  starts: Pick<StartStore, 'get'>;
  channels: Pick<Intake['channels'], 'get'>;
  people: Pick<Intake['people'], 'get'>;
  delivery: Pick<DiscordDelivery, 'postPayloads' | 'postOnce' | 'status' | 'queue'>;
  bb: SteerSource;
  /** The gate's view of the settings now (`gate.ts`), read at every check. */
  view(): GateView;
  /** `discordSteering`, read at every check. */
  on(): boolean;
  /** The GitHub issue the tracker mirror made for a task key, or null (`mirrorIssues`). */
  issueFor(taskKey: string | null): string | null;
  /** The public BB URL from settings, or empty: the card's Open in BB link is made under it. */
  appUrl?(): string;
  /** Answers one press (`botInteractionAnswer`); true only when Discord took the answer. */
  answer(interaction: { id: string; token: string }, answer: InteractionAnswer, signal: AbortSignal): Promise<boolean>;
  /**
   * Retry (NM-3888), there while intake can start runs. `possible`: whether the run this thread
   * follows may be retried from Discord by the settings and records of now. `admit` stores one press
   * as a request to start it again, under the claim that makes it the run's one retry; true only when
   * it was stored.
   */
  retry?: { possible(bound: BoundThread): boolean; admit(press: { id: string; threadId: string; runId: string; by: string; text?: string }): boolean };
  /** Called after rows were queued, so the delivery service sends them now. */
  queued(): void;
  warn(line: string): void;
  now?: () => number;
  mono?: () => number;
  /** How long a card waits after the last change before it is edited. */
  debounceMs?: number;
  /** The longest one call to BB may take; `HOST_MS` unless a test shortens it. */
  hostMs?: number;
}

/** What a reply in a run's thread came to: how the message settles and what it is told. */
export interface Steered { state: Settled; why: string; reply: say.Reply | null }
/** What `reply` needs from intake about the message. */
export interface ReplyFacts {
  /** The gate's check on the message with the settings of this moment; null when it may still be answered. */
  check(): { state: Settled; why: string } | null;
  /** Images the message carried that were kept. None of them reaches the run. */
  images: number;
  /** The sealer changed nothing in the stored text (`BotStore.unchanged`). */
  unchanged: boolean;
}

/** The longest one call to BB may take. */
const HOST_MS = 10_000;
const DEBOUNCE_MS = 2_000;
/** A run's card is edited at the latest this long after the first of a stream of changes. */
const DEBOUNCE_MAX = 4;

const SNOWFLAKE = z.string().regex(/^\d{1,20}$/);
export const pressSchema = z.object({
  id: SNOWFLAKE, type: z.literal(3), token: z.string().min(1).max(512), channel_id: SNOWFLAKE,
  member: z.object({ user: z.object({ id: SNOWFLAKE }).passthrough() }).passthrough().optional(),
  user: z.object({ id: SNOWFLAKE }).passthrough().optional(),
  message: z.object({ id: SNOWFLAKE }).passthrough(),
  data: z.object({ custom_id: z.string().max(100), component_type: z.literal(2) }).passthrough(),
}).passthrough();
const threadSchema = z.object({
  id: z.string(), status: z.string(), deletedAt: z.number().nullish(),
  queuedMessageCount: z.number().optional(), environmentId: z.string().nullish(), title: z.string().nullish(),
}).passthrough();
const pendingSchema = z.array(z.object({ id: z.string(), status: z.string(), payload: z.unknown().optional() }).passthrough());
const questionSchema = z.object({
  kind: z.literal('user_question'),
  questions: z.array(z.object({
    id: z.string(), prompt: z.string(), multiSelect: z.boolean().optional(), allowFreeText: z.boolean().optional(),
    options: z.array(z.object({ label: z.string(), value: z.string() }).passthrough()).optional(),
  }).passthrough()).min(1),
}).passthrough();
const pullSchema = z.object({ outcome: z.literal('available'), pullRequest: z.object({ url: z.string() }).passthrough() }).passthrough();
const outputSchema = z.object({ output: z.string().nullish() }).passthrough();
const stepsSchema = z.object({ pendingTodos: z.object({ items: z.array(z.unknown()) }).passthrough().nullable() }).passthrough();
/** One step BB lists. One of another shape, or with a status this plugin does not know, is left off the card; the rest still show. */
const stepSchema = z.object({ text: z.string(), status: z.enum(['completed', 'in_progress', 'pending']) }).passthrough();

/** The private lines a press can get. Fixed text: none names anyone or anything a run wrote. */
const PRIVATE = {
  notCard: 'This button is not on a live run card, so nothing was done.',
  owner: 'Only the person who started this run, or the owner, can use these buttons.',
  off: 'Steering from Discord is off. Use BB.',
  blocked: 'This run cannot be steered from Discord right now. Use BB.',
  stale: 'This card is out of date. Use the newest card in this thread, or BB.',
  noRun: 'This thread has no run to steer.',
  stopped: 'This run was already stopped.',
  answered: 'This question was already answered.',
  retried: 'This run was already retried.',
  noRetry: 'This run cannot be retried from Discord right now. Use BB.',
  nexted: 'A next action was already chosen for this run.',
  noNext: 'This next action cannot be taken from Discord right now. Use BB.',
} as const;
/** The same lines, for the length test (`test/reply-length.test.ts`). */
export const PRIVATE_NOTES: Readonly<Record<string, string>> = PRIVATE;

/** One question of a pending interaction. `multi`: it takes several options, picked as toggles and sent with Send. */
interface AskedQuestion { id: string; prompt: string; options: { label: string; value: string }[]; multi: boolean }
/**
 * One pending interaction as the card and a reply read it. A question interaction asks one question
 * or several; with `buttons` every one of them is answered on the card, one at a time (NM-3899).
 */
type Waiting =
  | { kind: 'question'; interactionId: string; questions: AskedQuestion[]; buttons: boolean; freeText: boolean; why: 'approval' | 'several' | null }
  | { kind: 'approval'; interactionId: string }
  | { kind: 'other'; interactionId: string };

/** The run as BB has it now, with what this plugin did to it. */
interface RunRead {
  gone: boolean;
  status: string;
  environmentId: string | null;
  queued: number;
  waiting: Waiting[];
  /** The run's title in BB now. */
  title: string | null;
}

/**
 * What a question that was answered from Discord showed, kept while the card still shows it. `said`:
 * the labels picked, for an answer that is not one pick of one question.
 */
interface Answered { interactionId: string; prompt: string; options: string[]; picked: number | null; by: string; said?: string }
/** How far the answer to a run's open questions has come on the card: nothing of it is in BB yet. */
interface Progress { interactionId: string; at: number; answers: number[][]; selected: Set<number> }

const stopKey = (runId: string) => `steer:stop:${runId}`;
const answerKey = (runId: string, interactionId: string) => `steer:answer:${runId}:${interactionId}`;
const sendKey = (messageId: string) => `steer:send:${messageId}`;
const finalKey = (discordId: string) => `steer:final:${discordId}`;
/** The claim that a suggested next action was sent to a run going again (NM-3896): one per run, apart from its one start again (`retryClaim`). */
const nextKey = (runId: string) => `steer:next:${runId}`;
const cardRunId = (discordId: string) => `card:${discordId}`;
/** A steering row's id: the run's card, a ping for one approval decision (or one of the two older pings), or a new name for the run's Discord thread. */
const STEER_ROW = /^steer:(\d{1,20})~(card\d+-\d+|needs(?:[0-9a-f]{12})?|ready|name[0-9a-f]{12})#\d{3}$/;
/** One rename of a run's Discord thread to `name`: a name is asked for once per thread. */
const nameId = (name: string) => createHash('sha256').update(name).digest('hex').slice(0, 12);

/** A People name as a card shows it, or a plain word when it is not shaped like a name. */
function nameOf(person: { name: string } | null): string {
  const name = person?.name.trim() ?? '';
  return /^[\p{L}\p{N}][\p{L}\p{N} .'_-]{0,39}$/u.test(name) ? name : 'the owner';
}

/**
 * A question interaction's options as buttons: every question has options, at most `MAX_OPTIONS`
 * each and `MAX_QUESTIONS` questions, and none of them is about approvals. One that fails any of it
 * is answered in BB, whole.
 */
function waitingOf(raw: { id: string; payload?: unknown }): Waiting {
  const q = questionSchema.safeParse(raw.payload);
  if (!q.success) {
    const kind = (raw.payload as { kind?: unknown } | undefined)?.kind;
    return kind === 'approval' ? { kind: 'approval', interactionId: raw.id } : { kind: 'other', interactionId: raw.id };
  }
  const questions: AskedQuestion[] = q.data.questions.map(x => ({ id: x.id, prompt: x.prompt, options: (x.options ?? []).map(o => ({ label: o.label, value: o.value })), multi: x.multiSelect === true }));
  const several = questions.length > 1;
  const approval = questions.some(x => asksApproval(x.prompt) || x.options.some(o => asksApproval(o.label)));
  const buttons = !approval && questions.length <= MAX_QUESTIONS && new Set(questions.map(x => x.id)).size === questions.length
    && questions.every((x, at) => x.options.length > 0 && x.options.length <= MAX_OPTIONS
      && x.options.every((_, i) => encodeButton({ kind: 'pick', interactionId: raw.id, option: i, question: at }) !== null));
  return {
    kind: 'question', interactionId: raw.id, questions, buttons,
    freeText: !several && !approval && q.data.questions[0]!.allowFreeText === true, why: approval ? 'approval' : several && !buttons ? 'several' : null,
  };
}

export function createSteering(d: SteerDeps) {
  const now = d.now ?? (() => Date.now());
  const mono = d.mono ?? (() => performance.now());
  const queue = d.delivery.queue;
  const hostMs = d.hostMs ?? HOST_MS;
  /** The last card queued for each run, and its event, so an unchanged card is not sent again. */
  const last = new Map<string, { shown: string; eventId: string }>();
  /** Questions answered from Discord, by the run's Discord thread. */
  const answered = new Map<string, Answered>();
  /** Answers being picked on a card, by the run's Discord thread. Kept in memory: after a reload the questions are asked from the first again. */
  const progress = new Map<string, Progress>();
  /** Calls to BB made from a press right now, by claim key: a second press while one is out does nothing. */
  const busy = new Set<string>();
  /** The presses on one interaction's questions, in the order they came: each sees what the one before it did. */
  const picking = new Map<string, Promise<void>>();
  /** Presses already handled, by interaction id: a delivery repeated by the gateway is not answered twice. */
  const pressed = new Set<string>();
  /** The next actions each finished run's card offers, by its Discord thread, until one is pressed (NM-3896). */
  const offered = new Map<string, CardNext[]>();
  /** The steps last read for each run's card, by its Discord thread: a read that fails shows these, so it changes nothing. */
  const stepsShown = new Map<string, CardSteps | null>();
  let seq = 0;

  /** The gateway run cards are kept for, while there is one. */
  let active: { current: () => boolean; signal: AbortSignal } | null = null;
  const live = (a: typeof active): a is NonNullable<typeof active> => !!a && !a.signal.aborted && a.current();

  /**
   * Whether `who` may act on the run in Discord thread `threadId` now: steering is on, intake is not
   * paused, the thread is one the bot opened for a request (under the request's message, or for a run
   * spawned from another run's thread, `spawn.ts`), under the channel its record points at now, with
   * `who` on its list. The owner acts on their own runs; while collaborators may start runs, the owner
   * and the collaborator who started it act on a collaborator's run, and no one else (`mayReply`, NM-3455).
   */
  function authorized(threadId: string, who: string): { bound: BoundThread; why: null } | { bound: BoundThread | null; why: keyof typeof PRIVATE } {
    const bound = d.store.thread(threadId);
    if (!bound) return { bound: null, why: 'notCard' };
    const view = d.view();
    if (!mayReply(who, bound, view)) return { bound, why: 'owner' };
    if (!d.on()) return { bound, why: 'off' };
    // A press is aimed at the bot whatever the channel's trigger, and is handled now or never.
    if (allowed({ id: threadId, channelId: threadId, authorId: who, mentioned: true }, { ...view, pausedSince: () => false })) return { bound, why: 'blocked' };
    return { bound, why: null };
  }

  /** The run as BB has it now. Rejects when BB could not be read; a thread BB no longer has is `gone`. */
  async function readRun(runId: string, signal: AbortSignal): Promise<RunRead> {
    let read: unknown;
    try { read = await bounded(d.bb.get({ threadId: runId }), signal, hostMs); }
    catch (error) {
      if (isGone(error)) return { gone: true, status: 'gone', environmentId: null, queued: 0, waiting: [], title: null };
      throw error;
    }
    const thread = threadSchema.safeParse(read);
    if (!thread.success || thread.data.id !== runId) throw new Error('BB answered with another thread');
    if (thread.data.deletedAt) return { gone: true, status: 'gone', environmentId: null, queued: 0, waiting: [], title: null };
    const listed = pendingSchema.safeParse(await bounded(d.bb.interactions({ threadId: runId }), signal, hostMs));
    if (!listed.success) throw new Error('BB answered with no interactions');
    const waiting = listed.data.filter(i => i.status === 'pending').map(waitingOf);
    return { gone: false, status: thread.data.status, environmentId: thread.data.environmentId ?? null, queued: thread.data.queuedMessageCount ?? 0, waiting, title: thread.data.title ?? null };
  }

  /** How a stop asked from Discord stands for a run: asked and not yet answered by BB, done, or none. */
  function stopOf(runId: string): { state: 'stopping' | 'stopped'; by: string } | null {
    const claim = queue.claimed(stopKey(runId));
    const m = claim && /^(stopping|stopped):(\d{1,20})$/.exec(claim.eventId);
    return m ? { state: m[1] as 'stopping' | 'stopped', by: m[2]! } : null;
  }

  const finishedRun = (run: RunRead, stop: ReturnType<typeof stopOf>) =>
    run.gone || run.status === 'error' || stop?.state === 'stopped' || (AT_REST.has(run.status) && run.waiting.length === 0 && run.queued === 0);

  /**
   * Whether a run is still going, by the rule a reply in its thread is held to (`finishedRun`), read
   * from BB now whether steering is on or not: what a spawn from its thread needs (`spawn.ts`). Null
   * when BB could not be read. Rejects only when `signal` aborts.
   */
  async function runState(runId: string, signal: AbortSignal): Promise<'going' | 'finished' | null> {
    try { return finishedRun(await readRun(runId, signal), stopOf(runId)) ? 'finished' : 'going'; }
    catch (error) {
      if (signal.aborted) throw error;
      return null;
    }
  }

  /**
   * Where a run stands, by the words its card uses (`decide`), read from BB now: what `status` and
   * `mine` typed at the bot say of it (`words.ts`). Null when BB could not be read. Rejects only when
   * `signal` aborts.
   */
  async function runStand(runId: string, signal: AbortSignal): Promise<'working' | 'waiting' | 'done' | 'failed' | 'stopped' | null> {
    let run: RunRead;
    try { run = await readRun(runId, signal); }
    catch (error) {
      if (signal.aborted) throw error;
      return null;
    }
    const stop = stopOf(runId);
    const finished = finishedRun(run, stop);
    if (run.gone || stop?.state === 'stopped' || (stop && finished)) return 'stopped';
    if (run.status === 'error') return 'failed';
    if (run.waiting.length > 0) return 'waiting';
    return finished ? 'done' : 'working';
  }

  // ---- The card --------------------------------------------------------------------------------

  /** A run's Discord thread, the request its start is under (the thread's own id, or a spawn command's), and its run. */
  type Row = { discord_id: string; origin: string; run_id: string; channel: string; parent_channel_id: string; author_id: string };
  /** `name`: the Discord thread's new name, when BB now has the run under another title than the one it started with. */
  /** `approval`: the request the run waits on that only a decision in BB answers, by its id; null when there is none. */
  interface Decided { view: CardView; finished: boolean; approval: string | null; name: string | null }

  /** A run that failed or was stopped, by the words its card uses for it: the only runs Retry is for. */
  const endedBadly = (run: RunRead, stop: ReturnType<typeof stopOf>) =>
    run.gone || run.status === 'error' || stop?.state === 'stopped' || (!!stop && finishedRun(run, stop));
  /** Whether Retry is offered for a run now: not retried yet, and intake would take the press (`SteerDeps.retry`). */
  const retryable = (discordId: string, runId: string): boolean => {
    const bound = d.store.thread(discordId);
    return !!d.retry && !!bound && !queue.claimed(retryClaim(runId)) && d.retry.possible(bound);
  };

  /** What the card shows now, from BB and from what was done here. */
  async function decide(row: Row, level: 'full' | 'summary', signal: AbortSignal): Promise<Decided | null> {
    const record = d.starts.get(row.origin);
    if (!record || record.runThreadId !== row.run_id) return null;
    const run = await readRun(row.run_id, signal);
    const stop = stopOf(row.run_id);
    const finished = finishedRun(run, stop);
    const full = level === 'full';
    const notes: string[] = [];
    let status: RunStatus;
    let pullRequest: string | null = null;
    if (run.gone) { status = 'stopped'; notes.push('This run is no longer in BB.'); }
    else if (stop?.state === 'stopped' || (stop && finished)) { status = 'stopped'; notes.push(full ? `Stopped by ${nameOf(d.people.get(stop.by))}.` : 'Stopped from Discord.'); }
    else if (run.status === 'error') status = 'failed';
    else if (run.waiting.length > 0) status = 'needs_input';
    else if (finished) {
      pullRequest = run.environmentId ? await pullRequestOf(run.environmentId, signal) : null;
      status = pullRequest ? 'pr_ready' : 'done';
    } else status = 'working';
    if (!finished && (stop?.state === 'stopping' || run.status === 'stopping')) notes.push('Stopping.');

    const steps = run.gone ? null : await stepsOf(row.discord_id, row.run_id, signal);
    let prompt: string | null = null;
    let options: CardOption[] = [];
    let open = false;
    let send: string | null = null;
    const first = finished ? undefined : run.waiting[0];
    // Picks made so far count only for the questions they were made on.
    const cur = first?.kind === 'question' && first.buttons && progress.get(row.discord_id)?.interactionId === first.interactionId ? progress.get(row.discord_id)! : null;
    if (!cur) progress.delete(row.discord_id);
    // An answer stays on the card until the run asks something else. BB still lists the question it
    // answers until BB takes it, which may be after the bot stopped waiting.
    if (first && answered.get(row.discord_id)?.interactionId !== first.interactionId) answered.delete(row.discord_id);
    const done = finished ? undefined : answered.get(row.discord_id);
    if (done) {
      prompt = done.prompt;
      options = done.options.map((label, i) => ({ label, customId: encodeButton({ kind: 'pick', interactionId: done.interactionId, option: i })!, picked: i === done.picked }));
      const label = done.said ?? (done.picked === null ? null : done.options[done.picked]);
      notes.push(!full ? 'Answered from Discord.' : label ? `Answered by ${done.by}: ${runText(d.seal, label)}.` : `Answered by ${done.by}.`);
      if (first) notes.push('BB has not confirmed this answer yet.');
    } else if (first?.kind === 'approval') notes.push('This run is waiting on an approval. Give it in BB.');
    else if (first?.kind === 'other') notes.push('This run is waiting on something in BB. Answer it there.');
    else if (first?.kind === 'question') {
      // Several questions are asked one at a time: the one the picks so far have come to.
      const at = cur ? Math.min(cur.at, first.questions.length - 1) : 0;
      const asked = first.questions[at]!;
      const count = first.questions.length;
      prompt = asked.prompt;
      if (first.buttons) {
        options = asked.options.map((o, i) => ({ label: o.label, customId: encodeButton({ kind: 'pick', interactionId: first.interactionId, option: i, question: at })!, picked: asked.multi && !!cur?.selected.has(i) }));
        open = true;
        if (asked.multi) send = encodeButton({ kind: 'send', interactionId: first.interactionId, question: at });
      }
      const which = count > 1 ? `Question ${at + 1} of ${count}. ` : '';
      notes.push(!full ? (first.freeText ? 'A question is waiting. Reply in this thread to answer it, or answer it in BB.' : 'A question is waiting. Answer it in BB.')
        : first.why === 'approval' ? (count > 1 ? 'These questions are about merging, deploying or production. Answer them in BB.' : 'This question is about merging, deploying or production. Answer it in BB.')
          : first.why === 'several' ? 'This run asked more than one question. Answer them in BB.'
            : first.buttons && asked.multi ? `${which}Pick every option that applies, then press Send.`
              : first.buttons && first.freeText ? 'Pick an option, or reply in this thread to answer.'
                : first.buttons ? `${which}Pick an option.`
                  : first.freeText ? 'Reply in this thread to answer.' : 'Answer it in BB.');
    }
    // What to do next (NM-3896): only on a run that finished well, while its one start again is unused.
    const next = finished && (status === 'done' || status === 'pr_ready') && retryable(row.discord_id, row.run_id) && !queue.claimed(nextKey(row.run_id))
      ? await suggestionsOf(row.run_id, pullRequest, full, signal) : [];
    if (next.length) offered.set(row.discord_id, next); else offered.delete(row.discord_id);
    const view: CardView = {
      title: record.title, taskKey: record.task, status, issue: d.issueFor(record.task), pullRequest, prompt, notes, next,
      bb: run.gone ? null : bbThreadUrl(d.appUrl?.() ?? '', record.projectId, row.run_id),
      options: full ? options : [], open, send, steps, stop: !finished && stop === null, level, at: record.sentAt,
      retry: finished && (status === 'failed' || status === 'stopped') && retryable(row.discord_id, row.run_id),
    };
    const name = run.title && run.title !== record.title ? runName(run.title) : null;
    const approval = first?.kind === 'approval' || (first?.kind === 'question' && first.why === 'approval') ? first.interactionId : null;
    return { view, finished, approval, name };
  }

  /**
   * The next actions a run's card suggests (NM-3896), each with its button: Address review comments
   * while its pull request is open, then the `Next:` lines of its final message (`proposedNext`),
   * which a channel that shows summaries never reads. A final message BB cannot give now gives none.
   */
  async function suggestionsOf(runId: string, pullRequest: string | null, full: boolean, signal: AbortSignal): Promise<CardNext[]> {
    const texts: { text: string; fixed?: string }[] = pullRequest ? [{ text: `${ADDRESS_REVIEW} ${pullRequest}`, fixed: 'Address review comments' }] : [];
    if (full && d.bb.output) {
      try {
        const read = outputSchema.safeParse(await bounded(d.bb.output({ threadId: runId }), signal, hostMs));
        if (read.success && read.data.output) texts.push(...proposedNext(read.data.output, d.seal).map(text => ({ text })));
      } catch (error) { if (signal.aborted) throw error; }
    }
    return texts.slice(0, MAX_NEXT).map((t, index) => ({ ...t, customId: encodeButton({ kind: 'next', index, digest: nextDigest(t.text) })! }));
  }

  /**
   * The run's steps, from the todo list BB keeps for its thread (`cardSteps`). A read that fails or
   * answers with something else gives what the card showed last, so the card is not edited for it.
   */
  async function stepsOf(discordId: string, runId: string, signal: AbortSignal): Promise<CardSteps | null> {
    if (!d.bb.steps) return null;
    try {
      const read = stepsSchema.safeParse(await bounded(d.bb.steps({ threadId: runId }), signal, hostMs));
      if (!read.success) return stepsShown.get(discordId) ?? null;
      const items = (read.data.pendingTodos?.items ?? []).flatMap(raw => { const i = stepSchema.safeParse(raw); return i.success ? [{ text: i.data.text, status: i.data.status }] : []; });
      const steps = cardSteps(items);
      stepsShown.set(discordId, steps);
      return steps;
    } catch (error) {
      if (signal.aborted) throw error;
      return stepsShown.get(discordId) ?? null;
    }
  }

  async function pullRequestOf(environmentId: string, signal: AbortSignal): Promise<string | null> {
    try {
      const pr = pullSchema.safeParse(await bounded(d.bb.pullRequest({ environmentId }), signal, hostMs));
      return pr.success ? gitHubPullUrl(pr.data.pullRequest.url) : null;
    } catch { return null; }
  }

  /** The card's write: the first one creates it in the run's thread, every later one edits it there. */
  const cardPayload = (discordId: string, view: CardView): DiscordPayload => ({
    part: 0, write: { kind: 'run-root', runId: cardRunId(discordId), threadName: 'Run', threadId: discordId },
    body: cardBody(view, d.seal), files: [], rootReaction: null, shows: view.level,
    ...(cardKeep(view).length ? { keep: cardKeep(view) } : {}),
  });
  /**
   * A ping, the one kind of message that names anyone: the run waits on an approval decision. It
   * carries the link that opens the run in BB, where the decision is given, when there is one.
   */
  const pingPayload = (discordId: string, owner: string, words: string, bb: string | null): DiscordPayload => {
    const link = bbLink(bb);
    return {
      part: 0, write: { kind: 'thread', threadId: discordId, under: null },
      body: {
        content: `<@${owner}> ${words}`, allowed_mentions: { parse: [], users: [owner] },
        ...(link ? { components: [{ type: 1 as const, components: [{ type: 2 as const, style: 5 as const, label: 'Open in BB', url: link }] }] } : {}),
      },
      files: [], rootReaction: null, ...(link ? { keep: [link] } : {}),
    };
  };

  /** The card's root as the outbox has it: confirmed, sent and never confirmed, or not made. */
  function cardRoot(discordId: string): { messageId: string } | 'unconfirmed' | null {
    const row = d.db.prepare('SELECT message_id FROM discord_runs WHERE run_id=?').get(cardRunId(discordId)) as { message_id: string } | undefined;
    if (!row) return null;
    return row.message_id ? { messageId: row.message_id } : 'unconfirmed';
  }

  /** Queues what changed for one run, in one transaction. True when anything was queued. */
  function commit(row: Row, decided: Decided): boolean {
    const id = row.discord_id;
    const lane = replyLane(id);
    return d.db.transaction(() => {
      // The run's Discord thread follows its BB title, once for each new name.
      const named = decided.name === null ? false : d.delivery.postOnce(`steer:name:${id}:${nameId(decided.name)}`, false, null, `steer:${id}~name${nameId(decided.name)}`, lane, BOT,
        [{ part: 0, write: { kind: 'rename', threadId: id, name: decided.name }, body: { allowed_mentions: { parse: [], users: [] } }, files: [], rootReaction: null }], new Map()).queued;
      const root = cardRoot(id);
      // A run that finished before it had a card gets none, and is never looked at again.
      if (decided.finished && root === null) { queue.claim(finalKey(id), 'none', now()); stepsShown.delete(id); return named; }
      // Discord may show a card the outbox never heard back about: it is not posted again, and nothing
      // can edit it, so the run is left as it is.
      if (root === 'unconfirmed') { if (decided.finished) { queue.claim(finalKey(id), 'unconfirmed', now()); stepsShown.delete(id); } return named; }
      let added = named;
      const payload = cardPayload(id, decided.view);
      const shown = JSON.stringify(payload.body);
      const before = last.get(id);
      // The same card again is not sent again: not while it waits or after it went, and not after
      // Discord refused it either, since asking again would be refused again. A change, or new
      // settings (`refresh`), sends it.
      const standing = before?.shown === shown && d.delivery.status(before.eventId).some(r => r.status !== 'skipped');
      if (!standing) {
        const eventId = `steer:${id}~card${now()}-${++seq}`;
        queue.supersede(`steer:${id}~card`, 'Not needed: a newer card replaced it');
        added = d.delivery.postPayloads(eventId, lane, BOT, [payload], new Map()) || added;
        last.set(id, { shown, eventId });
      }
      // The one mention: an approval decision, once per request. Everything else is on the card, and pings no one.
      if (decided.approval !== null && !decided.finished) {
        const one = nameId(decided.approval);
        added = d.delivery.postOnce(`steer:needs:${id}:${one}`, false, null, `steer:${id}~needs${one}`, lane, BOT,
          [pingPayload(id, row.author_id, 'This run needs your approval. Open it in BB to decide.', decided.view.bb)], new Map()).queued || added;
      }
      if (decided.finished) { queue.claim(finalKey(id), 'card', now()); last.delete(id); answered.delete(id); progress.delete(id); stepsShown.delete(id); }
      if (!decided.view.next?.length) offered.delete(id);
      return added;
    })();
  }

  /** One look at every going run started from Discord. */
  async function pass(current: () => boolean, signal: AbortSignal) {
    if (!d.on()) return;
    // Only a thread the bot opened for this run gets a card: under its request, or for a spawned run (`spawn.ts`).
    const rows = d.db.prepare(`SELECT a.discord_id, t.origin_message_id AS origin, a.run_id, t.channel, t.parent_channel_id, t.author_id
      FROM bot_run_archives a JOIN bot_threads t ON t.discord_thread_id=a.discord_id
      WHERE a.run_id IS NOT NULL AND a.outcome IS NULL
        AND NOT EXISTS (SELECT 1 FROM bot_run_replies_before b WHERE b.discord_id=a.discord_id)
        AND NOT EXISTS (SELECT 1 FROM discord_claims c WHERE c.key='steer:final:' || a.discord_id)
      ORDER BY a.rowid`).all() as Row[];
    let added = false;
    for (const row of rows) {
      const ok = () => !signal.aborted && current() && d.on() && !d.view().paused;
      if (!ok()) break;
      const level = () => {
        const channel = d.channels.get(row.channel);
        return channel?.discordChannelId === row.parent_channel_id ? channel.level : null;
      };
      // Nothing is shown or said for a run its owner could not act on now (`authorized`).
      const may = () => level() !== null && authorized(row.discord_id, row.author_id).why === null;
      if (!may()) continue;
      const decided = await decide(row, level()!, signal).catch(error => {
        if (!signal.aborted) d.warn(`discord steering: run ${row.run_id} not read: ${error instanceof Error ? error.message : String(error)}`);
        return null;
      });
      // Everything read again after the wait.
      if (!decided || !ok() || !may() || level() !== decided.view.level) continue;
      added = commit(row, decided) || added;
    }
    if (added) d.queued();
  }

  /**
   * Draws one run's card again now, finished or not: a finished run's card is otherwise never looked
   * at again, and Retry comes off it once pressed and back on it when the retry started nothing.
   */
  async function redraw(discordId: string): Promise<void> {
    const a = active;
    if (!live(a) || !d.on() || d.view().paused) return;
    const row = d.db.prepare(`SELECT a.discord_id, t.origin_message_id AS origin, a.run_id, t.channel, t.parent_channel_id, t.author_id
      FROM bot_run_archives a JOIN bot_threads t ON t.discord_thread_id=a.discord_id
      WHERE a.discord_id=? AND a.run_id IS NOT NULL
        AND NOT EXISTS (SELECT 1 FROM bot_run_replies_before b WHERE b.discord_id=a.discord_id)`).get(discordId) as Row | undefined;
    if (!row) return;
    const level = () => {
      const channel = d.channels.get(row.channel);
      return channel?.discordChannelId === row.parent_channel_id ? channel.level : null;
    };
    const may = () => live(a) && d.on() && !d.view().paused && level() !== null && authorized(row.discord_id, row.author_id).why === null;
    if (!may()) return;
    const decided = await decide(row, level()!, a.signal).catch(error => {
      if (!a.signal.aborted) d.warn(`discord steering: run ${row.run_id} not read: ${error instanceof Error ? error.message : String(error)}`);
      return null;
    });
    if (!decided || !may() || level() !== decided.view.level) return;
    if (commit(row, decided)) d.queued();
  }

  let running = false;
  let again = false;
  /** One pass, single-flight: a call while one runs makes it look once more when it ends. */
  async function sweep() {
    const a = active;
    if (!live(a)) return;
    if (running) { again = true; return; }
    running = true;
    try {
      do { again = false; await pass(a.current, a.signal); } while (again && live(a));
    } finally { running = false; }
  }
  const look = () => { void sweep().catch(error => d.warn(`discord steering: ${error instanceof Error ? error.message : String(error)}`)); };

  let timer: ReturnType<typeof setTimeout> | null = null;
  let firstChange = 0;
  /**
   * Something a card shows may have changed. The cards are looked at `debounceMs` after the last such
   * change, and never later than a few of those after the first, so a burst is one edit.
   */
  function changed() {
    if (!live(active) || !d.on()) return;
    const wait = d.debounceMs ?? DEBOUNCE_MS;
    if (timer) clearTimeout(timer);
    else firstChange = mono();
    timer = setTimeout(() => { timer = null; look(); }, Math.max(0, Math.min(wait, firstChange + wait * DEBOUNCE_MAX - mono())));
    timer.unref?.();
  }

  // ---- A press ---------------------------------------------------------------------------------

  /**
   * A gateway INTERACTION_CREATE. Anything that is not a press of one of this plugin's buttons is
   * left alone. Synchronous to the gateway: what it does with BB happens after the answer to Discord.
   */
  function press(raw: unknown) {
    const p = pressSchema.safeParse(raw);
    if (!p.success) return;
    const button = decodeButton(p.data.data.custom_id);
    const a = active;
    if (!button || !live(a)) return;
    if (pressed.has(p.data.id)) return;
    pressed.add(p.data.id);
    if (pressed.size > 1000) pressed.delete(pressed.values().next().value!);
    // A paused bot answers nothing, not even a press.
    if (d.view().paused) return;
    const who = p.data.member?.user.id ?? p.data.user?.id;
    if (!who) return;
    void act(p.data, button, who, a.signal).catch(error => { if (!a.signal.aborted) d.warn(`discord steering: a press failed: ${error instanceof Error ? error.message : String(error)}`); });
  }

  async function act(p: z.infer<typeof pressSchema>, button: NonNullable<ReturnType<typeof decodeButton>>, who: string, signal: AbortSignal) {
    const interaction = { id: p.id, token: p.token };
    const refuse = (why: keyof typeof PRIVATE) => d.answer(interaction, { type: 4, data: { content: PRIVATE[why], flags: 64, allowed_mentions: { parse: [] } } }, signal);
    const at = authorized(p.channel_id, who);
    if (at.why) { await refuse(at.why); return; }
    const root = cardRoot(p.channel_id);
    if (!root || root === 'unconfirmed' || root.messageId !== p.message.id) { await refuse('stale'); return; }
    const runId = d.starts.get(at.bound.originMessageId)?.runThreadId;
    if (!runId) { await refuse('noRun'); return; }
    if (button.kind === 'retry') { await retry(p, at.bound, runId, who, signal); return; }
    if (button.kind === 'next') { await nextAction(p, at.bound, runId, button, who, signal); return; }
    if (button.kind !== 'stop') {
      // A press on a question: one of several may be needed to answer it, so each waits for the one
      // before it and then reads how far the answer has come. The claim makes the answer itself one call.
      const key = answerKey(runId, button.interactionId);
      if (queue.claimed(key)) { await refuse('answered'); return; }
      // Acknowledged now, and in line now: presses count in the order they came, and one Discord did not take does nothing.
      const taken = d.answer(interaction, { type: 6 }, signal);
      const turn = (picking.get(key) ?? Promise.resolve()).then(async () => { if (await taken) await pick(p.channel_id, runId, button, who, signal); }).catch(error => {
        if (!signal.aborted) d.warn(`discord steering: a press failed: ${error instanceof Error ? error.message : String(error)}`);
      });
      picking.set(key, turn);
      await turn;
      if (picking.get(key) === turn) picking.delete(key);
      return;
    }
    const key = stopKey(runId);
    if (queue.claimed(key) || busy.has(key)) { await refuse('stopped'); return; }
    busy.add(key);
    try {
      // Acknowledged before BB is called; a press Discord did not take does nothing.
      if (!await d.answer(interaction, { type: 6 }, signal)) return;
      await stop(p.channel_id, runId, who, signal);
    } finally { busy.delete(key); }
  }

  /**
   * A press of Retry (NM-3888). Only for a run that failed or was stopped, once per run: a second
   * press while the first is out, or after it was taken, gets a private line. The press is
   * acknowledged before BB is read; then, if the run did end that way and the presser may still act,
   * it is handed to intake, which starts the request again through the start gate, or says why not.
   */
  async function retry(p: z.infer<typeof pressSchema>, bound: BoundThread, runId: string, who: string, signal: AbortSignal) {
    const interaction = { id: p.id, token: p.token };
    const refuse = (why: keyof typeof PRIVATE) => d.answer(interaction, { type: 4, data: { content: PRIVATE[why], flags: 64, allowed_mentions: { parse: [] } } }, signal);
    const key = retryClaim(runId);
    if (queue.claimed(key) || busy.has(key)) { await refuse('retried'); return; }
    if (!d.retry?.possible(bound)) { await refuse('noRetry'); return; }
    busy.add(key);
    try {
      if (!await d.answer(interaction, { type: 6 }, signal)) return;
      const run = await readRun(runId, signal).catch(() => null);
      // Read again at the moment it is taken.
      if (run && endedBadly(run, stopOf(runId)) && !authorized(p.channel_id, who).why) d.retry.admit({ id: p.id, threadId: p.channel_id, runId, by: who });
      await redraw(p.channel_id);
    } finally { busy.delete(key); }
  }

  /**
   * A press of a suggested next action (NM-3896). One per run: a follow-up takes the run's one start
   * again (`retryClaim`, Retry's), and a steer its own claim (`nextKey`), so a steered run that later
   * fails can still be retried. A second press, of it or of another, gets a private line, and the
   * buttons come off. The press is
   * acknowledged before BB is read. Its text is the one the card showed, named by the button's digest.
   * A run going again takes it as a steer, as a typed reply would be, and its card is followed again.
   * A finished run's press goes to intake, which starts it as a follow-up run through the start gate,
   * in its own linked thread, or says why not.
   */
  async function nextAction(p: z.infer<typeof pressSchema>, bound: BoundThread, runId: string, button: Extract<NonNullable<ReturnType<typeof decodeButton>>, { kind: 'next' }>, who: string, signal: AbortSignal) {
    const interaction = { id: p.id, token: p.token };
    const refuse = (why: keyof typeof PRIVATE) => d.answer(interaction, { type: 4, data: { content: PRIVATE[why], flags: 64, allowed_mentions: { parse: [] } } }, signal);
    // One press per run: a follow-up takes the run's one start again, a steer its own claim.
    const key = retryClaim(runId);
    const sent = nextKey(runId);
    if (queue.claimed(key) || queue.claimed(sent) || busy.has(key)) { await refuse('nexted'); return; }
    if (!d.retry?.possible(bound)) { await refuse('noNext'); return; }
    busy.add(key);
    /** A run going again is followed by its card again: it shows what the run does or waits on now, and no suggestion. */
    const followAgain = () => { offered.delete(p.channel_id); queue.release(finalKey(p.channel_id), 'card'); changed(); };
    try {
      if (!await d.answer(interaction, { type: 6 }, signal)) return;
      const run = await readRun(runId, signal).catch(() => null);
      if (!run) return;
      const going = !finishedRun(run, stopOf(runId));
      const shown = offered.get(p.channel_id) ?? await suggestionsOf(runId, run.environmentId ? await pullRequestOf(run.environmentId, signal) : null, level(bound) === 'full', signal);
      const chosen = shown[button.index];
      // Read again at the moment it is taken: the presser, and the text the button was made for.
      if (!chosen || nextDigest(chosen.text) !== button.digest || asksApproval(chosen.text) || authorized(p.channel_id, who).why) {
        if (going) followAgain(); else await redraw(p.channel_id);
        return;
      }
      if (!going) {
        d.retry.admit({ id: p.id, threadId: p.channel_id, runId, by: who, text: chosen.text });
        await redraw(p.channel_id);
        return;
      }
      // Going again: a steer, held to what a typed reply is (`reply`). A run that waits on something
      // takes nothing; its card shows what it waits on.
      if (run.waiting.length > 0) { followAgain(); return; }
      const asked = `sending:${who}`;
      if (!queue.claim(sent, asked, now())) return;
      try {
        await bounded(d.bb.send({ threadId: runId, input: [{ type: 'text', text: chosen.text, mentions: [] }], mode: 'steer-if-active' }), signal, hostMs);
        queue.reclaim(sent, asked, `sent:${who}`);
      } catch (error) {
        if (!(error instanceof Stopped)) queue.release(sent, asked);
        if (!signal.aborted) d.warn(`discord steering: next action on run ${runId} ${error instanceof Stopped ? 'may not be sent: BB did not answer in time' : `not sent: ${error instanceof Error ? error.message : String(error)}`}`);
      }
      followAgain();
    } finally { busy.delete(key); }
  }

  /** What a run's thread's channel shows now, or null when its record no longer points where the thread is. */
  function level(bound: BoundThread): 'full' | 'summary' | null {
    const channel = d.channels.get(bound.channel);
    return channel?.discordChannelId === bound.parentChannelId ? channel.level : null;
  }

  async function stop(threadId: string, runId: string, who: string, signal: AbortSignal) {
    const key = stopKey(runId);
    const asked = `stopping:${who}`;
    // Read again at the moment of the call.
    if (authorized(threadId, who).why || !queue.claim(key, asked, now())) return;
    changed();
    try {
      await bounded(d.bb.stop({ threadId: runId }), signal, hostMs);
      queue.reclaim(key, asked, `stopped:${who}`);
    } catch (error) {
      // BB may still stop the run after a deadline or a shutdown: the card then says who stopped it.
      if (!(error instanceof Stopped)) queue.release(key, asked);
      if (!signal.aborted) d.warn(`discord steering: run ${runId} ${error instanceof Stopped ? 'may not be stopped: BB did not answer in time' : `not stopped: ${error instanceof Error ? error.message : String(error)}`}`);
    }
    changed();
  }

  /**
   * A press on a question's option, or on Send. It counts only for the question the card has come
   * to: a button of an earlier or later one does nothing. A toggle and an answer to any question but
   * the last change the card and reach BB with nothing; the last one sends every answer in one call.
   */
  async function pick(threadId: string, runId: string, button: Extract<NonNullable<ReturnType<typeof decodeButton>>, { kind: 'pick' | 'send' }>, who: string, signal: AbortSignal) {
    const run = await readRun(runId, signal).catch(() => null);
    const q = run?.waiting.find(w => w.interactionId === button.interactionId);
    if (!q || q.kind !== 'question' || !q.buttons) { changed(); return; }
    const key = answerKey(runId, q.interactionId);
    // Read again at the moment it counts.
    if (authorized(threadId, who).why || queue.claimed(key)) return;
    const had = progress.get(threadId);
    const cur: Progress = had?.interactionId === q.interactionId ? had : { interactionId: q.interactionId, at: 0, answers: [], selected: new Set() };
    const current = q.questions[cur.at];
    if (!current || (button.question ?? 0) !== cur.at) { changed(); return; }
    if (button.kind === 'pick') {
      if (!current.options[button.option]) { changed(); return; }
      if (current.multi) {
        if (!cur.selected.delete(button.option)) cur.selected.add(button.option);
        progress.set(threadId, cur);
        changed();
        return;
      }
      cur.answers[cur.at] = [button.option];
    } else {
      if (!current.multi || cur.selected.size === 0) { changed(); return; }
      cur.answers[cur.at] = [...cur.selected].sort((a, b) => a - b);
    }
    cur.at += 1;
    cur.selected = new Set();
    progress.set(threadId, cur);
    if (cur.at < q.questions.length) { changed(); return; }
    // Every pick still names an option of its question as BB lists them now; otherwise it is asked again.
    if (!q.questions.every((x, i) => (cur.answers[i] ?? []).length > 0 && cur.answers[i]!.every(o => !!x.options[o]))) { progress.delete(threadId); changed(); return; }
    const asked = `answering:${who}`;
    if (!queue.claim(key, asked, now())) return;
    const labels = q.questions.map((x, i) => cur.answers[i]!.map(o => x.options[o]!.label).join(', '));
    const only = q.questions.length === 1 && !q.questions[0]!.multi ? q.questions[0]! : null;
    const shown: Answered = only
      ? { interactionId: q.interactionId, prompt: only.prompt, options: only.options.map(o => o.label), picked: cur.answers[0]![0]!, by: nameOf(d.people.get(who)) }
      : { interactionId: q.interactionId, prompt: q.questions.map(x => x.prompt).join('\n'), options: [], picked: null, by: nameOf(d.people.get(who)), said: labels.join('; ') };
    const answers = Object.fromEntries(q.questions.map((x, i) => [x.id, { selected: cur.answers[i]!.map(o => x.options[o]!.value) }]));
    try {
      await bounded(d.bb.resolve({ threadId: runId, interactionId: q.interactionId, resolution: { kind: 'user_answer', answers } }), signal, hostMs);
      queue.reclaim(key, asked, `answered:${who}`);
      answered.set(threadId, shown);
      progress.delete(threadId);
    } catch (error) {
      // BB may still take the answer after a deadline or a shutdown: the buttons stay locked on it.
      if (error instanceof Stopped) answered.set(threadId, shown);
      else { queue.release(key, asked); progress.delete(threadId); }
      if (!signal.aborted) d.warn(`discord steering: question on run ${runId} ${error instanceof Stopped ? 'may not be answered: BB did not answer in time' : `not answered: ${error instanceof Error ? error.message : String(error)}`}`);
    }
    changed();
  }

  // ---- A reply ---------------------------------------------------------------------------------

  /**
   * The owner's reply in their run's thread, when steering is on: it goes to the run, answers the
   * question the run waits on, or is refused with a line that says why. Null when steering is off or
   * the thread has no run, so intake handles it as it always did. Rejects only when `signal` aborts.
   */
  async function reply(e: Envelope, bound: BoundThread, facts: ReplyFacts, signal: AbortSignal): Promise<Steered | null> {
    if (!d.on()) return null;
    const runId = d.starts.get(bound.originMessageId)?.runThreadId;
    if (!runId) return null;
    const out = (state: Settled, why: string, key: say.Steered): Steered => ({ state, why, reply: say.steered(key) });
    /** The settings of this moment, read again after every wait and right before every call to BB. */
    const blocked = (): Steered | null => {
      const no = facts.check();
      if (no) return { state: no.state, why: no.why, reply: null };
      return d.on() ? null : { state: 'ignored', why: 'steering from Discord was turned off', reply: null };
    };
    let run: RunRead;
    try { run = await readRun(runId, signal); }
    catch (error) {
      if (signal.aborted) throw error;
      return blocked() ?? out('failed', 'BB could not be read', 'steer-unread');
    }
    const no = blocked();
    if (no) return no;
    if (finishedRun(run, stopOf(runId))) return out('refused', 'the run has finished', 'steer-finished');
    if (asksApproval(e.text)) return out('refused', 'it asks to merge, deploy, approve or touch production', 'steer-approval');
    if (run.waiting.some(w => w.kind === 'approval')) return out('refused', 'the run waits on an approval', 'steer-approval-waiting');
    // The message a Discord reply replies to would not reach the run, so the reply would say less than its sender meant (NM-3934).
    if (e.reply) return out('refused', 'it is a Discord reply, and the message it replies to would not reach the run', 'steer-reply');
    if (!facts.unchanged) return out('refused', 'the sealer changed the text', 'steer-redacted');
    const text = e.text.trim();
    if (!text) return out('refused', 'it has no text, and images do not reach a run', 'steer-images');
    if (run.waiting.length > 0) {
      const only = run.waiting.length === 1 ? run.waiting[0]! : null;
      if (only?.kind !== 'question' || !only.freeText) return out('refused', 'the run waits on a question a reply cannot answer', 'steer-question');
      return answerWith(only, runId, e, text, blocked, signal);
    }
    const key = sendKey(e.id);
    if (queue.claimed(key)) return out('unconfirmed', 'an earlier pass may have sent it', 'steer-unknown');
    const late = blocked();
    if (late) return late;
    queue.claim(key, 'sending', now());
    try { await bounded(d.bb.send({ threadId: runId, input: [{ type: 'text', text, mentions: [] }], mode: 'steer-if-active' }), signal, hostMs); }
    catch (error) {
      if (signal.aborted) throw error;
      return error instanceof Stopped ? out('unconfirmed', 'BB did not answer the send in time', 'steer-unknown') : out('failed', 'BB refused the send', 'steer-refused');
    }
    queue.reclaim(key, 'sending', 'sent');
    changed();
    return out('replied', 'sent to the run', facts.images > 0 ? 'steer-sent-text' : 'steer-sent');
  }

  async function answerWith(q: Extract<Waiting, { kind: 'question' }>, runId: string, e: Envelope, text: string, blocked: () => Steered | null, signal: AbortSignal): Promise<Steered> {
    const out = (state: Settled, why: string, key: say.Steered): Steered => ({ state, why, reply: say.steered(key) });
    const key = answerKey(runId, q.interactionId);
    if (queue.claimed(key) || busy.has(key)) return out('refused', 'the question was already answered', 'steer-question');
    const late = blocked();
    if (late) return late;
    const asked = `answering:${e.authorId}`;
    if (!queue.claim(key, asked, now())) return out('refused', 'the question was already answered', 'steer-question');
    const one = q.questions[0]!;
    const shown: Answered = { interactionId: q.interactionId, prompt: one.prompt, options: [], picked: null, by: nameOf(d.people.get(e.authorId)) };
    try {
      await bounded(d.bb.resolve({ threadId: runId, interactionId: q.interactionId, resolution: { kind: 'user_answer', answers: { [one.id]: { selected: [], freeText: text } } } }), signal, hostMs);
    } catch (error) {
      if (signal.aborted) throw error;
      if (error instanceof Stopped) { answered.set(e.channelId, shown); changed(); return out('unconfirmed', 'BB did not answer in time', 'steer-unknown'); }
      queue.release(key, asked);
      return out('failed', 'BB refused the answer', 'steer-refused');
    }
    queue.reclaim(key, asked, `answered:${e.authorId}`);
    answered.set(e.channelId, shown);
    changed();
    return out('replied', 'answered the run\'s question', 'steer-answered');
  }

  // ---- Sending ---------------------------------------------------------------------------------

  /**
   * Asked when a steering row is about to be sent: null sends it. It goes only into the run's own
   * Discord thread, while steering is on and the owner may act there now; a card written for a
   * channel that shows everything is not sent once the channel shows summaries only.
   */
  function sendable(row: OutgoingRow): { refuse: string } | { skip: string } | null {
    const m = STEER_ROW.exec(row.id);
    if (!m) return { refuse: 'Not sent: not a steering message' };
    const id = m[1]!;
    if (!d.on()) return { refuse: 'Not sent: steering from Discord is off' };
    const at = authorized(id, d.view().owner ?? '');
    if (at.why) return { refuse: `Not sent: ${PRIVATE[at.why]}` };
    const card = m[2]!.startsWith('card');
    const aims = card
      ? row.write.kind === 'run-root' && row.write.runId === cardRunId(id) && row.write.threadId === id
      : m[2]!.startsWith('name') ? row.write.kind === 'rename' && row.write.threadId === id
        : row.write.kind === 'thread' && row.write.threadId === id && row.write.under === null;
    if (!aims) return { refuse: 'Not sent: it is aimed somewhere other than the run\'s own thread' };
    if (card && row.shows === 'full' && d.channels.get(at.bound.channel)?.level === 'summary') return { skip: 'Not sent in full: this channel shows summaries only' };
    return null;
  }

  return {
    /** Keeps cards for one gateway run; its signal ends it. */
    attach(current: () => boolean, signal: AbortSignal) {
      active = { current, signal };
      signal.addEventListener('abort', () => {
        if (active?.signal !== signal) return;
        active = null;
        if (timer) { clearTimeout(timer); timer = null; }
      }, { once: true });
      look();
    },
    /** Looks at every card now: the periodic tick. */
    look,
    /** The settings changed: every card is looked at now, and one Discord refused before is sent again. */
    refresh() { last.clear(); look(); },
    changed,
    redraw,
    press,
    reply,
    runState,
    runStand,
    sendable,
  };
}
export type Steering = ReturnType<typeof createSteering>;
