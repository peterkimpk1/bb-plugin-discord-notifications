import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import type { BbPluginApi } from '@get-bb/plugin-sdk';
import { z } from 'zod';
import { createOutbox } from './src/outbox.ts';
import { makePayload, questionDetail, sendWebhook, validateWebhook, type Notice, type NoticeKind, type Thread } from './src/notification.ts';

export default async function plugin(bb: BbPluginApi) {
  const settings = bb.settings.define({
    webhookUrl: { type: 'string', label: 'Discord webhook URL', secret: true,
      experimental_schema: z.string().refine(value => value === '' || validateWebhook(value), 'Enter an HTTPS Discord webhook URL') },
    mentionUserId: { type: 'string', label: 'Discord user ID to ping (optional)', default: '',
      experimental_schema: z.string().regex(/^(?:\d{17,20})?$/, 'Enter a Discord user ID or leave blank') },
    appUrl: { type: 'string', label: 'Public BB URL for thread links', default: '',
      experimental_schema: z.string().refine(value => {
        if (!value) return true;
        try { const u = new URL(value); return ['http:', 'https:'].includes(u.protocol) && !u.username && !u.password && !u.search && !u.hash; }
        catch { return false; }
      }, 'Enter the BB app URL without credentials, query parameters, or fragments') },
    enabled: { type: 'boolean', label: 'Send Discord notifications', default: true },
    notifyQuestions: { type: 'boolean', label: 'Notify when a user question is asked', default: true },
    notifyStops: { type: 'boolean', label: 'Notify when a thread completes or stops', default: true },
    notifyFailures: { type: 'boolean', label: 'Notify when a thread fails', default: true },
    includeHiddenThreads: { type: 'boolean', label: 'Include hidden worker threads', default: false },
  });
  let current = await settings.get();
  settings.onChange(next => { current = next; });
  const outbox = createOutbox(bb);
  const lifecycle = new AbortController();
  bb.onDispose(() => lifecycle.abort());
  let flushing: Promise<void> | null = null;

  async function flushOnce(): Promise<void> {
    if (flushing) return flushing;
    flushing = (async () => {
      if (!current.enabled || !current.webhookUrl || !validateWebhook(current.webhookUrl)) return;
      const item = outbox.next();
      if (!item) return;
      const payload = makePayload(item.notice, {
        mentionUserId: current.mentionUserId,
        appUrl: current.appUrl || bb.server.experimental_appUrl || '',
      });
      const result = await sendWebhook(current.webhookUrl, payload, lifecycle.signal);
      if (lifecycle.signal.aborted) return;
      outbox.record(item.id, item.attempts, result);
      if (!result.ok) bb.log.warn(`${result.error}; notification ${item.id}`);
    })().finally(() => { flushing = null; });
    return flushing;
  }

  function eligible(thread: Thread) {
    return current.enabled && !!current.webhookUrl && validateWebhook(current.webhookUrl)
      && (current.includeHiddenThreads || thread.visibility !== 'hidden');
  }

  function enqueue(thread: Thread, kind: NoticeKind, detail: string, id: string) {
    if (!eligible(thread)) return;
    const notice: Notice = {
      kind, threadId: thread.id, projectId: thread.projectId,
      title: thread.title || thread.titleFallback || 'Untitled thread',
      detail: detail.slice(0, 1800), occurredAt: Date.now(),
    };
    outbox.enqueue(id, notice);
  }

  bb.events.on('interaction.pending', ({ thread, interaction }) => {
    if (!current.notifyQuestions || !eligible(thread)) return;
    const detail = questionDetail(interaction);
    if (detail === null) return;
    enqueue(thread, 'question', detail, `question:${interaction.id}`);
  });

  async function terminal(thread: Thread, failed: boolean) {
    if (!eligible(thread) || (failed ? !current.notifyFailures : !current.notifyStops)) return;
    if (!failed) {
      try {
        const interactions = await bb.sdk.threads.interactions.list({ threadId: thread.id });
        if (interactions.some(i => i.status === 'pending' || i.status === 'resolving')) return;
      } catch {
        bb.log.warn(`Could not inspect pending interactions for ${thread.id}`);
      }
    }
    let runSeq: number = thread.updatedAt;
    let kind: NoticeKind = failed ? 'failed' : 'stopped';
    try {
      const events = await bb.sdk.threads.events.list({
        threadId: thread.id, order: 'desc', limit: '1',
        types: ['client/turn/requested', 'turn/started', 'system/thread/interrupted'],
      });
      const latest = events[0];
      runSeq = latest?.seq ?? runSeq;
      kind = failed ? 'failed' : latest?.type === 'system/thread/interrupted' ? 'stopped' : 'completed';
    } catch { bb.log.warn(`Could not inspect stop reason for ${thread.id}`); }
    const descriptions = { failed: 'The thread failed. Open BB to inspect the error.',
      stopped: 'The thread stopped. Open BB to continue.', completed: 'The thread finished its turn.' };
    enqueue(thread, kind, descriptions[kind], `terminal:${thread.id}:${runSeq}`);
  }
  bb.events.on('thread.idle', ({ thread }) => terminal(thread, false));
  bb.events.on('thread.failed', ({ thread }) => terminal(thread, true));

  bb.background.service('deliver', { async start(signal) {
    while (!signal.aborted) {
      await flushOnce();
      try { await delay(1000, undefined, { signal }); }
      catch { break; }
    }
  } });

  bb.cli.register({
    name: 'discord-notifications', summary: 'Inspect and test harness Discord notifications',
    commands: [
      { name: 'status', summary: 'Show configuration and delivery counts without secrets', usage: 'bb discord-notifications status [--json]' },
      { name: 'test', summary: 'Queue a test Discord ping', usage: 'bb discord-notifications test [--json]' },
    ],
    async run(argv, ctx) {
      const args = argv.filter(a => a !== '--json');
      if (args.length !== 1 || !['status', 'test'].includes(args[0]!)) {
        return { exitCode: 1, stdout: '', stderr: 'Usage: bb discord-notifications <status|test> [--json]\n' };
      }
      let test: { status: string; error: string | null } | null = null;
      if (args[0] === 'test') {
        if (!current.enabled || !current.webhookUrl || !validateWebhook(current.webhookUrl)) {
          return { exitCode: 1, stdout: '', stderr: 'Set the secret webhook URL in BB Settings > Discord Notifications and enable notifications first.\n' };
        }
        const id = `test:${randomUUID()}`;
        outbox.enqueue(id, {
          kind: 'test', threadId: ctx.threadId ?? 'test', projectId: ctx.projectId ?? '',
          title: 'BB Discord notifications', detail: 'Test ping. Questions and thread stops will appear in this channel.', occurredAt: Date.now(),
        });
        await flushOnce();
        test = outbox.status(id);
      }
      const status = { enabled: current.enabled, configured: !!current.webhookUrl && validateWebhook(current.webhookUrl),
        notifyQuestions: current.notifyQuestions, notifyStops: current.notifyStops, notifyFailures: current.notifyFailures,
        mentionsEnabled: !!current.mentionUserId, deliveries: outbox.stats(), ...(test ? { test } : {}) };
      return { exitCode: test?.status === 'failed' ? 1 : 0, stdout: JSON.stringify(status, null, 2) + '\n', stderr: '' };
    },
  });
}
