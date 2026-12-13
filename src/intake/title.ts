import { TASK_KEY } from './tasks.ts';

/**
 * The name a Discord request goes by (Peter, 2026-12-13): the Discord thread the bot opens under it
 * and the BB thread a start makes. It says what the request asks for, in the request's own words:
 * its first sentence without greetings, mentions, links, code or tags, at most eight words, in
 * sentence case, with the task key at the end when it names one. A request too thin to name (under
 * three words left) is named by those words and its channel; one with no words left, by its channel
 * alone. No name is ever made of a number the plugin chose.
 */
export const TITLE_MAX = 60;
const WORDS_MAX = 8;
const WORDS_MIN = 3;

/** Words a request opens with before what it asks: greetings, politeness and asking. */
const OPENERS = [
  'hey', 'hi', 'hello', 'yo', 'ok', 'okay', 'so', 'um', 'please', 'pls', 'plz', 'kindly', 'just', 'also', 'quickly',
  'can you', 'could you', 'would you', 'will you', 'can u', 'could u', 'can we', 'could we', 'can someone', 'could someone',
  'i want you to', 'i need you to', "i'd like you to", 'i would like you to', 'i want to', 'i need to', 'i would like to', "i'd like to",
  'we need to', 'we should', 'need to', 'need you to', 'go ahead and', "let's", 'lets', 'help me', 'help us',
];
/** Words a request ends with after what it asks. */
const CLOSERS = ['please', 'pls', 'plz', 'thanks', 'thank you', 'thx', 'ty', 'asap', 'for me', 'for us'];
/** Words a cut title does not end on. */
const DANGLING = new Set('a an the to and or of for with in on at by from is are so but as into when if'.split(' '));
/**
 * A word that is a link, a path, an address, a query or a key rather than a word: a name never carries
 * one, whether or not the seal knew its shape. The labels the seal writes in their place go too.
 */
const NOT_A_WORD = /[/\\?=&@]|^\w[\w-]*\.[a-z]{2,}\b|^[\w+-]{25,}$/i;
const SEAL_LABEL = /\[(?:redacted|BB link|local link|local file)\]/gi;

const phrase = (list: string[]) => new RegExp(`^(?:${list.map(w => w.replace(/[.*+?^${}()|[\]\\']/g, m => `\\${m}`)).join('|')})\\b[\\s,:!-]*`, 'i');
const OPENER = phrase(OPENERS);
const CLOSER = new RegExp(`[\\s,]*\\b(?:${CLOSERS.join('|')})[\\s.!?]*$`, 'i');

/** A trailing tag: `#work`, or a `key:` specifier such as `task:NM-12`. */
const TAG = /^(?:#[\p{L}\p{N}_-]+|[a-z]+:\S*)$/iu;

/** The request's words, cleaned of everything that is not what it asks for. */
export function titleWords(text: string): string[] {
  let t = text
    .replace(/```[\s\S]*?(?:```|$)/g, ' ')
    .replace(/`([^`\n]*)`/g, '$1')
    .replace(/<a?:[\w~]+:\d+>/g, ' ')
    .replace(/<(?:@[!&]?|#)\d+>/g, ' ')
    .replace(/<t:\d+(?::\w)?>/g, ' ')
    .replace(/<?[a-z][\w+.-]*:\/\/\S+>?/gi, ' ')
    .replace(SEAL_LABEL, ' ')
    .replace(/(^|\s)#dry(?=\s|$)/gi, ' ')
    .replace(/[*_~|>]+/g, ' ')
    .replace(/[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u2028-\u202e\u2060-\u2064\ufeff]/g, ' ');
  // The first line with words, then its first sentence.
  const line = t.split(/\n/).map(l => l.replace(/^\s*(?:[-+]|\d+[.)])\s+/, '').trim()).find(l => /[\p{L}\p{N}]/u.test(l)) ?? '';
  t = (line.split(/(?<=[.!?])\s+/)[0] ?? '').trim();
  let words = t.split(/\s+/).filter(w => w && !NOT_A_WORD.test(w.replace(/[.,;:!?)"']+$/, '')));
  while (words.length && TAG.test(words[words.length - 1]!)) words.pop();
  t = words.join(' ');
  for (let before = ''; before !== t;) { before = t; t = t.replace(OPENER, '').replace(CLOSER, '').trim(); }
  t = t.replace(/[\s.,:;!?-]+$/, '');
  words = t.split(/\s+/).filter(w => /[\p{L}\p{N}]/u.test(w));
  return words;
}

/**
 * The Discord name for a title its run was given later in BB (by the run or by someone in BB): its
 * words cleaned as a request's are, so no link, path, mention or key the run wrote reaches Discord.
 * Null when fewer than two words are left, and the thread keeps the name it has.
 */
export function runName(title: string): string | null {
  const words = titleWords(title);
  if (words.length < 2) return null;
  const out: string[] = [];
  for (const w of words) { if ([...out, w].join(' ').length > 100) break; out.push(w); }
  const name = out.join(' ');
  return name.charAt(0).toUpperCase() + name.slice(1);
}

/** The name of a request; `channel` is the Discord channel's name, `task` a task key it names. */
export function requestTitle(r: { text: string; channel: string; task: string | null }): string {
  const key = r.task && TASK_KEY.test(r.task) ? ` (${r.task})` : '';
  const room = TITLE_MAX - key.length;
  const channel = `#${r.channel.replace(/[^\p{L}\p{N}_-]+/gu, '-').replace(/^-+|-+$/g, '').slice(0, 30) || 'channel'}`;
  let words = titleWords(r.text);
  words = words.slice(0, WORDS_MAX);
  while (words.length > 1 && DANGLING.has(words[words.length - 1]!.toLowerCase())) words.pop();
  const fit = (parts: string[], tail: string) => {
    const out = [...parts];
    while (out.length > 1 && `${out.join(' ')}${tail}`.length > room) out.pop();
    const head = out.join(' ');
    return `${head.length + tail.length > room ? head.slice(0, Math.max(1, room - tail.length - 1)).trimEnd() + '…' : head}${tail}`;
  };
  const sentence = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);
  const thin = words.length < WORDS_MIN;
  if (words.length === 0) return `Request in ${channel}${key}`;
  if (thin) return `${sentence(fit(words, ` in ${channel}`))}${key}`;
  return `${sentence(fit(words, ''))}${key}`;
}
