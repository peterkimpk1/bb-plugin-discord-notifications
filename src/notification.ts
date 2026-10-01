import { z } from 'zod';
import type { PluginThreadEventPayloads } from '@get-bb/plugin-sdk';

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

export function safeText(value: string, max: number): string {
  return value.replace(/https:\/\/(?:discord\.com|discordapp\.com)\/api(?:\/v\d+)?\/webhooks\/\S+/gi, '[webhook redacted]')
    .replace(/@(everyone|here)/gi, '@\u200b$1').slice(0, max);
}

export function makePayload(notice: Notice, options: { mentionUserId: string; appUrl: string }) {
  const labels: Record<NoticeKind, string> = {
    question: 'Question needs your answer', completed: 'Thread completed',
    stopped: 'Thread stopped', failed: 'Thread failed', test: 'Notification test',
  };
  const shouldMention = notice.kind !== 'completed' && notice.kind !== 'stopped';
  const user = shouldMention && /^\d{17,20}$/.test(options.mentionUserId) ? options.mentionUserId : '';
  let link: string | undefined;
  if (options.appUrl) {
    const base = new URL(options.appUrl);
    base.pathname = notice.projectId && notice.projectId !== 'proj_personal'
      ? `/projects/${encodeURIComponent(notice.projectId)}/threads/${encodeURIComponent(notice.threadId)}`
      : `/threads/${encodeURIComponent(notice.threadId)}`;
    base.search = ''; base.hash = '';
    link = base.href;
  }
  return {
    username: 'BB',
    content: user ? `<@${user}> ${labels[notice.kind]}` : labels[notice.kind],
    allowed_mentions: { parse: [], users: user ? [user] : [] },
    embeds: [{
      title: safeText(notice.title, 256),
      description: safeText(notice.detail, 1800),
      ...(link ? { url: link } : {}),
      fields: [
        ...(link ? [{ name: 'Open thread', value: `[Open in BB web](${link})`, inline: false }] : []),
        { name: 'Thread', value: notice.threadId, inline: true },
      ],
      timestamp: new Date(notice.occurredAt).toISOString(),
    }],
  };
}

export type Delivery = { ok: true } | { ok: false; retryMs: number | null; error: string };
export async function sendWebhook(url: string, payload: ReturnType<typeof makePayload>, signal: AbortSignal): Promise<Delivery> {
  if (!validateWebhook(url)) return { ok: false, retryMs: null, error: 'Webhook URL is missing or invalid' };
  const target = new URL(url);
  target.searchParams.set('wait', 'true');
  try {
    const response = await fetch(target, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify(payload), redirect: 'error',
      signal: AbortSignal.any([signal, AbortSignal.timeout(10_000)]),
    });
    if (response.ok) {
      await response.body?.cancel();
      return { ok: true };
    }
    let retryMs: number | null = response.status >= 500 ? 15_000 : null;
    if (response.status === 429) {
      let retryAfter = Number(response.headers.get('retry-after'));
      try {
        const parsed = z.object({ retry_after: z.number().finite().nonnegative() }).safeParse(await response.json());
        if (parsed.success) retryAfter = parsed.data.retry_after;
      } catch { /* malformed rate-limit response uses the header or fallback */ }
      retryMs = Math.max(1000, Number.isFinite(retryAfter) && retryAfter > 0 ? retryAfter * 1000 : 15_000);
    } else { await response.body?.cancel(); }
    return { ok: false, retryMs, error: `Discord HTTP ${response.status}` };
  } catch {
    // Fetch errors can contain the token-bearing URL. Never propagate them.
    return { ok: false, retryMs: 15_000, error: signal.aborted ? 'Delivery canceled' : 'Discord connection failed or timed out' };
  }
}
