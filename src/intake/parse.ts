/**
 * The message grammar, typed from memory in Discord:
 *
 *   fix the stale runway scroll #ui-small model:opus effort:max task:NM-3163 #dry
 *
 * - `#<work>` picks a work type: a registry work key (`#chore`) or one of the channel's keywords (`#css`).
 * - `#dry` (or `#dry-run`) classifies and replies without starting work.
 * - `seat:`, `model:`, `effort:`, `project:`, `task:` and `work:` take one value each.
 * Anything inside `code` or a ``` block, in square brackets, or in a link is never read as a tag or
 * a specifier: see `opaqueSpans`.
 * A message cannot set the permission mode, the pull request limit or anything else the channel ceiling owns.
 */
import { TASK_KEY } from './tasks.ts';

export const SPEC_KEYS = ['seat', 'model', 'effort', 'project', 'task', 'work'] as const;
export type SpecKey = typeof SPEC_KEYS[number];
const CEILING_KEYS = ['permission', 'permissions', 'mode', 'ceiling', 'pr', 'merge', 'deploy', 'release', 'production', 'prod', 'cap'];

export interface Specifier {
  seat?: string; model?: string; effort?: string; project?: string; task?: string; work?: string;
  /** How `work` was given: `#ui` or `work:ui` is `tag`; a keyword hashtag is `keyword`. */
  workFrom?: 'tag' | 'keyword';
  dry: boolean;
}
export interface KeywordHit { word: string; work: string }
export interface Parsed {
  /** The request with specifier tokens removed. This is what the classifier reads. */
  text: string;
  spec: Specifier;
  /** Channel keywords found in the request text; hints only. */
  keywordHits: KeywordHit[];
  /** Tokens the grammar refuses. Any problem refuses the message. */
  problems: string[];
}

const CODE = /```[\s\S]*?(?:```|$)|`[^`\n]*`/g;
/**
 * Where the parenthesis that opens at `at` closes, on the same line, or -1 when it does not. After
 * a closing bracket this is a link's destination and title. Parentheses nest, and a title in quotes
 * can hold one: in `(https://… "a) b")` the first `)` closes nothing.
 */
function closingParenthesis(text: string, at: number): number {
  let depth = 0;
  for (let i = at; i < text.length && text[i] !== '\n'; i++) {
    const c = text[i]!;
    if ((c === '"' || c === '\'') && /\s/.test(text[i - 1]!)) {
      // A title: read past it, to the quote that closes it on this line, when there is one.
      const close = text.slice(i + 1).search(c === '"' ? /["\n]/ : /['\n]/);
      if (close !== -1 && text[i + 1 + close] === c) { i += 1 + close; continue; }
    }
    if (c === '(') depth++;
    else if (c === ')' && --depth === 0) return i + 1;
  }
  return -1;
}
/** A link written out where a token starts: `<https://…>`, or a bare `https://…`. */
const WRITTEN_LINK = /(?<![^\s(])(?:<(?:[a-z][a-z0-9+.-]*:\/\/|mailto:|tel:)[^<>\s]*>|[a-z][a-z0-9+.-]*:\/\/\S+)/gi;
/** Stands where a span was taken out. It is no letter, digit, space or bracket. */
const TAKEN_OUT = '\u241f';

/**
 * The spans of a message that quote something or point somewhere else, in order and not
 * overlapping, as [start, end):
 * - code: a ``` block or a `span`;
 * - anything in square brackets, and the parenthesis that follows the closing bracket directly:
 *   a Markdown link whole (label, destination and title), or a placeholder the sealer left;
 * - a link written out where a token starts: `<https://…>` or a bare `https://…`.
 *
 * These are found first, before anything else in the message is read. Nothing inside one is a tag,
 * a specifier or a word of the sender's own: `[see #chore](https://…)` carries no work tag.
 */
function opaqueSpans(raw: string): [number, number][] {
  const spans: [number, number][] = [];
  // What is left to read, with every span found so far blanked, so a bracket in code opens nothing.
  const left = raw.split('');
  const take = (from: number, to: number) => { spans.push([from, to]); left.fill(TAKEN_OUT, from, to); };
  for (const m of raw.matchAll(CODE)) take(m.index, m.index + m[0].length);
  const afterCode = left.join('');
  const open: number[] = [];
  for (let i = 0; i < afterCode.length; i++) {
    if (afterCode[i] === '[') { open.push(i); continue; }
    if (afterCode[i] !== ']' || open.length === 0) continue;
    const destination = afterCode[i + 1] === '(' ? closingParenthesis(afterCode, i + 1) : -1;
    take(open.pop()!, destination === -1 ? i + 1 : destination);
  }
  for (const m of left.join('').matchAll(WRITTEN_LINK)) take(m.index, m.index + m[0].length);
  spans.sort((a, b) => a[0] - b[0]);
  const merged: [number, number][] = [];
  for (const [from, to] of spans) {
    const last = merged[merged.length - 1];
    if (last && from <= last[1]) last[1] = Math.max(last[1], to);
    else merged.push([from, to]);
  }
  return merged;
}

/** The message in pieces: its own text, and the opaque spans between. */
function pieces(raw: string): { opaque: boolean; text: string }[] {
  const out: { opaque: boolean; text: string }[] = [];
  let last = 0;
  for (const [from, to] of opaqueSpans(raw)) {
    if (from > last) out.push({ opaque: false, text: raw.slice(last, from) });
    out.push({ opaque: true, text: raw.slice(from, to) });
    last = to;
  }
  if (last < raw.length) out.push({ opaque: false, text: raw.slice(last) });
  return out;
}
const KEY_VALUE = /^([A-Za-z]+):(\S+)$/;
const VALUE = /^[A-Za-z0-9._-]{1,64}$/;

function escapeRegExp(s: string) { return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'); }

export function parseMessage(raw: string, context: { workKeys: string[]; keywords: KeywordHit[] }): Parsed {
  const spec: Specifier = { dry: false };
  const problems: string[] = [];
  const kept: string[] = [];
  const keywordByWord = new Map(context.keywords.map(k => [k.word.toLowerCase(), k]));

  const set = (key: SpecKey, value: string, from?: Specifier['workFrom']) => {
    const prior = spec[key];
    if (prior !== undefined && prior.toLowerCase() !== value.toLowerCase()) {
      problems.push(`${key} is given twice (${prior} and ${value}); give it once`);
      return;
    }
    spec[key] = value;
    if (key === 'work' && from) spec.workFrom = from;
  };

  // Tags and specifiers are read from the message's own text only. What is opaque is kept as typed.
  const all = pieces(raw);
  for (const [n, piece] of all.entries()) {
    if (piece.opaque) { kept.push(piece.text); continue; }
    const tokens = piece.text.split(/(\s+)/);
    const out = tokens.map((token, i) => {
      if (!token.trim()) return token;
      // A key written straight against what follows it, as in `project:[name](link)` or
      // seat:`name`, has a value that is never read. That is refused, not passed over: the
      // message named a project, a task or a seat and would otherwise run without it.
      const cut = i === tokens.length - 1 && n + 1 < all.length ? /^([A-Za-z]+):$/.exec(token)?.[1]?.toLowerCase() : undefined;
      if (cut !== undefined && CEILING_KEYS.includes(cut)) { problems.push(`a message cannot set ${cut}; the channel ceiling decides it`); return ''; }
      if (cut !== undefined && (SPEC_KEYS as readonly string[]).includes(cut)) {
        problems.push(`${cut}: is followed by code, brackets or a link, which is not a value I can read`);
        return '';
      }
      const bare = token.replace(/[,.;!?)]+$/, '');
      const lower = bare.toLowerCase();
      if (lower === '#dry' || lower === '#dry-run' || lower === '#dryrun') { spec.dry = true; return ''; }
      if (bare.startsWith('#') && bare.length > 1) {
        const tag = lower.slice(1);
        if (context.workKeys.includes(tag)) { set('work', tag, 'tag'); return ''; }
        const keyword = keywordByWord.get(tag);
        if (keyword) { set('work', keyword.work, 'keyword'); return ''; }
        return token;
      }
      const kv = KEY_VALUE.exec(bare);
      if (!kv) return token;
      const key = kv[1]!.toLowerCase();
      const value = kv[2]!;
      if (CEILING_KEYS.includes(key)) {
        problems.push(`a message cannot set ${key}; the channel ceiling decides it`);
        return '';
      }
      if (!(SPEC_KEYS as readonly string[]).includes(key)) return token;
      if (!VALUE.test(value)) { problems.push(`${key}:${value} is not a value I can read`); return ''; }
      if (key === 'task') {
        const upper = value.toUpperCase();
        if (!TASK_KEY.test(upper)) { problems.push(`task:${value} is not a task key like NM-123`); return ''; }
        set('task', upper);
      } else if (key === 'work') {
        set('work', value.toLowerCase(), 'tag');
      } else {
        set(key as SpecKey, value.toLowerCase());
      }
      return '';
    }).join('');
    kept.push(out);
  }

  const text = kept.join('').replace(/[ \t]+\n/g, '\n').replace(/[ \t]{2,}/g, ' ').trim();
  const prose = text.replace(CODE, ' ');
  const keywordHits: KeywordHit[] = [];
  for (const k of context.keywords) {
    const re = new RegExp(`(^|[^\\p{L}\\p{N}])${escapeRegExp(k.word)}($|[^\\p{L}\\p{N}])`, 'iu');
    if (re.test(prose)) keywordHits.push({ word: k.word, work: k.work });
  }
  return { text, spec, keywordHits, problems: [...new Set(problems)] };
}

/**
 * A word: letters only, with nothing around them but the punctuation and the Markdown emphasis a
 * sentence carries. Whatever holds a digit, a dot, a slash, a colon, `@`, `#` or `_` inside it is
 * not a word, however it is spelled.
 */
const WORD = /^[("'\u201c\u2018*_~|]*(\p{L}[\p{L}\p{M}]*(?:['\u2019-][\p{L}\p{M}]+)*)[)"'\u201d\u2019*_~|.,:;!?\u2026]*$/u;
/** A mention, a tag, an emoji, or punctuation alone. It is no word and no reference: it is read past. */
const ASIDE = /^(?:<[@#][!&]?\d+>|<a?:\w+:\d+>|@[\w.-]+|#\p{L}[\w-]*|:[\w+-]+:|[^\p{L}\p{N}\u241f]+)$/u;
/** A number standing alone, as it is written when it points at something: `47`, `#47`, `(#47)`, `2.3.1`, `#47-#49`. */
const NUMBER = /^[#\u2116([{"'*_~|]*\p{N}+(?:[.,:/\p{Pd}\u2212]#?\p{N}+)*[)\]}"'*_~|.,;:!?\u2026]*$/u;
/** A commit id written out: 7 to 40 hex digits and nothing else. */
const SHA = /^[0-9a-f]{7,40}$/i;
const words = (list: string) => new Set(list.split(/\s+/).filter(Boolean));
/**
 * The words that name what a reference points at, and the small words that join references. Beside
 * a reference they are part of it (`PR 47`, `the GitHub issue #47`, `#47 and #48`). Anywhere else
 * they are words like any other. The list is closed and is printed in the skill.
 */
const LABELS = words(`
  pr prs mr mrs pull-request pull-requests merge-request merge-requests issue issues commit commits ticket tickets task tasks bug bugs discussion discussions
  build builds run runs job jobs release releases version versions tag tags branch branches
  sha hash rev revision ref number no id github gitlab repo repository
  the a an this that these those and or to through thru of in on at for from with
`);
/** Two-word labels, read as one: `pull request #47`, `merge requests 4 and 5`. A Map, so no word is a key by inheritance. */
const LABEL_PAIRS = new Map([['pull', words('request requests')], ['merge', words('request requests')]]);
/** The letters a token that is not a word begins with: `request` in `request:#47`, `request,#47` and `request/issue`. */
const HEAD = /^[("'\u201c\u2018*_~|]*(\p{L}[\p{L}\p{M}]*)/u;
/** The letters a token that is not a word ends with: `pull` in `#47:pull`. */
const TAIL = /[^\p{L}\p{M}]([\p{L}][\p{L}\p{M}]*)[)"'\u201d\u2019*_~|.,:;!?\u2026]*$/u;

/**
 * Whether a parsed request (`Parsed.text`, specifiers already removed) holds at least one word of
 * the sender's own. That is the whole floor: it does not ask what kind of sentence the words make,
 * so `Login fix` passes as it would typed into BB. It is read apart from the classifier, so its
 * confidence alone never makes a start out of `@someone #chore` or a link.
 *
 * The opaque spans are taken out first (`opaqueSpans`: code, anything in square brackets, a link
 * whole with its destination and title). Each stands as one reference. Only then are the tokens
 * between spaces read.
 *
 * What is not a word of the sender's own:
 * - a tag or a mention, an emoji, punctuation;
 * - a reference token: any token that is not letters only (`#47`, `47`, `NM-9`, `owner/repo#47`,
 *   `#47–#49`, `v2`, a path), and 7 to 40 hex digits (a commit id). A label written against its
 *   number with no space is one such token, whatever joins them: `PR#47`, `issue:#47`, `PR(#47)`,
 *   `PR,#47`;
 * - a label beside a reference: a run of the words in `LABELS` and `LABEL_PAIRS` that touches a
 *   reference token on either side (`PR 47`, `pull requests #47 and #48`, `#47 on GitHub`). The
 *   second word of a two-word label counts where a reference token begins with it
 *   (`pull request:#47`), and the first where one ends with it (`#47:pull request`);
 * - the one word straight before a number standing alone, whatever the word: it is the number's
 *   name (`nm 9`, `widget 47`), and joins the run of labels before it.
 *
 * A label that touches no reference is a word (`commit the fixtures`, `release`), and so is any
 * other word that does not stand straight before a number (`widget PR 47`, `set the limit to 30`).
 */
export function hasRequest(text: string): boolean {
  const rest = pieces(text).map(p => p.opaque ? ` ${TAKEN_OUT} ` : p.text).join('');
  // 'word', 'label' or 'reference' for each token that is read; mentions, tags and punctuation are read past.
  const kinds: ('word' | 'label' | 'reference')[] = [];
  let pairFirst: string | null = null;
  for (const raw of rest.split(/\s+/u)) {
    if (!raw || ASIDE.test(raw)) continue;
    const last = kinds.length - 1;
    const word = WORD.exec(raw)?.[1]?.toLowerCase();
    if (word === undefined || SHA.test(word)) {
      const head = HEAD.exec(raw)?.[1]?.toLowerCase();
      // The second word of a two-word label, written against what it names, makes the first one a label.
      if (pairFirst && head !== undefined && LABEL_PAIRS.get(pairFirst)!.has(head)) { if (kinds[last] === 'word') kinds[last] = 'label'; }
      // A number standing alone takes the word straight before it as its name.
      else if (NUMBER.test(raw) && kinds[last] === 'word') kinds[last] = 'label';
      kinds.push('reference');
      const tail = word === undefined ? TAIL.exec(raw)?.[1]?.toLowerCase() : undefined;
      pairFirst = tail !== undefined && LABEL_PAIRS.has(tail) ? tail : null;
      continue;
    }
    // The second word of a two-word label makes the first one a label too.
    if (pairFirst && LABEL_PAIRS.get(pairFirst)!.has(word)) {
      if (kinds[last] === 'word') kinds[last] = 'label';
      kinds.push('label'); pairFirst = null; continue;
    }
    kinds.push(LABELS.has(word) ? 'label' : 'word');
    pairFirst = LABEL_PAIRS.has(word) ? word : null;
  }
  // A run of labels is the sender's own words unless a reference stands at one end of it.
  for (let i = 0; i < kinds.length; i++) {
    if (kinds[i] === 'word') return true;
    if (kinds[i] !== 'label') continue;
    let end = i;
    while (kinds[end + 1] === 'label') end++;
    if (kinds[i - 1] !== 'reference' && kinds[end + 1] !== 'reference') return true;
    i = end;
  }
  return false;
}

/** The words a learned rule can match: lowercase letters and digits, as in `parseMessage` prose. */
export function proseOf(text: string): string {
  return text.replace(CODE, ' ').toLowerCase();
}

export function phraseIn(phrase: string, text: string): boolean {
  return new RegExp(`(^|[^\\p{L}\\p{N}])${escapeRegExp(phrase)}($|[^\\p{L}\\p{N}])`, 'iu').test(proseOf(text));
}
