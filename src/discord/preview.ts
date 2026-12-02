import type { Sealer } from '../egress.ts';
import { createHash } from 'node:crypto';
import { formatEvent, webhookCapabilities } from './format.ts';
import type { ChecksSummary, DiscordPayload, Embed, FormatEvent, RunRef, RunStatus, ScreenshotInput } from './types.ts';

/**
 * `preview`: payloads and a page that draws them the way Discord would. It
 * posts nothing. The page replays the payloads in order the way the sender
 * does: a run's first card creates the root, later cards edit it in place,
 * and replies go into the run's thread.
 */
export const PREVIEW_KINDS = ['reply', 'ui', 'status', 'message', 'question', 'stopped', 'completed', 'failed'] as const;
export type PreviewKind = typeof PREVIEW_KINDS[number];

export interface PreviewImage {
  fileName: string;
  contentType: string;
  /** Null when the file could not be read; the formatter then skips it with a note. */
  data: Uint8Array | null;
  alt: string;
}

export interface PreviewInput {
  source: string;
  kind: PreviewKind;
  images: PreviewImage[];
  seal: Sealer;
  /** `forum`: each run is a forum post. `text`: a text channel webhook, with no thread. */
  channel: 'forum' | 'text';
  at: number;
}

export interface PreviewOperation {
  step: number;
  /** What the sender does with this payload. */
  operation: 'create-forum-post' | 'post-in-channel' | 'post-in-thread' | 'edit-root';
  thread: string | null;
  payload: DiscordPayload;
}

const STATUSES: RunStatus[] = ['started', 'working', 'needs_input', 'pr_ready', 'checks_failing', 'merged', 'done', 'failed', 'stopped'];
const LATER_THAN_PR: RunStatus[] = ['pr_ready', 'checks_failing', 'merged', 'done'];

/** `key: value` lines between `---` fences at the top. `status` may repeat. */
export function frontMatter(source: string): { meta: Map<string, string[]>; body: string } {
  const meta = new Map<string, string[]>();
  const m = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?/.exec(source);
  if (!m) return { meta, body: source };
  for (const line of m[1]!.split(/\r?\n/)) {
    const kv = /^([A-Za-z_]+)\s*:\s*(.*)$/.exec(line);
    if (kv) meta.set(kv[1]!.toLowerCase(), [...(meta.get(kv[1]!.toLowerCase()) ?? []), kv[2]!.trim()]);
  }
  return { meta, body: source.slice(m[0].length) };
}

function checks(text: string | undefined): ChecksSummary | null {
  if (!text) return null;
  const n = (word: string) => Number(new RegExp(`(\\d+)\\s*${word}`, 'i').exec(text)?.[1] ?? 0);
  return { passed: n('passed'), failed: n('failed'), pending: n('pending') };
}

export function previewEvents(input: PreviewInput): { events: FormatEvent[]; images: Map<string, Uint8Array>; shots: ScreenshotInput[] } {
  const { meta, body } = frontMatter(input.source);
  const one = (key: string) => meta.get(key)?.[0];
  const run: RunRef = {
    id: 'preview-run', title: one('title') ?? 'Untitled run', taskKey: one('task') ?? null, seat: one('seat') ?? null,
  };
  const images = new Map<string, Uint8Array>();
  const shots: ScreenshotInput[] = input.images.map((img, i) => {
    const ref = img.data ? createHash('sha256').update(img.data).digest('hex') : `unreadable-${i}`;
    if (img.data) images.set(ref, img.data);
    const name = img.fileName.toLowerCase();
    return {
      ref, fileName: img.fileName, contentType: img.contentType, bytes: img.data ? img.data.length : null, alt: img.alt,
      label: /\bbefore\b|[-_]before/.test(name) ? 'before' : /\bafter\b|[-_]after/.test(name) ? 'after' : null,
    };
  });
  const events: FormatEvent[] = [];
  const statusLines = meta.get('status') ?? [];
  for (const line of statusLines) {
    const [name = '', ...summary] = line.split('|');
    const status = name.trim() as RunStatus;
    if (!STATUSES.includes(status)) throw new Error(`Unknown status "${name.trim()}"; use one of ${STATUSES.join(', ')}`);
    const later = LATER_THAN_PR.includes(status);
    events.push({
      kind: 'run.status', run, status, at: input.at,
      pullRequest: later && one('pr') ? { number: Number(/\/pull\/(\d+)/.exec(one('pr')!)?.[1] ?? 0), url: one('pr')!, title: one('pr_title') ?? null } : null,
      checks: later ? checks(one('checks')) : checks(one('checks_before')),
      summary: summary.join('|').trim() || null,
    });
  }
  const text = body.trim();
  switch (input.kind) {
    case 'status':
      if (statusLines.length === 0) throw new Error('A status preview needs at least one "status:" line in the front matter');
      if (text || shots.length) events.push({ kind: 'run.message', run, markdown: text, screenshots: shots, at: input.at });
      break;
    case 'reply':
    case 'ui':
      events.push({ kind: 'run.message', run, markdown: text, screenshots: shots, at: input.at });
      break;
    case 'message':
      events.push({ kind: 'message', title: one('title') ?? null, markdown: text, screenshots: shots, at: input.at });
      break;
    default:
      events.push({ kind: 'alert', alert: input.kind, title: one('title') ?? 'Untitled thread', detail: text, threadId: 'thr_preview', link: null, ping: null, at: input.at });
  }
  return { events, images, shots };
}

/** Replays payloads the way the sender would and names each operation. */
export function previewOperations(input: PreviewInput): { operations: PreviewOperation[]; images: Map<string, Uint8Array> } {
  const { events, images } = previewEvents(input);
  const capabilities = webhookCapabilities(input.channel === 'forum' ? 'forum-post' : 'channel-message');
  const roots = new Map<string, string>();
  const operations: PreviewOperation[] = [];
  events.forEach((event, step) => {
    for (const payload of formatEvent(event, { capabilities, seal: input.seal })) {
      const w = payload.write;
      if (w.kind === 'run-root') {
        const known = roots.has(w.runId);
        roots.set(w.runId, w.threadName);
        operations.push({ step, operation: known ? 'edit-root' : capabilities.runRoot === 'forum-post' ? 'create-forum-post' : 'post-in-channel', thread: w.threadName, payload });
      } else if (w.kind === 'post-in-run') {
        operations.push({ step, operation: 'post-in-thread', thread: roots.get(w.runId) ?? null, payload });
      } else {
        operations.push({ step, operation: 'post-in-channel', thread: null, payload });
      }
    }
  });
  return { operations, images };
}

export function buildPreview(input: PreviewInput, title: string): { json: string; html: string; operations: PreviewOperation[] } {
  const { operations, images } = previewOperations(input);
  const json = `${JSON.stringify({ kind: input.kind, channel: input.channel, operations }, null, 2)}\n`;
  return { json, html: page(title, input, operations, images), operations };
}

// ---------------------------------------------------------------------------
// Drawing. A compact renderer for the Discord Markdown the formatter emits.

const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

function inlineHtml(text: string): string {
  const slots: string[] = [];
  const put = (html: string) => `${slots.push(html) - 1}`;
  let s = text
    .replace(/(`+)([\s\S]*?[^`])\1(?!`)/g, (_m, _t, code: string) => put(`<code>${esc(code.trim())}</code>`))
    .replace(/\\([!-/:-@[-`{-~])/g, (_m, ch: string) => put(esc(ch)))
    .replace(/\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g, (_m, label: string, url: string) => put(`<a href="${esc(url)}" title="${esc(url)}">${esc(label)}</a>`))
    .replace(/https?:\/\/[^\s<>]+/g, url => put(`<a href="${esc(url)}">${esc(url)}</a>`));
  s = esc(s)
    .replace(/\*\*\*(.+?)\*\*\*/g, '<strong><em>$1</em></strong>')
    .replace(/\*\*(.+?)\*\*/g, '<strong>$1</strong>')
    .replace(/__(.+?)__/g, '<u>$1</u>')
    .replace(/(^|[^*\w])\*(?!\s)(.+?)(?<!\s)\*(?!\w)/g, '$1<em>$2</em>')
    .replace(/(^|[^_\w])_(?!\s)(.+?)(?<!\s)_(?!\w)/g, '$1<em>$2</em>')
    .replace(/~~(.+?)~~/g, '<s>$1</s>')
    .replace(/\|\|(.+?)\|\|/g, '<span class="spoiler">$1</span>');
  for (let i = 0; i < 4 && s.includes(''); i++) s = s.replace(/(\d+)/g, (_m, n: string) => slots[Number(n)] ?? '');
  return s;
}

export function discordHtml(markdown: string): string {
  const lines = markdown.split('\n');
  const out: string[] = [];
  let para: string[] = [];
  const flush = () => { if (para.length) { out.push(`<p>${para.map(inlineHtml).join('<br>')}</p>`); para = []; } };
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    const fenceOpen = /^(\s*)```([\w+#.-]*)\s*$/.exec(line);
    if (fenceOpen) {
      flush();
      const body: string[] = [];
      for (i++; i < lines.length && !/^\s*```\s*$/.test(lines[i]!); i++) body.push(lines[i]!.slice(fenceOpen[1]!.length));
      out.push(`<pre${fenceOpen[1] ? ` style="margin-left:${fenceOpen[1].length * 0.5}em"` : ''}><code>${esc(body.join('\n'))}</code></pre>`);
      continue;
    }
    if (!line.trim()) { flush(); continue; }
    const h = /^(#{1,3}) (.+)$/.exec(line);
    if (h) { flush(); out.push(`<h${h[1]!.length}>${inlineHtml(h[2]!)}</h${h[1]!.length}>`); continue; }
    const sub = /^-# (.+)$/.exec(line);
    if (sub) { flush(); out.push(`<div class="subtext">${inlineHtml(sub[1]!)}</div>`); continue; }
    if (/^> ?/.test(line)) {
      flush();
      const quoted: string[] = [];
      for (; i < lines.length && /^> ?/.test(lines[i]!); i++) quoted.push(lines[i]!.replace(/^> ?/, ''));
      i--;
      out.push(`<blockquote>${discordHtml(quoted.join('\n'))}</blockquote>`);
      continue;
    }
    const item = /^(\s*)([-*]|\d+\.) (.*)$/.exec(line);
    if (item) {
      flush();
      const items: { depth: number; ordered: boolean; start: number; html: string }[] = [];
      for (; i < lines.length; i++) {
        const m = /^(\s*)([-*]|\d+\.) (.*)$/.exec(lines[i]!);
        if (m) { items.push({ depth: Math.floor(m[1]!.length / 2), ordered: /\d/.test(m[2]!), start: parseInt(m[2]!, 10) || 1, html: inlineHtml(m[3]!) }); continue; }
        if (/^\s+\S/.test(lines[i]!) && items.length && !/^\s*```/.test(lines[i]!)) { items[items.length - 1]!.html += `<br>${inlineHtml(lines[i]!.trim())}`; continue; }
        break;
      }
      i--;
      out.push(listHtml(items));
      continue;
    }
    para.push(line);
  }
  flush();
  return out.join('');
}

function listHtml(items: { depth: number; ordered: boolean; start: number; html: string }[]): string {
  let html = '';
  const open: string[] = [];
  for (const it of items) {
    if (it.depth >= open.length) {
      while (open.length <= it.depth) { open.push(it.ordered ? 'ol' : 'ul'); html += it.ordered ? `<ol start="${it.start}">` : '<ul>'; }
    } else {
      html += '</li>';
      while (open.length > it.depth + 1) html += `</${open.pop()}></li>`;
    }
    html += `<li>${it.html}`;
  }
  html += '</li>';
  while (open.length) { html += `</${open.pop()}>`; if (open.length) html += '</li>'; }
  return html;
}

function embedHtml(e: Embed): string {
  const fields = (e.fields ?? []).map(f => `<div class="field${f.inline ? ' inline' : ''}"><div class="fname">${inlineHtml(f.name)}</div><div class="fvalue">${discordHtml(f.value)}</div></div>`).join('');
  const color = `#${(e.color ?? 0x1e1f22).toString(16).padStart(6, '0')}`;
  const time = e.timestamp ? new Date(e.timestamp).toISOString().slice(0, 16).replace('T', ' ') + ' UTC' : '';
  return `<div class="embed" style="border-left-color:${color}">`
    + (e.author ? `<div class="eauthor">${esc(e.author.name)}</div>` : '')
    + (e.title ? `<div class="etitle">${e.url ? `<a href="${esc(e.url)}">${esc(e.title)}</a>` : esc(e.title)}</div>` : '')
    + (e.description ? `<div class="edesc">${discordHtml(e.description)}</div>` : '')
    + (fields ? `<div class="fields">${fields}</div>` : '')
    + (e.footer || time ? `<div class="efoot">${[e.footer?.text, time].filter(Boolean).map(t => esc(t!)).join(' • ')}</div>` : '')
    + '</div>';
}

function filesHtml(p: DiscordPayload, images: Map<string, Uint8Array>): string {
  if (p.files.length === 0) return '';
  const imgs = p.files.filter(f => f.source.kind === 'image');
  const others = p.files.filter(f => f.source.kind === 'text');
  let html = '';
  if (imgs.length) {
    html += `<div class="gallery g${Math.min(imgs.length, 3)}">` + imgs.map(f => {
      const data = f.source.kind === 'image' ? images.get(f.source.ref) : undefined;
      const src = data ? `data:${f.contentType};base64,${Buffer.from(data).toString('base64')}` : '';
      return `<figure><div class="shot"><img src="${src}" alt="${esc(f.description ?? '')}"><span class="alt" title="${esc(f.description ?? '')}">ALT</span></div>`
        + `<figcaption>${esc(f.filename)} — ${esc(f.description ?? '')}</figcaption></figure>`;
    }).join('') + '</div>';
  }
  for (const f of others) {
    const size = f.source.kind === 'text' ? new TextEncoder().encode(f.source.text).length : 0;
    const head = f.source.kind === 'text' ? f.source.text.split('\n').slice(0, 14).join('\n') : '';
    html += `<div class="file"><div class="fileicon">MD</div><div><div class="filename">${esc(f.filename)}</div><div class="filesize">${(size / 1024).toFixed(1)} KB</div></div></div>`
      + `<details class="filepeek"><summary>First lines of ${esc(f.filename)}</summary><pre><code>${esc(head)}</code></pre></details>`;
  }
  return html;
}

const LABELS: Record<PreviewOperation['operation'], string> = {
  'create-forum-post': 'New forum post',
  'post-in-channel': 'Posted in the channel',
  'post-in-thread': 'Reply in the run’s thread',
  'edit-root': 'Edit of the same message, in place',
};

function messageHtml(op: PreviewOperation, images: Map<string, Uint8Array>, at: number): string {
  const b = op.payload.body;
  const time = new Date(at).toISOString().slice(11, 16);
  return `<section class="op op-${op.operation}">`
    + `<div class="optag">${esc(LABELS[op.operation])}${op.thread ? ` · <span class="threadname">${esc(op.thread)}</span>` : ''}`
    + `${b.flags ? ' · link previews off' : ''}</div>`
    + (op.operation === 'create-forum-post' ? `<div class="posttitle">${esc(op.thread ?? '')}</div>` : '')
    + `<div class="msg"><div class="avatar">BB</div><div class="msgbody"><div class="msghead"><span class="user">${esc(b.username ?? 'BB Factory')}</span><span class="app">APP</span><span class="time">Today at ${time}</span>${op.operation === 'edit-root' ? '<span class="edited">(edited)</span>' : ''}</div>`
    + (b.content ? `<div class="content">${discordHtml(b.content)}</div>` : '')
    + filesHtml(op.payload, images)
    + (b.flags ? '' : (b.embeds ?? []).map(embedHtml).join(''))
    + `</div></div></section>`;
}

const CSS = `
:root{--bg:#ffffff;--ink:#313338;--muted:#5c5e66;--embed:#f2f3f5;--code:#ebedef;--codeink:#2e3338;--link:#006ce7;--line:#e3e5e8;--tag:#eef0ff;--tagink:#4752c4;--quote:#c4c9ce}
.dark{--bg:#313338;--ink:#dbdee1;--muted:#949ba4;--embed:#2b2d31;--code:#2b2d31;--codeink:#dbdee1;--link:#00a8fc;--line:#3f4147;--tag:#3c3f6b;--tagink:#c9cdfb;--quote:#4e5058}
*{box-sizing:border-box}body{margin:0;background:#1e1f22;font:15px/1.375 "gg sans","Noto Sans",system-ui,-apple-system,"Segoe UI",sans-serif;color:#dbdee1}
header{padding:20px 16px 8px;max-width:1500px;margin:0 auto}header h1{font-size:20px;margin:0 0 4px}header p{margin:0;color:#b5bac1;font-size:14px}
.cols{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(100%,560px),1fr));gap:16px;padding:16px;max-width:1500px;margin:0 auto}
.theme{background:var(--bg);color:var(--ink);border-radius:10px;padding:8px 0 16px;min-width:0}
.theme>h2{font-size:12px;letter-spacing:.06em;text-transform:uppercase;color:var(--muted);margin:8px 16px}
.op{border-top:1px solid var(--line);padding:10px 0 6px}.optag{margin:0 16px 6px;font-size:12px;color:var(--tagink);background:var(--tag);display:inline-block;padding:2px 8px;border-radius:4px}
.posttitle{font-weight:700;font-size:18px;margin:2px 16px 6px}.threadname{font-weight:600}
.msg{display:flex;gap:14px;padding:2px 16px}.avatar{flex:none;width:40px;height:40px;border-radius:50%;background:#5865f2;color:#fff;display:grid;place-items:center;font-weight:700;font-size:13px}
.msgbody{min-width:0;flex:1}.msghead{display:flex;gap:6px;align-items:baseline;flex-wrap:wrap}.user{font-weight:600}.app{background:#5865f2;color:#fff;font-size:10px;font-weight:600;padding:1px 4px;border-radius:3px}
.time,.edited{color:var(--muted);font-size:12px}.content{overflow-wrap:anywhere}
p{margin:0 0 2px}h1,h2,h3{margin:8px 0 4px;line-height:1.25}h1{font-size:24px}h2{font-size:20px}h3{font-size:16px}
.subtext{font-size:12px;color:var(--muted)}a{color:var(--link);text-decoration:none}a:hover{text-decoration:underline}
code{background:var(--code);color:var(--codeink);border-radius:3px;padding:0 .2em;font:13px/1.3 ui-monospace,Consolas,monospace}
pre{background:var(--code);border:1px solid var(--line);border-radius:4px;padding:7px;margin:4px 0;overflow-x:auto;max-width:100%}pre code{background:none;padding:0;white-space:pre}
blockquote{margin:2px 0;padding:0 0 0 12px;border-left:4px solid var(--quote)}ul,ol{margin:2px 0;padding-left:24px}
.spoiler{background:#1e1f22;color:transparent;border-radius:3px}.spoiler:hover{color:inherit;background:var(--code)}
.embed{background:var(--embed);border-left:4px solid;border-radius:4px;padding:8px 16px 12px 12px;margin-top:6px;max-width:520px}
.etitle{font-weight:600;margin:4px 0}.edesc{font-size:14px}.fields{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:8px;margin-top:8px}
.field{grid-column:1/-1;font-size:14px}.field.inline{grid-column:auto}.fname{font-weight:600;font-size:13px}.efoot{font-size:12px;color:var(--muted);margin-top:8px}
.gallery{display:grid;gap:4px;margin-top:6px;max-width:520px}.gallery.g2{grid-template-columns:1fr 1fr}.gallery.g3{grid-template-columns:repeat(3,1fr)}
figure{margin:0}figure img{width:100%;border-radius:6px;display:block;border:1px solid var(--line)}
.shot{position:relative}.alt{position:absolute;left:6px;bottom:6px;background:rgba(0,0,0,.7);color:#fff;font-size:10px;font-weight:700;padding:1px 4px;border-radius:3px}
figcaption{font-size:12px;color:var(--muted);margin-top:2px;overflow-wrap:anywhere}
.file{display:flex;gap:10px;align-items:center;background:var(--embed);border:1px solid var(--line);border-radius:6px;padding:10px;margin-top:6px;max-width:400px}
.fileicon{width:30px;height:38px;border-radius:3px;background:#5865f2;color:#fff;display:grid;place-items:center;font-size:10px;font-weight:700}
.filename{color:var(--link)}.filesize{font-size:12px;color:var(--muted)}.filepeek{margin-top:4px;font-size:12px;color:var(--muted)}
`;

function page(title: string, input: PreviewInput, operations: PreviewOperation[], images: Map<string, Uint8Array>): string {
  const counts = operations.reduce((m, o) => m.set(o.operation, (m.get(o.operation) ?? 0) + 1), new Map<string, number>());
  const summary = [...counts].map(([k, n]) => `${n} × ${LABELS[k as PreviewOperation['operation']].toLowerCase()}`).join(', ');
  const column = (theme: 'dark' | 'light') => `<div class="theme ${theme}"><h2>${theme === 'dark' ? 'Dark theme' : 'Light theme'}</h2>${operations.map(op => messageHtml(op, images, input.at)).join('')}</div>`;
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${esc(title)}</title><style>${CSS}</style></head>
<body><header><h1>${esc(title)}</h1><p>Discord preview, ${input.channel === 'forum' ? 'forum channel webhook' : 'text channel webhook'}: ${esc(summary)}. Nothing was posted.</p></header>
<main class="cols">${column('dark')}${column('light')}</main></body></html>
`;
}
