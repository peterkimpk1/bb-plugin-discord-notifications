/**
 * The Discord bot's lifecycle. With no token it stays off and the plugin behaves as before. With a
 * token it keeps one gateway connection. It reads MESSAGE_CREATE, and the server, channel and role
 * events that keep the Channels page's directory (`directory.ts`). It always asks Discord for message
 * text (the privileged Message Content intent), whatever its channels answer: a channel's setting is
 * a rule the gate applies to each message, never a reason to connect again. Each message goes through the
 * gate as it arrives (`intake.ts`, `gate.ts`); admitted ones are handled one at a time and answered
 * through the outbox. With starting runs off (the default) every answer is the route a message would
 * take, and the bot starts no BB thread. With it on, the owner's own message can start one
 * (`starts.ts`), and the bot says once which thread that is. When that run finishes, its final reply
 * is posted once in the same Discord thread (`run-replies.ts`). It never sends into a BB thread. A
 * token change restarts the gateway; a fatal close stops it until the token changes. Discord
 * refusing the Message Content intent (close 4014) is one of those.
 *
 * Stopping never waits on work in progress. `start` returns as soon as its signal aborts: the
 * gateway closes its socket, and a message being handled is left exactly as it was (nothing is done
 * before its commit) and is handled on the next start.
 */
import { createSenders } from './senders.ts';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import type { BbPluginApi } from '@get-bb/plugin-sdk';
import type { DiscordDelivery } from '../discord/delivery.ts';
import type { Limiter } from '../discord/limiter.ts';
import type { DiscordTransport } from '../discord/types.ts';
import { botInteractionAnswer, botOpenThread, botPostMessage, botTransport, type InteractionAnswer } from '../discord/webhook.ts';
import { CHOICE_NOTES, decodeWorkButton } from './choice.ts';
import type { Intake } from '../intake/service.ts';
import { firstIdAt, INTENTS, isBotToken, messageSchema, readySchema, type BotUser, type DiscordMessage } from './discord.ts';
import type { Answer, OutgoingRow } from '../discord/queue.ts';
import { contributorThreads, startAuthors, type ContributorSources } from './contributors.ts';
import { createDirectory, NEEDED } from './directory.ts';
import { runGateway, type GatewayState, type SocketFactory, type SocketLike } from './gateway.ts';
import { DOWNLOAD_MS, fetchImage } from './attachments.ts';
import { createBotIntake, type StartDeps } from './intake.ts';
import type { LoginSource, UsageSource } from './logins.ts';
import type { TaskSource } from '../intake/tasks.ts';
import { AT_REST, createStartStore, dayOf, isGone, REDACTED, type StartSettings } from './starts.ts';
import { createAnswers, type AnswerDeps } from './answers.ts';
import { bounded } from '../lifecycle.ts';
import { createRest, discordTime, safeReason } from './rest.ts';
import { BOT_CAPABILITIES, replyEventId } from './seam.ts';
import { placeOf, quotesText } from './gate.ts';
import { createHistory, historyProblems, type RegisterEnrollment, type HistoryPlace } from './history.ts';
import { createBotStore, tokenHash, type MessageState } from './store.ts';
import { createArchiveSweep, recordCreatedRunThread } from './archive.ts';
import { createRunReplies, type RunSource } from './run-replies.ts';
import { createHarness, DEFAULT_HARNESS_MODEL, type HarnessSettings, type HarnessSource } from './harness.ts';
import type { AttachmentSource, ClipShrinker, RunEvidence } from '../evidence/collect.ts';
import { createKinds } from './kinds.ts';
import { createRoleKeeper, notATag, type RoleSyncInput } from './roles.ts';
import { knownWork } from './role-names.ts';
import { RegistryError } from '../intake/registry.ts';
import { own } from '../own.ts';
import { mirrorIssues } from './card.ts';
import { createSteering, pressSchema, type SteerSource } from './steer.ts';

export interface BotSettings {
  token: string | undefined; paused: boolean; owner: string; appUrl: string;
  /** The largest image intake keeps, in MiB (`intakeImageMaxMiB`). */
  imageMaxMiB: number;
  starts: StartSettings;
  /** The harness seat (`discordHarness`, `discordHarnessModel`, NM-3936). Absent: off. */
  harness?: HarnessSettings;
  /** Whether a run's card links to its BB thread (`discordCardBbLink`, NM-3887). */
  cardBbLink?: boolean;
  /** Steering a run from its Discord thread (`discordSteering`, `steer.ts`). Off by default. */
  steering: boolean;
  /** Where the tracker mirror keeps its cache, and the repository its issues are in: a run's card links its task's issue. */
  mirror: { path: string; repo: string };
}

/**
 * What starting runs needs from BB. Every member reads BB only when called: the host's SDK is not
 * ready while the plugin loads.
 */
export interface LiveDeps {
  threads: StartDeps['threads'];
  hosts: StartDeps['hosts'];
  /** Which providers are signed in on a machine: every reply naming a seat says the login it needs. */
  logins: LoginSource;
  /** BB's providers and their models, asked when a start is decided (`catalogFrom`). */
  catalog: StartDeps['catalog'];
  /** Which providers are at a usage limit on a machine. */
  usage?: UsageSource;
  tasks: TaskSource;
  /** What a finished run's reply is read from (`run-replies.ts`). Without it no run reply is posted. */
  runs?: RunSource;
  /** A finished run's verified evidence, which follows its reply (`src/evidence/`). Without it none is read. */
  evidence?: RunEvidence;
  /** What steering calls in BB (`steer.ts`). Without it nothing is steered, whatever the setting says. */
  steer?: SteerSource;
  /** Factory's `workload_get`, for `workload` typed at the bot (`words.ts`). Without it the word says Factory did not answer. */
  workload?: AnswerDeps['workload'];
  /** What the harness seat calls in BB (`harness.ts`). Without it no message goes to the seat, whatever the setting says. */
  harness?: HarnessSource;
}

/** Test seams: a fake gateway socket and a fake HTTP transport. Production uses the runtime's own. */
export interface BotDeps {
  sweepMs?: number;
  /** How often runs are looked at for a final reply to post; an idle event looks at once. */
  repliesMs?: number;
  socket?: SocketFactory;
  fetch?: typeof fetch;
  random?: () => number;
  backoff?: { min: number; max: number };
  /** How long the classifier gets for one message. */
  classifyMs?: number;
  /** How long BB gets to answer a spawn call. */
  spawnMs?: number;
  /** The longest an Antigravity spawn waits for the one before it to start. */
  spacingMs?: number;
  /** A clock that only goes forward, for how long a start's read of BB took. Production uses the runtime's. */
  mono?: () => number;
  /** How long one message's image downloads get together. */
  imagesMs?: number;
  /** How often the role keeper looks whether anything changed (`roles.ts`). */
  rolesTickMs?: number;
  /** How often runs' cards are looked at when nothing said they changed (`steer.ts`). */
  cardsMs?: number;
  /** How long a run's card waits after the last change before it is edited (`steer.ts`). */
  cardDebounceMs?: number;
  /** The longest one steering call to BB may take (`steer.ts`). */
  steerMs?: number;
  /**
   * Where run evidence is read from (`src/evidence/`): a run's task attachments, and the re-encoder
   * for a clip over the upload limit (null: none). Production uses BB Tasks and the host's ffmpeg.
   */
  evidence?: { attachments: AttachmentSource; shrink?: ClipShrinker | null };
}

/** The role keeper brings every server in step this often when nothing changed, and sooner after a problem. */
const ROLES_EVERY_MS = 10 * 60_000;
const ROLES_RETRY_MS = 60_000;

export type BotState =
  | { kind: 'off' }
  | GatewayState
  | { kind: 'stale' }
  | { kind: 'stopped'; reason: string };

const runtimeSocket: SocketFactory = url => {
  if (typeof WebSocket === 'undefined') throw new Error('This runtime has no WebSocket');
  return new WebSocket(url) as unknown as SocketLike;
};

/** The longest request the `start` command takes: it is posted with a line naming its person, within Discord's 2,000 characters. */
export const COMMAND_REQUEST_MAX = 1800;
/** BB's MCP `run` tool stops a call after this long; a `start` that outlasts it reaches the client as no answer. */
export const MCP_CALL_LIMIT_MS = 25_000;
/** How long the `start` command waits for its request to settle before it says it is still being handled. */
export const COMMAND_WAIT_MS = 20_000;
/**
 * What a request made with the `start` command came to: the state its message settled in, or
 * `queued`/`handling` while it is not settled, with why. `requestId` is the bot's message carrying it,
 * null when nothing was posted; `discordThreadId` the thread under it, once one was bound.
 */
export interface CommandStart {
  state: MessageState; why: string | null; requestId: string | null; discordThreadId: string | null;
  runThreadId: string | null; work: string | null; title: string | null;
}

const startOfToday = () => { const d = new Date(); d.setHours(0, 0, 0, 0); return d.getTime(); };

export function createBot(
  bb: Pick<BbPluginApi, 'background' | 'log'>,
  intake: Intake,
  outbox: { delivery: Pick<DiscordDelivery, 'postPayloads'> & Partial<Pick<DiscordDelivery, 'status' | 'attempts' | 'postOnce' | 'queue'>>; limiter: Limiter; wake?: () => void },
  settings: { current(): BotSettings },
  deps: BotDeps = {},
  live: LiveDeps | null = null,
) {
  const store = createBotStore(intake.db, intake.seal);
  const senders = createSenders(intake.db);
  const starts = createStartStore(intake.db, intake.seal);
  const sweep = live && createArchiveSweep(intake.db, live.threads, intake.channels);
  const runReplies = live?.runs && createRunReplies({
    db: intake.db, seal: intake.seal, runs: live.runs, channels: intake.channels, delivery: outbox.delivery,
    on: () => settings.current().starts.replies, paused: () => settings.current().paused, queued: () => outbox.wake?.(),
    ...(live.evidence ? { evidence: live.evidence } : {}),
  });
  /** Looks at the runs for a final reply now, while the bot runs; null while it does not. */
  let checkReplies: (() => void) | null = null;
  /** The harness seat (NM-3936): a question or an unclear request answered and scoped on `bb-harness`. */
  const harness = live?.harness ? createHarness({
    db: intake.db, seal: intake.seal, source: live.harness, catalog: live.catalog,
    settings: () => settings.current().harness ?? { on: false, model: DEFAULT_HARNESS_MODEL },
    works: () => { const reg = intake.registry(); return reg && !(reg instanceof RegistryError) ? Object.keys(reg.work) : []; },
    inScope: ({ discordThreadId }) => { const t = store.thread(discordThreadId); return !!t && intake.channels.get(t.channel)?.discordChannelId === t.parentChannelId; },
    delivery: outbox.delivery, paused: () => settings.current().paused, queued: () => outbox.wake?.(),
  }) : null;
  /** Looks for the harness seat's answers now, while the bot runs; null while it does not. */
  let checkAnswers: (() => void) | null = null;
  // A role's name is reduced as it arrives to the work key it equals, of the registry's and every
  // recorded work type (`role-names.ts`); the directory never keeps the name.
  const directory = createDirectory(intake.db, intake.seal, () => {
    const reg = intake.registry();
    return knownWork(intake.db, reg && !(reg instanceof RegistryError) ? Object.keys(reg.work) : []);
  });
  // A server row of an older format is never used: it is dropped with the stored session, in one
  // transaction, so the bot identifies and Discord sends every server whole (`DIRECTORY_FORMAT`).
  // Both go or neither: a stop between them can leave no session that resumes onto rows that are gone.
  intake.db.transaction(() => { if (directory.dropOlder()) store.forgetSession(); })();
  /**
   * The stored gateway session, resumed only while the directory holds a server row of the current
   * format for this token, or Discord's last READY listed no server (`directory.resumable`): a resume sends no
   * server again, so it would run on an empty directory. Otherwise the session is dropped and the bot
   * identifies, and Discord sends every server.
   */
  const resumable = (token: string) => {
    const session = store.session(token);
    return {
      ...session,
      load() {
        if (directory.resumable(tokenHash(token))) return session.load();
        session.save(null);
        return null;
      },
    };
  };
  /** One mentionable role per registry work type in each server, created once (`roles.ts`). */
  /** Only goes forward: when the role keeper looks next. */
  const mono = deps.mono ?? (() => performance.now());
  const roles = createRoleKeeper({ db: intake.db });
  /** The bot's own Discord user: from READY, or from the session a resume continues. Whom a mention must name. */
  let self: BotUser | null = (() => { const t = settings.current().token; return t ? store.sessionUser(t) : null; })();
  /** A token in the shape Discord issues is set: without one the bot reads nothing and says nothing. */
  const usable = (s: BotSettings) => !!s.token && isBotToken(s.token);
  /** What kind of channel a Discord id is, asked of Discord with the bot's token (`kinds.ts`). */
  let kindLifetime = new AbortController();
  const kinds = createKinds(() => {
    const { token } = settings.current();
    if (!token || !isBotToken(token)) return null;
    return { token, limiter: outbox.limiter, lifetime: kindLifetime.signal, ...(deps.fetch ? { fetch: deps.fetch } : {}) };
  });
  /** The GitHub issue the tracker mirror made for a task, from its cache file (`mirrorIssues`). */
  const issues = mirrorIssues(() => settings.current().mirror);
  const { postOnce, queue, status } = outbox.delivery;
  /** Answers one button press (`botInteractionAnswer`); true only when Discord took the answer. */
  const answerPress = (interaction: { id: string; token: string }, answer: InteractionAnswer, signal: AbortSignal): Promise<boolean> => {
    const { token } = settings.current();
    if (!token || !isBotToken(token)) return Promise.resolve(false);
    return botInteractionAnswer({ token, limiter: outbox.limiter, ...(deps.fetch ? { fetch: deps.fetch } : {}) }, interaction, intake.seal.data(answer), signal);
  };
  /** Steering a run from its Discord thread (`steer.ts`): there only with BB's steering calls and the whole outbox. */
  const steering = live?.steer && postOnce && queue && status ? createSteering({
    db: intake.db, seal: intake.seal, store, starts, channels: intake.channels, people: intake.people,
    delivery: { postPayloads: outbox.delivery.postPayloads, postOnce, queue, status },
    bb: live.steer, view: () => handler.view(), on: () => settings.current().steering, issueFor: key => issues.issueFor(key), appUrl: () => (settings.current().cardBbLink === false ? '' : settings.current().appUrl),
    answer: answerPress,
    // Retry (NM-3888): intake decides and stores it; the worker is woken for a stored press.
    retry: { possible: bound => handler.retry.possible(bound), admit: press => { const stored = handler.retry.admit(press); if (stored) kick(); return stored; } },
    queued: () => outbox.wake?.(), warn: text => bb.log.warn(line(text)),
    ...(deps.mono ? { mono: deps.mono } : {}), ...(deps.cardDebounceMs ? { debounceMs: deps.cardDebounceMs } : {}),
    ...(deps.steerMs ? { hostMs: deps.steerMs } : {}),
  }) : null;
  /** The bot opened a run's Discord thread: the run's archive row, and a look at its card. */
  const runThreadOpened = (id: string) => { recordCreatedRunThread(intake.db, id); steering?.changed(); };
  /** How long one read of a run's thread may take for a word's answer. */
  const STAND_MS = 10_000;
  /** The words typed at the bot (`words.ts`): read-only answers from the start records, BB and Factory. */
  const answers = createAnswers({
    starts, store, people: intake.people,
    // The card's own reading when there is one; else BB's status alone.
    stand: steering ? (runId, signal) => steering.runStand(runId, signal) : async (runId, signal) => {
      if (!live) return null;
      try {
        const thread = await bounded(live.threads.get({ threadId: runId }), signal, STAND_MS) as { status?: unknown; deletedAt?: unknown };
        if (thread.deletedAt) return 'stopped';
        return thread.status === 'error' ? 'failed' : AT_REST.has(String(thread.status)) ? 'done' : 'working';
      } catch (error) {
        if (signal.aborted) throw error;
        return isGone(error) ? 'stopped' : null;
      }
    },
    guildOf: channelId => {
      const s = settings.current();
      return s.token && isBotToken(s.token) ? directory.guildsOf(tokenHash(s.token), [channelId]).get(channelId) ?? null : null;
    },
    ...(live?.workload ? { workload: live.workload } : {}),
  });
  const handler = createBotIntake({
    words: answers,
    prepareEnrollment,
    senders,
    ...(steering ? { steer: steering } : {}),
    ...(queue ? { claims: queue } : {}),
    ...(queue ? { openChild: (commandId: string, channelId: string, name: string, signal: AbortSignal) => openChild(queue, commandId, channelId, name, signal) } : {}),
    childBound: runThreadOpened,
    ...(harness ? { harness, harnessChanged: () => checkAnswers?.() } : {}),
    intake, store, delivery: outbox.delivery, queued: () => outbox.wake?.(),
    ...(deps.classifyMs ? { classifyMs: deps.classifyMs } : {}), ...(deps.imagesMs ? { imagesMs: deps.imagesMs } : {}),
    ...(deps.spawnMs ? { spawnMs: deps.spawnMs } : {}), ...(deps.mono ? { mono: deps.mono } : {}), ...(deps.spacingMs ? { spacingMs: deps.spacingMs } : {}),
    ...(live ? { logins: live.logins } : {}),
    kinds,
    // A tag while Claudia recorded the role for this server, the gateway says it is still there, named
    // for its work type with no permissions (`notATag`, as status reads it), and its work type is
    // still in the registry.
    workRole: (guildId, roleId) => {
      const s = settings.current();
      if (!s.token || !isBotToken(s.token)) return null;
      const work = roles.recorded(guildId, roleId);
      const role = work ? directory.role(tokenHash(s.token), guildId, roleId) : null;
      if (!work || !role || notATag(work, role) !== null) return null;
      const reg = intake.registry();
      return work && reg && !(reg instanceof RegistryError) && own(reg.work, work) ? work : null;
    },
    channelName: (guildId, channelId) => {
      const s = settings.current();
      return s.token && isBotToken(s.token) ? directory.channelName(tokenHash(s.token), guildId, channelId) : null;
    },
    botRole: (guildId, roleId) => {
      const s = settings.current();
      return !!self && !!s.token && isBotToken(s.token) && directory.isBotRole(tokenHash(s.token), guildId, roleId, self.id);
    },
    current: () => {
      const s = settings.current();
      return { owner: s.owner || null, paused: s.paused, bot: self, imageMaxBytes: s.imageMaxMiB * 1024 * 1024, running: botRunning() };
    },
    ...(live ? { starts: {
      store: starts, settings: () => settings.current().starts, threads: live.threads, hosts: live.hosts, tasks: live.tasks, catalog: live.catalog,
      ...(live.usage ? { usage: live.usage } : {}),
      discordTime: signal => discordTime(deps.fetch ?? globalThis.fetch, signal),
    } } : {}),
    // No bot token and no header of the bot's goes with it: an attachment link is signed on its own.
    download: (source, maxBytes, signal, timeoutMs) => fetchImage(source, { fetch: deps.fetch ?? globalThis.fetch, maxBytes, signal, timeoutMs: Math.min(timeoutMs, DOWNLOAD_MS) }),
  });
  /** Nothing a log line says may carry a secret, so each goes through the sealer like any other exit. */
  const line = (text: string) => intake.seal.text(text);
  /**
   * Opens a spawned run's own Discord thread (`spawn.ts`) under the claim `spawn:thread:<command>`,
   * written before the call: `opened:<thread>:<server>` once Discord answered with it. A call Discord
   * definitely refused gives the claim back; one that may have opened a thread keeps it, so no command
   * ever opens two.
   */
  async function openChild(claims: NonNullable<typeof queue>, commandId: string, channelId: string, name: string, signal: AbortSignal): Promise<{ threadId: string; guildId: string } | null> {
    const key = `spawn:thread:${commandId}`;
    const held = claims.claimed(key);
    if (held) {
      const m = /^opened:(\d{1,20}):(\d{1,20})$/.exec(held.eventId);
      return m ? { threadId: m[1]!, guildId: m[2]! } : null;
    }
    const { token } = settings.current();
    if (!token || !isBotToken(token) || !claims.claim(key, 'opening')) return null;
    const opened = await botOpenThread({ token, limiter: outbox.limiter, ...(deps.fetch ? { fetch: deps.fetch } : {}) }, channelId, name, signal);
    if (opened.kind === 'opened') {
      claims.reclaim(key, 'opening', `opened:${opened.id}:${opened.guildId}`);
      return { threadId: opened.id, guildId: opened.guildId };
    }
    if (opened.kind === 'refused') claims.release(key, 'opening');
    bb.log.warn(line(`discord: the thread of the run spawned by message ${commandId} was not opened: ${opened.error}`));
    return null;
  }

  /**
   * A request made with the `start` command (NM-3933), for a client that cannot type in Discord: an
   * MCP client calls it in place of `bb thread spawn`. The bot posts the request in the channel as its
   * own message, which mentions no one, and admits that message as its person's own message that
   * mentions the bot (`admitCommand`). From there it is that message typed in Discord: the same
   * routing and ledger row, the same start gate, and the run's thread and card open under it.
   *
   * What is refused here posts nothing: a person with no People record, a channel with no Discord
   * channel, the bot not running, intake paused, starting off, a collaborator while collaborators may
   * not start runs, and a request the seal would change. Everything else is the start gate's.
   * It waits for the message to settle, at most `waitMs`; a start still being made is `handling`.
   */
  async function startFromCommand(input: { person: string; channel: string; text: string; waitMs?: number; fromThread?: string | null }, signal: AbortSignal): Promise<CommandStart> {
    const no = (why: string): CommandStart => ({ state: 'refused', why, requestId: null, discordThreadId: null, runThreadId: null, work: null, title: null });
    const s = settings.current();
    if (!s.token || !isBotToken(s.token) || !botRunning()) return no('the Discord bot is not running');
    if (s.paused) return no('intake is paused');
    if (!s.starts.on || !store.windows.current()) return no('starting runs from Discord is off');
    const who = input.person.trim().toLowerCase();
    const people = intake.people.list();
    const named = people.filter(p => p.name.trim().toLowerCase() === who);
    const person = people.find(p => p.discordUserId === input.person.trim()) ?? (named.length === 1 ? named[0]! : null);
    if (!person) return no(named.length > 1 ? 'more than one People record has that name; give the Discord user id' : 'no People record names that person');
    if (person.discordUserId !== s.owner && !s.starts.collaborators) return no('only the owner\'s requests start runs');
    // Called from inside a run this plugin started: the run's agent asks for its own starter only, never
    // for anyone else, so a collaborator's run cannot start work on the owner's machine.
    const caller = input.fromThread ? intake.db.prepare('SELECT author_id FROM bot_starts WHERE run_thread_id=?').get(input.fromThread) as { author_id: string } | undefined : undefined;
    if (caller && caller.author_id !== person.discordUserId) return no('a run may start work only for the person who started it');
    const where = input.channel.trim().toLowerCase();
    const channel = intake.channels.list().find(c => c.id === where || c.name.trim().toLowerCase() === where.replace(/^#/, ''));
    if (!channel?.discordChannelId) return no(channel ? 'that channel record names no Discord channel' : 'no channel record has that name');
    const text = input.text.trim();
    if (!text) return no('the request is empty');
    if (text.length > COMMAND_REQUEST_MAX) return no(`the request is longer than ${COMMAND_REQUEST_MAX} characters`);
    if (intake.seal.text(text) !== text) return no(REDACTED);
    // Words someone else may have written are not read from Discord (`gate.ts`), nor from here.
    if (quotesText(text)) return no('it quotes text');
    const content = intake.seal.data(`${text}\n-# Asked through BB for ${person.name}`);
    const posted = await botPostMessage({ token: s.token, limiter: outbox.limiter, ...(deps.fetch ? { fetch: deps.fetch } : {}) }, channel.discordChannelId, content, signal);
    if (posted.kind !== 'posted') {
      bb.log.warn(line(`discord: a start command's request was not posted: ${posted.error}`));
      return no(posted.kind === 'refused' ? 'Discord refused the request\'s message' : 'Discord may or may not show the request\'s message; it was not started');
    }
    const admitted = handler.admitCommand({ id: posted.id, channelId: channel.discordChannelId, authorId: person.discordUserId, text });
    if (admitted.kind === 'settled') return { ...no(admitted.why), state: admitted.state, requestId: posted.id };
    kick();
    const until = mono() + (input.waitMs ?? COMMAND_WAIT_MS);
    for (;;) {
      const state = store.stateOf(posted.id);
      if ((state !== 'queued' && state !== 'handling') || mono() >= until || signal.aborted) break;
      await delay(100, undefined, { signal }).catch(() => undefined);
    }
    const row = intake.db.prepare('SELECT state, detail FROM bot_messages WHERE id=?').get(posted.id) as { state: MessageState; detail: string | null } | undefined;
    const made = starts.get(posted.id);
    return {
      state: row?.state ?? 'queued', why: row?.detail ?? null, requestId: posted.id,
      discordThreadId: store.thread(posted.id) ? posted.id : null, runThreadId: made?.runThreadId ?? null, work: made?.work ?? null, title: made?.title ?? null,
    };
  }
  let state: BotState = { kind: 'off' };
  const shownState = (): BotState => state.kind === 'ready' && !state.alive() ? { kind: 'stale' } : state;
  let history: ReturnType<typeof createHistory> | null = null;
  function places(): HistoryPlace[] {
    const channels = new Map(intake.channels.list().filter(c => c.discordChannelId).map(c => [c.id, c.discordChannelId]));
    const threads = intake.db.prepare('SELECT channel,discord_thread_id AS id,parent_channel_id AS parent FROM bot_threads').all() as (HistoryPlace & { channel: string })[];
    return [...Array.from(channels.values(), id => ({ id, parent: id })), ...threads.filter(t => channels.get(t.channel) === t.parent)];
  }
  function trackedPlace(id: string): HistoryPlace | null {
    const place = placeOf(id, { thread: store.thread, channel: intake.channels.get, channelByDiscordId: intake.channels.byDiscordId });
    return place.channel ? { id, parent: place.channel.discordChannelId } : null;
  }
  const directoryChanges = new EventTarget();
  type Connection = { rest: ReturnType<typeof createRest>; signal: AbortSignal; token: string; checkpoints: ReturnType<typeof createHistory> };
  let connection: Connection | null = null;
  const currentConnection = () => connection && !connection.signal.aborted && connection.token === settings.current().token ? connection : null;

  async function anchorHistory(active: Connection, ids: string[]) {
    if (active !== currentConnection()) return;
    try {
      const registrations = ids.flatMap(id => {
        if (!trackedPlace(id)) return [];
        const enrollment = active.checkpoints.unanchored(id);
        return enrollment === null ? [] : [{ id, enrollment }];
      });
      if (!registrations.length) return;
      const after = await active.rest.enrollmentTime(active.signal);
      if (after === null || active !== currentConnection()) return;
      const upper = firstIdAt(after + 1000); // Discord's origin Date identifies a whole second.
      intake.db.transaction(() => {
        for (const { id, enrollment } of registrations) {
          if (trackedPlace(id)) active.checkpoints.anchor(enrollment, upper);
        }
      })();
    } catch (error) {
      if (!active.signal.aborted) bb.log.warn(line(`discord history enrollment: ${safeReason(error)}`));
    }
  }

  // Sample in parallel with ordinary channel validation or message handling. Only a
  // verified reply already received at commit can establish the history window's start.
  function prepareEnrollment(): RegisterEnrollment {
    const source = currentConnection();
    let before: number | null = null;
    if (source) void source.rest.enrollmentTime(source.signal).then(sample => { before = sample; });
    return ids => {
      const active = currentConnection();
      const preCommitId = before !== null && active === source ? firstIdAt(before) : undefined;
      for (const id of ids) {
        // Persist the lower edge with the membership itself. A crash or socket retirement can
        // postpone the upper sample, but cannot replace the lower edge with a later time.
        active?.checkpoints.unanchored(id, preCommitId);
      }
      return () => { if (active) void anchorHistory(active, ids); };
    };
  }
  let restart: AbortController | null = null;
  const waiters = new Set<() => void>();

  store.pauses.sync(settings.current().paused);
  // A start window opens only while starting is on, intake is not paused and the bot has a usable
  // token. It never spans a load, a run of the bot's service or a change of token (`openWindow`).
  const startsOpen = (s: BotSettings) => s.starts.on && !s.paused && usable(s);
  store.windows.load(startsOpen(settings.current()));
  /**
   * A start window has just opened, or may have: Discord is asked the time for it now, so a message
   * sent after it can start. Nothing waits on it; a call that gets no answer is made again when
   * a start is next decided.
   */
  const anchorWindow = () => { void handler.anchor(AbortSignal.timeout(15_000)).catch(() => undefined); };
  anchorWindow();
  /**
   * The bot was off, or is another bot now: whatever start window was open ends, and a new one opens
   * if starts are still allowed. A request that waited across the break is in no open window, so it
   * starts nothing.
   */
  const openWindow = (s: BotSettings) => { store.windows.sync(false); store.windows.sync(startsOpen(s)); anchorWindow(); };
  // A message whose handling an earlier load left unfinished did nothing yet: it is handled again.
  const requeued = store.recover();
  if (requeued) bb.log.info(`discord: ${requeued} message(s) were cut off before they were handled and are handled again`);
  intake.images.tidy();

  function tokenChanged(signal: AbortSignal): Promise<void> {
    return new Promise(resolve => {
      const done = () => { waiters.delete(done); signal.removeEventListener('abort', done); resolve(); };
      waiters.add(done);
      signal.addEventListener('abort', done, { once: true });
    });
  }

  /** The running service's stop signal; null while the service is not running. */
  let running: AbortSignal | null = null;
  let working = false;
  /**
   * Whether the bot is running: its service is, it has a usable token, and Discord has not turned it
   * away. Read when a start is decided: a request that waited while the bot was shut off starts nothing.
   */
  const botRunning = () => !!running && !running.aborted && usable(settings.current()) && state.kind !== 'stopped';

  /**
   * Starts the one worker when none is running. It handles queued messages oldest first until none
   * are left or the service stops. Nothing awaits it: a stop is seen by every wait inside `handle`.
   */
  /** Messages whose start waits off the worker (`Handled.later`): taken, and not to be requeued. */
  const waiting = new Set<string>();
  function kick() {
    const signal = running;
    if (working || !signal || signal.aborted) return;
    working = true;
    // This load is handling nothing but the starts waiting off the worker (`waiting`), so any other
    // message still marked `handling` has no holder: one cut off without the chance to give it back.
    // It did nothing; it is queued again.
    store.recover(Date.now(), [...waiting]);
    void (async () => {
      try {
        for (;;) {
          if (signal.aborted) return;
          const next = store.queued(Date.now(), 1, 'ready')[0];
          // Reading the queue settles a row whose stored form cannot be read; that one, and any an
          // earlier load settled without its ending, gets its ending now.
          handler.endUnended();
          if (!next) return;
          const taken = store.begin(next.id);
          if (taken === null) continue;
          if (taken === 'gave-up') { handler.endUnended(); bb.log.warn(`discord message ${next.id}: failed (handling was cut off too many times)`); continue; }
          // Given back in the same turn the stop arrives, while the database is certainly still open.
          const giveBack = () => { try { store.release(next.id, taken.claim); } catch { /* the next load requeues it */ } };
          signal.addEventListener('abort', giveBack, { once: true });
          // Nothing was done. It is not tried again: a failure here is a defect, not a busy service.
          // Its 👀 does not stay: it ends with ⚠️ like every other message that settles.
          const failed = (error: unknown) => {
            store.settle(next.id, taken.claim, 'failed', safeReason(error));
            handler.endUnended();
            bb.log.warn(line(`discord message ${next.id} failed: ${safeReason(error)}`));
          };
          let held = false;
          try {
            const h = await handler.handle(next, taken.claim, signal);
            bb.log.info(line(`discord message ${next.id}: ${h.action} (${h.why})`));
            if (h.action === 'waiting') {
              // Its start waits off the worker, which goes on to the next message. It keeps its claim,
              // and a stop still gives it back, until it settles.
              held = true;
              waiting.add(next.id);
              void h.later.then(
                done => bb.log.info(line(`discord message ${next.id}: ${done.action} (${done.why})`)),
                error => { if (!signal.aborted) failed(error); },
              ).catch(() => undefined).finally(() => {
                waiting.delete(next.id);
                signal.removeEventListener('abort', giveBack);
              });
            }
          } catch (error) {
            if (signal.aborted) return;
            failed(error);
          } finally {
            if (!held) signal.removeEventListener('abort', giveBack);
          }
        }
      } catch (error) {
        bb.log.warn(line(`discord worker stopped: ${safeReason(error)}`));
      } finally {
        working = false;
        // The service restarted while this worker was finishing: the new run's messages still need one.
        if (running && running !== signal) { kick(); fetchMore(); }
      }
      // Nothing awaits the worker, so nothing it throws may go unhandled: after a reload even the log can fail.
    })().catch(() => undefined);
  }

  /** Messages whose images are being downloaded now, each with the run of the service downloading them. */
  const fetching = new Map<string, AbortSignal>();
  /** Messages whose images download at once. */
  const FETCHES_AT_ONCE = 2;

  /**
   * Downloads the images of queued messages, apart from the worker, so a slow download holds up
   * only its own message. When a message's last image settles, the worker is woken to handle it.
   */
  function fetchMore() {
    const signal = running;
    if (!signal || signal.aborted) return;
    const mine = () => [...fetching.values()].filter(s => s === signal).length;
    for (const next of store.queued(Date.now(), FETCHES_AT_ONCE + fetching.size, 'fetching')) {
      if (mine() >= FETCHES_AT_ONCE) return;
      if (fetching.get(next.id) === signal) continue;
      fetching.set(next.id, signal);
      void handler.fetch(next, signal)
        .catch(error => { if (!signal.aborted) bb.log.warn(line(`discord message ${next.id}: images not downloaded: ${safeReason(error)}`)); })
        .finally(() => {
          if (fetching.get(next.id) === signal) fetching.delete(next.id);
          if (signal.aborted) return;
          kick();
          fetchMore();
        })
        // Nothing awaits a download, so nothing it throws may go unhandled: after a reload even the log can fail.
        .catch(() => undefined);
    }
  }

  /**
   * What the role keeper works from now, for the gateway run with `token`, or null while that run has
   * no ready session or `token` is no longer the bot's.
   */
  function rolesInput(token: string, signal: AbortSignal): RoleSyncInput | null {
    const current = () => !signal.aborted && settings.current().token === token;
    if (state.kind !== 'ready' || !self || !current()) return null;
    const hash = tokenHash(token);
    const reg = intake.registry();
    return {
      http: { token, limiter: outbox.limiter, ...(deps.fetch ? { fetch: deps.fetch } : {}) },
      servers: directory.servers(hash, self.id, intake.channels.list().map(c => c.discordChannelId)),
      work: reg instanceof RegistryError ? null : Object.keys(reg.work),
      current,
    };
  }
  let wakeRoles: (() => void) | null = null;
  /** Set when something the change check cannot see happened (a role changed or deleted, Create again): the next look runs a pass. */
  let rolesAsked = false;
  const lookAtRoles = () => { rolesAsked = true; wakeRoles?.(); };
  /**
   * Keeps the work-type roles while the service runs: at once when the servers, the bot's permissions
   * or the registry's work types changed, or a role was changed or deleted, and otherwise every ten minutes, or a
   * minute after a problem. Nothing waits on it, and a stop ends it in the same turn.
   */
  async function keepRoles(token: string, signal: AbortSignal) {
    let seen = '';
    let at = -Infinity;
    while (!signal.aborted) {
      const input = rolesInput(token, signal);
      if (!input) { roles.off(); seen = ''; }
      else {
        const now = JSON.stringify([tokenHash(token), input.work, input.servers.map(x => [x.id, String(x.permissions)])]);
        const every = roles.status().state === 'problem' ? ROLES_RETRY_MS : ROLES_EVERY_MS;
        if (rolesAsked || now !== seen || mono() - at >= every) {
          rolesAsked = false;
          seen = now;
          at = mono();
          const r = await roles.sync(input, signal).catch(error => { bb.log.warn(line(`discord roles: ${safeReason(error)}`)); return null; });
          if (r?.state === 'problem' && !signal.aborted) bb.log.warn(line(`discord roles: ${r.servers.flatMap(x => [...x.missing.map(p => `${x.id} lacks ${p}`), ...x.problems.map(p => `${x.id}: ${p}`)]).join('; ')}`));
        }
      }
      await new Promise<void>(resolve => {
        const done = () => { clearTimeout(timer); signal.removeEventListener('abort', done); if (wakeRoles === done) wakeRoles = null; resolve(); };
        const timer = setTimeout(done, deps.rolesTickMs ?? 15_000);
        signal.addEventListener('abort', done, { once: true });
        wakeRoles = done;
      });
    }
  }

  /** Presses of a question's button already taken, by Discord's id for the press: one the gateway delivers again is not answered twice. */
  const choicePresses = new Set<string>();
  /**
   * A press of a button on the bot's own question (`choice.ts`, NM-3886), whether or not steering is
   * on: the question is intake's. The press is answered first, by taking the buttons off the question
   * (or with a private note for anyone but the request's sender), and admitted as its sender's number
   * only when Discord took that answer. A press that is not a question's button is left alone.
   */
  function pressChoice(raw: unknown) {
    const p = pressSchema.safeParse(raw);
    const button = p.success ? decodeWorkButton(p.data.data.custom_id) : null;
    const active = currentConnection();
    if (!p.success || !button || !active) return;
    const who = p.data.member?.user.id ?? p.data.user?.id;
    if (!who || choicePresses.has(p.data.id)) return;
    choicePresses.add(p.data.id);
    if (choicePresses.size > 1000) choicePresses.delete(choicePresses.values().next().value!);
    const press = { id: p.data.id, channelId: p.data.channel_id, who, ...button };
    const interaction = { id: p.data.id, token: p.data.token };
    const what = handler.press.check(press);
    if (what === 'none' || what === 'paused') return;
    const answer: InteractionAnswer = what === 'not-yours' || what === 'blocked'
      ? { type: 4, data: { content: CHOICE_NOTES[what === 'blocked' ? 'blocked' : 'notYours'], flags: 64, allowed_mentions: { parse: [] } } }
      : { type: 7, data: { components: [] } };
    void answerPress(interaction, answer, active.signal)
      .then(taken => { if (taken && what === 'ok' && handler.press.admit(press)) kick(); })
      .catch(error => { if (!active.signal.aborted) bb.log.warn(line(`discord question: a press failed: ${safeReason(error)}`)); });
  }

  /**
   * Called for each gateway event before the gateway saves its sequence number. The gate's answer is
   * stored here, synchronously, so a message the cursor has passed is either queued or settled for
   * good. A duplicate delivery or a resume replay finds its record and adds nothing.
   */
  function dispatch(type: string, data: unknown, replaying: boolean) {
    const token = settings.current().token;
    if (type === 'READY') {
      const ready = readySchema.safeParse(data);
      if (ready.success) self = ready.data.user;
    }
    // The directory decides what the role keeper works on and whether a session may resume
    // (`directory.resumable`): an event it could not keep holds the gateway's cursor, so it replays, and
    // a READY it could not keep saves no session.
    if (token) {
      try { directory.apply(tokenHash(token), type, data, self?.id ?? null); }
      catch (error) { bb.log.warn(line(`discord directory: ${type} was not kept: ${safeReason(error)}`)); throw error; }
    }
    if (type.startsWith('GUILD_') || type.startsWith('CHANNEL_')) directoryChanges.dispatchEvent(new Event('change'));
    // A server sent, the bot's own roles changed, or a role was renamed, changed or deleted: the role
    // keeper looks now, not at its next tick, so status says what intake already reads (`notATag`).
    if (type === 'GUILD_CREATE' || type === 'GUILD_MEMBER_UPDATE' || type === 'GUILD_ROLE_UPDATE' || type === 'GUILD_ROLE_DELETE') lookAtRoles();
    // A press of a run card's button (`steer.ts`). One replayed after a reconnect is old: Discord
    // took no answer to it in time, so it is left alone.
    if (type === 'INTERACTION_CREATE') { if (!replaying) { steering?.press(data); pressChoice(data); } return; }
    // Only new messages. MESSAGE_UPDATE is an edit and MESSAGE_DELETE a deletion: a message is read as it
    // arrived, and neither changes what was routed, replied or started.
    if (type !== 'MESSAGE_CREATE') return;
    const parsed = messageSchema.safeParse(data);
    if (!parsed.success) return;
    const place = trackedPlace(parsed.data.channel_id);
    // The replay itself can deliver a newer message in a thread bound since dial.
    if (place && replaying && history) {
      history.freeze([place]);
      if (!history.canReplay(place.id, parsed.data.id)) return;
    }
    admitMessage(parsed.data, place);
    if (place) history?.observe(place.id, parsed.data.id, replaying ? 'recovery' : 'live');
  }
  function admitMessage(message: DiscordMessage, place = trackedPlace(message.channel_id)) {
    const result = handler.admit(message);
    if (place && result.kind === 'skip') history?.skip(message.id);
    if (result.kind === 'admitted') { fetchMore(); kick(); }
    else if (result.kind === 'settled') bb.log.info(line(`discord message ${message.id}: ${result.state} (${result.why})`));
  }

  bb.background.service('discord-bot', {
    async start(signal) {
      running = signal;
      // Stopping the service ends the start window in the same turn; a run of the service after that opens its own.
      store.windows.sync(startsOpen(settings.current()));
      anchorWindow();
      signal.addEventListener('abort', () => {
        if (running !== signal) return;
        running = null;
        try { store.windows.sync(false); } catch { /* the database is closing: the next load ends every window */ }
      }, { once: true });
      kick();
      fetchMore();
      while (!signal.aborted) {
        const token = settings.current().token;
        if (!token) {
          state = { kind: 'off' };
          await tokenChanged(signal);
          continue;
        }
        if (!isBotToken(token)) {
          state = { kind: 'stopped', reason: 'The bot token is not in the shape Discord issues. Paste it again in plugin settings.' };
          await tokenChanged(signal);
          continue;
        }
        const options = { token, limiter: outbox.limiter, ...(deps.fetch ? { fetch: deps.fetch } : {}) };
        const rest = createRest(options);
        const checkpoints = createHistory(intake.db, tokenHash(token));
        checkpoints.freeze(places());
        history = checkpoints;
        directory.forgetOthers(tokenHash(token));
        const run = new AbortController();
        const stop = () => run.abort();
        signal.addEventListener('abort', stop, { once: true });
        restart = run;
        // The roles are kept for this run's token only, on the run's own controller: a token removed
        // or replaced in settings aborts it (`settingsChanged`), and no write goes out after.
        void keepRoles(token, run.signal).catch(() => undefined);
        const checkArchives = () => {
          void sweep?.(options, run.signal).catch(error => {
            if (!run.signal.aborted) bb.log.warn(line(`discord archive sweep: ${safeReason(error)}`));
          });
        };
        checkArchives();
        const archiveTimer = setInterval(checkArchives, deps.sweepMs ?? 60 * 60_000);
        // A run's final reply is looked for with this run's token only: a token removed or replaced ends it.
        const lookForReplies = () => {
          void runReplies?.(() => !run.signal.aborted && settings.current().token === token, run.signal).catch(error => {
            if (!run.signal.aborted) bb.log.warn(line(`discord run replies: ${safeReason(error)}`));
          });
        };
        checkReplies = lookForReplies;
        lookForReplies();
        const repliesTimer = setInterval(lookForReplies, deps.repliesMs ?? 60_000);
        // The harness seat's answers, with this run's token only, like a run's final reply.
        const lookForAnswers = () => {
          void harness?.sweep(() => !run.signal.aborted && settings.current().token === token, run.signal).catch(error => {
            if (!run.signal.aborted) bb.log.warn(line(`discord harness answers: ${safeReason(error)}`));
          });
        };
        checkAnswers = lookForAnswers;
        lookForAnswers();
        const answersTimer = setInterval(lookForAnswers, deps.repliesMs ?? 60_000);
        // Runs' cards are kept with this run's token only, like their final replies (`steer.ts`).
        steering?.attach(() => !run.signal.aborted && settings.current().token === token, run.signal);
        const cardsTimer = setInterval(() => steering?.look(), deps.cardsMs ?? 15_000);
        const reason = await runGateway({
          token, intents: INTENTS, socket: deps.socket ?? runtimeSocket,
          gatewayBot: signal => rest.gatewayBot(signal),
          onSocket: signal => {
            connection = { token, rest, signal, checkpoints };
            signal.addEventListener('abort', () => checkpoints.freeze(places()), { once: true });
          },
          session: resumable(token), identified: store.identified,
          atomically: fn => intake.db.transaction(fn)(),
          catchUp: socket => {
            const frozen = places();
            checkpoints.freeze(frozen);
            const view = () => directory.view(tokenHash(token), self?.id ?? null);
            const permission = (parent: string, current = view()) => {
              for (const guild of current.guilds) {
                const channel = guild.channels.find(c => c.id === parent);
                if (channel) return { guild: guild.id, readable: !channel.missing.some(p => p === 'Read Message History' || p === 'View Channel') };
              }
            };
            void checkpoints.scan(frozen, options, socket, permission, admitMessage, {
              current: p => trackedPlace(p.id)?.parent === p.parent,
              async waitDirectory(parent, signal) {
                while (!signal.aborted) {
                  const current = view();
                  if (permission(parent, current) || !current.waiting) return;
                  await once(directoryChanges, 'change', { signal });
                }
              },
            }).catch(error => {
              if (!socket.aborted) bb.log.warn(line(`discord history: ${safeReason(error)}`));
            });
          },
          onDispatch: dispatch,
          onState: s => {
            state = s;
            if (s.kind === 'ready') {
              self = s.user;
              const active = currentConnection();
              if (active) void anchorHistory(active, places().map(p => p.id));
            }
          },
          ...(deps.random ? { random: deps.random } : {}), ...(deps.backoff ? { backoff: deps.backoff } : {}),
        }, run.signal).catch(e => `The gateway stopped: ${safeReason(e)}`);
        clearInterval(archiveTimer);
        clearInterval(repliesTimer);
        clearInterval(answersTimer);
        if (checkAnswers === lookForAnswers) checkAnswers = null;
        clearInterval(cardsTimer);
        if (checkReplies === lookForReplies) checkReplies = null;
        connection = null;
        history = null;
        run.abort();
        signal.removeEventListener('abort', stop);
        roles.off();
        restart = null;
        if (signal.aborted) break;
        if (reason) {
          state = { kind: 'stopped', reason };
          bb.log.warn(`discord bot stopped: ${reason}`);
          await tokenChanged(signal);
        }
      }
      state = { kind: 'off' };
    },
  });

  /**
   * A read for Factory, or why there is none: the bot is off, or the store could not be read. Never an
   * empty answer in their place, and the reason names nothing of the store or a secret.
   */
  function readForFactory<T>(read: (sources: ContributorSources) => T): T | { available: false; reason: string } {
    const s = settings.current();
    if (!s.token || !isBotToken(s.token)) return { available: false, reason: 'The Discord bot is off: no bot token is set' };
    const hash = tokenHash(s.token);
    try {
      return read({ db: intake.db, seal: intake.seal, person: id => intake.people.get(id), guildsOf: ids => directory.guildsOf(hash, ids) });
    } catch {
      return { available: false, reason: 'The Discord plugin could not read its store' };
    }
  }

  let sender: { token: string; transport: DiscordTransport } | null = null;

  return {
    store,
    /**
     * The outbox's sender for the bot's replies, asked each time a row is about to go out. A reply
     * queued before intake was paused, the token was removed, or its sender lost access is refused:
     * the row fails and is never sent later. `row` is the row about to be sent, and where it writes.
     */
    outbound(row?: OutgoingRow): Answer {
      const s = settings.current();
      if (!s.token || !isBotToken(s.token)) return { refuse: 'Not sent: the bot has no usable token' };
      // A pause refuses every row but one: taking the bot's own 👀 off a message it will not answer
      // (`sendable`). With no row to ask about, the answer is the pause's.
      if (s.paused && row === undefined) return { refuse: 'Not sent: intake is paused' };
      // A run's card and its pings are steering's (`steer.ts`); everything else answers a message.
      const no = row === undefined ? null
        : row.id.startsWith('steer:') ? (steering ? steering.sendable(row) : { refuse: 'Not sent: steering is not available' })
          : handler.sendable(row);
      if (no) return no;
      // The transport asks what kind of channel a message is in before it starts a thread under it or
      // reacts to it, and posts nothing into an id that is a channel: one Discord has typed as other
      // than a thread, or, while Discord has not said, one a channel record points at that is not a
      // thread the bot opened.
      const isChannel = (id: string) => {
        const kind = kinds.known(id);
        if (kind) return kind !== 'thread';
        return store.thread(id) === null && intake.channels.byDiscordId(id) !== null;
      };
      if (sender?.token !== s.token) {
        const transport = botTransport({
          token: s.token, capabilities: BOT_CAPABILITIES, limiter: outbox.limiter, kinds, isChannel,
          opened: id => store.thread(id) !== null,
          onCreated: runThreadOpened,
          trustedPing: () => settings.current().owner || null,
          ...(deps.fetch ? { fetch: deps.fetch } : {}),
        });
        sender = { token: s.token, transport };
      }
      return sender.transport;
    },
    /** A thread this plugin started came to rest: its final reply is looked for now (`run-replies.ts`), and its card changes. */
    runRested() { checkReplies?.(); checkAnswers?.(); steering?.changed(); },
    /** Something a run this plugin started shows changed in BB (a question, an approval): its card changes (`steer.ts`). */
    runChanged() { steering?.changed(); },
    /** Call from the settings listener. A new or removed token restarts the bot. */
    settingsChanged(next: BotSettings, prev: BotSettings) {
      if (next.paused !== prev.paused) store.pauses.sync(next.paused);
      // A token removed ends the start window; a token replaced ends it and opens another. So does
      // turning spawning on or off: a spawn command sent before the change starts nothing (`spawn.ts`).
      // And turning collaborator starts on or off: nothing a collaborator sent before it starts (NM-3455).
      if (next.token !== prev.token || next.starts.spawns !== prev.starts.spawns || next.starts.collaborators !== prev.starts.collaborators) openWindow(next);
      else { store.windows.sync(startsOpen(next)); anchorWindow(); }
      // A pause stops every download now; each is checked again before anything of it is kept.
      if (next.paused && !prev.paused) handler.interrupt();
      // Steering turned on, a pause ended, another owner or collaborators' runs turned on or off: every run's card is looked at now.
      if (next.steering !== prev.steering || next.paused !== prev.paused || next.owner !== prev.owner || next.starts.collaborators !== prev.starts.collaborators) steering?.refresh();
      if (next.token === prev.token) return;
      kindLifetime.abort();
      kindLifetime = new AbortController();
      self = next.token ? store.sessionUser(next.token) : null;
      restart?.abort();
      for (const wake of [...waiters]) wake();
    },
    /**
     * The servers and text channels the bot is in, with what it lacks in each, for the Channels
     * page. Built in this process from the gateway; the token never leaves it.
     */
    directory() {
      const s = settings.current();
      const shown: BotState = s.token ? shownState() : { kind: 'off' };
      // What the bot can see is known only while it has a running session: stopped (a rejected token, a
      // refused intent, any fatal close), connecting or waiting to reconnect, what was kept is what an
      // earlier session saw, and no server or channel of it is given out as current.
      const view = shown.kind === 'ready' && s.token && isBotToken(s.token) ? directory.view(tokenHash(s.token), self?.id ?? null) : { inviteUrl: null, guilds: [], waiting: 0 };
      return { state: shown.kind, user: self?.username ?? null, ...view, needed: NEEDED.map(n => n.name), senders: senders.recent(Date.now()) };
    },
    /** The latest starts, newest first, each with what became in Discord of the one reply that names it. */
    recentStarts(limit: number) {
      return starts.recent(limit).map(r => ({
        requestId: r.requestId, channel: r.channel, state: r.state, title: r.title, work: r.work, seat: r.seat, hostId: r.hostId,
        task: r.task, workspace: r.workspace, runThreadId: r.runThreadId, detail: r.detail, sentAt: r.sentAt, confirmedAt: r.confirmedAt,
        // What the reply said: `started` only when BB had named the thread by then. A start BB showed later stays `unconfirmed` here.
        message: store.stateOf(r.requestId), reply: starts.delivery([replyEventId(r.requestId)]),
      }));
    },
    /** The channel record each listed BB thread was started from, for threads this plugin started. */
    threadChannels(threadIds: readonly string[]): Record<string, string> {
      return Object.fromEntries(starts.channelsOf([...new Set(threadIds)]));
    },
    /** The bot's threads under other people's requests, for Factory's Contributors view (`contributors.ts`). */
    contributorThreads(input: { sinceMs?: number; limit?: number }) {
      // The owner's own requests are left out by the owner's id. Without one, nothing could be left out.
      const owner = settings.current().owner;
      if (!owner) return { available: false as const, reason: 'No owner is set: set the owner\'s Discord user ID in the plugin settings' };
      return readForFactory(sources => ({ available: true as const, threads: contributorThreads(sources, owner, input) }));
    },
    /** Who started each listed run this plugin started, the owner included (`contributors.ts`). */
    startAuthors(runThreadIds: readonly string[]) {
      return readForFactory(sources => startAuthors(sources, runThreadIds));
    },
    prepareEnrollment,
    channelPlaces: (id: string) => places().filter(p => p.parent === id).map(p => p.id),
    /**
     * Why a channel record may not point at this Discord id, or null. A thread is not a channel: a
     * thread the bot opened is known here, and any other id is asked of Discord. When Discord does
     * not say, the record is saved, and nothing posted there starts a run or gets a thread until it does.
     */
    async channelProblem(discordChannelId: string): Promise<string | null> {
      if (!discordChannelId) return null;
      const use = 'Use the id of the text or announcement channel itself.';
      if (store.thread(discordChannelId)) return `Discord id ${discordChannelId} is a thread the bot opened under a message, not a channel. ${use}`;
      const kind = await kinds.of(discordChannelId, AbortSignal.timeout(15_000)).catch(() => null);
      if (kind === 'thread') return `Discord says ${discordChannelId} is a thread, not a channel. ${use}`;
      if (kind === 'other') return `Discord says ${discordChannelId} is not a text or announcement channel, so no thread can be started under a message there. ${use}`;
      return null;
    },
    /**
     * Create again: the owner opens the one unconfirmed work-type role create the page showed, by its
     * attempt, and the keeper looks at once. A create still sending, a made role and an older attempt
     * stay as they are (`roles.retry`).
     */
    createRoleAgain(guildId: string, work: string, attempt: number): { cleared: boolean } {
      const cleared = roles.retry(guildId, work, attempt);
      if (cleared) lookAtRoles();
      return { cleared };
    },
    startFromCommand,
    /** The owner says a start BB never showed no longer counts (`starts.ts`). */
    clearStart(requestId: string): { cleared: boolean; state: string | null } {
      const cleared = starts.clear(requestId);
      return { cleared, state: starts.get(requestId)?.state ?? null };
    },
    status() {
      const s = settings.current();
      const shown: BotState = s.token ? shownState() : { kind: 'off' };
      const gaps = historyProblems(intake.db, s.token && isBotToken(s.token) ? tokenHash(s.token) : null, places());
      const stateReason = shown.kind === 'stopped' || shown.kind === 'waiting' ? shown.reason : shown.kind === 'off' ? 'No bot token is set' : null;
      const coverage = gaps.length ? 'Possible history gap: ' + gaps.map(p => `${p.place} (${p.problem})`).join(', ') : null;
      return {
        state: shown.kind,
        reason: [stateReason, coverage].filter(Boolean).join('. ') || null,
        user: shown.kind === 'ready' ? shown.user.username : null,
        paused: s.paused,
        startsOn: s.starts.on,
        threadSpawns: { on: s.starts.spawns, active: s.starts.spawns && s.starts.on && !s.paused && botRunning() },
        collaboratorStarts: { on: s.starts.collaborators, active: s.starts.collaborators && s.starts.on && !s.paused && botRunning() },
        channels: intake.channels.list().filter(c => c.discordChannelId).length,
        today: store.counts(startOfToday()),
        starts: starts.counts(dayOf(Date.now())),
        roles: shown.kind === 'ready' ? roles.status() : { state: 'off' as const, checkedAt: null, servers: [] },
      };
    },
  };
}
export type Bot = ReturnType<typeof createBot>;
