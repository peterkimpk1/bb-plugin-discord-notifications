import { z } from 'zod';
import type { PluginThreadEventPayloads } from '@get-bb/plugin-sdk';
import { formatAlert, type AlertBody } from './discord/format.ts';
import { discordRequest, webhookBase } from './discord/webhook.ts';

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

export function validateWebhook(value: string): boolean {
  try {
    const url = new URL(value);
    return url.href === value && url.protocol === 'https:' && ['discord.com', 'discordapp.com'].includes(url.hostname)
      && !url.username && !url.password && !url.port && !url.hash
      && /^\/api(?:\/v\d+)?\/webhooks\/\d+\/[A-Za-z0-9_-]+\/?$/.test(url.pathname)
      && [...url.searchParams.keys()].every(k => ['thread_id', 'wait'].includes(k))
      && (!url.searchParams.has('thread_id') || /^\d+$/.test(url.searchParams.get('thread_id')!));
  } catch { return false; }
}

/** Today's alert through the formatter: same label, ping rule, BB link and thread field as before. */
export function makePayload(notice: Notice, options: { mentionUserId: string; appUrl: string }): AlertBody {
  const shouldMention = notice.kind !== 'completed' && notice.kind !== 'stopped';
  let link: string | null = null;
  let bbHosts: string[] = [];
  if (options.appUrl) {
    const base = new URL(options.appUrl);
    bbHosts = [base.hostname];
    base.pathname = notice.projectId && notice.projectId !== 'proj_personal'
      ? `/projects/${encodeURIComponent(notice.projectId)}/threads/${encodeURIComponent(notice.threadId)}`
      : `/threads/${encodeURIComponent(notice.threadId)}`;
    base.search = ''; base.hash = '';
    link = base.href;
  }
  return formatAlert({
    kind: 'alert', alert: notice.kind, title: notice.title, detail: notice.detail, threadId: notice.threadId, link,
    ping: shouldMention && options.mentionUserId ? { userId: options.mentionUserId } : null, at: notice.occurredAt,
  }, { bbHosts });
}

export type Delivery = { ok: true } | { ok: false; retryMs: number | null; error: string };
export async function sendWebhook(url: string, payload: AlertBody, signal: AbortSignal): Promise<Delivery> {
  if (!validateWebhook(url)) return { ok: false, retryMs: null, error: 'Webhook URL is missing or invalid' };
  const target = webhookBase(url)!;
  const endpoint = new URL(target.base);
  endpoint.searchParams.set('wait', 'true');
  if (target.threadId) endpoint.searchParams.set('thread_id', target.threadId);
  const result = await discordRequest(endpoint, 'POST', payload, [], signal);
  return result.ok ? { ok: true } : { ok: false, retryMs: result.retryMs, error: result.error };
}
