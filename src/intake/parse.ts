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
/**
 * A name followed by a number: a task key in any spelling (`NM-9`, `nm 9`, `nm9`, `NM_9`), an
 * issue, a pull request, a page. It points at something; it does not say what to do.
 */
const NUMBERED = /\p{L}[\p{L}\p{N}]*[\s\p{Cf}\p{Pd}\u2212_#]*\p{N}+/gu;
/**
 * A word of a request: letters only, two at least, with nothing around it but the punctuation and
 * the Markdown emphasis a sentence carries. Whatever holds a digit, a dot, a slash, a colon, `@`,
 * `#` or a bracket is a reference, a link, a mention, a tag, an emoji or a name: none of them is a
 * word, however it is spelled.
 */
const WORD = /^[("'\u201c\u2018*_~|]*\p{L}[\p{L}\p{M}]+(?:['\u2019-][\p{L}\p{M}]+)*[)"'\u201d\u2019*_~|.,!?;\u2026]*$/u;

/**
 * Whether a parsed request (`Parsed.text`, specifiers already removed) says what to do in words of
 * its own: at least one word is left once code, bracketed labels and numbered names are taken out.
 * It is read apart from the classifier, so its confidence alone never makes a start out of
 * `@someone #chore`, `NM-9 #chore` or a link. A word is defined by what it is made of, not by a
 * list of the references it is not, so a new spelling of a link does not become a request.
 *
 * It is a floor, not a judgment: `please` is a word. Whether the words ask for something sensible
 * is the run's to say.
 */
export function hasRequest(text: string): boolean {
  let rest = text.replace(CODE, ' 0 ');
  // Innermost first, so a label holding brackets goes whole. What is left of a link stays one token.
  for (let before = ''; before !== rest;) { before = rest; rest = rest.replace(BRACKETED, '0'); }
  return rest.replace(NUMBERED, '0').split(/\s+/u).some(token => WORD.test(token));
}

/** The words a learned rule can match: lowercase letters and digits, as in `parseMessage` prose. */
export function proseOf(text: string): string {
  return text.replace(CODE, ' ').toLowerCase();
}

export function phraseIn(phrase: string, text: string): boolean {
  return new RegExp(`(^|[^\\p{L}\\p{N}])${escapeRegExp(phrase)}($|[^\\p{L}\\p{N}])`, 'iu').test(proseOf(text));
}
