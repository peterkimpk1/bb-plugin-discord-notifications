/**
 * The message grammar, typed from memory in Discord:
 *
 *   fix the stale runway scroll #ui-small model:opus effort:max task:NM-3163 #dry
 *
 * - `#<work>` picks a work type: a registry work key (`#chore`) or one of the channel's keywords (`#css`).
 * - `#dry` (or `#dry-run`) classifies and replies without starting work.
 * - `seat:`, `model:`, `effort:`, `project:`, `task:` and `work:` take one value each.
 * Anything inside `code` or a ``` block is never read as a specifier.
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
  /** A `#<work>` or `#<keyword>` hashtag was given. `work:` is not a hashtag. */
  tagged: boolean;
  /** Tokens the grammar refuses. Any problem refuses the message. */
  problems: string[];
}

const CODE = /```[\s\S]*?(?:```|$)|`[^`\n]*`/g;
const KEY_VALUE = /^([A-Za-z]+):(\S+)$/;
const VALUE = /^[A-Za-z0-9._-]{1,64}$/;

function escapeRegExp(s: string) { return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'); }

export function parseMessage(raw: string, context: { workKeys: string[]; keywords: KeywordHit[] }): Parsed {
  const spec: Specifier = { dry: false };
  let tagged = false;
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

  // Split into code and prose so specifiers are only read from prose.
  let last = 0;
  const pieces: { code: boolean; text: string }[] = [];
  for (const m of raw.matchAll(CODE)) {
    if (m.index! > last) pieces.push({ code: false, text: raw.slice(last, m.index) });
    pieces.push({ code: true, text: m[0] });
    last = m.index! + m[0].length;
  }
  if (last < raw.length) pieces.push({ code: false, text: raw.slice(last) });

  for (const piece of pieces) {
    if (piece.code) { kept.push(piece.text); continue; }
    const out = piece.text.split(/(\s+)/).map(token => {
      if (!token.trim()) return token;
      const bare = token.replace(/[,.;!?)]+$/, '');
      const lower = bare.toLowerCase();
      if (lower === '#dry' || lower === '#dry-run' || lower === '#dryrun') { spec.dry = true; return ''; }
      if (bare.startsWith('#') && bare.length > 1) {
        const tag = lower.slice(1);
        if (context.workKeys.includes(tag)) { tagged = true; set('work', tag, 'tag'); return ''; }
        const keyword = keywordByWord.get(tag);
        if (keyword) { tagged = true; set('work', keyword.work, 'keyword'); return ''; }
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
  return { text, spec, keywordHits, tagged, problems: [...new Set(problems)] };
}

/** Anything in square brackets: a Markdown link's label, or a placeholder the sealer left where a link or a secret was. */
const BRACKETED = /\[[^[\]]*\]/g;
/** What code and bracketed text become: a token of its own that is a reference and not a word. */
const TAKEN_OUT = '\u241f';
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
/** Two-word labels, read as one: `pull request #47`, `merge requests 4 and 5`. */
const LABEL_PAIRS: Record<string, Set<string>> = { pull: words('request requests'), merge: words('request requests') };

/**
 * Whether a parsed request (`Parsed.text`, specifiers already removed) holds at least one word of
 * the sender's own. That is the whole floor: it does not ask whether the words are an instruction,
 * a title or a complaint, so `Login fix` passes as it would typed into BB. It is read apart from
 * the classifier, so its confidence alone never makes a start out of `@someone #chore` or a link.
 *
 * What is not a word of the sender's own:
 * - a tag or a mention, an emoji, punctuation;
 * - code, and anything in square brackets (a link's label, or where the sealer removed a link);
 * - a reference token: any token that is not letters only (`#47`, `47`, `NM-9`, `owner/repo#47`,
 *   `#47–#49`, `v2`, a link, a path), and 7 to 40 hex digits (a commit id);
 * - a label beside a reference: a run of the words in `LABELS` and `LABEL_PAIRS` that touches a
 *   reference token on either side (`PR 47`, `pull requests #47 and #48`, `#47 on GitHub`);
 * - the one word straight before a number standing alone, whatever the word: it is the number's
 *   name (`nm 9`, `widget 47`), and joins the run of labels before it.
 *
 * A label that touches no reference is a word (`commit the fixtures`, `release`), and so is any
 * other word that does not stand straight before a number (`widget PR 47`, `set the limit to 30`).
 */
export function hasRequest(text: string): boolean {
  let rest = text.replace(CODE, ` ${TAKEN_OUT} `);
  // Innermost first, so a label holding brackets goes whole.
  for (let before = ''; before !== rest;) { before = rest; rest = rest.replace(BRACKETED, ` ${TAKEN_OUT} `); }
  // 'word', 'label' or 'reference' for each token that is read; mentions, tags and punctuation are read past.
  const kinds: ('word' | 'label' | 'reference')[] = [];
  let pairFirst: string | null = null;
  for (const raw of rest.split(/\s+/u)) {
    if (!raw || ASIDE.test(raw)) continue;
    const word = WORD.exec(raw)?.[1]?.toLowerCase();
    if (word === undefined || SHA.test(word)) {
      // A number standing alone takes the word straight before it as its name.
      if (NUMBER.test(raw) && kinds[kinds.length - 1] === 'word') kinds[kinds.length - 1] = 'label';
      kinds.push('reference'); pairFirst = null; continue;
    }
    // The second word of a two-word label makes the first one a label too.
    if (pairFirst && LABEL_PAIRS[pairFirst]!.has(word)) { kinds[kinds.length - 1] = 'label'; kinds.push('label'); pairFirst = null; continue; }
    kinds.push(LABELS.has(word) ? 'label' : 'word');
    pairFirst = word in LABEL_PAIRS ? word : null;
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
