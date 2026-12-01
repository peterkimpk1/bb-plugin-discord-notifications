import { classifyLink, neutralizeMentions } from './safety.ts';

/**
 * Inline conversion from BB chat Markdown to Discord Markdown. Code spans are
 * kept verbatim; links that need BB become plain labels; images become their
 * alt text, never a link; HTML is removed; mentions cannot ping.
 *
 * `markdown` output keeps emphasis and links. `plain` output, for code blocks
 * and embed titles, keeps only the words.
 */
export type InlineMode = 'markdown' | 'plain';

export interface InlineContext {
  bbHosts: readonly string[];
}

const OPEN = '';
const CLOSE = '';
const SLOT = /(\d+)/g;

class Slots {
  readonly values: string[] = [];
  put(value: string): string { this.values.push(value); return `${OPEN}${this.values.length - 1}${CLOSE}`; }
  restore(text: string): string {
    let out = text;
    for (let guard = 0; guard < 8 && out.includes(OPEN); guard++) out = out.replace(SLOT, (_m, i: string) => this.values[Number(i)] ?? '');
    return out.replace(/[]/g, '');
  }
}

export function convertInline(text: string, ctx: InlineContext, mode: InlineMode = 'markdown'): string {
  const slots = new Slots();
  return slots.restore(convert(text.replace(/[]/g, ''), ctx, mode, slots, true));
}

/** The visible words of inline Markdown: no markup, no link targets. */
export function plainText(text: string, ctx: InlineContext): string {
  return convertInline(text, ctx, 'plain').replace(/\s+/g, ' ').trim();
}

const ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', '#39': "'" };

function decodeEntities(text: string): string {
  return text.replace(/&(#x[0-9a-f]{1,6}|#\d{1,7}|[a-z]+\d*);/gi, (match, name: string) => {
    const lower = name.toLowerCase();
    if (ENTITIES[lower] !== undefined) return ENTITIES[lower]!;
    if (lower.startsWith('#x')) return safeCodePoint(parseInt(lower.slice(2), 16)) ?? match;
    if (lower.startsWith('#')) return safeCodePoint(Number(lower.slice(1))) ?? match;
    return match;
  });
}

function safeCodePoint(n: number): string | null {
  return Number.isInteger(n) && n > 0 && n <= 0x10ffff && !(n >= 0xd800 && n <= 0xdfff) ? String.fromCodePoint(n) : null;
}

/** Discord masked-link targets cannot hold spaces, brackets or parentheses. */
function encodeTarget(url: string): string {
  return url.replace(/[ ()<>[\]]/g, ch => `%${ch.charCodeAt(0).toString(16).toUpperCase().padStart(2, '0')}`);
}

function looksLikeUrl(text: string): boolean {
  return /:\/\//.test(text) || /^(?:www\.)?[a-z0-9-]+(?:\.[a-z0-9-]+)+(?:\/\S*)?$/i.test(text.trim());
}

function baseName(target: string): string {
  const path = target.replace(/^file:\/\//i, '').replace(/[?#].*$/, '').replace(/:\d+(?::\d+)?$/, '');
  const name = path.split(/[\\/]/).filter(Boolean).pop() ?? '';
  return name.length > 0 && name.length <= 80 ? name : 'local file';
}

/** A link whose label is already converted. Returns final text. */
function link(label: string, target: string, ctx: InlineContext, mode: InlineMode): string {
  const kind = classifyLink(target, ctx.bbHosts);
  const words = label.replace(/\s+/g, ' ').trim();
  if (kind !== 'web') {
    if (words) return words;
    return kind === 'bb' ? 'a BB page' : kind === 'local' ? 'a local page' : baseName(target);
  }
  if (mode === 'plain') return words || target;
  if (!words || looksLikeUrl(words)) return encodeTarget(target);
  return `[${words.replace(/[[\]]/g, '')}](${encodeTarget(target)})`;
}

/** Finds `](dest "title")` after a label that ends at `close`. Returns the target and the end index. */
function destination(text: string, open: number): { target: string; end: number } | null {
  if (text[open] !== '(') return null;
  let i = open + 1;
  while (text[i] === ' ') i++;
  let target = '';
  if (text[i] === '<') {
    const end = text.indexOf('>', i);
    if (end < 0 || text.slice(i, end).includes('\n')) return null;
    target = text.slice(i + 1, end);
    i = end + 1;
  } else {
    let depth = 0;
    const start = i;
    for (; i < text.length; i++) {
      const ch = text[i]!;
      if (ch === '\\') { i++; continue; }
      if (/\s/.test(ch)) break;
      if (ch === '(') depth++;
      if (ch === ')') { if (depth === 0) break; depth--; }
    }
    target = text.slice(start, i);
  }
  while (text[i] === ' ') i++;
  const quote = text[i];
  if (quote === '"' || quote === "'") {
    const end = text.indexOf(quote, i + 1);
    if (end < 0) return null;
    i = end + 1;
    while (text[i] === ' ') i++;
  }
  if (text[i] !== ')') return null;
  return { target: target.replace(/\\([()])/g, '$1'), end: i + 1 };
}

function closingBracket(text: string, open: number): number {
  let depth = 0;
  for (let i = open; i < text.length; i++) {
    const ch = text[i]!;
    if (ch === '\\') { i++; continue; }
    if (ch === '[') depth++;
    if (ch === ']') { depth--; if (depth === 0) return i; }
    if (ch === '\n' && text[i + 1] === '\n') return -1;
  }
  return -1;
}

function codeSpanEnd(text: string, start: number): { end: number; run: number } | null {
  let run = 0;
  while (text[start + run] === '`') run++;
  for (let i = start + run; i < text.length;) {
    if (text[i] !== '`') { i++; continue; }
    let close = 0;
    while (text[i + close] === '`') close++;
    if (close === run) return { end: i + close, run };
    i += close;
  }
  return null;
}

function attribute(tag: string, name: string): string {
  const m = new RegExp(`\\s${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s>]+))`, 'i').exec(tag);
  return m ? (m[1] ?? m[2] ?? m[3] ?? '') : '';
}

function convert(text: string, ctx: InlineContext, mode: InlineMode, slots: Slots, links: boolean): string {
  let out = '';
  let i = 0;
  while (i < text.length) {
    const ch = text[i]!;

    if (ch === '\\' && i + 1 < text.length && /[!-/:-@[-`{-~]/.test(text[i + 1]!)) {
      out += mode === 'plain' ? text[i + 1] : slots.put(text.slice(i, i + 2));
      i += 2;
      continue;
    }

    if (ch === '`') {
      const span = codeSpanEnd(text, i);
      if (span) {
        const body = text.slice(i + span.run, span.end - span.run);
        out += mode === 'plain' ? slots.put(body.trim()) : slots.put(text.slice(i, span.end));
        i = span.end;
        continue;
      }
      let run = 0;
      while (text[i + run] === '`') run++;
      out += slots.put(mode === 'plain' ? '' : '\\`'.repeat(run));
      i += run;
      continue;
    }

    if ((ch === '[' || (ch === '!' && text[i + 1] === '[')) && links) {
      const image = ch === '!';
      const open = image ? i + 1 : i;
      const close = closingBracket(text, open);
      const dest = close > 0 ? destination(text, close + 1) : null;
      if (dest) {
        const label = convert(text.slice(open + 1, close), ctx, mode, slots, false);
        if (image) {
          // Screenshots are uploaded, never linked: an inline image keeps only its alt text.
          const alt = slots.restore(label).replace(/\s+/g, ' ').trim();
          out += slots.put(alt ? `(image: ${alt})` : '(image)');
        } else {
          out += slots.put(link(slots.restore(label), dest.target, ctx, mode));
        }
        i = dest.end;
        continue;
      }
    }

    if (ch === '<') {
      const auto = /^<([a-z][a-z0-9+.-]{1,31}:[^\s<>]*)>/i.exec(text.slice(i));
      if (auto) {
        out += links ? slots.put(link('', auto[1]!, ctx, mode)) : slots.put(auto[1]!);
        i += auto[0].length;
        continue;
      }
      const comment = /^<!--[\s\S]*?(?:-->|$)/.exec(text.slice(i));
      if (comment) { i += comment[0].length; continue; }
      const tag = /^<\/?([A-Za-z][A-Za-z0-9-]*)(?:\s[^<>]*)?\/?>/.exec(text.slice(i));
      if (tag) {
        const name = tag[1]!.toLowerCase();
        if (name === 'br') out += '\n';
        else if (name === 'img') {
          const alt = attribute(tag[0], 'alt').trim();
          out += slots.put(alt ? `(image: ${alt})` : '(image)');
        }
        i += tag[0].length;
        continue;
      }
    }

    const bare = links && (i === 0 || !/[\w/]/.test(text[i - 1]!)) ? /^https?:\/\/[^\s<>"'`]+/i.exec(text.slice(i)) : null;
    if (bare) {
      let url = bare[0];
      while (/[.,;:!?'"\])}*_~]$/.test(url)) {
        if (url.endsWith(')') && (url.match(/\(/g)?.length ?? 0) >= (url.match(/\)/g)?.length ?? 0)) break;
        url = url.slice(0, -1);
      }
      out += slots.put(link('', url, ctx, mode));
      i += url.length;
      continue;
    }

    const thread = /^@thread:thr_[A-Za-z0-9]+(?:#msg=\d+)?/.exec(text.slice(i));
    if (thread && (i === 0 || !/\w/.test(text[i - 1]!))) {
      out += slots.put('a BB thread');
      i += thread[0].length;
      continue;
    }

    out += ch;
    i++;
  }
  return finishText(out, mode, slots);
}

/** Rules for the text between code spans and links, which are already in slots. */
function finishText(text: string, mode: InlineMode, slots: Slots): string {
  let out = neutralizeMentions(decodeEntities(text));
  if (mode === 'plain') {
    return out.replace(/\*\*|__|~~|\|\|/g, '').replace(/(^|\s)[*_](?=\S)|(?<=\S)[*_](?=\s|$)/g, '$1');
  }
  out = out.replace(/(^|[^A-Za-z0-9_\\])__(?=[^\s_])([\s\S]*?[^\s_\\])__(?![A-Za-z0-9_])/g, '$1**$2**');
  out = out.replace(/\|\|/g, () => slots.put('\\|\\|'));
  return out.replace(/(^|\n)([ \t]*)-#/g, (_m, start: string, lead: string) => `${start}${lead}${slots.put('\\-#')}`);
}
