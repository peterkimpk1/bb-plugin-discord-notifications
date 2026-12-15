/**
 * Four plain words typed at the bot (FV-60 NM-3890, FV-67 NM-3935): `status`, `mine`, `help` and
 * `workload`. A message is one of them only when it is that word and nothing else, so a request that
 * uses the word ("status page is broken, fix it") is a request like any other and may start a run.
 *
 * - `status`: the sender's runs from Discord that are still going, each with the link to its card.
 *   The owner sees everyone's.
 * - `mine`: the sender's last five runs from Discord and how each ended.
 * - `help`: three fixed lines on how to ask, steer and stop.
 * - `workload`: per person, open runs, runs waiting and open pull requests, from Factory's
 *   `workload_get`. The owner sees everyone in People; anyone else sees their own line.
 *
 * The lines here are typed values, rendered the same in a full and a summary channel: a run's title
 * is the request's own title, the Discord thread's name (`requestTitle`), and only for runs started in
 * the channel the word was typed in; a person's name is the People record's, or a placeholder when it
 * is not shaped like a name. Every line is at most `MAX_LINE` characters.
 */

export const WORDS = ['status', 'mine', 'help', 'workload'] as const;
export type Word = typeof WORDS[number];
const WORD = /^\s*(status|mine|help|workload)\s*[.!?]?\s*$/i;

/** The word a message is, or null: only the word by itself, in any case, with at most one closing mark. */
export function wordOf(text: string): Word | null {
  const m = WORD.exec(text);
  return m ? (m[1]!.toLowerCase() as Word) : null;
}

/** The longest line a word's reply may have, the same cap as every fixed reply (`MAX_FIXED_REPLY`). */
export const MAX_LINE = 140;

/** Where a run stands: the card's words (`Steering.runStand`), or what its start record says before BB named it. */
export type Stand = 'working' | 'waiting' | 'done' | 'failed' | 'stopped' | 'unconfirmed' | 'cleared' | 'unknown';
export const STAND_LABEL: Record<Stand, string> = {
  working: 'Working', waiting: 'Waiting', done: 'Done', failed: 'Failed', stopped: 'Stopped',
  unconfirmed: 'Not confirmed', cleared: 'Cleared', unknown: 'Unknown',
};
export const GOING: ReadonlySet<Stand> = new Set(['working', 'waiting']);

/** A run's line: its title, where it stands, and its card's Discord thread when the server is known. */
export interface RunLine { title: string; stand: Stand; link: { guildId: string; threadId: string } | null }
const TITLE_MAX = 45;
const SNOWFLAKE = /^\d{17,20}$/;

/** A title cut to fit a line: whitespace collapsed, at most `TITLE_MAX` characters, or "Request". */
export function lineTitle(title: string): string {
  const flat = title.replace(/\s+/g, ' ').trim();
  if (!flat) return 'Request';
  return flat.length > TITLE_MAX ? `${flat.slice(0, TITLE_MAX - 1).trimEnd()}…` : flat;
}

export function renderRunLine(r: RunLine): string {
  const link = r.link && SNOWFLAKE.test(r.link.guildId) && SNOWFLAKE.test(r.link.threadId) ? ` · https://discord.com/channels/${r.link.guildId}/${r.link.threadId}` : '';
  return capped(`- ${STAND_LABEL[r.stand] ?? 'Unknown'}: ${lineTitle(r.title)}${link}`);
}

/** One person's workload, as Factory's `workload_get` counted it. */
export interface WorkloadLine {
  /** The sender's own line says "You". */
  you: boolean;
  name: string;
  runs: { seen: 'all' | 'here' | 'not-visible' | 'unknown'; open: number | null; waiting: number | null };
  prs: { draft: number | null; ready: number | null; why: 'no-login' | 'unavailable' | null };
  movedAt: number | null;
  /** Factory's clock when it counted. */
  now: number;
}

/** A People name as a line shows it: what it has of a name's characters, at most 32, or a placeholder when nothing is left. */
export function personName(name: string): string {
  // Characters a name may show; anything else (a mention's <@&>, markup, a link's slashes) is dropped.
  const kept = name.normalize('NFC').replace(/[^\p{L}\p{M}\p{N} .'(),&-]/gu, '').replace(/\s+/g, ' ').trim().replace(/^[^\p{L}\p{N}]+/u, '');
  if (!kept) return '(unnamed)';
  return kept.length > 32 ? `${kept.slice(0, 31).trimEnd()}…` : kept;
}

const count = (n: number | null): n is number => typeof n === 'number' && Number.isSafeInteger(n) && n >= 0;
/** A count as a line shows it: past 9,999 it is "9999+". */
const shown = (n: number) => (n > 9_999 ? '9999+' : String(n));
const plural = (n: number, one: string, many = `${one}s`) => `${shown(n)} ${n === 1 ? one : many}`;
/** Whatever a line is made of, it ends at the cap. */
const capped = (line: string) => (line.length > MAX_LINE ? `${line.slice(0, MAX_LINE - 1)}…` : line);

/** How long ago, roughly: "5m", "3h", "2d". */
export function ago(ms: number): string {
  const minutes = Math.max(0, Math.floor(ms / 60_000));
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  return hours < 48 ? `${hours}h` : `${Math.floor(hours / 24)}d`;
}

export function renderWorkloadLine(w: WorkloadLine): string {
  const here = w.runs.seen === 'here' ? ' here' : '';
  let runs: string;
  if (w.runs.seen === 'not-visible') runs = 'runs not visible here';
  else if (w.runs.seen === 'unknown' || !count(w.runs.open)) runs = 'runs unknown';
  else if (w.runs.open === 0) runs = `no open runs${here}`;
  else runs = `${plural(w.runs.open, 'run')}${here}${count(w.runs.waiting) && w.runs.waiting > 0 ? ` (${shown(w.runs.waiting)} waiting)` : ''}`;
  let prs: string;
  if (w.prs.why === 'no-login') prs = 'no GitHub login';
  else if (w.prs.why === 'unavailable' || !count(w.prs.ready) || !count(w.prs.draft)) prs = 'PRs unknown';
  else if (w.prs.ready + w.prs.draft === 0) prs = 'no open PRs';
  else prs = [w.prs.ready > 0 ? plural(w.prs.ready, 'PR') : null, w.prs.draft > 0 ? plural(w.prs.draft, 'draft') : null].filter(Boolean).join(' + ');
  const moved = typeof w.movedAt === 'number' && Number.isFinite(w.movedAt) && Number.isFinite(w.now) ? ` · moved ${ago(w.now - w.movedAt)} ago` : '';
  return capped(`- ${w.you ? 'You' : personName(w.name)}: ${runs}, ${prs}${moved}`);
}

/** A count a reply adds after its lines. */
export type CountLine = { n: number; what: 'more-runs' | 'elsewhere' | 'unread' | 'unchecked' | 'more-people' };
export function renderCountLine(c: CountLine): string | null {
  if (!count(c.n) || c.n === 0) return null;
  switch (c.what) {
    case 'more-runs': return `And ${plural(c.n, 'more run')}.`;
    case 'elsewhere': return `${plural(c.n, 'more run')} in other channels.`;
    case 'unread': return `${plural(c.n, 'run')} BB could not read just now.`;
    case 'unchecked': return `${plural(c.n, 'older run')} not checked.`;
    case 'more-people': return `And ${plural(c.n, 'more person', 'more people')}.`;
  }
}
