import { plainText, type InlineContext } from './inline.ts';
import { LIMITS, POLICY, SUPPRESS_EMBEDS } from './limits.ts';
import { parseMarkdown } from './markdown.ts';
import { renderUnits, type Unit } from './render.ts';
import type { Sealer } from '../egress.ts';
import { gitHubPullUrl, neutralizeMentions, settingsUrl } from './safety.ts';
import type {
  AlertKind, ChecksSummary, DeliveryCapabilities, DiscordFile, DiscordPayload, Embed, FormatEvent, FormatOptions,
  PayloadWrite, PullRequestRef, RunRef, RunStatus, ScreenshotInput, WebhookBody,
} from './types.ts';

/** What a plain webhook can do. A forum webhook makes each run a forum post. */
export function webhookCapabilities(runRoot: DeliveryCapabilities['runRoot']): DeliveryCapabilities {
  return { runRoot, threadFromMessage: false, reactions: false, maxFileBytes: LIMITS.fileBytes };
}

export const STATUS: Record<RunStatus, { label: string; emoji: string; color: number }> = {
  started: { label: 'Started', emoji: '🔵', color: 0x5865f2 },
  working: { label: 'Working', emoji: '🔵', color: 0x5865f2 },
  needs_input: { label: 'Needs input', emoji: '🟡', color: 0xf0b232 },
  pr_ready: { label: 'Pull request ready', emoji: '🟢', color: 0x23a55a },
  checks_failing: { label: 'Checks failing', emoji: '🔴', color: 0xda373c },
  merged: { label: 'Merged', emoji: '🟣', color: 0x8957e5 },
  done: { label: 'Done', emoji: '✅', color: 0x23a55a },
  failed: { label: 'Failed', emoji: '🔴', color: 0xda373c },
  stopped: { label: 'Stopped', emoji: '⚪', color: 0x80848e },
};

const NO_MENTIONS = (): WebhookBody['allowed_mentions'] => ({ parse: [], users: [] });

/**
 * Untrusted text bound for a field that renders no Markdown: one line, redacted, clipped. The final
 * pass runs again after `plainText`, which decodes entities and keeps code spans verbatim.
 */
export function plainField(text: string, max: number, inline: InlineContext): string {
  return clip(finalText(plainText(inline.seal.redact(text), inline), inline), max);
}

function clip(text: string, max: number): string {
  if (text.length <= max) return text;
  const cut = text.slice(0, max - 1);
  const space = cut.lastIndexOf(' ');
  return `${(space > max * 0.6 ? cut.slice(0, space) : cut).trimEnd()}…`;
}

function inlineContext(options: Pick<FormatOptions, 'seal'>): InlineContext {
  return { seal: options.seal };
}

/**
 * Agent Markdown as Discord units: redacted first, then parsed, then rendered. Each unit then gets
 * the final pass, so code blocks and code spans lose BB links too, and the packer measures the text
 * that is sent.
 */
export function renderMarkdown(markdown: string, options: Pick<FormatOptions, 'seal'>, budget: number): Unit[] {
  return renderUnits(parseMarkdown(options.seal.redact(markdown)), { inline: inlineContext(options), budget })
    .map(unit => ({ ...unit, text: finalText(unit.text, options) }));
}

/** Packs units into parts no longer than `budget`. Null when one unit alone is too long. */
export function pack(units: Unit[], budget: number): string[] | null {
  const parts: string[] = [];
  let current = '';
  for (let i = 0; i < units.length; i++) {
    const unit = units[i]!;
    if (unit.text.length > budget) return null;
    const joined = current ? current + unit.sep + unit.text : unit.text;
    if (joined.length <= budget) { current = joined; continue; }
    // A heading that would end a part moves to the next one with what it introduces.
    const prev = units[i - 1];
    if (prev?.keepWithNext && current.endsWith(prev.text) && current.length > prev.text.length) {
      parts.push(current.slice(0, current.length - prev.text.length - prev.sep.length));
      current = `${prev.text}${unit.sep}${unit.text}`;
      if (current.length > budget) { parts.push(prev.text); current = unit.text; }
      continue;
    }
    parts.push(current);
    current = unit.text;
  }
  if (current) parts.push(current);
  return parts;
}

export interface Body {
  /** Message texts, each within the content limit. */
  parts: string[];
  /** The whole reply as a Markdown file, when it did not fit in a few parts. */
  file: { filename: string; text: string } | null;
}

/**
 * Splits a reply on block boundaries. Past `POLICY.maxTextParts` parts, or
 * when one block cannot fit a message, the reply becomes a Markdown file and
 * the message keeps a short summary.
 */
export function formatBody(markdown: string, options: Pick<FormatOptions, 'seal'>, lead = ''): Body {
  const leadRoom = lead ? lead.length + 1 : 0;
  const budget = LIMITS.content - POLICY.partMarkerRoom - leadRoom;
  const units = renderMarkdown(markdown, options, budget);
  const parts = pack(units, budget);
  if (parts && parts.length <= POLICY.maxTextParts) {
    const marked = parts.length > 1 ? parts.map((p, i) => `${p}\n-# ${i + 1}/${parts.length}`) : parts;
    return { parts: marked.map((p, i) => (i === 0 && lead ? `${lead}\n${p}` : p)), file: null };
  }
  const full = units.map((u, i) => (i === 0 ? u.text : u.sep + u.text)).join('');
  const summary = pack(units, 900)?.[0];
  const opening = summary && summary.length <= 900 ? summary : firstWords(markdown, options);
  const lines = full.split('\n').length;
  const note = `-# The full reply is attached as reply.md (${lines} lines).`;
  return { parts: [[lead, opening, note].filter(Boolean).join('\n')], file: { filename: 'reply.md', text: `${full}\n` } };
}

/**
 * The opening words of a reply as plain text, for when its first block is too long to show whole.
 * Text with no paragraph or heading, such as one long or cut-off code fence, shows its first lines.
 */
function firstWords(markdown: string, options: Pick<FormatOptions, 'seal'>, max = 300): string {
  const block = parseMarkdown(options.seal.redact(markdown)).find(b => b.type === 'paragraph' || b.type === 'heading');
  const text = block && 'text' in block ? plainText(block.text, inlineContext(options)) : '';
  return text ? clip(finalText(text, options), max) : plainLines(markdown, options, max);
}

/** Markdown as plain lines: fence lines dropped, inline markup removed, line breaks kept. */
function plainLines(markdown: string, options: Pick<FormatOptions, 'seal'>, max: number): string {
  const inline = inlineContext(options);
  const lines = options.seal.redact(markdown).split(/\r?\n/).filter(line => !/^ {0,3}(?:`{3,}|~{3,})/.test(line)).map(line => plainText(line, inline));
  return clip(finalText(lines.join('\n').replace(/\n{3,}/g, '\n\n').trim(), options), max);
}

const IMAGE_TYPES: Record<string, string> = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/gif': 'gif', 'image/webp': 'webp' };

export interface ScreenshotPlan {
  /** Files grouped so each group fits one message. */
  groups: DiscordFile[][];
  /** One caption line naming the attached images in order, or null. */
  caption: string | null;
  /** One line per skipped image. */
  notes: string[];
}

function mib(bytes: number): string {
  return `${Math.round((bytes / 1024 / 1024) * 10) / 10} MiB`;
}

function safeFileName(name: string, ext: string, used: Set<string>, prefix: string, seal: Sealer): string {
  const stem = seal.text(name).replace(/\.[A-Za-z0-9]{1,5}$/, '').replace(/[^A-Za-z0-9._-]+/g, '-').replace(/^[-.]+|[-.]+$/g, '').slice(0, 60) || 'screenshot';
  let candidate = `${prefix}${stem}.${ext}`;
  for (let n = 2; used.has(candidate.toLowerCase()); n++) candidate = `${prefix}${stem}-${n}.${ext}`;
  used.add(candidate.toLowerCase());
  return candidate;
}

/**
 * Screenshots as attachments with alt text. A before and after pair is
 * labelled and ordered before, then after. An unreadable, oversized or
 * unsupported image is skipped with a note; nothing is ever linked.
 */
export function planScreenshots(shots: ScreenshotInput[], caps: DeliveryCapabilities, options: Pick<FormatOptions, 'seal'>, firstIndex = 0): ScreenshotPlan {
  const inline = inlineContext(options);
  const perFile = Math.min(caps.maxFileBytes, LIMITS.requestBytes - POLICY.requestHeadroom);
  const perRequest = LIMITS.requestBytes - POLICY.requestHeadroom;
  const notes: string[] = [];
  const accepted: { shot: ScreenshotInput; ext: string; bytes: number }[] = [];
  for (const shot of shots) {
    const shown = plainField(shot.fileName, 80, inline) || 'screenshot';
    const ext = IMAGE_TYPES[shot.contentType.toLowerCase()];
    if (shot.bytes === null) notes.push(`-# Skipped ${shown}: the image could not be read.`);
    else if (!ext) notes.push(`-# Skipped ${shown}: Discord shows only PNG, JPEG, GIF and WebP images.`);
    else if (shot.bytes > perFile) notes.push(`-# Skipped ${shown}: ${mib(shot.bytes)} is over the ${mib(perFile)} upload limit.`);
    else if (shot.bytes === 0) notes.push(`-# Skipped ${shown}: the image is empty.`);
    else accepted.push({ shot, ext, bytes: shot.bytes });
  }
  const rank = (s: ScreenshotInput) => (s.label === 'before' ? 0 : s.label === 'after' ? 1 : 2);
  const paired = accepted.some(a => a.shot.label === 'before') && accepted.some(a => a.shot.label === 'after');
  if (paired) accepted.sort((a, b) => rank(a.shot) - rank(b.shot));

  const used = new Set<string>();
  const groups: DiscordFile[][] = [];
  let group: DiscordFile[] = [];
  let groupBytes = 0;
  let index = firstIndex;
  const labels: string[] = [];
  accepted.forEach(({ shot, ext, bytes }, n) => {
    const label = shot.label === 'before' ? 'Before' : shot.label === 'after' ? 'After' : null;
    const alt = plainField(shot.alt, LIMITS.attachmentDescription - 10, inline);
    // Name the side once: skip the label when the alt text or file name already says it.
    const saysLabel = (text: string) => !!label && new RegExp(`(?:^|[^a-z])${label}(?:[^a-z]|$)`, 'i').test(text);
    const description = clip(label && !new RegExp(`^${label}\\b`, 'i').test(alt) ? `${label}: ${alt || 'screenshot'}` : alt || `Screenshot ${n + 1}`, LIMITS.attachmentDescription);
    if (group.length >= LIMITS.attachmentsPerMessage || (group.length > 0 && groupBytes + bytes > perRequest)) {
      groups.push(group); group = []; groupBytes = 0; index = 0;
    }
    group.push({
      index: index++,
      filename: safeFileName(shot.fileName, ext, used, label && !saysLabel(shot.fileName) ? `${label.toLowerCase()}-` : '', options.seal),
      description,
      contentType: shot.contentType.toLowerCase(),
      source: { kind: 'image', ref: shot.ref, bytes },
    });
    groupBytes += bytes;
    labels.push(label ?? `Screenshot ${n + 1}`);
  });
  if (group.length > 0) groups.push(group);
  const caption = labels.length === 0 ? null
    : paired && labels.length === 2 ? '-# Screenshots: before, then after.'
    : `-# Screenshots, in order: ${labels.join(' · ')}`;
  return { groups, caption, notes };
}

function attachmentsMeta(files: DiscordFile[]): WebhookBody['attachments'] {
  return files.map(f => ({ id: f.index, filename: f.filename, ...(f.description ? { description: f.description } : {}) }));
}

/** Content-only messages with links do not unfurl, so a GitHub link cannot bury the text. */
function contentFlags(content: string, embeds: Embed[]): number | undefined {
  return embeds.length === 0 && /https?:\/\//.test(content) ? SUPPRESS_EMBEDS : undefined;
}

function payload(part: number, write: PayloadWrite, body: Omit<WebhookBody, 'allowed_mentions'>, files: DiscordFile[], rootReaction: string | null = null): DiscordPayload {
  const final: WebhookBody = { ...body, allowed_mentions: NO_MENTIONS() };
  if (files.length > 0) final.attachments = attachmentsMeta(files);
  return { part, write, body: final, files, rootReaction };
}

/**
 * Text, a file fallback and screenshots as messages. Text fills the first
 * messages; screenshots go with the last text message while there is room.
 */
export function messagePayloads(markdown: string, shots: ScreenshotInput[], write: PayloadWrite, options: FormatOptions, lead = ''): DiscordPayload[] {
  const body = formatBody(markdown, options, lead);
  const textFiles: DiscordFile[] = body.file
    ? [{ index: 0, filename: body.file.filename, description: 'The full reply as Markdown', contentType: 'text/markdown; charset=utf-8', source: { kind: 'text', text: finalText(body.file.text, options) } }]
    : [];
  const shotsPlan = planScreenshots(shots, options.capabilities, options, textFiles.length);
  const extra = [shotsPlan.caption, ...shotsPlan.notes].filter((l): l is string => !!l);
  const texts = [...body.parts];
  if (texts.length === 0 || (texts.length === 1 && texts[0] === '')) texts.splice(0, texts.length, '');
  // Captions and notes join the last text message when they fit, or go in a message of their own.
  const tail = texts[texts.length - 1]!;
  const withExtra = [tail, ...extra].filter(Boolean).join('\n');
  if (withExtra.length <= LIMITS.content) texts[texts.length - 1] = withExtra;
  else texts.push(clipLines(extra.join('\n'), LIMITS.content));

  const firstGroup = shotsPlan.groups[0] ?? [];
  const lastFiles = textFiles.length + firstGroup.length <= LIMITS.attachmentsPerMessage ? [...textFiles, ...firstGroup] : textFiles;
  const spill = lastFiles === textFiles ? shotsPlan.groups : shotsPlan.groups.slice(1);

  const payloads: DiscordPayload[] = [];
  texts.forEach((text, i) => {
    const isLast = i === texts.length - 1;
    const content = finalText(text, options);
    const files = isLast ? lastFiles : i === 0 && body.file ? textFiles : [];
    if (!content && files.length === 0) return;
    payloads.push(payload(payloads.length, write, { ...(content ? { content } : {}), flags: contentFlags(content, []) }, files));
  });
  for (const group of spill) {
    const files = group.map((f, index) => ({ ...f, index }));
    payloads.push(payload(payloads.length, write, {}, files));
  }
  // The file fallback belongs with its summary, which is the first message.
  if (body.file && texts.length > 1) {
    const first = payloads[0]!;
    const last = payloads[texts.length - 1]!;
    if (!first.files.some(f => f.source.kind === 'text')) {
      last.files = last.files.filter(f => f.source.kind !== 'text').map((f, index) => ({ ...f, index: index + 1 }));
      last.body.attachments = attachmentsMeta(last.files);
      first.files = textFiles;
      first.body.attachments = attachmentsMeta(textFiles);
    }
  }
  return payloads.map(p => (p.body.flags === undefined ? { ...p, body: withoutFlags(p.body) } : p));
}

function withoutFlags(body: WebhookBody): WebhookBody {
  const { flags: _flags, ...rest } = body;
  return rest;
}

function clipLines(text: string, max: number): string {
  if (text.length <= max) return text;
  const lines = text.split('\n');
  while (lines.length > 1 && lines.join('\n').length > max - 30) lines.pop();
  return `${lines.join('\n')}\n-# More notes were left out.`;
}

/**
 * The last pass on every string: no credential, home path, BB or private link, or mention survives,
 * whether literal or behind `%XX` escapes or HTML entities.
 */
export function finalText(text: string, options: Pick<FormatOptions, 'seal'>): string {
  return neutralizeMentions(options.seal.text(text));
}

function checksLine(checks: ChecksSummary): string {
  const parts = [
    checks.passed > 0 ? `✅ ${checks.passed} passed` : '',
    checks.failed > 0 ? `❌ ${checks.failed} failed` : '',
    checks.pending > 0 ? `⏳ ${checks.pending} pending` : '',
  ].filter(Boolean);
  return parts.join(' · ') || 'No checks yet';
}

/** `#N` links only to the pull request's canonical GitHub page, never to a URL that could carry a token. */
function pullRequestValue(pr: PullRequestRef, inline: InlineContext): string {
  const label = `#${Math.trunc(pr.number)}`;
  const title = pr.title ? ` ${plainField(pr.title, 120, inline)}` : '';
  const url = gitHubPullUrl(pr.url);
  return url ? `[${label}](${url})${title}` : `${label}${title}`;
}

/** A run's forum post name: task key and title, at most 100 characters. */
export function threadName(run: RunRef, inline: InlineContext): string {
  const title = plainField(run.title, LIMITS.threadName, inline) || 'Factory run';
  const key = run.taskKey && /^[A-Z][A-Z0-9]{0,9}-\d{1,7}$/.test(run.taskKey) ? `${run.taskKey} · ` : '';
  return clip(`${key}${title}`, LIMITS.threadName);
}

/** The status card: title, status colour, task key, seat, pull request and checks. */
export function statusCard(event: Extract<FormatEvent, { kind: 'run.status' }>, options: Pick<FormatOptions, 'seal'>): Embed {
  const inline = inlineContext(options);
  const status = STATUS[event.status];
  const fields: Embed['fields'] = [];
  if (event.run.taskKey) fields.push({ name: 'Task', value: plainField(event.run.taskKey, 40, inline), inline: true });
  if (event.run.seat) fields.push({ name: 'Seat', value: plainField(event.run.seat, 80, inline), inline: true });
  if (event.pullRequest) fields.push({ name: 'Pull request', value: pullRequestValue(event.pullRequest, inline), inline: true });
  if (event.checks) fields.push({ name: 'Checks', value: checksLine(event.checks), inline: true });
  let description = `${status.emoji} **${status.label}**`;
  if (event.summary) {
    const room = LIMITS.embedDescription - description.length - 2;
    const summary = pack(renderMarkdown(event.summary, options, Math.min(room, 1500)), Math.min(room, 1500))?.[0]
      ?? firstWords(event.summary, options);
    if (summary) description += `\n${finalText(summary, options)}`;
  }
  return {
    title: plainField(event.run.title, LIMITS.embedTitle, inline) || 'Factory run',
    description,
    color: status.color,
    fields,
    timestamp: new Date(event.at).toISOString(),
  };
}

/** Clips embeds to each field limit and to the total across all embeds of a message. */
export function fitEmbeds(embeds: Embed[]): Embed[] {
  const out = embeds.slice(0, LIMITS.embedsPerMessage).map(e => ({
    ...e,
    ...(e.title !== undefined ? { title: clip(e.title, LIMITS.embedTitle) } : {}),
    ...(e.description !== undefined ? { description: clip(e.description, LIMITS.embedDescription) } : {}),
    ...(e.fields ? { fields: e.fields.slice(0, LIMITS.embedFields).map(f => ({ ...f, name: clip(f.name, LIMITS.embedFieldName), value: clip(f.value, LIMITS.embedFieldValue) })) } : {}),
    ...(e.footer ? { footer: { text: clip(e.footer.text, LIMITS.embedFooter) } } : {}),
    ...(e.author ? { author: { name: clip(e.author.name, LIMITS.embedAuthor) } } : {}),
  }));
  const size = () => out.reduce((sum, e) => sum + (e.title?.length ?? 0) + (e.description?.length ?? 0) + (e.footer?.text.length ?? 0)
    + (e.author?.name.length ?? 0) + (e.fields ?? []).reduce((s, f) => s + f.name.length + f.value.length, 0), 0);
  for (let i = out.length - 1; i >= 0 && size() > LIMITS.embedTotal; i--) {
    const e = out[i]!;
    const over = size() - LIMITS.embedTotal;
    if (e.description && e.description.length > over + 1) e.description = clip(e.description, e.description.length - over);
    else if (e.description) e.description = undefined;
  }
  return out;
}

const ALERT_LABELS: Record<AlertKind, string> = {
  question: 'Question needs your answer', approval: 'Approval needed', completed: 'Thread completed',
  stopped: 'Thread stopped', failed: 'Thread failed', test: 'Notification test',
};

export interface AlertBody extends WebhookBody {
  username: string;
  content: string;
  embeds: [Embed & { title: string; description: string; fields: NonNullable<Embed['fields']> }];
}

/**
 * Today's alert, unchanged in what it says: the label, an optional ping of
 * the configured user, and the thread with its BB link. The detail is agent
 * text and goes through the same conversion as every other reply. When it does
 * not fit one description whole (a long or cut-off code fence), it is shown as
 * plain lines instead, so the question is never dropped.
 */
export function formatAlert(event: Extract<FormatEvent, { kind: 'alert' }>, options: Pick<FormatOptions, 'seal'>): { body: AlertBody; keep: string[] } {
  const inline = inlineContext(options);
  const user = event.ping && /^\d{17,20}$/.test(event.ping.userId) ? event.ping.userId : '';
  const label = ALERT_LABELS[event.alert];
  const parts = pack(renderMarkdown(event.detail, options, 1800), 1800);
  const detail = parts?.length === 1 ? parts[0]! : plainLines(event.detail, options, 1800);
  // The link is the BB thread from settings, the one BB link an alert keeps; nothing in it may carry a secret.
  const link = event.link ? settingsUrl(event.link) : null;
  const open = link ? `[Open in BB web](${link})` : null;
  const body: AlertBody = {
    username: 'BB',
    content: user ? `<@${user}> ${label}` : label,
    allowed_mentions: { parse: [], users: user ? [user] : [] },
    embeds: [{
      title: plainField(event.title, LIMITS.embedTitle, inline),
      description: clip(finalText(detail, options), 1800),
      ...(link ? { url: link } : {}),
      fields: [
        ...(open ? [{ name: 'Open thread', value: open, inline: false }] : []),
        { name: 'Thread', value: plainField(event.threadId, 100, inline), inline: true },
      ],
      timestamp: new Date(event.at).toISOString(),
    }],
  };
  // The sealer would turn the BB link into a label; these two strings are the ones it keeps.
  return { body, keep: link && open ? [link, open] : [] };
}

/**
 * The formatter. Pure: no network, no files. Agent and task text never
 * chooses a destination; `write` comes from the event's typed ids.
 */
export function formatEvent(event: FormatEvent, options: FormatOptions): DiscordPayload[] {
  const inline = inlineContext(options);
  switch (event.kind) {
    case 'run.status': {
      const write: PayloadWrite = { kind: 'run-root', runId: event.run.id, threadName: threadName(event.run, inline) };
      return [payload(0, write, { embeds: fitEmbeds([statusCard(event, options)]) }, [], STATUS[event.status].emoji)];
    }
    case 'run.message': {
      // The destination already is the run's own thread.
      const threaded = options.capabilities.runRoot === 'forum-post' || options.capabilities.threadFromMessage;
      if (threaded) return messagePayloads(event.markdown, event.screenshots, { kind: 'post-in-run', runId: event.run.id }, options);
      // Without a thread the reply names its run, so the channel still reads.
      return messagePayloads(event.markdown, event.screenshots, { kind: 'post' }, options, `-# ${threadName(event.run, inline)}`);
    }
    case 'message': {
      const title = event.title ? `**${plainField(event.title, 200, inline)}**` : '';
      return messagePayloads(event.markdown, event.screenshots, { kind: 'post' }, options, title);
    }
    case 'alert': {
      const { body, keep } = formatAlert(event, options);
      return [{ part: 0, write: { kind: 'post' }, body, files: [], rootReaction: null, ...(keep.length ? { keep } : {}) }];
    }
  }
}
