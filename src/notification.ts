import { z } from 'zod';
import type { PluginThreadEventPayloads } from '@get-bb/plugin-sdk';
import { formatAlert, type AlertBody } from './discord/format.ts';
import type { Sealed, Sealer } from './egress.ts';

export { sendWebhook, validateWebhook, type Delivery } from './discord/webhook.ts';

export type Thread = PluginThreadEventPayloads['thread.idle']['thread'];
export type Interaction = PluginThreadEventPayloads['interaction.pending']['interaction'];
export type NoticeKind = 'question' | 'completed' | 'stopped' | 'failed' | 'test';
export interface Notice {
  kind: NoticeKind;
  threadId: string;
  projectId: string;
  title: string;
  detail: string;
  occurredAt: number;
}

const pluginQuestions = z.object({ questions: z.array(z.object({ prompt: z.string() })) });

export function questionDetail(interaction: Interaction): string | null {
  if (interaction.status !== 'pending') return null;
  if (interaction.payload.kind === 'user_question') {
    return interaction.payload.questions.map(q => q.prompt).join('\n');
  }
  // The provider-independent AskUserQuestion tool uses a plugin interaction.
  if (interaction.origin?.kind === 'plugin' && interaction.origin.pluginId === 'ask-user-question'
      && interaction.payload.kind === 'plugin') {
    const parsed = pluginQuestions.safeParse(interaction.payload.data);
    return parsed.success ? parsed.data.questions.map(q => q.prompt).join('\n') : interaction.payload.title;
  }
  return null;
}

/**
 * Today's alert through the formatter: same label, ping rule, BB link and thread field as before.
 * It comes back sealed, and the webhook sends nothing else.
 */
/** A thread's page in BB under the public URL from settings, or null without one. */
export function bbThreadUrl(appUrl: string, projectId: string | null | undefined, threadId: string): string | null {
  if (!appUrl) return null;
  let base: URL;
  try { base = new URL(appUrl); } catch { return null; }
  base.pathname = projectId && projectId !== 'proj_personal'
    ? `/projects/${encodeURIComponent(projectId)}/threads/${encodeURIComponent(threadId)}`
    : `/threads/${encodeURIComponent(threadId)}`;
  base.search = ''; base.hash = '';
  return base.href;
}

export function makePayload(notice: Notice, options: { mentionUserId: string; appUrl: string; seal: Sealer }): Sealed<AlertBody> {
  const shouldMention = notice.kind !== 'completed' && notice.kind !== 'stopped';
  const link = bbThreadUrl(options.appUrl, notice.projectId, notice.threadId);
  const { body, keep } = formatAlert({
    kind: 'alert', alert: notice.kind, title: notice.title, detail: notice.detail, threadId: notice.threadId, link,
    ping: shouldMention && options.mentionUserId ? { userId: options.mentionUserId } : null, at: notice.occurredAt,
  }, { seal: options.seal });
  return options.seal.data(body, keep);
}
