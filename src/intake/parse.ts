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
/** A quotation in double quotes, straight or curly, on one line: a title or a message quoted, not words of the request. */
const QUOTED = /"[^"\n]*"|\u201c[^\u201d\n]*\u201d/g;
/** What code, bracketed and quoted text become: one token that points at something and says nothing. */
const TAKEN_OUT = '\u241f';
/**
 * A word: letters only, with nothing around it but the punctuation and the Markdown emphasis a
 * sentence carries. Whatever holds a digit, a dot, a slash, a colon, `@`, `#` or a
 * bracket is a reference, a link, a mention, a tag, an emoji or a name: none of them is a word,
 * however it is spelled.
 */
const WORD = /^[("'\u2018*_~|]*(\p{L}[\p{L}\p{M}]*(?:['\u2019-][\p{L}\p{M}]+)*)[)'\u2019*_~|.,:;!?\u2026]*$/u;
/** Who or what a message is addressed to or tagged with, and what only decorates it: a mention, a hashtag, an emoji, punctuation. */
const ASIDE = /^(?:<[@#][!&]?\d+>|<a?:\w+:\d+>|@[\w.-]+|#\p{L}[\w-]*|:[\w+-]+:|[^\p{L}\p{N}\u241f]+)$/u;
/** A token ends a clause: what follows it starts afresh. */
const CLAUSE_END = /[.,:;!?\u2026\u2013\u2014-]$/u;

const words = (list: string) => new Set(list.split(/\s+/).filter(Boolean));
/**
 * Words that say what to do: verbs as a request uses them, in the form an instruction has (`fix`,
 * not `fixed` or `fixing`). The list is closed. A request whose only verb is not here is answered
 * as a dry run that says so.
 */
const INSTRUCTIONS = words(`
  add adjust align allow allowlist analyse analyze annotate apply assert attach automate avoid backfill backport backup begin bind bisect break bring
  bump calculate cancel capture center centralise centralize centre check clarify clean cleanup clear clone close coerce collapse combine compare
  complete compress compute configure confirm connect consolidate constrain consume continue convert copy correct cover create crop cut darken
  debounce decode decouple decrease decrypt dedupe deduplicate defer define delete denylist deprecate derive describe design detach detect diagnose
  dim disable disconnect dismiss dispatch do doublecheck downgrade drop edit elevate emit empty enable encode encrypt enforce enlarge enqueue enrich
  ensure enumerate escape evaluate examine exclude execute expand expire explain explore export expose extend extract fade fetch figure fill filter
  find finish fix flatten flip flush fold follow format freeze generate get give grant group guard halt handle harden hide highlight hoist hydrate
  identify ignore implement import improve include increase indent infer init initialise initialize inject inline insert inspect install instrument
  integrate intercept invalidate invert investigate invoke isolate join keep kill land lift lighten limit lint list load localise localize lock look
  loosen lower make map mark measure memoise memoize migrate minify mock modernise modernize move mute nest normalise normalize notify nudge
  obfuscate observe omit optimise optimize override overwrite paginate parse persist pin polish populate port prefetch prepare prepend preserve
  prevent prioritise prioritize profile promote propagate protect provide prune purge put raise randomise randomize rebase rebuild recheck recolor
  recompute redact redesign redo reduce refactor refresh regenerate reindex reject relax reload relocate remap remind remove rename render reopen
  reorder reorganise reorganize repair repeat replace replay reproduce requeue require reroute rerun reschedule rescue resend reserve reset resize
  resolve respect restart restore restrict restructure restyle resume resync retain retest rethink retire retrieve retry reuse reveal reverse revert
  review revise revisit rewire rework rewrite rollback rotate sanitise sanitize save scaffold scope secure seed select send separate serialise
  serialize serve set settle sharpen shorten show shrink shuffle silence simplify skip slow smooth soften sort specify speed spin split squash
  stabilise stabilize stagger standardise standardize start stop store streamline strengthen stretch strip stub style subscribe substitute summarise
  summarize suppress surface suspend swap switch sync teach tell terminate throttle throw tidy tighten toggle tokenise tokenize trace transform
  translate traverse treat triage trim truncate try tune turn tweak unbind unblock uncomment underline undo unescape unfold unhide unify uninstall
  unlink unlock unmount unmute unpack unpin unregister unset unskip unsubscribe untangle untrack unwrap update upgrade use validate vary verify
  virtualise virtualize wait wake walk warm warn weigh widen wire wrap write`);
/** Words that say something is wanted, wherever they stand: `PR 47 needs a rebase`, `the padding should be 12px`. */
const WANTED = words('need needs should must want wants');
/**
 * Words that are an instruction (`build the importer`) and just as often the name of a thing
 * (`build 4471`, `check run`, `open pull requests`). One counts as an instruction only where it is
 * not naming: not straight before a number, a key, a link, code or the name of a thing, and not as
 * a heading with a colon or a comma after it.
 */
const EITHER = words(`
  alert archive audit batch benchmark branch build bundle call cap change chunk comment commit count debug delay deploy diff display document
  download draft duplicate embed exit file flag focus force fork forward gate hook issue label launch link log loop mask match merge mirror monitor
  name note offset open order package pad pass patch pause pick pipe plan poll pop position post prefix print process prompt proxy pull push queue
  quote rank reach release report request return roll round route run sample scale scan schedule scroll seal search share shift shim ship sign slice
  snap snapshot source space stack stash stream tag tail tap target test tie touch track transfer trigger upload zoom`);
/** The second word of a two-word name whose first word is an instruction word: `pull request`, `check run`, `fix version`, `use case`. */
const COMPOUNDS: Record<string, Set<string>> = Object.fromEntries(Object.entries({
  pull: 'request', merge: 'request commit queue conflict', change: 'request log set list', check: 'run suite', request: 'id number',
  test: 'run case suite plan failure report log job result output coverage', build: 'log number id job pipeline failure artifact step run', run: 'id number log',
  release: 'note branch tag candidate version pipeline job build', commit: 'message hash sha id log range', deploy: 'log job pipeline key preview',
  issue: 'tracker number id link comment', branch: 'name', tag: 'name', log: 'file line entry output', report: 'id number',
  review: 'comment request thread board app queue cycle', fix: 'version', update: 'request', upgrade: 'guide path', get: 'request', delete: 'request',
  use: 'case', design: 'review doc system spec token', close: 'button icon',
}).map(([first, seconds]) => [first, words(seconds)]));
/** A number standing alone, as it is written when it points at something: `47`, `#47`, `(#47)`, `2.3.1`, `47.` */
const NUMBER = /^[#\u2116([{"'*_~|]*\p{N}+(?:[.,:/\p{Pd}\u2212]\p{N}+)*[)\]}"'*_~|.,;:!?\u2026]*$/u;
/** Words that add nothing to a request: after `review #47`, `please` does not make `47` a count of anything. */
const COURTESY = words('please pls plz thanks thank thx ty now today asap');
/**
 * The names of things a message can point at: what a tracker, a repository, a pipeline or a chat
 * holds, and where they live. Before an instruction word, one makes it part of a name
 * (`pull request review`). Singular; `singular` reads the plural.
 */
const THINGS = words(`
  pull request pullrequest pr mr merge issue ticket task subtask bug defect commit changeset changelist cl revision rev ref sha hash code
  epic story card incident alert branch tag release version build run job pipeline workflow deployment patch diff check suite
  link url page doc document file log screenshot image attachment thread message comment channel line item entry row id number
  github gitlab bitbucket jira linear discord slack bb ci repo repository`);
/**
 * Words that make the word after them a thing and not an instruction: `the fix`, `a review`,
 * `latest build`, `for review`. Articles, possessives, describing words and prepositions.
 */
const BEFORE_A_NAME = words(`
  a an the this that these those my our your their his her its no some any each every another other same both all
  new old latest last first next previous current recent final initial nightly daily weekly quick small big major minor
  failed broken opened closed merged draft open stale flaky red green related linked original duplicate ready
  failing passing pending awaiting missing incoming outstanding existing remaining upcoming ongoing blocking
  for in under of on at with by from about per via after before during until since without`);
const singular = (word: string) => { const w = word.toLowerCase().replace(/['\u2019]s$/, ''); return [w, w.replace(/s$/, ''), w.replace(/es$/, ''), w.replace(/ies$/, 'y')]; };
const isThing = (word: string) => word.split('-').every(part => singular(part).some(form => THINGS.has(form)));

/**
 * Whether a parsed request (`Parsed.text`, specifiers already removed) says what to do. It is read
 * apart from the classifier, so its confidence alone never makes a start out of `@someone #chore`,
 * `NM-9 #chore`, a link or `pull request #47 #chore`.
 *
 * The rule says what must be there, not which spellings of a reference to take out: the text holds
 * a word of `WANTED`, or at least one instruction word used as an instruction. An instruction word
 * is a word of `INSTRUCTIONS` or `EITHER`, as written there. Only words are looked at: code, quotations,
 * bracketed text, links, mentions, tags, emoji, numbers and keys are not words, so no way of writing
 * a reference makes one. An instruction word is not used as an instruction, and does not count, when
 * it is part of a name:
 *
 * - the word or reference straight before it makes it one: an article, a possessive, a describing
 *   word, a preposition, the name of a thing, or a number, key, link or code (`the fix`,
 *   `failing check`, `for review`, `pull request review`, `PR 47 update`). A clause that ended
 *   there does not: `PR 47: fix the tests` asks for something.
 * - it is the name of the number after it, when nothing but a courtesy follows the number
 *   (`fix 3`, `round 2`, `review #47 please`). A number that counts something is not named:
 *   `add 2 tests` asks for something.
 * - it is the first word of a two-word name in `COMPOUNDS` (`pull request`, `fix version`).
 * - it is a word of `EITHER` and names what follows: a number, a key, a link, code or the name of
 *   a thing (`build 4471`, `commit abc1234`, `check run`, `open issues`); or it stands as a
 *   heading, with a colon or a comma after it (`issue: #47`).
 *
 * It is a floor on form, not a judgment of sense, and its lists are closed. It fails towards the
 * dry run: a request with no listed verb in instruction form starts nothing (`the login page is
 * broken`, `open PR 47`), and is told so. What still passes is any text with a listed verb in
 * instruction position, whatever it means (`export job 12`, `PR titled Fix login`).
 */
export function hasRequest(text: string): boolean {
  let rest = text.replace(CODE, ` ${TAKEN_OUT} `).replace(QUOTED, ` ${TAKEN_OUT} `);
  // Innermost first, so a label holding brackets goes whole.
  for (let before = ''; before !== rest;) { before = rest; rest = rest.replace(BRACKETED, ` ${TAKEN_OUT} `); }
  type Token = { raw: string; word: string | null; aside: boolean };
  const tokens: Token[] = rest.split(/\s+/u).filter(Boolean).map(raw => ({ raw, word: WORD.exec(raw)?.[1] ?? null, aside: ASIDE.test(raw) }));
  /** A token that points at something: a number, a key, a link, a path, code, a quotation. */
  const pointsAt = (t: Token | undefined) => !!t && t.word === null && !t.aside;
  return tokens.some((t, i) => {
    if (t.word === null) return false;
    const w = t.word.toLowerCase();
    if (WANTED.has(w)) return true;
    const flat = w.replace(/-/g, '');
    const either = EITHER.has(w);
    if (!either && !INSTRUCTIONS.has(w) && !INSTRUCTIONS.has(flat)) return false;
    const prev = tokens[i - 1];
    if (prev && !CLAUSE_END.test(prev.raw)) {
      if (pointsAt(prev)) return false;
      if (prev.word !== null) {
        const p = prev.word.toLowerCase();
        if (BEFORE_A_NAME.has(p) || isThing(p) || /['\u2019]s$/.test(p)) return false;
      }
    }
    const next = tokens[i + 1];
    if (next && !CLAUSE_END.test(t.raw)) {
      const second = COMPOUNDS[w];
      if (next.word && second && singular(next.word).some(form => second.has(form))) return false;
      if (NUMBER.test(next.raw)) {
        const after = tokens[i + 2];
        if (CLAUSE_END.test(next.raw) || !after?.word || COURTESY.has(after.word.toLowerCase())) return false;
      }
    }
    if (either && next) {
      if (CLAUSE_END.test(t.raw) || pointsAt(next) || (next.word !== null && isThing(next.word))) return false;
    }
    return true;
  });
}

/** The words a learned rule can match: lowercase letters and digits, as in `parseMessage` prose. */
export function proseOf(text: string): string {
  return text.replace(CODE, ' ').toLowerCase();
}

export function phraseIn(phrase: string, text: string): boolean {
  return new RegExp(`(^|[^\\p{L}\\p{N}])${escapeRegExp(phrase)}($|[^\\p{L}\\p{N}])`, 'iu').test(proseOf(text));
}
