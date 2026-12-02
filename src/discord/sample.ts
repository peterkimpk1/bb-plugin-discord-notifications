import type { Sealer } from '../egress.ts';
import { createHash } from 'node:crypto';
import { finalText, formatBody, planScreenshots, statusCard, threadName, webhookCapabilities } from './format.ts';
import { syntheticScreenshot } from './png.ts';
import type { DiscordPayload, FormatEvent, RunRef, ScreenshotInput, WebhookBody } from './types.ts';

/** The KV key that records the one sample post, so it is not sent twice by accident. */
export const SAMPLE_MARK = 'discord-sample-post';

/**
 * The event id of the first sample. Its outbox rows have fixed ids, so queueing it is an atomic
 * reservation: a second `sample` run, even one started at the same moment, adds nothing.
 */
export const FIRST_SAMPLE = 'sample:first';

export const SAMPLE_MARKDOWN = `### Sample factory run message
A one-time check of how factory runs read in this channel. Nothing here ran; the text and screenshots are synthetic.

| Check | Result | Time |
|---|:---:|---:|
| Typecheck | pass | 14s |
| Unit tests | pass | 1m 02s |
| Build | pass | 38s |

\`\`\`ts
export function greet(name: string): string {
  return \`Hello, \${name}\`;
}
\`\`\`

- [x] Tables, code and lists convert to Discord Markdown
- [x] Screenshots attach with alt text
- [ ] The card below is edited once to a later status
`;

export interface Sample {
  eventId: string;
  lane: string;
  payloads: [DiscordPayload, DiscordPayload];
  images: Map<string, Uint8Array>;
}

/**
 * One message with a status card, a formatted body and two synthetic
 * screenshots, then one edit of that same message to a later status. It is
 * a channel message: no forum post and no thread. The edit is `editOnly`: if
 * the post never stored a root, it fails rather than posting a second message.
 */
export function buildSample(id: string, at: number, seal: Sealer, eventId = `sample:${id}`): Sample {
  const caps = webhookCapabilities('channel-message');
  const options = { capabilities: caps, seal };
  const run: RunRef = { id: `sample:${id}`, title: 'Sample run: Discord formatting check', taskKey: 'DEMO-1', seat: 'Opus 5.5 · xhigh' };
  const images = new Map<string, Uint8Array>();
  const shots: ScreenshotInput[] = (['before', 'after'] as const).map(label => {
    const bytes = syntheticScreenshot(label);
    const ref = createHash('sha256').update(bytes).digest('hex');
    images.set(ref, bytes);
    return {
      ref, fileName: `sample-dashboard-${label}.png`, contentType: 'image/png', bytes: bytes.length, label,
      alt: label === 'before' ? 'Synthetic dashboard with three summary cards and a table' : 'The same dashboard with a filter bar added and one table row highlighted',
    };
  });
  const body = formatBody(SAMPLE_MARKDOWN, options);
  const plan = planScreenshots(shots, caps, options);
  const files = plan.groups[0] ?? [];
  if (body.parts.length !== 1 || body.file || files.length !== 2) throw new Error('The sample no longer fits one message');
  const content = finalText([body.parts[0], plan.caption].filter(Boolean).join('\n'), options);
  const status = (s: Extract<FormatEvent, { kind: 'run.status' }>['status'], later: boolean): FormatEvent & { kind: 'run.status' } => ({
    kind: 'run.status', run, status: s, at,
    pullRequest: later ? { number: 1, url: '', title: 'Sample pull request' } : null,
    checks: later ? { passed: 3, failed: 0, pending: 0 } : { passed: 0, failed: 0, pending: 3 },
    summary: later ? 'Edited in place: this is the same message, now at a later status.' : 'Posted once; it will be edited, not posted again.',
  });
  const write = { kind: 'run-root' as const, runId: run.id, threadName: threadName(run, { seal }) };
  const edit = { ...write, editOnly: true };
  const mentions = (): WebhookBody['allowed_mentions'] => ({ parse: [], users: [] });
  return {
    eventId,
    lane: `run:${run.id}`,
    images,
    payloads: [
      {
        part: 0, write, files, rootReaction: null,
        body: {
          content, embeds: [statusCard(status('working', false), options)], allowed_mentions: mentions(),
          attachments: files.map(f => ({ id: f.index, filename: f.filename, ...(f.description ? { description: f.description } : {}) })),
        },
      },
      { part: 1, write: edit, files: [], rootReaction: null, body: { content, embeds: [statusCard(status('pr_ready', true), options)], allowed_mentions: mentions() } },
    ],
  };
}
