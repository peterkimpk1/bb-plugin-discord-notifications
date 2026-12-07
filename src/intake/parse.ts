/**
 * The message grammar, typed from memory in Discord:
 *
 *   fix the stale runway scroll #ui-small model:opus effort:max task:NM-3163
 *
 * Tags stand at the end of the message and are read nowhere else. The message is split on
 * whitespace, and the tags are the unbroken run of tokens at its end that are each, whole, one of:
 * - `#<work>`: a registry work key (`#chore`) or one of the channel's keywords (`#css`);
 * - `seat:`, `model:`, `effort:`, `project:`, `task:` or `work:` with one value in that key's form;
 * - `#dry`, `#dry-run` or `#dryrun`;
 * - a mention of a work-type role that counts (`<@&id>`, `context.roles`, `countedWork`): that work's tag, as `#<work>`.
 * Read backwards from the last token, the run ends at the first token that is none of these: a
 * word, a tag with anything written against it (`#chore.`, `#chore[notes](link)`), or a key with a
 * value it cannot have. Everything before the run is the request as typed, and nothing in it is
 * read as a tag. The parser does not read Markdown: a link, brackets and code are text like any
 * other, and none of them hides or makes a tag.
 *
 * What makes a start less likely counts wherever it stands, whatever it is written against:
 * - `#dry`, `#dry-run` or `#dryrun` anywhere makes the message a dry run (`asksDry`);
 * - a key the channel ceiling owns (`mode:`, `pr:`, `deploy:` and the rest) anywhere is refused;
 * - a work tag or a specifier key before the run is listed in `Parsed.misplaced`. It was not read,
 *   so the message asked for something by name that it would not get, and nothing is started from it.
 *   So is a work-type role (`context.roles`) mentioned anywhere but among the mentions the message
 *   opens with, where it addresses the bot and names nothing, and the run of tags, where it is the
 *   tag: as `@<work>`. It is found by its id (`<@&id>`) wherever it stands, whatever touches it.
 * A key is the word and its colon, whatever follows: `project:other`, `project: other` and a bare
 * `project:` are all the key. A key with a space after its colon is not a whole tag, so the run
 * ends there.
 *
 * There is one text: the sealed one. The seal can take out the link a `#dry` or a key stood in, so
 * the bot starts no run from a message the seal changed (`BotStore.unchanged`); what is read here
 * is then what the sender typed.
 *
 * What the grammar refuses is said by the key and in fixed words (`problems`, `misplaced`). No
 * value and no token of the message is repeated: a reply, a log line and the ledger's outcome are
 * made from these strings.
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
  /** The request: everything before the run of tags at the end, as typed. This is what the classifier reads. */
  text: string;
  spec: Specifier;
  /** Channel keywords found in the request text; hints only. */
  keywordHits: KeywordHit[];
  /**
   * A `#<work>` or `#<keyword>` hashtag was given, in the run of tags at the end or before it
   * (`misplaced`). `work:` is not a hashtag.
   */
  tagged: boolean;
  /** What the grammar refuses. Any problem refuses the message. */
  problems: string[];
  /**
   * Work tags (`#chore`) and specifier keys (`project:`) that stand before the run of tags at the
   * end, where nothing is read. In the plugin's own words: a registry key, a channel keyword or a
   * key of the grammar, never the text typed after it.
   */
  misplaced: string[];
}

const CODE = /```[\s\S]*?(?:```|$)|`[^`\n]*`/g;
const KEY_VALUE = /^([A-Za-z]+):(\S+)$/;
const VALUE = /^[A-Za-z0-9._-]{1,64}$/;
const DRY_TAGS = new Set(['#dry', '#dry-run', '#dry_run', '#dryrun']);
/** `#dry` or `#dryrun` wherever it stands: after anything, and before anything but a letter or a digit. `#dry-run` and `#dry_run` are `#dry` with more after it. */
const DRY = /#dry(?![\p{L}\p{N}])|#dryrun(?![\p{L}\p{N}])/iu;
/**
 * A key of `keys` and its colon, wherever they stand but inside a longer word, whatever follows the
 * colon: a value, a space and then a value (`project: other`), or nothing.
 */
const keyed = (keys: readonly string[]) => new RegExp(`(?<![\\p{L}\\p{N}_])(${keys.join('|')}):`, 'giu');
const CEILING = keyed(CEILING_KEYS);
const SPECIFIER = keyed(SPEC_KEYS);

function escapeRegExp(s: string) { return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'); }

/**
 * Whether the text asks for a dry run: `#dry`, `#dry-run`, `#dry_run` or `#dryrun`, in any case,
 * anywhere. It counts inside a link, a title, brackets, code or another token, and whatever is
 * written against it, as long as no letter or digit follows straight after (`#drywall` is another
 * word). When a message could be read either way, it is a dry run.
 */
export function asksDry(text: string): boolean {
  return DRY.test(text);
}

const ROLE_MENTION = /^<@&(\d{1,20})>$/;
/** The mentions of users and roles a message opens with, and the space between them. */
const OPENING = /^(?:\s*<@[!&]?\d{1,20}>)*/;

export function parseMessage(raw: string, context: { workKeys: string[]; keywords: KeywordHit[]; roles?: Record<string, string> }): Parsed {
  const roles = context.roles ?? {};
  const spec: Specifier = { dry: asksDry(raw) };
  let tagged = false;
  const problems: string[] = [];
  const keywordByWord = new Map(context.keywords.map(k => [k.word.toLowerCase(), k]));

  const set = (key: SpecKey, value: string, from?: Specifier['workFrom']) => {
    const prior = spec[key];
    if (prior !== undefined && prior.toLowerCase() !== value.toLowerCase()) {
      problems.push(`${key}: is given twice with two values; give it once`);
      return;
    }
    spec[key] = value;
    if (key === 'work' && from) spec.workFrom = from;
  };
  /** What a whole token is as a tag, or null when it is not one: nothing is trimmed from it and nothing in it is skipped. */
  const tagOf = (token: string): { key: SpecKey; value: string; from?: Specifier['workFrom'] } | 'dry' | null => {
    const lower = token.toLowerCase();
    if (DRY_TAGS.has(lower)) return 'dry';
    const role = ROLE_MENTION.exec(token)?.[1];
    if (role !== undefined) {
      const work = Object.hasOwn(roles, role) ? roles[role]! : undefined;
      return work !== undefined && context.workKeys.includes(work) ? { key: 'work', value: work, from: 'tag' } : null;
    }
    if (token.startsWith('#')) {
      const tag = lower.slice(1);
      if (context.workKeys.includes(tag)) return { key: 'work', value: tag, from: 'tag' };
      const keyword = keywordByWord.get(tag);
      return keyword ? { key: 'work', value: keyword.work, from: 'keyword' } : null;
    }
    const kv = KEY_VALUE.exec(token);
    const key = kv?.[1]!.toLowerCase() as SpecKey | undefined;
    if (!kv || !SPEC_KEYS.includes(key!) || !VALUE.test(kv[2]!)) return null;
    if (key === 'task') {
      const upper = kv[2]!.toUpperCase();
      return TASK_KEY.test(upper) ? { key, value: upper } : null;
    }
    return key === 'work' ? { key, value: kv[2]!.toLowerCase(), from: 'tag' } : { key: key!, value: kv[2]!.toLowerCase() };
  };

  // The run of tags at the end: read backwards from the last token, to the first that is not a whole tag.
  const tokens = [...raw.matchAll(/\S+/g)];
  let first = tokens.length;
  while (first > 0 && tagOf(tokens[first - 1]![0]) !== null) first--;
  for (const token of tokens.slice(first)) {
    const tag = tagOf(token[0]);
    if (tag && tag !== 'dry') {
      // A hashtag that names work, as against `work:`, is how a message says it is meant for the bot (`tagged`).
      if (token[0].startsWith('#') || token[0].startsWith('<@&')) tagged = true;
      set(tag.key, tag.value, tag.from);
    }
  }
  const head = raw.slice(0, first < tokens.length ? tokens[first]!.index : raw.length);

  // Before the run nothing is read as a tag. What would have been one is refused or reported.
  for (const m of head.matchAll(CEILING)) problems.push(`a message cannot set ${m[1]!.toLowerCase()}; the channel ceiling decides it`);
  // The token the run ended on, when it is a key of the grammar with a value the key cannot have.
  const ended = first > 0 ? KEY_VALUE.exec(tokens[first - 1]![0]) : null;
  if (ended && (SPEC_KEYS as readonly string[]).includes(ended[1]!.toLowerCase())) {
    const key = ended[1]!.toLowerCase();
    const value = ended[2]!;
    // Named by its key only: the value is the message's, and it is not repeated.
    if (!VALUE.test(value)) problems.push(`${key}: has a value I cannot read`);
    else if (key === 'task') problems.push('task: has a value that is not a task key like NM-123');
  }
  const misplaced: string[] = [];
  const names = [...new Set([...context.workKeys, ...keywordByWord.keys()])].filter(Boolean);
  if (names.length) {
    const hashtag = new RegExp(`(?<![\\p{L}\\p{N}_])#(${names.map(escapeRegExp).join('|')})(?![\\p{L}\\p{N}_-])`, 'giu');
    for (const m of head.matchAll(hashtag)) misplaced.push(`#${m[1]!.toLowerCase()}`);
  }
  for (const m of head.matchAll(SPECIFIER)) misplaced.push(`${m[1]!.toLowerCase()}:`);
  // A work-type role between the opening mentions and the run of tags, found by its id in the text
  // itself, so no punctuation against it hides it.
  const opened = OPENING.exec(raw)![0].length;
  const run = first < tokens.length ? tokens[first]!.index : raw.length;
  for (const [id, work] of Object.entries(roles)) {
    if (!context.workKeys.includes(work)) continue;
    const mention = `<@&${id}>`;
    for (let at = raw.indexOf(mention); at !== -1; at = raw.indexOf(mention, at + 1)) {
      if (at + mention.length > opened && at < run) { misplaced.push(`@${work}`); break; }
    }
  }

  const text = head.replace(/[ \t]+\n/g, '\n').replace(/[ \t]{2,}/g, ' ').trim();
  const prose = text.replace(CODE, ' ');
  const keywordHits: KeywordHit[] = [];
  for (const k of context.keywords) {
    const re = new RegExp(`(^|[^\\p{L}\\p{N}])${escapeRegExp(k.word)}($|[^\\p{L}\\p{N}])`, 'iu');
    if (re.test(prose)) keywordHits.push({ word: k.word, work: k.work });
  }
  const placed = [...new Set(misplaced)];
  return { text, spec, keywordHits, tagged: tagged || placed.some(m => m.startsWith('#')), problems: [...new Set(problems)], misplaced: placed };
}

/**
 * A word: letters only, with nothing around them but brackets, quote marks, backticks, the
 * punctuation and the Markdown emphasis a sentence carries (`[fix]`, `"fix"`, `` `fix` ``). Whatever
 * holds a digit, a dot, a slash, a colon, `@`, `#` or `_` inside it is not a word, however it is
 * spelled or wrapped.
 */
/**
 * What may stand against a word or a number and is no part of it: a bracket, a quote mark, a
 * backtick or Markdown emphasis before it, and those and a sentence's punctuation after it. One
 * pair of classes for every matcher below, so whatever is read past around a word is read past
 * around a reference too.
 */
const OPENER = /[(\[{<"'`\u201c\u2018\u00ab*_~|]/.source;
const CLOSER = /[)\]}>"'`\u201d\u2019\u00bb*_~|.,:;!?\u2026]/.source;
const OPEN = `${OPENER}*`;
const CLOSE = `${CLOSER}*`;
const WORD = new RegExp(`^${OPEN}(${/\p{L}[\p{L}\p{M}]*(?:['\u2019-][\p{L}\p{M}]+)*/u.source})${CLOSE}$`, 'u');
/** A mention, a tag, an emoji, or punctuation alone. It is no word and no reference: it is read past. */
const ASIDE = /^(?:<[@#][!&]?\d+>|<a?:\w+:\d+>|@[\w.-]+|#\p{L}[\w-]*|:[\w+-]+:|[^\p{L}\p{N}]+)$/u;
/**
 * A number standing alone, as it is written when it points at something: `47`, `#47`, `(#47)`,
 * `2.3.1`, `#47-#49`, and the same inside anything a word may be wrapped in (`«47»`, `“47”]`).
 */
const NUMBER = new RegExp(`^(?:${OPENER}|[#\\u2116])*${/\p{N}+(?:[.,:/\p{Pd}\u2212]#?\p{N}+)*/u.source}${CLOSE}$`, 'u');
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
const HEAD = new RegExp(`^${OPEN}(${/\p{L}[\p{L}\p{M}]*/u.source})`, 'u');
/** The letters a token that is not a word ends with: `pull` in `#47:pull`. */
const TAIL = new RegExp(`${/[^\p{L}\p{M}](\p{L}[\p{L}\p{M}]*)/u.source}${CLOSE}$`, 'u');

/**
 * Whether a parsed request (`Parsed.text`: the message before its run of tags) holds at least one word of
 * the sender's own. That is the whole floor: it does not ask what kind of sentence the words make,
 * so `Login fix` passes as it would typed into BB. It is read apart from the classifier, so its
 * confidence alone never makes a start out of `@someone #chore` or a link.
 *
 * The text is read as it was typed, token by token between spaces. Nothing is taken out of it
 * first: a link's label, brackets and code are the sender's text like the rest, and a word in one
 * is a word, with the bracket, quote mark or backtick against it read past (`[fix]`,
 * `` `Fix login` ``). A reference is no word however it is wrapped (`[#47]`, `` `NM-9` ``).
 *
 * A label the seal wrote (`[local link]`, `[redacted]`) is read like any other text. It needs no
 * rule here: the bot starts no run from a message the seal changed.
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
  // 'word', 'label' or 'reference' for each token that is read; mentions, tags and punctuation are read past.
  const kinds: ('word' | 'label' | 'reference')[] = [];
  let pairFirst: string | null = null;
  for (const raw of text.split(/\s+/u)) {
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
