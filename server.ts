import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { cliCommand, defineCli, PluginCliError, type BbPluginApi } from '@get-bb/plugin-sdk';
import { z } from 'zod';
import { createSealer } from './src/egress.ts';
import { createOutbox, outcomeOf } from './src/outbox.ts';
import { openDatabase } from './src/db.ts';
import { createLimiter } from './src/discord/limiter.ts';
import { approvalDetail, makePayload, questionDetail, sendWebhook, validateWebhook, type Delivery, type Notice, type NoticeKind, type Thread } from './src/notification.ts';
import { parseWebhookMap, webhookMapSchema } from './src/intake/channels.ts';
import { configuredSecrets } from './src/intake/secrets.ts';
import { DEFAULT_IMAGE_MAX_MIB, IMAGE_MAX_MIB_CEILING } from './src/intake/images.ts';
import { LEARNING_MODES } from './src/intake/learn.ts';
import { forgetChannelHistory } from './src/bot/history.ts';
import { createBot, type BotDeps, type BotSettings, type LiveDeps } from './src/bot/service.ts';
import { providerLoginSource, providerUsageSource } from './src/bot/logins.ts';
import { catalogFrom } from './src/intake/seats.ts';
import { dayOf, PLUGIN_ID as BOT_PLUGIN_ID } from './src/bot/starts.ts';
import { DEFAULT_HARNESS_MODEL } from './src/bot/harness.ts';
import { parseProjectEnvironments, projectEnvironmentsSchema, registerWorkspaceProvider } from './src/bot/workspace.ts';
import { bbTaskSource } from './src/intake/tasks.ts';
import { BOT } from './src/bot/seam.ts';
import { bounded, untilStopped } from './src/lifecycle.ts';
import { isBotToken } from './src/bot/discord.ts';
import { createIntake } from './src/intake/service.ts';
import { rpcContract } from './src/rpc.ts';
import { createDiscordDelivery, NOTIFICATIONS } from './src/discord/delivery.ts';
import { webhookCapabilities } from './src/discord/format.ts';
import { webhookId, webhookTransport } from './src/discord/webhook.ts';
import { PREVIEW_KINDS, runPreview, runSample, sdkPreviewIo } from './src/discord/cli.ts';
import { runsListSchema } from './src/team-feed/engine.ts';
import { createTeamFeed, teamFeedTarget, type Observed } from './src/team-feed/store.ts';
import { bbTaskAttachmentSource, createRunEvidence } from './src/evidence/collect.ts';
import { ffmpegShrinker } from './src/evidence/clip.ts';
import { createOutsideLog } from './src/intake/outside.ts';

export { rpcContract };

export const PLUGIN_ID = 'discord-notifications';

/** `deps` is for tests only: a fake gateway socket and a fake Discord transport. */
/** How long a stopping delivery service lets the one request already out settle. Never longer. */
const SETTLE_MS = 500;
/** The longest an event handler waits on one call to the host. */
const HOST_MS = 10_000;
/** The team feed reads Factory's runs this often. */
const TEAM_FEED_POLL_MS = 30_000;
/** Why a read of Factory changed nothing, for the team feed's `status`. */
const TEAM_FEED_READ_ERRORS: Record<NonNullable<Observed['reason']>, string> = {
  'no-webhook': 'The team feed webhook is not set',
  unreadable: 'Factory answered in a form the team feed cannot read',
  loading: 'Factory is still building its first index',
};
/** Factory, whose `runs_list` the team feed reads. */
const FACTORY_PLUGIN_ID = 'factory-views';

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
      description: 'In a thread the bot opened, only this person\'s typed replies are read. Everyone else gets the dry-run reply to their own channel message and nothing more.',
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
    // Discord bot (FV-8 Phase B, step 1). With no token the bot stays off and nothing above changes.
    discordBotToken: { type: 'string', label: 'Discord bot token', secret: true,
      description: 'Turns the intake bot on. It reads only the Discord channels set on the Channels page and replies with the route a message would take. It starts a BB thread only when "Start runs from Discord" is on, and it never sends into one.',
      experimental_schema: z.string().refine(value => value === '' || isBotToken(value), 'Paste the bot token exactly as the Discord developer portal shows it') },
    intakePaused: { type: 'boolean', label: 'Pause Discord intake', default: false,
      description: 'The bot reads nothing and replies to nothing until this is off. A message sent before the pause ended is never answered later, and a reply not yet sent when you pause is dropped.' },
    // Starting runs from Discord (FV-20). On by default (Peter, 2026-12-14). Off: the bot replies with routes only.
    discordStarts: { type: 'boolean', label: 'Start runs from Discord', default: true,
      description: 'The owner\'s own typed message in a channel can start one BB thread: on the owner\'s machine, in a project the channel allows, for any work type in the routing registry (every channel starts every work type), with no cap on runs. It is an ordinary BB thread in the auto permission mode, or less if the machine allows less, and its brief lets it open a ready pull request. The bot replies once with the route and the BB thread, and, when "Post a finished run\'s reply" is on, once more with the run\'s final reply when it finishes. A message starts a run only when it was sent after this came on, a pause ended or the plugin loaded. Separate from pause.' },
    discordRunReplies: { type: 'boolean', label: 'Post a finished run\'s reply in its Discord thread', default: true,
      description: 'When a run started from Discord finishes, its final reply is posted once in the Discord thread the bot opened for it: redacted, cut to one Discord message with a note that it continues in BB, with the run\'s pull request link and no mention. A run that fails gets a short failure line instead. A run that finishes while this is off is never posted later.' },
    // Steering a run from its Discord thread (FV-16). On by default. Off: a reply in a run's thread gets the dry reply.
    discordSteering: { type: 'boolean', label: 'Steer runs from Discord', default: true,
      description: 'Each run started from Discord gets a card in its Discord thread with its state, its task\'s GitHub issue, its pull request, the question it waits on as buttons, and Stop. Only the owner\'s typed reply in the thread reaches the run, as their next message or as the answer to its question; only the owner\'s presses count. A reply asking to merge, deploy or touch production, and any approval, is refused: do those in BB. The owner is mentioned once when a run needs them and once when it is ready.' },
    // The run card's Open in BB link button (NM-3887). On by default. Off: the card links only to GitHub.
    discordCardBbLink: { type: 'boolean', label: 'Show Open in BB on run cards', default: true,
      description: 'A run\'s card in Discord gets an Open in BB button that links to its thread under the Public BB URL. Everyone in the channel sees the link; only someone signed in to this BB can open it. Off: the card links only to the pull request on GitHub.' },
    // Spawning a child run from a run's Discord thread (FV-44). On by default. Off: a spawn command starts nothing and is told so.
    discordThreadSpawns: { type: 'boolean', label: 'Spawn child runs from a run\'s Discord thread', default: true,
      description: 'In the Discord thread of a run that is still going, the owner\'s typed "spawn <request>" starts a new BB thread whose parent is that run, with "model:<id>" and "effort:<level>" to run it on another model BB lists. It runs in the run\'s project, within the channel\'s ceiling, and gets a Discord thread of its own in the same channel, linked from the run\'s thread. The request routes as a channel message does: a work tag such as #ui if it has one, otherwise the classifier. One that nothing routes to a single kind of work, or with a model BB does not list, a retired model or an effort the model does not take, starts nothing. Only the owner\'s typed text reaches the new run. Needs "Start runs from Discord" on too. A message sent before it was turned on or off starts nothing. Separate from steering and pause.' },
    // Collaborators starting runs from Discord (FV-14, NM-3455). On by default. Off: everyone but the owner gets a dry run.
    discordCollaboratorStarts: { type: 'boolean', label: 'Let collaborators start runs from Discord', default: true,
      description: 'A collaborator with a People record can start, in any channel the bot reads, a BB thread from their own typed message, without asking you: only on the BB machine you assigned them in People, only in a project both the channel and their record allow, within both ceilings\' seats, in the same permission mode and with the same pull-request limit as yours. The same grammar, routing and redaction rules apply, and the brief names them from their People record. They can steer, answer, stop and spawn from their own run\'s thread only, when those switches are on; you can act on every run. Needs "Start runs from Discord" on too. A message sent before it was turned on or off starts nothing.' },
    // The harness seat (FV-68, NM-3936). Off by default.
    discordHarness: { type: 'boolean', label: 'Answer and scope on the bb harness', default: false,
      description: 'Your own question, and your own request the classifier is unsure of, goes to a BB thread on the bb harness provider, which runs in the bb server with no worktree or machine. It answers a question in the request\'s Discord thread, and asks an unclear request\'s scoping questions there; your replies in the thread go on with it. Once the request is clear it writes it out, and your "start" in the thread starts it through the same checks as any start. Its brief lets it read BB and the Factory and change nothing, but bb\'s harness runs with full permissions on the bb server: only your own messages are sent to it (collaborators\' route as before), yet what it reads in BB and the Factory, which others write, can steer it too. Needs "Start runs from Discord" on. Off, or with the harness signed out, messages route as before.' },
    discordHarnessModel: { type: 'string', label: 'Harness model', default: DEFAULT_HARNESS_MODEL,
      description: 'The model the harness seat runs on, as BB lists it for the bb-harness provider.' },
    trackerMirrorCache: { type: 'string', label: 'Tracker mirror cache file', default: '',
      description: 'Absolute path to the tracker mirror\'s mirror-cache.json. A run\'s card links its task\'s GitHub issue when the mirror made one. Empty: no issue link.' },
    githubIssueRepo: { type: 'string', label: 'GitHub repository of mirrored issues', default: '',
      description: 'owner/repo, the repository the tracker mirror opens issues in.',
      experimental_schema: z.string().regex(/^(?:[A-Za-z0-9_.-]{1,100}\/[A-Za-z0-9_.-]{1,100})?$/, 'Enter owner/repo or leave blank') },
    projectEnvironments: { type: 'string', label: 'Environment command per project (JSON)', default: '',
      description: 'Where a run from Discord works. Empty: BB\'s own new worktree, for every project. Otherwise a map from BB project id to {"command", "needsTask", "timeoutMinutes"}: the command runs on the run\'s machine, in the project\'s checkout, with BB_THREAD_ID, BB_TASK_KEY and BB_TASK_NUMBER set, and its last line of output is {"path": "/absolute/path"}.',
      experimental_schema: z.string().refine(value => {
        if (value.trim() === '') return true;
        try { return projectEnvironmentsSchema.safeParse(JSON.parse(value)).success; } catch { return false; }
      }, 'Enter a JSON map from BB project id to {"command": "...", "needsTask": true|false}') },
    intakeImageMaxMiB: { type: 'number', label: 'Largest image the bot keeps (MiB)', default: DEFAULT_IMAGE_MAX_MIB,
      description: `An image over this is skipped and named in the reply. The default is Discord's own upload limit per file (${DEFAULT_IMAGE_MAX_MIB} MiB); the most is ${IMAGE_MAX_MIB_CEILING}, under the 35 MB a BB project attachment can hold.`,
      experimental_schema: z.number().int().min(1).max(IMAGE_MAX_MIB_CEILING) },
    // Team feed (FV-4): one forum post per Factory run in a team channel. One way: a forum webhook, no bot.
    teamFeedEnabled: { type: 'boolean', label: 'Post run events to the team feed', default: false,
      description: 'Each Factory run gets one post in the team feed\'s forum channel. The post is updated when the run starts, needs a decision, has a pull request ready, is merged or fails, and nothing else is posted. Posts link to no BB page and mention no one. Runs that already exist when this comes on are posted only when they next change.' },
    teamFeedWebhookUrl: { type: 'string', label: 'Team feed webhook URL (forum channel)', secret: true,
      description: 'A webhook for a Discord forum channel, used only for the team feed. Separate from the Discord webhook URL and the bot.',
      experimental_schema: z.string().refine(value => value === '' || validateWebhook(value), 'Enter an HTTPS Discord webhook URL') },
    // Run evidence (FV-18). Off: no task attachment is read and nothing more is posted.
    postRunEvidence: { type: 'boolean', label: 'Post verified run evidence', default: false,
      description: 'A run\'s screenshots, screen recordings and self-contained HTML demo, attached to its BB task while it worked, are uploaded in the team feed\'s post for the run and after a Discord-started run\'s final reply. Only a file proven to come from a seeded local preview, or a local capture of a demo file, is uploaded: its provenance record, or a visual-render attestation, is checked against its bytes first, and any text in it must be text a run\'s reply could show. Anything else is withheld, and the message says how many and why. Files go up to 8 MiB each; a larger clip is re-encoded with this machine\'s ffmpeg when it has one, or skipped with a note. Each file is posted once per run. Nothing is hosted or linked.' },
  });
  let current = await settings.get();
  const botSettings = (s: typeof current): BotSettings => ({
    token: s.discordBotToken || undefined, paused: s.intakePaused, owner: s.ownerDiscordUserId, appUrl: s.appUrl || bb.server.experimental_appUrl || '',
    starts: { on: s.discordStarts, environments: parseProjectEnvironments(s.projectEnvironments), replies: s.discordRunReplies, spawns: s.discordThreadSpawns, collaborators: s.discordCollaboratorStarts },
    imageMaxMiB: s.intakeImageMaxMiB,
    steering: s.discordSteering, cardBbLink: s.discordCardBbLink,
    harness: { on: s.discordHarness, model: s.discordHarnessModel.trim() || DEFAULT_HARNESS_MODEL },
    mirror: { path: s.trackerMirrorCache, repo: s.githubIssueRepo },
  });
  /**
   * What the sealer removes and relabels, from the current settings: every secret this plugin holds
   * (and the token half of each webhook URL), and the hosts that need BB to open.
   */
  const egressOf = (s: typeof current) => ({
    secrets: configuredSecrets([s.webhookUrl, s.typesafeApiKey, s.discordBotToken, s.teamFeedWebhookUrl, ...Object.values(parseWebhookMap(s.channelWebhooks))]),
    bbHosts: [s.appUrl, bb.server.experimental_appUrl].flatMap(u => { try { return u ? [new URL(u).hostname] : []; } catch { return []; } }),
  });
  let egress = egressOf(current);
  /** The plugin's one way out (`src/egress.ts`). Every store, transport and the classifier client gets this one. */
  const seal = createSealer(() => egress);
  settings.onChange((next, prev) => {
    current = next;
    egress = egressOf(next);
    bot.settingsChanged(botSettings(next), botSettings(prev));
  });
  const outbox = createOutbox(bb, seal);
  /** Discord's rate limits, shared by every sender in this plugin and kept across reloads. */
  const limiter = createLimiter(openDatabase(bb));
  const teamFeedConfigured = () => !!current.teamFeedWebhookUrl && validateWebhook(current.teamFeedWebhookUrl);
  const teamFeedOn = () => current.teamFeedEnabled && teamFeedConfigured();
  /** The team feed webhook's id, which is not a secret; its URL and token stay in the settings. */
  const teamFeedWebhookId = () => (current.teamFeedWebhookUrl && teamFeedConfigured() ? webhookId(current.teamFeedWebhookUrl) : null);
  // The plugin's own webhook is the `notifications` destination: a text channel, or the thread its URL names.
  const discord = createDiscordDelivery(bb, outbox, {
    seal,
    resolve: (name, row) => name === BOT ? bot.outbound(row)
      : teamFeedTarget(name, { enabled: current.teamFeedEnabled, url: current.teamFeedWebhookUrl }, limiter)
        ?? (name === NOTIFICATIONS && current.enabled && current.webhookUrl && validateWebhook(current.webhookUrl)
          ? webhookTransport(current.webhookUrl, webhookCapabilities('channel-message'), limiter) : null),
  });
  // A run's verified evidence (FV-18): read from its task when an event posts it, never otherwise.
  const evidence = createRunEvidence({
    db: openDatabase(bb), seal, on: () => current.postRunEvidence,
    attachments: deps.evidence?.attachments ?? bbTaskAttachmentSource(bb),
    shrink: deps.evidence ? deps.evidence.shrink ?? null : ffmpegShrinker(),
  });
  const teamFeed = createTeamFeed({ db: openDatabase(bb), seal, delivery: discord, webhookId: teamFeedWebhookId, evidence });
  /** The team feed's last read of Factory, for `status`; null while the feed is off. */
  let teamFeedPoll: { at: number; ok: boolean; error: string | null; unavailable: string[] } | null = null;
  const lifecycle = new AbortController();
  bb.onDispose(() => lifecycle.abort());
  let flushing: Promise<boolean> | null = null;
  /** Ends the delivery service's idle wait, so a reply queued now is sent now. */
  let wakeDelivery: (() => void) | null = null;

  const intake = createIntake(bb, {
    current: () => ({
      webhookUrl: current.webhookUrl, typesafeApiKey: current.typesafeApiKey, channelWebhooks: current.channelWebhooks,
      registryPath: current.registryPath, routeThreshold: current.routeThreshold, ownerDiscordUserId: current.ownerDiscordUserId,
      collaboratorStarts: current.discordStarts && current.discordCollaboratorStarts,
      learningMode: z.enum(LEARNING_MODES).catch('propose').parse(current.learningMode), learningMinDiscord: current.learningMinDiscord,
    }),
    set: patch => settings.experimental_set(patch),
  }, seal);
  /** The pull request on an environment's branch, from the GitHub PR Status plugin, BB's source for it now. */
  const pullRequest = async ({ environmentId }: { environmentId: string }) => {
    const rows = await bb.sdk.plugins.callRpc({
      pluginId: 'bb--github-pr-status', method: 'pullRequests', input: { keys: [environmentId] } as never, outputSchema: z.record(z.string(), z.unknown()),
    });
    return rows[environmentId];
  };
  // BB is read only when a member is called: the host's SDK is not ready while the plugin loads.
  const live: LiveDeps = {
    threads: {
      spawn: args => bb.sdk.threads.spawn(args),
      list: args => bb.sdk.threads.list(args),
      get: args => bb.sdk.threads.get(args),
      getPluginMetadata: args => bb.sdk.threads.getPluginMetadata(args),
    },
    hosts: async signal => {
      try {
        const listed = await bounded(bb.sdk.hosts.list(), signal, HOST_MS);
        return listed.map(h => ({ id: h.id, status: h.status, maxPermissionMode: h.maxPermissionMode }));
      } catch (error) {
        if (signal.aborted) throw error;
        return null;
      }
    },
    logins: providerLoginSource(bb),
    usage: providerUsageSource(bb),
    catalog: signal => catalogFrom(bb.sdk.providers, signal),
    tasks: bbTaskSource(bb),
    // A finished run's reply is read through BB's thread API (the thread and its output), and its
    // environment's pull request from the GitHub PR Status plugin, BB's source for it now.
    runs: {
      get: args => bb.sdk.threads.get(args),
      output: args => bb.sdk.threads.output(args),
      pullRequest,
    },
    evidence,
    // `workload` typed at the bot (FV-67): Factory counts it from what it already read.
    workload: (input, signal) => bounded(bb.sdk.plugins.callRpc({ pluginId: FACTORY_PLUGIN_ID, method: 'workload_get', input: input as never, outputSchema: z.unknown(), signal }), signal, HOST_MS),
    // Steering (FV-16): the owner's reply as the run's next message, an answer to its question, Stop.
    // Called only while `discordSteering` is on, each right after the gate's check (`steer.ts`).
    steer: {
      get: args => bb.sdk.threads.get(args),
      interactions: args => bb.sdk.threads.interactions.list(args),
      resolve: args => bb.sdk.threads.interactions.resolve(args as never),
      send: args => bb.sdk.threads.send(args as never),
      stop: args => bb.sdk.threads.stop(args),
      pullRequest,
      // A finished run's final message, for the `Next:` lines its card suggests (NM-3896).
      output: args => bb.sdk.threads.output(args),
      // The run's todo list, as BB reports it for the thread: the steps on its card (NM-3889).
      steps: ({ threadId }) => bb.sdk.status.get({ threadId }),
    },
    // The harness seat (NM-3936): a thread on bb-harness, its state and last reply, and a follow-up as its next message.
    harness: {
      spawn: args => bb.sdk.threads.spawn(args as never),
      get: args => bb.sdk.threads.get(args),
      output: args => bb.sdk.threads.output(args),
      send: args => bb.sdk.threads.send(args as never),
      lastTurn: async ({ threadId }) => (await bb.sdk.threads.events.list({ threadId, order: 'desc', limit: '1', types: ['turn/started'] }))[0]?.seq ?? 0,
    },
  };
  /** Root threads started outside intake (NM-3933): counted, never stopped. */
  const outside = createOutsideLog(intake.db, seal);
  const bot = createBot(bb, intake, { delivery: discord, limiter, wake: () => wakeDelivery?.() }, { current: () => botSettings(current) }, deps, live);
  // A project with an environment command gets its worktree from that command, on the run's machine (`workspace.ts`).
  registerWorkspaceProvider(bb, { db: intake.db, seal, environments: () => parseProjectEnvironments(current.projectEnvironments) });

  // Whatever an earlier load left mid-send may have reached Discord: it is marked unknown, never sent again.
  const interrupted = outbox.recover() + discord.queue.recover();
  if (interrupted) bb.log.warn(`${interrupted} Discord send(s) were interrupted and may or may not have been delivered; they are not sent again`);

  /**
   * Sends one due alert or queued Discord message; true when it tried one. Each row is taken before
   * its request leaves and settled after, even when `signal` aborts mid-request. The delivery
   * service passes its own signal, so a reload never waits on a send.
   */
  async function flushOnce(signal: AbortSignal = lifecycle.signal): Promise<boolean> {
    if (flushing) return flushing;
    flushing = (async () => {
      // Alerts need the webhook; queued Discord messages go wherever their destination resolves.
      const webhook = current.enabled && current.webhookUrl && validateWebhook(current.webhookUrl) ? current.webhookUrl : null;
      const item = webhook ? outbox.next() : null;
      if (!item || !webhook) {
        const sent = await discord.deliverNext(signal);
        if (sent.error) bb.log.warn(`${sent.error}; Discord message ${sent.id}`);
        return sent.id !== null;
      }
      // Built before the row is taken: a payload that cannot be built has sent nothing.
      const payload = makePayload(item.notice, {
        mentionUserId: current.mentionUserId,
        appUrl: current.appUrl || bb.server.experimental_appUrl || '', seal,
      });
      if (!outbox.claim(item.id)) return true;
      const result = await sendWebhook(webhook, payload, signal, limiter)
        .catch((): Delivery => ({ ok: false, retryMs: null, error: 'The send stopped unexpectedly', ambiguous: true }));
      outbox.record(item.id, outcomeOf(result));
      if (!result.ok && !result.held) bb.log.warn(`${result.error}; notification ${item.id}`);
      return true;
    })().finally(() => { flushing = null; });
    return flushing;
  }

  function eligible(thread: Thread) {
    // A run the bot started raises no alert: its owner was told which BB thread it is, and follows it there.
    return current.enabled && !!current.webhookUrl && validateWebhook(current.webhookUrl)
      && (current.includeHiddenThreads || thread.visibility !== 'hidden') && thread.originPluginId !== BOT_PLUGIN_ID;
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
    // A run the bot started asks something: its card in Discord shows it (`steer.ts`).
    if (thread.originPluginId === BOT_PLUGIN_ID) bot.runChanged();
    if (!current.notifyQuestions) return;
    // An approval request is the one thing that mentions the user: it cannot be given in Discord, so its alert links the thread.
    const approval = approvalDetail(interaction);
    if (approval !== null) { enqueue(thread, 'approval', approval, `approval:${interaction.id}`); return; }
    const detail = questionDetail(interaction);
    if (detail === null) return;
    if (!eligible(thread)) return;
    enqueue(thread, 'question', detail, `question:${interaction.id}`);
  });

  async function terminal(thread: Thread, failed: boolean) {
    if (!eligible(thread) || (failed ? !current.notifyFailures : !current.notifyStops)) return;
    if (!failed) {
      try {
        // The host's calls take no signal; each is bounded so an event handler never outlives the plugin.
        const interactions = await bounded(bb.sdk.threads.interactions.list({ threadId: thread.id }), lifecycle.signal, HOST_MS);
        if (interactions.some(i => i.status === 'pending' || i.status === 'resolving')) return;
      } catch {
        if (lifecycle.signal.aborted) return;
        bb.log.warn(`Could not inspect pending interactions for ${thread.id}`);
      }
    }
    let runSeq: number = thread.updatedAt;
    let kind: NoticeKind = failed ? 'failed' : 'stopped';
    try {
      const events = await bounded(bb.sdk.threads.events.list({
        threadId: thread.id, order: 'desc', limit: '1',
        types: ['client/turn/requested', 'turn/started', 'system/thread/interrupted'],
      }), lifecycle.signal, HOST_MS);
      const latest = events[0];
      runSeq = latest?.seq ?? runSeq;
      kind = failed ? 'failed' : latest?.type === 'system/thread/interrupted' ? 'stopped' : 'completed';
    } catch {
      // The plugin is going away: an alert queued now would be decided on a guess.
      if (lifecycle.signal.aborted) return;
      bb.log.warn(`Could not inspect stop reason for ${thread.id}`);
    }
    const descriptions = { failed: 'The thread failed. Open BB to inspect the error.',
      stopped: 'The thread stopped. Open BB to continue.', completed: 'The thread finished its turn.' };
    enqueue(thread, kind, descriptions[kind], `terminal:${thread.id}:${runSeq}`);
  }
  // A run the bot started that came to rest: its final reply is looked for now, not at the next tick.
  const rested = (thread: Thread) => { if (thread.originPluginId === BOT_PLUGIN_ID) bot.runRested(); };
  /**
   * A root thread started outside intake (NM-3933, `outside.ts`) is logged the moment BB says it was
   * created. Its machine and model are read after: the machine from its environment, which may not be
   * provisioned yet, so a thread still missing either is read again when it turns active.
   */
  /** Threads read once with their environment known: never read again, whatever a value came to. */
  const outsideRead = new Set<string>();
  const fillOutside = async (thread: Thread) => {
    const signal = lifecycle.signal;
    if (thread.environmentId) outsideRead.add(thread.id);
    // Each read on its own: one that fails leaves only its own value unknown.
    const read = async <T>(call: () => Promise<T>): Promise<T | null> => { try { return await bounded(call(), signal, HOST_MS); } catch { return null; } };
    const environmentId = thread.environmentId;
    const hostId = environmentId ? (await read(() => bb.sdk.environments.get({ environmentId })))?.hostId ?? null : null;
    const model = (await read(() => bb.sdk.threads.defaultExecutionOptions({ threadId: thread.id })))?.model ?? null;
    if (!signal.aborted) outside.fill(thread.id, { hostId, model });
  };
  bb.events.on('thread.created', ({ thread }) => {
    if (outside.record(thread)) return fillOutside(thread).catch(() => undefined);
  });
  bb.events.on('thread.active', ({ thread }) => {
    if (!outsideRead.has(thread.id) && outside.missing(thread.id)) return fillOutside(thread).catch(() => undefined);
  });
  bb.events.on('thread.idle', ({ thread }) => { rested(thread); return terminal(thread, false); });
  bb.events.on('thread.failed', ({ thread }) => { rested(thread); return terminal(thread, true); });

  bb.background.service('deliver', { async start(signal) {
    while (!signal.aborted) {
      // A backlog drains without the pause; Discord's rate limits still hold each send.
      const flush = flushOnce(signal).catch(() => false);
      if (!await untilStopped(flush, signal)) {
        // The stop has reached the request. It gets a moment to settle its row with what it knows; a
        // send that still has not returned is left `sending`, which the next load reads as unknown.
        await Promise.race([flush, delay(SETTLE_MS, undefined, { ref: false })]);
        break;
      }
      if (await flush) continue;
      // Nothing is due. A row still marked `sending` that this load is not sending has no sender left
      // (it was cut off without the chance to settle), so it is settled now instead of at the next load.
      const orphaned = outbox.recover() + discord.queue.recover();
      if (orphaned) bb.log.warn(`${orphaned} Discord send(s) had no sender left and may or may not have been delivered; they are not sent again`);
      // Idle: until a second passes, something is queued, or the service stops.
      const idle = new AbortController();
      wakeDelivery = () => idle.abort();
      await delay(1000, undefined, { signal: AbortSignal.any([signal, idle.signal]) }).catch(() => undefined);
      wakeDelivery = null;
    }
  } });

  /**
   * One read of Factory's runs for the team feed (`src/team-feed/`). Off, or with no webhook, it reads
   * nothing and drops the baseline. Factory not installed, stopped or answering in another shape is
   * recorded for `status` and changes nothing.
   */
  async function pollTeamFeed(signal: AbortSignal) {
    if (!teamFeedOn()) {
      teamFeed.disarm();
      teamFeedPoll = null;
      return;
    }
    let answer: unknown;
    try {
      answer = await bounded(bb.sdk.plugins.callRpc({ pluginId: FACTORY_PLUGIN_ID, method: 'runs_list', input: null, outputSchema: runsListSchema, signal }), signal, HOST_MS);
    } catch {
      if (!signal.aborted) teamFeedPoll = { at: Date.now(), ok: false, error: 'Factory did not answer: it may not be installed or running', unavailable: [] };
      return;
    }
    // The feed may have been turned off while Factory answered.
    if (signal.aborted || !teamFeedOn()) return;
    try {
      const result = teamFeed.observe(answer);
      teamFeedPoll = { at: Date.now(), ok: result.ok, error: result.reason && TEAM_FEED_READ_ERRORS[result.reason], unavailable: result.unavailable };
      if (result.queued > 0) wakeDelivery?.();
    } catch {
      teamFeedPoll = { at: Date.now(), ok: false, error: 'The team feed could not record Factory\'s runs', unavailable: [] };
      bb.log.warn('The team feed could not record Factory\'s runs');
    }
    // After the cards it follows are queued, so reading a run's task never holds one.
    try {
      if (!signal.aborted && teamFeedOn() && (await teamFeed.evidence(signal)) > 0) wakeDelivery?.();
    } catch {
      if (!signal.aborted) bb.log.warn('The team feed could not queue a run\'s evidence');
    }
  }
  bb.background.service('team-feed', { async start(signal) {
    while (!signal.aborted) {
      // A read that fails in a way not foreseen above costs this read only, never the service.
      await pollTeamFeed(signal).catch(() => undefined);
      await delay(TEAM_FEED_POLL_MS, undefined, { signal }).catch(() => undefined);
    }
  } });

  // Learning is a schedule, never an agent turn. In the default `propose` mode it only proposes.
  bb.background.schedule('learn', '23 4 * * *', async () => {
    const result = await intake.runLearning(Date.now(), lifecycle.signal);
    bb.log.info(`learning: ${result.created.length} version(s) ${result.problems.join('; ')}`.trim());
  });

  bb.rpc.register(rpcContract, {
    overview: async () => ({ ...(await intake.overview()), bot: bot.status(), outsideIntake: outsideCounts() }),
    'channels.list': () => intake.listChannels(),
    // A Discord thread's id is not a channel's: asked before the record is saved (`bot.channelProblem`).
    // Saving a channel connects nothing again: what a channel answers is a rule the gate applies.
    'channels.save': async ({ channel, expectedUpdatedAt }) => {
      const place = channel.discordChannelId ?? '';
      const validation = bot.channelProblem(place);
      const enrollment = place && place !== intake.channels.get(channel.id)?.discordChannelId ? bot.prepareEnrollment() : null;
      const problem = await validation;
      if (problem) return { ok: false as const, problems: [problem] };
      let afterCommit: (() => void) | undefined;
      const saved = intake.db.transaction(() => {
        const previous = intake.channels.get(channel.id)?.discordChannelId ?? '';
        const result = intake.saveChannel(channel, expectedUpdatedAt);
        if (result.ok && previous !== place) {
          if (previous) forgetChannelHistory(intake.db, previous);
          if (place) {
            forgetChannelHistory(intake.db, place);
            afterCommit = enrollment?.(bot.channelPlaces(place));
          }
        }
        return result;
      })();
      afterCommit?.();
      return saved;
    },
    'channels.remove': ({ id }) => intake.removeChannel(id),
    'discord.channels': () => bot.directory(),
    'channels.setWebhook': ({ id, url }) => intake.setWebhook(id, url),
    'channels.try': ({ id, text, user }) => intake.tryMessage(id, text, user),
    'starts.recent': ({ limit }) => ({ starts: bot.recentStarts(limit) }),
    'threads.channels': ({ threadIds }) => ({ channels: bot.threadChannels(threadIds) }),
    'contributors.threads': input => bot.contributorThreads(input),
    'starts.authors': ({ runThreadIds }) => bot.startAuthors(runThreadIds),
    'seats.get': () => intake.seats(lifecycle.signal),
    'seats.save': ({ token, changes }) => intake.saveSeats(token, changes, lifecycle.signal),
    'people.list': () => intake.listPeople(),
    'people.save': ({ person, expectedUpdatedAt }) => intake.savePerson(person, expectedUpdatedAt),
    'people.remove': ({ id }) => intake.removePerson(id),
    'roles.createAgain': ({ guildId, work, attempt }) => bot.createRoleAgain(guildId, work, attempt),
    // The Intake page's switch: the plugin setting itself, so its listener restarts the start window.
    'starts.collaborators': async ({ on }) => {
      await settings.experimental_set({ discordCollaboratorStarts: on });
      return { on: (await settings.get()).discordCollaboratorStarts };
    },
    'learning.get': () => intake.learningView(),
    'learning.run': () => intake.runLearning(),
    'learning.apply': ({ id }) => intake.applyVersion(id),
    'learning.revert': ({ id }) => intake.revertVersion(id),
    'learning.image': ({ file }) => intake.image(file),
    'teamFeed.status': () => teamFeedStatus(),
  });

  function teamFeedStatus() {
    return { enabled: current.teamFeedEnabled, configured: teamFeedConfigured(), ...teamFeed.status(), lastPoll: teamFeedPoll };
  }

  function status(test: { status: string; error: string | null } | null) {
    const r = intake.registry();
    const counts = intake.ledger.counts();
    return {
      enabled: current.enabled, configured: !!current.webhookUrl && validateWebhook(current.webhookUrl),
      notifyQuestions: current.notifyQuestions, notifyStops: current.notifyStops, notifyFailures: current.notifyFailures,
      mentionsEnabled: !!current.mentionUserId, deliveries: outbox.stats(), ...(test ? { test } : {}),
      teamFeed: teamFeedStatus(),
      intake: {
        phase: !current.discordBotToken ? 'B step 1: bot off (no token); reads no Discord message and starts no thread'
          : current.intakePaused ? 'B step 1: paused; reads nothing, replies to nothing and starts no thread'
            : current.discordStarts && current.discordCollaboratorStarts ? 'B step 2: the owner\'s own message, and a collaborator\'s with a People record, in a configured channel can start one BB thread on the sender\'s assigned machine, for any work type, within both ceilings; anyone else gets the route only'
            : current.discordStarts ? 'B step 2: the owner\'s own message in a configured channel can start one BB thread, for any work type, within the channel\'s ceiling; everyone else gets the route only'
              : 'B step 1: the bot replies in configured channels with the route it would take; it starts no thread',
        starts: { on: current.discordStarts, collaborators: current.discordCollaboratorStarts,
          environments: (() => { const e = parseProjectEnvironments(current.projectEnvironments); return e instanceof Error ? e.message : Object.keys(e); })() },
        askedByChannel: intake.channels.list().map(c => ({ channel: c.name, ...intake.askedRate(c.id) })),
        bot: bot.status(),
        channels: intake.channels.list().length, registry: r instanceof Error ? r.message : `v${r.version} with ${Object.keys(r.seats).length} seats`,
        jevConfigured: !!current.typesafeApiKey, learningMode: current.learningMode, activeVersion: intake.ledger.activeVersion().id, ...counts,
        images: intake.images.usage(),
        // Root threads started outside intake (NM-3933): no ledger row, no route, no Discord thread.
        outsideIntake: outsideCounts(),
      },
    };
  }
  /** How many root threads were started outside intake, in all and today. */
  const outsideCounts = () => { const c = outside.counts(dayOf(Date.now()).from); return { total: c.total, today: c.since }; };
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
          // `unknown`: Discord may or may not show the ping, and it is not sent again.
          return { exitCode: test.status === 'failed' || test.status === 'unknown' ? 1 : 0, stdout: JSON.stringify(status(test), null, 2) + '\n' };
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
              out: input.options.out, channel: input.options.channel, seal }, await sdkPreviewIo(bb, ctx));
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
            kv: bb.storage.kv, delivery: discord, flush: async () => { await flushOnce(); }, seal, id: randomUUID(),
          });
          return { exitCode: result.exitCode, stdout: `${JSON.stringify(result.report, null, 2)}\n` };
        },
      }),
      'clear-start': cliCommand({
        summary: 'Say that a start BB never confirmed no longer counts. It leaves the runs going and frees its task. If BB shows its thread after all, it is an ordinary BB thread: it counts while BB shows it working, and you stop it in BB.',
        positionals: [{ name: 'request', description: 'The request id from the "Not confirmed" reply: the Discord message id', required: true }],
        options: { json },
        run(input) {
          const id = input.positionals.request;
          if (!/^\d{1,20}$/.test(id)) return fail(new Error('Give the request id from the "Not confirmed" reply'), 'invalid_request');
          const r = bot.clearStart(id);
          if (!r.cleared) {
            return fail(new Error(r.state === null ? `No start is recorded for ${id}` : r.state === 'confirmed' ? 'BB shows that run; there is nothing to clear. It counts only while BB shows it working. Stop it in BB if it should not run.'
              : r.state === 'cleared' ? 'That start is already cleared' : 'That start is still being made; try again in a minute'), 'not_cleared');
          }
          return { exitCode: 0, stdout: input.options.json ? `${JSON.stringify({ requestId: id, state: r.state })}\n` : `Cleared ${id}. It no longer counts as a run going. If BB shows its thread after all, it counts while BB shows it working; stop it in BB.\n` };
        },
      }),
      start: cliCommand({
        summary: 'Start a run for a person as their own Discord message would: the bot posts the request in the channel, and the same route, ledger row, start gate, thread and card follow. Call it in place of bb thread spawn.',
        positionals: [{ name: 'request', description: 'The request in plain words, quoted, with any tags at its end', required: true }],
        options: {
          person: { type: 'string', required: true, description: 'Whom it is for: a name or Discord user id from the People page' },
          channel: { type: 'string', required: true, description: 'Channel name from the Channels page' },
          json,
        },
        async run(input, ctx) {
          const r = await bot.startFromCommand({ person: input.options.person, channel: input.options.channel, text: input.positionals.request, fromThread: ctx.threadId ?? null }, ctx.signal ?? lifecycle.signal);
          // Still open: the request may yet start, or has started and BB has not confirmed it, or waits on
          // a question in its Discord thread. Sending it again would be a second request, so it is not a failure.
          const open = r.state === 'queued' || r.state === 'handling' || r.state === 'unconfirmed' || r.state === 'asked';
          const again = r.requestId ? ` Do not send it again; it is request ${r.requestId}.` : '';
          const said = r.state === 'started' ? `Started ${r.work} as BB thread ${r.runThreadId}. Its Discord thread is ${r.discordThreadId}.`
            : r.state === 'asked' ? `Asked which kind of work it is, in its Discord thread ${r.discordThreadId}; the answer there starts it.${again}`
              : r.state === 'unconfirmed' ? `Sent to BB, which has not confirmed the thread yet.${again}`
                : open ? `Still being handled.${again}`
                  : `${r.state}${r.why ? `: ${r.why}` : ''}${r.requestId ? ` (request ${r.requestId})` : ''}`;
          return { exitCode: r.state === 'started' || open ? 0 : 1, stdout: input.options.json ? `${JSON.stringify({ ...r, final: !open }, null, 2)}\n` : `${said}\n` };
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
