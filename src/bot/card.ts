/**
 * The pure parts of steering a run from Discord (FV-16, NM-3459): the link a run's card may carry
 * for its task's GitHub issue, the words that keep a reply out of a run, what a button's id can
 * name, and the card itself. Nothing here reads BB or writes to Discord (`steer.ts` does).
 *
 * The card is one message in the run's Discord thread, edited in place: the run's state, its task,
 * the task's GitHub issue and the run's pull request, its steps (NM-3889), the question it waits on
 * with an option per button, and Stop. Every string a run or BB wrote goes through the run-text redaction and the
 * formatter's last pass, so it can name no secret and mention no one. Its only links are buttons the plugin
 * makes itself: the pull request on GitHub and the run's own BB thread (NM-3887). A channel
 * that shows summaries only gets fixed words and typed values: no title, no question, no names.
 */
import { createHash } from 'node:crypto';
import { readFileSync, statSync } from 'node:fs';
import { isAbsolute } from 'node:path';
import { z } from 'zod';
import type { Sealer } from '../egress.ts';
import { fitEmbeds, plainField, statusCard } from '../discord/format.ts';
import { gitHubPullUrl, redactRunText, settingsUrl } from '../discord/safety.ts';
import type { ActionRowBody, Embed, RunStatus, WebhookBody } from '../discord/types.ts';
import { own } from '../own.ts';

/**
 * The issue's own page on github.com, with nothing that can carry a token: no query, fragment, user
 * info or port. Null for anything else, a BB link and a pull request included.
 */
export function gitHubIssueUrl(target: string): string | null {
  try {
    const url = new URL(target);
    const m = /^\/([\w.-]+)\/([\w.-]+)\/issues\/([1-9]\d{0,9})\/?$/.exec(url.pathname);
    return url.protocol === 'https:' && url.hostname === 'github.com' && !url.port && m ? `https://github.com/${m[1]}/${m[2]}/issues/${m[3]}` : null;
  } catch { return null; }
}

/**
 * A reply that asks to merge, deploy, approve or touch production. Such a reply never reaches a run
 * from Discord: the owner does it in BB. Whole words only, so `emerge` and `product` pass.
 */
const APPROVAL = /\b(?:merg(?:e|es|ed|ing)|deploy\w*|production|prod|approv\w*)\b/i;
export const asksApproval = (text: string): boolean => APPROVAL.test(text);

/** A task key as BB Tasks writes it. */
const TASK_KEY = /^[A-Z][A-Z0-9]{0,9}-\d{1,7}$/;
const REPO = /^[A-Za-z0-9_.-]{1,100}\/[A-Za-z0-9_.-]{1,100}$/;
/** The largest mirror cache read. */
const MIRROR_MAX_BYTES = 8 * 1024 * 1024;
const mirrorSchema = z.object({ items: z.record(z.string(), z.unknown()) }).passthrough();
const itemSchema = z.object({ issue: z.number().int().positive().max(9_999_999_999) }).passthrough();

/**
 * The GitHub issue the tracker mirror made for a task, read from the mirror's cache file
 * (`trackerMirrorCache`, an absolute path) for the repository in `githubIssueRepo`. The file is read
 * again only when it changed. A missing, unreadable or malformed file, a repository not shaped
 * `owner/repo`, a key not shaped like a task key and an issue that is not a positive number all give
 * no link.
 */
export function mirrorIssues(config: () => { path: string; repo: string }) {
  let cached: { path: string; stamp: string; items: Record<string, unknown> | null } | null = null;
  function items(path: string): Record<string, unknown> | null {
    let stamp: string;
    try {
      const stat = statSync(path);
      if (!stat.isFile() || stat.size > MIRROR_MAX_BYTES) return null;
      stamp = `${stat.mtimeMs}:${stat.size}`;
    } catch { return null; }
    if (cached?.path === path && cached.stamp === stamp) return cached.items;
    let read: Record<string, unknown> | null = null;
    try {
      const parsed = mirrorSchema.safeParse(JSON.parse(readFileSync(path, 'utf8')));
      read = parsed.success ? parsed.data.items : null;
    } catch { read = null; }
    cached = { path, stamp, items: read };
    return read;
  }
  return {
    issueFor(key: string | null): string | null {
      const { path, repo } = config();
      if (!key || !TASK_KEY.test(key) || !REPO.test(repo) || !path || !isAbsolute(path)) return null;
      const item = itemSchema.safeParse(own(items(path) ?? undefined, key));
      return item.success ? gitHubIssueUrl(`https://github.com/${repo}/issues/${item.data.issue}`) : null;
    },
  };
}

/** What a card's button names: Stop, Retry (NM-3888), a suggested next action (NM-3896), or one option of one pending BB question. */
export type Button =
  | { kind: 'stop' } | { kind: 'retry' }
  /** A suggested next action: its place on the card and the digest of its text (`nextDigest`), so a press names that text and no other. */
  | { kind: 'next'; index: number; digest: string }
  /** `question`: which of the interaction's questions the option is of (NM-3899); the first when left out. */
  | { kind: 'pick'; interactionId: string; option: number; question?: number }
  /** Sends what is selected for a question that takes several options (NM-3899). */
  | { kind: 'send'; interactionId: string; question: number };
export const BUTTON_PREFIX = 'bbsteer:';
/** Discord shows at most five rows of five buttons; Stop has a row of its own. */
export const MAX_OPTIONS = 20;
/** The most questions one interaction may ask and still be answered from the card, one at a time. */
export const MAX_QUESTIONS = 9;
const INTERACTION_ID = /^[A-Za-z0-9_-]{1,64}$/;
const STOP_ID = `${BUTTON_PREFIX}stop`;
const RETRY_ID = `${BUTTON_PREFIX}retry`;
/** The claim that a run was retried from Discord, or is being: one retry per run (`discord_claims`). Its value names the press. */
export const retryClaim = (runId: string) => `steer:retry:${runId}`;
/** The claim that marks a press as a retry: the thread opened for its run is a retry's, not a spawn's. */
export const retriedMark = (pressId: string) => `steer:retried:${pressId}`;
const NEXT_ID = new RegExp(`^${BUTTON_PREFIX}next:([0-3]):([0-9a-f]{12})$`);
const PICK_ID = new RegExp(`^${BUTTON_PREFIX}pick:([A-Za-z0-9_-]{1,64}):(\\d{1,2})(?::([1-8]))?$`);
const SEND_ID = new RegExp(`^${BUTTON_PREFIX}send:([A-Za-z0-9_-]{1,64}):([0-8])$`);

/** A button's `custom_id`, at most Discord's 100 characters, or null when the interaction id cannot be one. */
export function encodeButton(button: { kind: 'stop' | 'retry' }): string;
export function encodeButton(button: Button): string | null;
export function encodeButton(button: Button): string | null {
  if (button.kind === 'stop') return STOP_ID;
  if (button.kind === 'retry') return RETRY_ID;
  if (button.kind === 'next') return Number.isInteger(button.index) && button.index >= 0 && button.index < MAX_NEXT && /^[0-9a-f]{12}$/.test(button.digest) ? `${BUTTON_PREFIX}next:${button.index}:${button.digest}` : null;
  const question = button.question ?? 0;
  if (!INTERACTION_ID.test(button.interactionId) || !Number.isInteger(question) || question < 0 || question >= MAX_QUESTIONS) return null;
  if (button.kind === 'send') return `${BUTTON_PREFIX}send:${button.interactionId}:${question}`;
  if (!Number.isInteger(button.option) || button.option < 0 || button.option >= MAX_OPTIONS) return null;
  // The first question's buttons keep the id they always had, so a card posted earlier still works.
  const id = `${BUTTON_PREFIX}pick:${button.interactionId}:${button.option}${question ? `:${question}` : ''}`;
  return id.length <= 100 ? id : null;
}

/** What a pressed button's `custom_id` names, or null for anything this plugin did not make. */
export function decodeButton(customId: string): Button | null {
  if (customId === STOP_ID) return { kind: 'stop' };
  if (customId === RETRY_ID) return { kind: 'retry' };
  const next = NEXT_ID.exec(customId);
  if (next) return { kind: 'next', index: Number(next[1]), digest: next[2]! };
  const sent = SEND_ID.exec(customId);
  if (sent) return { kind: 'send', interactionId: sent[1]!, question: Number(sent[2]) };
  const m = PICK_ID.exec(customId);
  if (!m) return null;
  const option = Number(m[2]);
  return option < MAX_OPTIONS && String(option) === m[2] ? { kind: 'pick', interactionId: m[1]!, option, ...(m[3] ? { question: Number(m[3]) } : {}) } : null;
}

/**
 * Text a run wrote, made safe to show: it loses tokens in links, bare tokens and values of keys that
 * name a credential, which the sealer alone misses. Every string from a run goes through this before
 * the formatter, which then seals it, makes BB links labels and neutralizes mentions.
 */
export const runText = (seal: Sealer, text: string): string => redactRunText(seal.redact(text));

/** The most suggested next actions a card shows: one fixed by the run's state, and up to three the run proposed. */
export const MAX_NEXT = 4;
/** The most `Next:` lines taken from a run's final message. */
export const MAX_PROPOSED = 3;
/** The longest a proposed next action may be: its whole text is its button's label, which Discord cuts at 80. */
const NEXT_TEXT = 80;
/** A line of a run's final message that proposes a next action: `Next:`, maybe as a list item or in bold. */
const NEXT_LINE = /^[ \t]*(?:[-*][ \t]+)?(?:\*\*)?Next:(?:\*\*)?[ \t]*(.+?)[ \t]*$/;
/** What a pull request that is open suggests (NM-3896): the words such a press sends or starts, before the pull request's link. */
export const ADDRESS_REVIEW = 'Address the review comments on';

/** The digest a suggested action's button carries, so a press acts on that text and no other. */
export const nextDigest = (text: string) => createHash('sha256').update(text).digest('hex').slice(0, 12);

/**
 * The next actions a run proposed (NM-3896): the `Next:` lines of its final message, at most
 * `MAX_PROPOSED`, the last ones when it wrote more. A line keeps its words only when the sealer and
 * the run-text rules leave it as it is: a button sends its text, and text with a part taken out
 * means something else. One that reads like a merge, a deploy or an approval gets no button
 * (`asksApproval`), and nor does one that repeats another, or is too long to be a label.
 */
export function proposedNext(output: string, seal: Sealer): string[] {
  const out: string[] = [];
  for (const line of output.split(/\r?\n/)) {
    const text = NEXT_LINE.exec(line)?.[1]?.replace(/\s+/g, ' ').trim();
    // What the button shows is all it sends: a line the label would cut, or show other than written
    // (a link as its words, Markdown as its letters), is no button.
    if (!text || text.length > NEXT_TEXT || runText(seal, text) !== text || seal.text(text) !== text || plainField(text, BUTTON_LABEL, { seal }) !== text) continue;
    if (asksApproval(text) || out.includes(text)) continue;
    out.push(text);
  }
  return out.slice(-MAX_PROPOSED);
}

/**
 * One suggested next action on a card: the text a press sends or starts, and its button's id.
 * `fixed`: the plugin's own label for one the run's state suggests; absent for one the run proposed,
 * whose label is its text.
 */
export interface CardNext { text: string; customId: string; fixed?: string }

/** One step of a run's own list as BB reports it (the thread's todo list), in its order. */
export interface RunStep { text: string; status: 'completed' | 'in_progress' | 'pending' }
/**
 * The steps a card shows (FV-59, NM-3889): a window of the run's list, where it starts in the list
 * (`from`), which of the shown steps is the current one (`current`, null when every step is done),
 * and how far the whole list has come.
 */
export interface CardSteps { shown: RunStep[]; from: number; current: number | null; done: number; total: number }
/** The most steps a card lists. */
export const MAX_STEPS = 5;
/** The longest one step's line may be, its mark left out. */
const STEP_LINE = 120;

/**
 * The part of a run's list a card shows: at most `MAX_STEPS` steps around the current one, the first
 * in progress or else the first not done. One done step comes before it and what is next after it;
 * near the end of the list, more of what is done fills the room. A list with nothing left shows its
 * last steps and no current one. Null for an empty list.
 */
export function cardSteps(items: readonly RunStep[]): CardSteps | null {
  if (items.length === 0) return null;
  const done = items.filter(s => s.status === 'completed').length;
  let at = items.findIndex(s => s.status === 'in_progress');
  if (at < 0) at = items.findIndex(s => s.status === 'pending');
  const from = Math.max(0, Math.min((at < 0 ? items.length : at) - 1, items.length - MAX_STEPS));
  // Only the steps a card can show are kept. Their words are cut after the sealer read them, never before.
  const shown = items.slice(from, from + MAX_STEPS).map(s => ({ text: s.text, status: s.status }));
  return { shown, from, current: at < 0 ? null : at - from, done, total: items.length };
}

/**
 * The card's Steps field. Every step is run text: it goes through `runText` and the formatter's last
 * pass, so it can name no secret and mention no one. It is then shown in a code span, where Discord
 * renders no Markdown, no masked link and no bare link, whatever the words were written as. The
 * current step is the one marked; a channel that shows summaries only gets the count alone.
 */
function stepsField(steps: CardSteps, full: boolean, seal: Sealer): { name: string; value: string } {
  if (!full) return { name: 'Steps', value: `${steps.done} of ${steps.total} done` };
  const inline = { seal };
  const lines = steps.shown.slice(0, MAX_STEPS).map((s, i) => {
    const words = plainField(runText(seal, s.text), STEP_LINE, inline).replace(/`/g, "'").trim() || `Step ${steps.from + i + 1}`;
    if (i === steps.current) return `▶️ **\`${words}\`**`;
    return `${s.status === 'completed' ? '✅' : '⬜'} \`${words}\``;
  });
  return { name: `Steps · ${steps.done} of ${steps.total} done`, value: lines.join('\n') };
}

/** One option of the question on a card. `picked` marks the answer once the buttons are locked. */
export interface CardOption { label: string; customId: string; picked: boolean }

/** What one render of a run's card shows. */
export interface CardView {
  /** The run's title from its start record. Shown only where the channel shows everything. */
  title: string;
  taskKey: string | null;
  status: RunStatus;
  /** Validated by `gitHubIssueUrl`. */
  issue: string | null;
  /** The run's pull request; kept only when `gitHubPullUrl` keeps it. */
  pullRequest: string | null;
  /** The run's thread in BB, under the public URL from settings; kept only as an https link (`bbLink`). */
  bb: string | null;
  /** The question's text, as the run wrote it. Shown only where the channel shows everything. */
  prompt: string | null;
  /** Lines the plugin wrote: fixed sentences, People names, and option labels already passed through `runText`. */
  notes: string[];
  /** The question's options. Empty where the channel shows summaries only. */
  options: CardOption[];
  /** Whether the options can still be pressed. */
  open: boolean;
  /** The run's steps, from the list BB keeps for it (`cardSteps`); left out or null when it has none. */
  steps?: CardSteps | null;
  /** The Send button's id, for an open question that takes several options: its options toggle, and Send answers (NM-3899). */
  send?: string | null;
  /** Whether Stop is shown. */
  stop: boolean;
  /** Whether Retry is shown: the run failed or was stopped, and its request may be started again from here (NM-3888). */
  retry?: boolean;
  /**
   * Suggested next actions (NM-3896), as buttons: fixed ones by the run's state and the run's own
   * `Next:` lines, already through `proposedNext`. Empty where nothing is suggested or one was pressed.
   */
  next?: CardNext[];
  level: 'full' | 'summary';
  /** When the run was asked for: the card's timestamp, so the same state renders the same card. */
  at: number;
}

type ButtonComponent = ActionRowBody['components'][number];
/** A card as it is sent: `components` is always there, so an edit that has none takes every button off. */
export type CardBody = WebhookBody & { embeds: Embed[]; components: ActionRowBody[] };

const PULL_NUMBER = /\/pull\/(\d+)$/;
/** Discord's Button structure: a label is at most 80 characters. */
const BUTTON_LABEL = 80;

/**
 * The BB link a card may carry: the run's own thread under the URL from settings, https only, with
 * nothing that can carry a token. It is the one BB link the sealer is told to keep (`cardKeep`).
 */
export function bbLink(target: string | null): string | null {
  const url = target ? settingsUrl(target) : null;
  return url && url.startsWith('https://') ? url : null;
}
/** The strings on a card the sealer keeps as they are: its BB link, when it has one. */
export const cardKeep = (view: CardView): string[] => { const bb = bbLink(view.bb); return bb ? [bb] : []; };

/** The card's message: one embed, its buttons, and no mention of anyone. */
export function cardBody(view: CardView, seal: Sealer): CardBody {
  const full = view.level === 'full';
  const pr = view.pullRequest ? gitHubPullUrl(view.pullRequest) : null;
  const prompt = full && view.prompt ? runText(seal, view.prompt).trim() : '';
  // The plugin's own lines first: the card keeps what fits, and a long question is what gets cut.
  const summary = [...view.notes, prompt].filter(Boolean).join('\n\n') || null;
  const embed = statusCard({
    kind: 'run.status', at: view.at, checks: null, status: view.status, summary,
    run: { id: 'card', title: full ? view.title : '', taskKey: view.taskKey, seat: null },
    pullRequest: pr ? { number: Number(PULL_NUMBER.exec(pr)?.[1] ?? 0), url: pr, title: null } : null,
  }, { seal });
  if (!full) embed.title = 'Run';
  const issue = view.issue ? gitHubIssueUrl(view.issue) : null;
  if (issue) (embed.fields ??= []).push({ name: 'Issue', value: `[#${issue.slice(issue.lastIndexOf('/') + 1)}](${issue})`, inline: true });
  if (view.steps && view.steps.total > 0) (embed.fields ??= []).push({ ...stepsField(view.steps, full, seal), inline: false });
  const inline = { seal };
  const options: ButtonComponent[] = full ? view.options.slice(0, MAX_OPTIONS).map((o, i) => ({
    type: 2, style: o.picked ? 3 : 1, label: plainField(runText(seal, o.label), BUTTON_LABEL, inline) || `Option ${i + 1}`, custom_id: o.customId,
    ...(view.open ? {} : { disabled: true }),
  })) : [];
  const rows: ActionRowBody[] = [];
  for (let i = 0; i < options.length; i += 5) rows.push({ type: 1, components: options.slice(i, i + 5) });
  // Send sits with Stop, so twenty options, Send and Stop still fit Discord's five rows.
  const acts: ButtonComponent[] = [
    ...(full && view.open && view.send && options.length ? [{ type: 2 as const, style: 3 as const, label: 'Send', custom_id: view.send }] : []),
    ...(view.stop ? [{ type: 2 as const, style: 4 as const, label: 'Stop', custom_id: STOP_ID }] : []),
  ];
  if (acts.length) rows.push({ type: 1, components: acts });
  if (view.retry) rows.push({ type: 1, components: [{ type: 2, style: 1, label: 'Retry', custom_id: RETRY_ID }] });
  // What to do next, one row: run text, so a summary channel gets only the fixed ones (NM-3896).
  const next: ButtonComponent[] = (view.next ?? []).slice(0, MAX_NEXT).filter(n => full || n.fixed)
    .map((n, i) => ({ type: 2 as const, style: 1 as const, label: n.fixed ?? (plainField(runText(seal, n.text), BUTTON_LABEL, inline) || `Next ${i + 1}`), custom_id: n.customId }));
  if (next.length && rows.length < 4) rows.push({ type: 1, components: next });
  // Where to go next, as links: they act on nothing, so anyone may press them (NM-3887).
  const bb = bbLink(view.bb);
  const links: ButtonComponent[] = [
    ...(pr ? [{ type: 2 as const, style: 5 as const, label: 'Open PR', url: pr }] : []),
    ...(bb ? [{ type: 2 as const, style: 5 as const, label: 'Open in BB', url: bb }] : []),
  ];
  if (links.length && rows.length < 5) rows.push({ type: 1, components: links });
  return { embeds: fitEmbeds([embed]), components: rows, allowed_mentions: { parse: [], users: [] } };
}
