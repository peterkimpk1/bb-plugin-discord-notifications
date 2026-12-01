import { convertInline, plainText, type InlineContext } from './inline.ts';
import { POLICY } from './limits.ts';
import type { Align, Block, ListItem } from './markdown.ts';
import { scrub } from './safety.ts';

/**
 * Renders parsed blocks as Discord Markdown units. A unit is never split: a
 * code fence, one top-level list item, a table segment. `sep` joins it to the
 * unit before it, and `keepWithNext` keeps a heading with what follows.
 */
export interface Unit {
  text: string;
  sep: '\n' | '\n\n';
  keepWithNext: boolean;
}

export interface RenderContext {
  inline: InlineContext;
  /** Largest unit the packer can place; tables split their rows to fit it. */
  budget: number;
}

/** Widest aligned table that still reads on a phone before rows become a list. */
const TABLE_MAX_WIDTH = 64;
const WIDE = /[ᄀ-ᅟ⺀-꓏가-힣豈-﫿︰-﹏＀-｠￠-￦]|\p{Extended_Pictographic}/u;

export function renderUnits(blocks: Block[], ctx: RenderContext): Unit[] {
  const units: Unit[] = [];
  for (const block of blocks) {
    if (block.type === 'list') {
      block.items.forEach((item, index) => units.push({
        text: renderItem(item, marker(block, index), ctx),
        sep: index === 0 ? '\n\n' : '\n',
        keepWithNext: false,
      }));
      continue;
    }
    if (block.type === 'table') {
      tableUnits(block, ctx).forEach((text, index) => units.push({ text, sep: index === 0 ? '\n\n' : '\n', keepWithNext: false }));
      continue;
    }
    const text = renderBlock(block, ctx, { nested: false, inQuote: false });
    if (text) units.push({ text, sep: '\n\n', keepWithNext: block.type === 'heading' });
  }
  return units;
}

interface Place { nested: boolean; inQuote: boolean }

function renderBlock(block: Block, ctx: RenderContext, place: Place): string {
  switch (block.type) {
    case 'heading': {
      const words = plainText(block.text, ctx.inline);
      if (!words) return '';
      // Discord renders #, ## and ###; deeper headings, and headings inside lists or quotes, become bold.
      return block.level <= 3 && !place.nested && !place.inQuote
        ? `${'#'.repeat(block.level)} ${convertInline(block.text, ctx.inline)}`
        : `**${words}**`;
    }
    case 'paragraph':
      return convertInline(block.text, ctx.inline).trim();
    case 'code':
      return fence(block.lang, block.text);
    case 'visual':
      return visual(block.lang, block.text, ctx);
    case 'list':
      return block.items.map((item, index) => renderItem(item, marker(block, index), ctx)).join('\n');
    case 'quote': {
      const inner = block.blocks.map(b => renderBlock(b, ctx, { nested: place.nested, inQuote: true })).filter(Boolean).join('\n');
      // Discord has one quote level, so a quote inside a quote is flattened.
      return place.inQuote ? inner : inner.split('\n').map(line => `> ${line}`.trimEnd()).join('\n');
    }
    case 'table':
      return tableUnits(block, ctx).join('\n');
    case 'html':
      return html(block.text, ctx);
    case 'directive':
      return directive(block.name, block.attrs);
    case 'rule':
      return '';
  }
}

function marker(list: Extract<Block, { type: 'list' }>, index: number): string {
  return list.ordered ? `${list.start + index}.` : '-';
}

function renderItem(item: ListItem, mark: string, ctx: RenderContext): string {
  const pad = ' '.repeat(mark.length + 1);
  const box = item.task === 'open' ? '☐ ' : item.task === 'done' ? '☑ ' : '';
  const rendered = item.blocks.map(b => renderBlock(b, ctx, { nested: true, inQuote: false })).filter(Boolean);
  const leadsWithText = item.blocks[0]?.type === 'paragraph';
  const first = leadsWithText ? rendered.shift() ?? '' : '';
  const [head = '', ...rest] = first.split('\n');
  const lines = [`${mark} ${box}${head}`.trimEnd(), ...rest.map(line => pad + line)];
  for (const body of rendered) lines.push(...body.split('\n').map(line => (line ? pad + line : '')));
  return lines.join('\n');
}

/** A fenced block. A fence inside the code is broken with a zero-width space so it cannot close early. */
export function fence(lang: string, text: string): string {
  const safeLang = /^[\w+#.-]{1,20}$/.test(lang) ? lang : '';
  const body = text.replace(/```/g, '`​``').replace(/\n+$/, '');
  return `\`\`\`${safeLang}\n${body}\n\`\`\``;
}

function displayWidth(text: string): number {
  let width = 0;
  for (const ch of text) width += WIDE.test(ch) ? 2 : 1;
  return width;
}

function pad(text: string, width: number, align: Align): string {
  const gap = Math.max(0, width - displayWidth(text));
  if (align === 'right') return ' '.repeat(gap) + text;
  if (align === 'center') return ' '.repeat(Math.floor(gap / 2)) + text + ' '.repeat(Math.ceil(gap / 2));
  return text + ' '.repeat(gap);
}

/**
 * A table becomes an aligned code block, split between rows with the header
 * repeated. A table too wide for a phone becomes one list item per row.
 */
function tableUnits(table: Extract<Block, { type: 'table' }>, ctx: RenderContext): string[] {
  const header = table.header.map(cell => plainText(cell, ctx.inline));
  const rows = table.rows.map(row => row.map(cell => plainText(cell, ctx.inline)));
  const widths = header.map((cell, c) => Math.max(displayWidth(cell), 3, ...rows.map(row => displayWidth(row[c] ?? ''))));
  const total = widths.reduce((sum, w) => sum + w, 0) + 2 * (widths.length - 1);
  if (total > TABLE_MAX_WIDTH) {
    return table.rows.map(row => {
      const [lead = '', ...others] = row.map(cell => convertInline(cell, ctx.inline).replace(/\n/g, ' ').trim());
      const pairs = others.map((value, c) => (value ? `${header[c + 1] || `Column ${c + 2}`}: ${value}` : '')).filter(Boolean);
      return `- **${plainText(lead, ctx.inline) || '(blank)'}**${pairs.length ? ` — ${pairs.join(' · ')}` : ''}`;
    });
  }
  const line = (cells: string[]) => cells.map((cell, c) => pad(cell, widths[c]!, table.align[c] ?? null)).join('  ').trimEnd();
  const head = [line(header), widths.map(w => '-'.repeat(w)).join('  ')];
  const segments: string[] = [];
  let body: string[] = [];
  const flush = () => { segments.push(fence('', [...head, ...body].join('\n'))); body = []; };
  for (const row of rows) {
    const next = line(row);
    if (body.length > 0 && fence('', [...head, ...body, next].join('\n')).length > ctx.budget) flush();
    body.push(next);
  }
  if (body.length > 0 || segments.length === 0) flush();
  return segments;
}

function stripTags(markup: string): string {
  return markup
    .replace(/<(script|style)\b[\s\S]*?(?:<\/\1\s*>|$)/gi, '')
    .replace(/<!--[\s\S]*?(?:-->|$)/g, '')
    .replace(/<summary[^>]*>([\s\S]*?)<\/summary>/gi, '\n**$1**')
    .replace(/<li\b[^>]*>/gi, '\n- ')
    .replace(/<\/?(?:p|div|tr|ul|ol|table|section|details|article|header|footer|h[1-6]|pre|blockquote)\b[^>]*>/gi, '\n')
    .replace(/<t[dh]\b[^>]*>/gi, ' ');
}

function html(markup: string, ctx: RenderContext): string {
  return convertInline(stripTags(markup), ctx.inline)
    .split('\n').map(line => line.trim()).join('\n')
    .replace(/\n{3,}/g, '\n\n').trim();
}

const TEXT_KEYS = /^(?:title|heading|label|text|description|summary|caption|content|body|value|message)$/i;

function jsonText(value: unknown, out: string[], depth = 0): void {
  if (depth > 12 || out.length > 200) return;
  if (Array.isArray(value)) { for (const v of value) jsonText(v, out, depth + 1); return; }
  if (value && typeof value === 'object') {
    for (const [key, v] of Object.entries(value)) {
      if (typeof v === 'string' && TEXT_KEYS.test(key)) out.push(v);
      else if (typeof v === 'number' && TEXT_KEYS.test(key)) out.push(String(v));
      else jsonText(v, out, depth + 1);
    }
  }
}

/**
 * A BB view becomes its text version when that is short, or a one-line note. JSON strings are
 * decoded here, after the source was redacted, so each one is scrubbed again before markup
 * characters are dropped (dropping `_` first would hide a token from the credential patterns).
 */
function visual(lang: string, source: string, ctx: RenderContext): string {
  let words: string[] = [];
  try {
    jsonText(JSON.parse(source), words);
  } catch {
    words = stripTags(source).replace(/<[^>]*>/g, ' ').split('\n');
  }
  const text = words.map(w => scrub(w.replace(/&nbsp;/g, ' '), ctx.inline.bbHosts).replace(/[ \t]+/g, ' ').trim()).filter(Boolean).join('\n')
    .replace(/[`*_~|<>[\]]/g, '');
  const kind = lang === 'app' ? 'an app view' : 'an interactive view';
  if (!text || text.length > POLICY.visualTextMax) return `-# ${kind[0]!.toUpperCase()}${kind.slice(1)} was left out; it only displays in BB.`;
  return [`-# Text version of ${kind}:`, ...text.split('\n').map(line => `> ${line}`)].join('\n');
}

function directive(name: string, attrs: Record<string, string>): string {
  if (name === 'task') {
    const key = attrs.key ?? '';
    return /^[A-Z][A-Z0-9]{0,9}-\d{1,7}$/.test(key) ? `Task **${key}**` : '';
  }
  if (name === 'inline-vis') return '-# A visual was left out; it only displays in BB.';
  return '';
}
