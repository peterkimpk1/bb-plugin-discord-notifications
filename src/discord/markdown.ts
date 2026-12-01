/**
 * A small block parser for BB chat Markdown: GitHub-flavoured Markdown plus
 * BB's `inline-vis`, `ui` and `app` fences and `::name{…}` directives. It
 * recognises the blocks the Discord converter needs and keeps inline text raw;
 * `inline.ts` converts inline text.
 */

export type Align = 'left' | 'center' | 'right' | null;

export type Block =
  | { type: 'heading'; level: number; text: string }
  /** Inline Markdown; line breaks are kept. */
  | { type: 'paragraph'; text: string }
  | { type: 'code'; lang: string; text: string }
  /** A BB `inline-vis`, `ui` or `app` fence: an interactive view Discord cannot show. */
  | { type: 'visual'; lang: string; text: string }
  | { type: 'list'; ordered: boolean; start: number; items: ListItem[] }
  | { type: 'quote'; blocks: Block[] }
  | { type: 'table'; align: Align[]; header: string[]; rows: string[][] }
  | { type: 'html'; text: string }
  | { type: 'directive'; name: string; attrs: Record<string, string> }
  | { type: 'rule' };

export interface ListItem {
  /** `open` for `[ ]`, `done` for `[x]`, null for a plain item. */
  task: 'open' | 'done' | null;
  blocks: Block[];
}

const VISUAL_LANGS = new Set(['inline-vis', 'ui', 'app']);
/** Deeper nesting is read as text, so hostile input cannot exhaust the stack. */
const MAX_DEPTH = 16;

export function parseMarkdown(source: string): Block[] {
  const lines = source.replace(/\r\n?/g, '\n').split('\n')
    .map(line => line.replace(/^[ \t]+/, lead => lead.replace(/\t/g, '    ')));
  return parseLines(lines, 0);
}

const FENCE_OPEN = /^( {0,3})(`{3,}|~{3,})(.*)$/;
const HEADING = /^ {0,3}(#{1,6})(?:[ \t]+(.*?))?[ \t]*$/;
const RULE = /^ {0,3}(?:(?:\*[ \t]*){3,}|(?:-[ \t]*){3,}|(?:_[ \t]*){3,})$/;
const QUOTE = /^ {0,3}> ?(.*)$/;
const DIRECTIVE = /^ {0,3}::([A-Za-z][\w-]*)(?:\[[^\]]*\])?(?:\{(.*)\})?[ \t]*$/;
const TABLE_DELIM = /^ {0,3}\|?[ \t]*:?-+:?[ \t]*(?:\|[ \t]*:?-+:?[ \t]*)*\|?[ \t]*$/;
const SETEXT = /^ {0,3}(=+|-+)[ \t]*$/;
const HTML_BLOCK_TAGS = new Set(['address', 'article', 'aside', 'blockquote', 'details', 'dialog', 'div', 'dl', 'fieldset',
  'figcaption', 'figure', 'footer', 'form', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'header', 'hr', 'li', 'main', 'nav', 'ol',
  'p', 'pre', 'script', 'section', 'style', 'summary', 'table', 'tbody', 'td', 'tfoot', 'th', 'thead', 'tr', 'ul']);

const isBlank = (line: string) => /^[ \t]*$/.test(line);
const indentOf = (line: string) => /^ */.exec(line)![0].length;

interface Marker { indent: number; ordered: boolean; bullet: string; start: number; contentOffset: number; rest: string }

function listMarker(line: string): Marker | null {
  const m = /^( {0,3})([-+*]|(\d{1,9})([.)]))( +|$)(.*)$/.exec(line);
  if (!m) return null;
  const [, lead, marker, digits, delim, spaces, rest] = m;
  if (!digits && RULE.test(line)) return null;
  const indent = lead!.length;
  const gap = spaces!.length === 0 || spaces!.length > 4 ? 1 : spaces!.length;
  return {
    indent, ordered: !!digits, bullet: digits ? delim! : marker!, start: digits ? Number(digits) : 1,
    contentOffset: indent + marker!.length + gap,
    rest: spaces!.length > 4 ? ' '.repeat(spaces!.length - 1) + rest! : rest!,
  };
}

function fenceOpen(line: string) {
  const m = FENCE_OPEN.exec(line);
  if (!m) return null;
  const [, indent, fence, info] = m;
  if (fence![0] === '`' && info!.includes('`')) return null;
  return { indent: indent!.length, fence: fence!, lang: info!.trim().split(/\s+/)[0] ?? '' };
}

function htmlBlockStart(line: string): 'comment' | 'block' | 'lone' | null {
  const trimmed = line.replace(/^ {0,3}/, '');
  if (trimmed.startsWith('<!--')) return 'comment';
  const tag = /^<\/?([A-Za-z][A-Za-z0-9-]*)(?=[\s/>]|$)/.exec(trimmed);
  if (tag && HTML_BLOCK_TAGS.has(tag[1]!.toLowerCase())) return 'block';
  // Any other complete tag alone on its line starts an HTML block, but cannot interrupt a paragraph.
  if (/^<\/?[A-Za-z][A-Za-z0-9-]*(?:\s[^<>]*)?\/?>[ \t]*$/.test(trimmed)) return 'lone';
  return null;
}

function splitRow(line: string): string[] {
  let row = line.trim();
  if (row.startsWith('|')) row = row.slice(1);
  if (row.endsWith('|') && !row.endsWith('\\|')) row = row.slice(0, -1);
  const cells: string[] = [];
  let cell = '';
  let ticks = 0;
  for (let i = 0; i < row.length; i++) {
    const ch = row[i]!;
    if (ch === '\\' && row[i + 1] === '|') { cell += '|'; i++; continue; }
    if (ch === '`') {
      let run = 0;
      while (row[i + run] === '`') run++;
      ticks = ticks === 0 ? run : ticks === run ? 0 : ticks;
      cell += '`'.repeat(run);
      i += run - 1;
      continue;
    }
    if (ch === '|' && ticks === 0) { cells.push(cell.trim()); cell = ''; continue; }
    cell += ch;
  }
  cells.push(cell.trim());
  return cells;
}

function tableAt(lines: string[], i: number): { header: string[]; align: Align[] } | null {
  const head = lines[i];
  const delim = lines[i + 1];
  if (head === undefined || delim === undefined || !head.includes('|') || !TABLE_DELIM.test(delim)) return null;
  const header = splitRow(head);
  const align = splitRow(delim).map((cell): Align => {
    const left = cell.startsWith(':');
    const right = cell.endsWith(':');
    return left && right ? 'center' : right ? 'right' : left ? 'left' : null;
  });
  return header.length === align.length ? { header, align } : null;
}

/** True when `line` begins a block that ends a paragraph. */
function interrupts(lines: string[], i: number): boolean {
  const line = lines[i]!;
  if (fenceOpen(line) || HEADING.test(line) || QUOTE.test(line) || RULE.test(line) || DIRECTIVE.test(line)) return true;
  const html = htmlBlockStart(line);
  if (html === 'comment' || html === 'block') return true;
  const marker = listMarker(line);
  if (marker && marker.rest.trim() !== '' && (!marker.ordered || marker.start === 1)) return true;
  return tableAt(lines, i) !== null;
}

function parseAttrs(raw: string | undefined): Record<string, string> {
  const attrs: Record<string, string> = {};
  if (!raw) return attrs;
  for (const m of raw.matchAll(/([A-Za-z][\w-]*)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'}]+))/g)) {
    attrs[m[1]!] = m[2] ?? m[3] ?? m[4] ?? '';
  }
  return attrs;
}

function parseLines(lines: string[], depth: number): Block[] {
  const blocks: Block[] = [];
  let i = 0;
  while (i < lines.length) {
    const line = lines[i]!;
    if (isBlank(line)) { i++; continue; }

    if (depth >= MAX_DEPTH) {
      const text: string[] = [];
      while (i < lines.length && !isBlank(lines[i]!)) text.push(lines[i++]!.trim());
      blocks.push({ type: 'paragraph', text: text.join('\n') });
      continue;
    }

    const fence = fenceOpen(line);
    if (fence) {
      const body: string[] = [];
      i++;
      while (i < lines.length) {
        const close = /^ {0,3}(`{3,}|~{3,})[ \t]*$/.exec(lines[i]!);
        if (close && close[1]![0] === fence.fence[0] && close[1]!.length >= fence.fence.length) { i++; break; }
        body.push(lines[i]!.replace(new RegExp(`^ {0,${fence.indent}}`), ''));
        i++;
      }
      const lang = fence.lang.toLowerCase();
      blocks.push(VISUAL_LANGS.has(lang)
        ? { type: 'visual', lang, text: body.join('\n') }
        : { type: 'code', lang: fence.lang, text: body.join('\n') });
      continue;
    }

    const heading = HEADING.exec(line);
    if (heading) {
      const text = (heading[2] ?? '').replace(/(?:^|[ \t]+)#+$/, '').trim();
      blocks.push({ type: 'heading', level: heading[1]!.length, text });
      i++;
      continue;
    }

    if (RULE.test(line)) { blocks.push({ type: 'rule' }); i++; continue; }

    const directive = DIRECTIVE.exec(line);
    if (directive) {
      blocks.push({ type: 'directive', name: directive[1]!, attrs: parseAttrs(directive[2]) });
      i++;
      continue;
    }

    if (QUOTE.test(line)) {
      const inner: string[] = [];
      while (i < lines.length) {
        const quoted = QUOTE.exec(lines[i]!);
        if (quoted) { inner.push(quoted[1]!); i++; continue; }
        // Lazy continuation of a quoted paragraph.
        const last = inner[inner.length - 1];
        if (last !== undefined && !isBlank(last) && !isBlank(lines[i]!) && !interrupts(lines, i)) { inner.push(lines[i]!.trim()); i++; continue; }
        break;
      }
      blocks.push({ type: 'quote', blocks: parseLines(inner, depth + 1) });
      continue;
    }

    const marker = listMarker(line);
    if (marker) {
      const items: ListItem[] = [];
      while (i < lines.length) {
        const m = listMarker(lines[i]!);
        if (!m || m.ordered !== marker.ordered || m.bullet !== marker.bullet) break;
        const itemLines = [m.rest];
        i++;
        while (i < lines.length) {
          const next = lines[i]!;
          if (isBlank(next)) {
            let j = i;
            while (j < lines.length && isBlank(lines[j]!)) j++;
            if (j < lines.length && indentOf(lines[j]!) >= m.contentOffset) {
              for (; i < j; i++) itemLines.push('');
              continue;
            }
            break;
          }
          if (indentOf(next) >= m.contentOffset) { itemLines.push(next.slice(m.contentOffset)); i++; continue; }
          const last = itemLines[itemLines.length - 1]!;
          if (!isBlank(last) && !interrupts(lines, i) && !listMarker(next)) { itemLines.push(next.trim()); i++; continue; }
          break;
        }
        let task: ListItem['task'] = null;
        const box = /^\[([ xX])\](?:[ \t]+|$)(.*)$/.exec(itemLines[0]!);
        if (box) { task = box[1] === ' ' ? 'open' : 'done'; itemLines[0] = box[2]!; }
        items.push({ task, blocks: parseLines(itemLines, depth + 1) });
        let j = i;
        while (j < lines.length && isBlank(lines[j]!)) j++;
        const following = j < lines.length ? listMarker(lines[j]!) : null;
        if (following && following.ordered === marker.ordered && following.bullet === marker.bullet) { i = j; continue; }
        break;
      }
      blocks.push({ type: 'list', ordered: marker.ordered, start: marker.start, items });
      continue;
    }

    const table = tableAt(lines, i);
    if (table) {
      i += 2;
      const rows: string[][] = [];
      while (i < lines.length && !isBlank(lines[i]!) && lines[i]!.includes('|')
        && !fenceOpen(lines[i]!) && !QUOTE.test(lines[i]!) && !HEADING.test(lines[i]!)) {
        const cells = splitRow(lines[i]!);
        rows.push(table.header.map((_, c) => cells[c] ?? ''));
        i++;
      }
      blocks.push({ type: 'table', header: table.header, align: table.align, rows });
      continue;
    }

    const html = htmlBlockStart(line);
    if (html) {
      const body: string[] = [];
      if (html === 'comment') {
        while (i < lines.length) {
          body.push(lines[i]!);
          if (lines[i++]!.includes('-->')) break;
        }
      } else {
        while (i < lines.length && !isBlank(lines[i]!)) body.push(lines[i++]!);
      }
      blocks.push({ type: 'html', text: body.join('\n') });
      continue;
    }

    const text: string[] = [line.trim()];
    i++;
    let setext = 0;
    while (i < lines.length && !isBlank(lines[i]!)) {
      const under = SETEXT.exec(lines[i]!);
      if (under) { setext = under[1]![0] === '=' ? 1 : 2; i++; break; }
      if (interrupts(lines, i)) break;
      text.push(lines[i]!.trim());
      i++;
    }
    // A trailing backslash or two spaces is a hard break; Discord shows every newline, so keep them all.
    const joined = text.map(t => t.replace(/(?:\\| {2,})$/, '')).join('\n');
    blocks.push(setext ? { type: 'heading', level: setext, text: joined.replace(/\n/g, ' ') } : { type: 'paragraph', text: joined });
  }
  return blocks;
}
