import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { cliCommand, defineCli, PluginCliError, type BbPluginApi } from '@get-bb/plugin-sdk';
import { z } from 'zod';
import { createOutbox } from './src/outbox.ts';
import { makePayload, questionDetail, sendWebhook, validateWebhook, type Notice, type NoticeKind, type Thread } from './src/notification.ts';
import { webhookMapSchema } from './src/intake/channels.ts';
import { LEARNING_MODES } from './src/intake/learn.ts';
import { createBot, type BotDeps, type BotSettings } from './src/bot/service.ts';
import { isBotToken } from './src/bot/discord.ts';
import { safeReason } from './src/bot/rest.ts';
import { createIntake } from './src/intake/service.ts';
import { rpcContract } from './src/rpc.ts';
import { createDiscordDelivery, NOTIFICATIONS } from './src/discord/delivery.ts';
import { webhookCapabilities } from './src/discord/format.ts';
import { LIMITS } from './src/discord/limits.ts';
import { bbTaskImageSource, collectScreenshots } from './src/discord/screenshots.ts';
import { webhookTransport } from './src/discord/webhook.ts';
import { PREVIEW_KINDS, runPreview, runSample, sdkPreviewIo } from './src/discord/cli.ts';

export { rpcContract };

export const PLUGIN_ID = 'discord-notifications';

/** `deps` is for tests only: a fake gateway socket and a fake Discord transport. */
export default async function plugin(bb: BbPluginApi, deps: BotDeps = {}) {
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
    // Discord intake (FV-8): routing, channels and learning.
    registryPath: { type: 'string', label: 'Routing registry path', default: '',
      description: 'Absolute path to the routing skill\'s registry.json. It is the only source for seat, model and effort.' },
    typesafeApiKey: { type: 'string', label: 'TypeSafe API key for Jev', secret: true },
    routeThreshold: { type: 'number', label: 'Route when Jev is at least this sure', default: 0.7,
      description: 'Below it, the person picks from the two most likely routes.',
      experimental_schema: z.number().min(0.5).max(0.99) },
    ownerDiscordUserId: { type: 'string', label: 'Owner\'s Discord user ID', default: '',
      description: 'Every other allowed person is a collaborator and runs only on a channel\'s isolated runner.',
      experimental_schema: z.string().regex(/^(?:\d{17,20})?$/, 'Enter a Discord user ID or leave blank') },
    learningMode: { type: 'select', label: 'Learning', options: [...LEARNING_MODES], default: 'propose',
      description: 'off: record only. propose: replay changes and keep them for you to apply. apply: also apply a change that passes replay on enough Discord messages.' },
    learningMinDiscord: { type: 'number', label: 'Labelled Discord messages before a change can apply by itself', default: 100,
      experimental_schema: z.number().int().min(10).max(100_000) },
    channelWebhooks: { type: 'string', label: 'Channel webhooks (managed on the Channels page)', secret: true,
      experimental_schema: z.string().refine(value => {
        if (value === '') return true;
        try {
          const parsed = webhookMapSchema.safeParse(JSON.parse(value));
          return parsed.success && Object.values(parsed.data).every(validateWebhook);
        } catch { return false; }
      }, 'Manage channel webhooks on the Channels page') },
    // Discord bot (FV-8 Phase B). With no token the bot stays off and nothing above changes.
    discordBotToken: { type: 'string', label: 'Discord bot token', secret: true,
      description: 'Turns the intake bot on. It reads only the Discord channels set on the Channels page.',
      experimental_schema: z.string().refine(value => value === '' || isBotToken(value), 'Paste the bot token exactly as the Discord developer portal shows it') },
    intakePaused: { type: 'boolean', label: 'Pause Discord intake', default: false,
      description: 'The bot reads nothing, replies to nothing and starts nothing until this is off. Paused messages are never started later.' },
    // Peter accepted in NM-3458 that a Discord-started run has the same permissions as a BB thread, for his own
    // typed messages only. Nothing in the runtime enforces the pull-request limit; the brief asks for it.
    discordStarts: { type: 'boolean', label: 'Let my Discord messages start runs', default: false,
      description: 'Off: every reply is a dry run and nothing reaches a run. On: your own typed messages in a live channel start runs, and your typed replies in a run\'s thread reach that run. A run started this way has the same permissions as a BB thread.' },
  });
  let current = await settings.get();
  const botSettings = (s: typeof current): BotSettings => ({
    token: s.discordBotToken || undefined, paused: s.intakePaused, starts: s.discordStarts, owner: s.ownerDiscordUserId, appUrl: s.appUrl || bb.server.experimental_appUrl || '',
  });
  settings.onChange((next, prev) => {
    current = next;
    bot.settingsChanged(botSettings(next), botSettings(prev));
  });
  const outbox = createOutbox(bb);
  const bbHosts = () => [current.appUrl, bb.server.experimental_appUrl].flatMap(u => { try { return u ? [new URL(u).hostname] : []; } catch { return []; } });
  // The plugin's own webhook is the `notifications` destination: a text channel, or the thread its URL names.
  // A Discord-started run's thread is `bot:<thread id>`, sent with the bot's token.
  const discord = createDiscordDelivery(bb, outbox, {
    bbHosts,
    resolve: name => name === NOTIFICATIONS
      ? (current.enabled && current.webhookUrl && validateWebhook(current.webhookUrl) ? webhookTransport(current.webhookUrl, webhookCapabilities('channel-message')) : null)
      : bot.transport(name),
  });
  const lifecycle = new AbortController();
  bb.onDispose(() => lifecycle.abort());
  let flushing: Promise<boolean> | null = null;

  const intake = createIntake(bb, {
    current: () => ({
      webhookUrl: current.webhookUrl, typesafeApiKey: current.typesafeApiKey, channelWebhooks: current.channelWebhooks, discordBotToken: current.discordBotToken,
      registryPath: current.registryPath, routeThreshold: current.routeThreshold, ownerDiscordUserId: current.ownerDiscordUserId,
      learningMode: z.enum(LEARNING_MODES).catch('propose').parse(current.learningMode), learningMinDiscord: current.learningMinDiscord,
    }),
    set: patch => settings.experimental_set(patch),
  });
  const bot = createBot(bb, PLUGIN_ID, intake, { current: () => botSettings(current) }, {
    post: (eventId, destination, event, images) => discord.post(eventId, destination, event, images),
    screenshots: deps.screenshots ?? ((taskKey, signal) => collectScreenshots(bbTaskImageSource(bb), { taskKey, attestedSha256: [], maxFileBytes: LIMITS.fileBytes }, signal)),
  }, deps);

  /**
   * Sends one due alert or queued Discord message; true when it tried one. The delivery service passes
   * its own signal, so a reload never waits on a send it already gave up.
   */
  async function flushOnce(signal: AbortSignal = lifecycle.signal): Promise<boolean> {
    if (flushing) return flushing;
    flushing = (async () => {
      // Alerts need the webhook; queued Discord messages go wherever their destination resolves, the bot included.
      const webhook = current.enabled && current.webhookUrl && validateWebhook(current.webhookUrl) ? current.webhookUrl : null;
      const item = webhook ? outbox.next() : null;
      if (!item || !webhook) {
        const sent = await discord.deliverNext(signal);
        if (sent.error) bb.log.warn(`${sent.error}; Discord message ${sent.id}`);
        return sent.id !== null;
      }
      const payload = makePayload(item.notice, {
        mentionUserId: current.mentionUserId,
        appUrl: current.appUrl || bb.server.experimental_appUrl || '',
      });
      const result = await sendWebhook(webhook, payload, signal);
      if (signal.aborted) return false;
      outbox.record(item.id, item.attempts, result);
      if (!result.ok) bb.log.warn(`${result.error}; notification ${item.id}`);
      return true;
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
    if (!current.notifyQuestions) return;
    const detail = questionDetail(interaction);
    if (detail === null) return;
    // A run Discord started asks in its own Discord thread, with no ping and no BB link.
    if (bot.owns(thread.id)) { bot.onQuestion(thread.id, interaction.id, detail.slice(0, 1800)); return; }
    if (!eligible(thread)) return;
    enqueue(thread, 'question', detail, `question:${interaction.id}`);
  });

  async function terminal(thread: Thread, failed: boolean) {
    // A run Discord started reports its stop in its own Discord thread (bot.onRunStopped), not here.
    if (bot.owns(thread.id)) return;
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
  bb.events.on('thread.idle', ({ thread }) => { terminal(thread, false); void bot.onRunStopped(thread, false, lifecycle.signal).catch(e => bb.log.warn(`discord run report failed: ${safeReason(e)}`)); });
  bb.events.on('thread.failed', ({ thread }) => { terminal(thread, true); void bot.onRunStopped(thread, true, lifecycle.signal).catch(e => bb.log.warn(`discord run report failed: ${safeReason(e)}`)); });

  bb.background.service('deliver', { async start(signal) {
    while (!signal.aborted) {
      // A backlog drains without the pause; Discord's rate limits still hold each send.
      if (await flushOnce(signal)) continue;
      try { await delay(1000, undefined, { signal }); }
      catch { break; }
    }
  } });

  // Learning is a schedule, never an agent turn. In the default `propose` mode it only proposes.
  bb.background.schedule('learn', '23 4 * * *', async () => {
    const result = await intake.runLearning(Date.now(), lifecycle.signal);
    bb.log.info(`learning: ${result.created.length} version(s) ${result.problems.join('; ')}`.trim());
  });

  bb.rpc.register(rpcContract, {
    overview: async () => ({ ...(await intake.overview()), bot: bot.status() }),
    'channels.list': () => intake.listChannels(),
    'channels.save': ({ channel, expectedUpdatedAt }) => intake.saveChannel(channel, expectedUpdatedAt),
    'channels.remove': ({ id }) => intake.removeChannel(id),
    'channels.setWebhook': ({ id, url }) => intake.setWebhook(id, url),
    'channels.try': ({ id, text, user }) => intake.tryMessage(id, text, user),
    'people.list': () => intake.listPeople(),
    'people.save': ({ person, expectedUpdatedAt }) => intake.savePerson(person, expectedUpdatedAt),
    'people.remove': ({ id }) => intake.removePerson(id),
    'learning.get': () => intake.learningView(),
    'learning.run': () => intake.runLearning(),
    'learning.apply': ({ id }) => intake.applyVersion(id),
    'learning.revert': ({ id }) => intake.revertVersion(id),
  });

  function status(test: { status: string; error: string | null } | null) {
    const r = intake.registry();
    const counts = intake.ledger.counts();
    return {
      enabled: current.enabled, configured: !!current.webhookUrl && validateWebhook(current.webhookUrl),
      notifyQuestions: current.notifyQuestions, notifyStops: current.notifyStops, notifyFailures: current.notifyFailures,
      mentionsEnabled: !!current.mentionUserId, deliveries: outbox.stats(), ...(test ? { test } : {}),
      intake: {
        phase: !current.discordBotToken ? 'B: bot off (no token); reads no Discord message and starts no thread'
          : current.intakePaused ? 'B: paused; reads nothing and starts no thread'
            : !current.discordStarts ? 'B: the bot replies with dry runs; starting runs from Discord is off'
              : 'B: the bot replies in configured channels; only the owner\'s own typed messages start runs, in live channels',
        bot: bot.status(),
        channels: intake.channels.list().length, registry: r instanceof Error ? r.message : `v${r.version} with ${Object.keys(r.seats).length} seats`,
        jevConfigured: !!current.typesafeApiKey, learningMode: current.learningMode, activeVersion: intake.ledger.activeVersion().id, ...counts,
      },
    };
  }
  const json = { type: 'boolean', description: 'Emit machine-readable JSON' } as const;
  const fail = (e: unknown, code: string): never => {
    throw new PluginCliError(e instanceof Error ? e.message : String(e), { code });
  };

  bb.cli.register(defineCli({
    name: 'discord-notifications',
    summary: 'Inspect and test harness Discord notifications, and dry-run Discord intake routing',
    commands: {
      status: cliCommand({
        summary: 'Show configuration and delivery counts without secrets', options: { json },
        run: () => ({ exitCode: 0, stdout: JSON.stringify(status(null), null, 2) + '\n' }),
      }),
      test: cliCommand({
        summary: 'Queue a test Discord ping', options: { json },
        async run(_input, ctx) {
          if (!current.enabled || !current.webhookUrl || !validateWebhook(current.webhookUrl)) {
            return { exitCode: 1, stdout: '', stderr: 'Set the secret webhook URL in BB Settings > Discord Notifications and enable notifications first.\n' };
          }
          const id = `test:${randomUUID()}`;
          outbox.enqueue(id, {
            kind: 'test', threadId: ctx.threadId ?? 'test', projectId: ctx.projectId ?? '',
            title: 'BB Discord notifications', detail: 'Test ping. Questions and thread stops will appear in this channel.', occurredAt: Date.now(),
          });
          await flushOnce();
          const test = outbox.status(id);
          return { exitCode: test.status === 'failed' ? 1 : 0, stdout: JSON.stringify(status(test), null, 2) + '\n' };
        },
      }),
      preview: cliCommand({
        summary: 'Write the Discord payloads for a Markdown file and a page that draws them. Posts nothing.',
        options: {
          file: { type: 'string', required: true, description: 'Markdown to format; optional front matter sets title, task, seat, status, pr and checks' },
          event: { type: 'enum', values: PREVIEW_KINDS, default: 'reply', description: 'What the text is: a run reply, a UI change, status cards, a message, or an alert' },
          image: { type: 'string', repeatable: true, description: 'Screenshot to attach, as <path> or <path>#<alt text>' },
          out: { type: 'string', description: 'Output directory; defaults to <file>-discord-preview beside the file' },
          channel: { type: 'enum', values: ['forum', 'text'], default: 'forum', description: 'Preview a forum channel webhook (a post per run) or a text channel webhook' },
          json,
        },
        async run(input, ctx) {
          try {
            const result = await runPreview({ file: input.options.file, event: input.options.event, images: input.options.image ?? [],
              out: input.options.out, channel: input.options.channel, bbHosts: bbHosts() }, await sdkPreviewIo(bb, ctx));
            return { exitCode: 0, stdout: input.options.json ? `${JSON.stringify(result, null, 2)}\n` : `Wrote ${result.payloads}\nWrote ${result.html}\n` };
          } catch (e) { return fail(e, 'preview_failed'); }
        },
      }),
      sample: cliCommand({
        summary: 'Post one sample message with a status card and two synthetic screenshots, then edit it once. Refuses a second run without --again.',
        options: { again: { type: 'boolean', description: 'Post another sample even though one was already posted' }, json },
        async run(input) {
          const result = await runSample(!!input.options.again, {
            configured: () => current.enabled && !!current.webhookUrl && validateWebhook(current.webhookUrl),
            kv: bb.storage.kv, delivery: discord, flush: async () => { await flushOnce(); }, bbHosts, id: randomUUID(),
          });
          return { exitCode: result.exitCode, stdout: `${JSON.stringify(result.report, null, 2)}\n` };
        },
      }),
      classify: cliCommand({
        summary: 'Dry run: show the parse, Jev\'s answer, the route, the spawn command and why. Starts nothing.',
        positionals: [{ name: 'text', description: 'The message, quoted', required: true }],
        options: {
          channel: { type: 'string', required: true, description: 'Channel name from the Channels page, or "history"' },
          user: { type: 'string', description: 'Pretend a Discord user id sent it, to check the allow-list' },
          json,
        },
        async run(input) {
          try { return { exitCode: 0, stdout: await intake.classifyCommand(input.positionals.text, input.options.channel, input.options.user ?? null, !!input.options.json) }; }
          catch (e) { return fail(e, 'classify_failed'); }
        },
      }),
      'run-task': cliCommand({
        summary: 'From a Discord-started run: name its BB task so the Discord thread can show the key',
        positionals: [{ name: 'key', description: 'Task key such as NM-123', required: true }],
        run(input, ctx) {
          if (!ctx.threadId) return { exitCode: 1, stdout: '', stderr: 'Run this from the BB thread that Discord started.\n' };
          const ok = bot.recordTask(ctx.threadId, input.positionals.key);
          return ok ? { exitCode: 0, stdout: `Recorded ${input.positionals.key} for this run.\n` }
            : { exitCode: 1, stdout: '', stderr: 'This thread was not started from Discord, or the key is not a task key like NM-123.\n' };
        },
      }),
      learn: cliCommand({
        summary: 'Run the learning pass now: propose, replay, and keep each change as a version', options: { json },
        async run(_input, ctx) {
          try {
            const r = await intake.runLearning(Date.now(), ctx.signal);
            const lines = r.created.map(v => `version ${v.id} ${v.status}: ${v.summary}${v.replay ? ` (${v.replay.reason})` : ''}`);
            return { exitCode: 0, stdout: `${[...r.problems, ...lines].join('\n') || 'Nothing to learn yet.'}\n` };
          } catch (e) { return fail(e, 'learn_failed'); }
        },
      }),
      seed: cliCommand({
        summary: 'Index BB history incrementally and classify new seed messages',
        options: { limit: { type: 'integer', min: 1, max: 500, default: 50, description: 'Threads to read in this call' }, json },
        async run(input, ctx) {
          try { return { exitCode: 0, stdout: JSON.stringify(await intake.seed(input.options.limit, ctx.signal)) + '\n' }; }
          catch (e) { return fail(e, 'seed_failed'); }
        },
      }),
    },
  }));
}
