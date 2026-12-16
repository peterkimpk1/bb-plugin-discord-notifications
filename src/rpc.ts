import { defineRpcContract } from '@get-bb/plugin-sdk';
import { z } from 'zod';
import { recordOf } from './own.ts';
import { channelInputSchema, PERMISSION_MODES, PULL_REQUEST_LIMITS } from './intake/channels.ts';
import { GENERATED_NAME, IMAGE_MIMES } from './intake/images.ts';
import { personInputSchema } from './intake/people.ts';
import { AUTHORS_MAX_IDS, CONTRIBUTOR_STATES, RUN_THREAD_ID, THREADS_MAX_LIMIT } from './bot/contributors.ts';

/** The data plane for the Channels and Learning pages. Secrets never cross it: webhooks go in, never out. */
/** `effort` null: the seat runs at its model's default (`effortMode`). */
const seatSchema = z.object({ name: z.string(), provider: z.string(), model: z.string(), effort: z.string().nullable() });
export const botStatusSchema = z.object({
  state: z.enum(['off', 'connecting', 'identifying', 'resuming', 'stale', 'ready', 'waiting', 'stopped']),
  reason: z.string().nullable(),
  user: z.string().nullable(),
  paused: z.boolean(),
  /** Starting runs from Discord. Off: the bot replies with routes only. */
  startsOn: z.boolean(),
  /**
   * Spawning a child run from a run's Discord thread (`discordThreadSpawns`, `spawn.ts`): `on` is the
   * setting, `active` whether a spawn can start now (it, starting runs from Discord, the bot running
   * and intake not paused).
   */
  threadSpawns: z.object({ on: z.boolean(), active: z.boolean() }),
  /**
   * Collaborators starting runs from Discord (`discordCollaboratorStarts`, NM-3455): `on` is the
   * setting, `active` whether a collaborator's message can start a run now (it, starting runs from
   * Discord, the bot running and intake not paused).
   */
  collaboratorStarts: z.object({ on: z.boolean(), active: z.boolean() }),
  /** Discord channels the bot reads. */
  channels: z.number(),
  today: z.record(z.string(), z.number()),
  /** Starts tried today, by state: sent, confirmed, unknown or cleared. */
  starts: z.record(z.string(), z.number()),
  /**
   * The work-type roles (`roles.ts`): per server with a configured channel, the work types whose role
   * works as a tag, the permissions the bot lacks (Manage Roles), what it could not do or left alone,
   * the work types whose create is unconfirmed until Create again, and the roles it made for work
   * types the registry no longer has, which it leaves in place.
   */
  roles: z.object({
    state: z.enum(['off', 'ok', 'problem']), checkedAt: z.number().nullable(),
    servers: z.array(z.object({ id: z.string(), name: z.string(), roles: z.array(z.string()), missing: z.array(z.string()), problems: z.array(z.string()), unconfirmed: z.array(z.object({ work: z.string(), attempt: z.number().int() })), others: z.array(z.object({ work: z.string(), roleId: z.string() })), orphaned: z.array(z.object({ work: z.string(), roleId: z.string() })) })),
  }),
});
export type BotStatus = z.infer<typeof botStatusSchema>;

/**
 * One start from Discord, as the end-to-end script follows it: sent, then confirmed with BB's thread,
 * and what became in Discord of the one reply that names it. That reply counts as posted only when
 * `reply.delivery` is `sent`: Discord took every part.
 */
export const startViewSchema = z.object({
  requestId: z.string(), channel: z.string(), state: z.string(), title: z.string(), work: z.string(), seat: z.string(), hostId: z.string(),
  task: z.string().nullable(), workspace: z.string(), runThreadId: z.string().nullable(), detail: z.string().nullable(),
  sentAt: z.number(), confirmedAt: z.number().nullable(),
  /** How the request's message was settled, which is what its reply said: `started`, or `unconfirmed` when BB had not named the thread by then. */
  message: z.string().nullable(),
  /** The request's reply: the worst state among its outbox rows, null when there are none yet. */
  reply: z.object({ delivery: z.enum(['failed', 'unknown', 'pending', 'sending', 'sent', 'skipped']).nullable(), error: z.string().nullable() }),
});

/**
 * The servers and text channels the bot is in, from its own gateway connection, with the permissions
 * it lacks in each. Read-only, and it carries no token: the invite link names the application only.
 */
export const directorySchema = z.object({
  state: z.enum(['off', 'connecting', 'identifying', 'resuming', 'stale', 'ready', 'waiting', 'stopped']),
  user: z.string().nullable(),
  inviteUrl: z.string().nullable(),
  guilds: z.array(z.object({ id: z.string(), name: z.string(), channels: z.array(z.object({ id: z.string(), name: z.string(), label: z.string(), missing: z.array(z.string()), kind: z.enum(['text', 'announcement']), category: z.string().nullable() })) })),
  /** Servers the bot is in that Discord has not sent yet: their channels are not known. */
  waiting: z.number(),
  /** The permissions the bot needs in a channel, by their names in Discord. */
  needed: z.array(z.string()),
  /** Who posted in each channel the bot reads, in the last 30 days, newest first (`senders.ts`). */
  senders: z.array(z.object({ channelId: z.string(), id: z.string(), name: z.string(), bot: z.boolean(), lastAt: z.number() })),
});
export type DirectoryView = z.infer<typeof directorySchema>;

export const overviewSchema = z.object({
  registry: z.object({ ok: z.boolean(), error: z.string().nullable(), path: z.string(), version: z.number().nullable(), seats: z.array(seatSchema), work: z.array(z.object({ key: z.string(), seats: z.array(z.string()) })) }),
  jevConfigured: z.boolean(),
  threshold: z.number(),
  learning: z.object({ mode: z.enum(['off', 'propose', 'apply']), minDiscord: z.number() }),
  ownerSet: z.boolean(),
  projects: z.array(z.object({ id: z.string(), name: z.string() })),
  options: z.object({ permissionModes: z.array(z.enum(PERMISSION_MODES)), pullRequest: z.array(z.enum(PULL_REQUEST_LIMITS)) }),
  /** BB machines a People record can name. */
  hosts: z.array(z.object({ id: z.string(), name: z.string(), status: z.enum(['connected', 'disconnected']) })),
  bot: botStatusSchema,
  /** Root threads started outside intake (NM-3933), in all and today. */
  outsideIntake: z.object({ total: z.number(), today: z.number() }),
});

export type Overview = z.infer<typeof overviewSchema>;

export const channelViewSchema = channelInputSchema.extend({
  isDefault: z.boolean(), updatedAt: z.number(), webhookSet: z.boolean(),
  stats: z.object({ messages: z.number(), today: z.number(), routed: z.number(), asked: z.number(), refused: z.number() }),
});
export type ChannelView = z.infer<typeof channelViewSchema>;

const saveResult = z.discriminatedUnion('ok', [
  z.object({ ok: z.literal(true), channel: channelViewSchema }),
  z.object({ ok: z.literal(false), problems: z.array(z.string()) }),
]);

export const personViewSchema = personInputSchema.extend({ githubLogin: z.string().nullable(), updatedAt: z.number(), isOwner: z.boolean() });
export type PersonView = z.infer<typeof personViewSchema>;
const personResult = z.discriminatedUnion('ok', [
  z.object({ ok: z.literal(true), person: personViewSchema }),
  z.object({ ok: z.literal(false), problems: z.array(z.string()) }),
]);

const scoreSchema = z.object({ total: z.number(), correct: z.number(), wrong: z.number(), asked: z.number(), byWork: recordOf(z.object({ total: z.number(), correct: z.number() })) });
const replaySchema = z.object({ before: z.object({ discord: scoreSchema, seed: scoreSchema }), after: z.object({ discord: scoreSchema, seed: scoreSchema }), gate: z.enum(['discord', 'seed-only']), reason: z.string() });
export const versionViewSchema = z.object({
  id: z.number(), parent: z.number().nullable(), createdAt: z.number(), kind: z.enum(['base', 'rules', 'examples', 'revert']),
  status: z.enum(['active', 'retired', 'proposed', 'rejected']), summary: z.string(), replay: replaySchema.nullable(), stale: z.boolean(),
  rules: z.array(z.object({ phrase: z.string(), work: z.string(), support: z.number(), precision: z.number() })),
  examples: z.array(z.object({ work: z.string(), text: z.string() })),
});
export type VersionView = z.infer<typeof versionViewSchema>;
/** A past message's image as the Learning page shows it. `file` is the stored copy's generated name, or null when none is kept. */
export const imageViewSchema = z.object({
  position: z.number(), name: z.string(), state: z.enum(['stored', 'skipped', 'removed']),
  file: z.string().nullable(), type: z.enum(IMAGE_MIMES).nullable(), bytes: z.number().nullable(),
  width: z.number().nullable(), height: z.number().nullable(),
});
export type ImageView = z.infer<typeof imageViewSchema>;
export const imageResultSchema = z.discriminatedUnion('ok', [
  z.object({ ok: z.literal(true), type: z.enum(IMAGE_MIMES), base64: z.string() }),
  z.object({ ok: z.literal(false), problems: z.array(z.string()) }),
]);
export type ImageResult = z.infer<typeof imageResultSchema>;

export const signalViewSchema = z.object({
  id: z.number(), messageId: z.string(), kind: z.enum(['override', 'reroute', 'escalation', 'choice']), at: z.number(), text: z.string(),
  fromWork: z.string().nullable(), toWork: z.string().nullable(), fromSeat: z.string().nullable(), toSeat: z.string().nullable(), teaches: z.boolean(),
});
const bucketSchema = z.object({ total: z.number(), correct: z.number(), asked: z.number() });
export const learningSchema = z.object({
  mode: z.enum(['off', 'propose', 'apply']), minDiscord: z.number(), threshold: z.number(),
  counts: z.object({ messages: z.number(), labelled: z.number(), discordLabelled: z.number(), seedLabelled: z.number(), signals: z.number() }),
  activeId: z.number(), versions: z.array(versionViewSchema), signals: z.array(signalViewSchema),
  /** The stored images of the messages `signals` names, by ledger message id. Read from the plugin's database, never from Discord. */
  images: z.record(z.string(), z.array(imageViewSchema)),
  /** Discord and history seed are scored apart: briefs read differently from chat. */
  byWork: z.array(z.object({ work: z.string(), discord: bucketSchema, seed: bucketSchema })),
  lastRun: z.object({ at: z.number(), created: z.number() }).nullable(),
});
export type LearningView = z.infer<typeof learningSchema>;

const versionResult = z.discriminatedUnion('ok', [
  z.object({ ok: z.literal(true), version: versionViewSchema }),
  z.object({ ok: z.literal(false), problems: z.array(z.string()) }),
]);

export const tryResultSchema = z.object({
  kind: z.enum(['route', 'choose', 'ignore', 'refused']),
  headline: z.string(),
  why: z.array(z.string()),
  jev: z.array(z.object({ work: z.string(), p: z.number() })),
  commands: z.array(z.string()),
});
export type TryResult = z.infer<typeof tryResultSchema>;

/**
 * The Seats page (NM-3670): each registry seat, the work types that use it, and the models BB lists
 * per provider. `hash` is the registry file's content hash as read; a save names it and is refused
 * when the file no longer has it.
 */
/** `defaultEffort`: BB's default effort name, only for a model it lists with no efforts. */
const catalogModelSchema = z.object({ model: z.string(), label: z.string(), efforts: z.array(z.string()), defaultEffort: z.string().optional() });
/** The file the page read: its real path and its content hash. A save names it and is refused for any other file or content. */
export const seatsTokenSchema = z.object({ path: z.string(), hash: z.string() }).strict();
export const seatsViewSchema = z.object({
  ok: z.boolean(), error: z.string().nullable(), path: z.string(), token: seatsTokenSchema.nullable(),
  effortOrder: z.array(z.string()), effortFloor: z.string().nullable(),
  /** The registry's pools, for a seat moving to another provider. */
  pools: z.array(z.string()),
  seats: z.array(z.object({
    /** `effort` null: the seat runs at its model's default (`effortMode`). */
    name: z.string(), provider: z.string(), model: z.string(), effort: z.string().nullable(), pool: z.string(),
    subagents: z.object({ model: z.string(), effort: z.string() }).nullable(),
    /** The lowest effort this seat may take: the registry's floor, or a higher one a work type it serves sets. */
    floor: z.string().nullable(),
    work: z.array(z.string()),
    /** The efforts `effortByWork` sets for work types this seat serves, with each work's floor: a move must keep them runnable. */
    overrides: z.array(z.object({ work: z.string(), effort: z.string(), floor: z.string().nullable() })),
    /** The service tier the registry stores for the seat, as stored; null when it names none. */
    serviceTier: z.string().nullable(),
    /** The seat's fallback list, in order (FV-42): `effort` null is the model default. */
    fallbacks: z.array(z.object({
      provider: z.string(), model: z.string(), effort: z.string().nullable(), serviceTier: z.string().nullable(),
      subagents: z.object({ model: z.string(), effort: z.string() }).nullable(),
    })),
  })),
  /**
   * BB's providers, and any a seat names that BB does not have. `error` when a provider is
   * unavailable: it offers no models and no seat can be saved to it. `seatPool` is the pool its seats
   * in the registry share, to preset on a move; null when none uses it or they differ.
   */
  providers: z.array(z.object({
    id: z.string(), label: z.string(), seatPool: z.string().nullable(), error: z.string().nullable(), models: z.array(catalogModelSchema),
    /** The service tiers BB reports for the provider now. */
    tiers: z.array(z.string()),
  })),
});
export type SeatsView = z.infer<typeof seatsViewSchema>;
/**
 * Exactly what the person picked. `newPool` is present only when the owner picked a new pool for a
 * provider no seat uses yet. `serviceTier` only for a seat on a provider other than Claude Code and
 * Codex, which stay on their standard tier: one BB reports for the provider, or absent for none.
 */
const fallbackChangeBase = {
  provider: z.string().min(1), model: z.string().min(1), serviceTier: z.string().min(1).optional(),
  subagents: z.object({ model: z.string().min(1), effort: z.string().min(1) }).strict().optional(),
};
/** One fallback a save sets, in order: an effort by name, or the model default, one of them. */
export const fallbackChangeSchema = z.union([
  z.object({ ...fallbackChangeBase, effort: z.string().min(1) }).strict(),
  z.object({ ...fallbackChangeBase, effortMode: z.literal('model-default') }).strict(),
]);
const seatChangeBase = {
  seat: z.string().min(1), provider: z.string().min(1), model: z.string().min(1), pool: z.string().min(1), newPool: z.literal(true).optional(),
  serviceTier: z.string().min(1).optional(),
  /** The seat's whole fallback list after the save (FV-42); absent leaves it as it is. */
  fallbacks: z.array(fallbackChangeSchema).max(10).optional(),
};
/** An effort by name, or the model default for a model BB lists with no effort control: one of them. */
export const seatChangeSchema = z.union([
  z.object({ ...seatChangeBase, effort: z.string().min(1) }).strict(),
  z.object({ ...seatChangeBase, effortMode: z.literal('model-default') }).strict(),
]);
/**
 * A committed save is a success with the token of the bytes written. `view` is the seats read again
 * after it, null when that failed; `refreshProblem` says why, and the save still stands.
 */
const seatsSaveResult = z.discriminatedUnion('ok', [
  z.object({ ok: z.literal(true), token: seatsTokenSchema, view: seatsViewSchema.nullable(), refreshProblem: z.string().nullable() }),
  z.object({ ok: z.literal(false), stale: z.boolean(), problems: z.array(z.string()) }),
]);

/**
 * Factory's Contributors view (NM-3730, the shared contract with Amendment 1). Each read answers
 * `{ available: false, reason }` when the bot is off or the store cannot be read, never an empty list.
 */
const threadIdSchema = z.string().regex(RUN_THREAD_ID);
const unavailableSchema = z.object({ available: z.literal(false), reason: z.string() }).strict();
const authorSchema = z.object({ authorId: z.string(), authorName: z.string().nullable(), githubLogin: z.string().nullable() }).strict();
export const contributorThreadSchema = z.object({
  threadId: z.string(), guildId: z.string().nullable(), channelId: z.string(), authorId: z.string(), authorName: z.string().nullable(), githubLogin: z.string().nullable(),
  request: z.string(), state: z.enum(CONTRIBUTOR_STATES), openQuestion: z.string().nullable(), runThreadId: z.string().nullable(), taskKey: z.string().nullable(), createdAt: z.number(),
}).strict();
const contributorThreadsResult = z.union([z.object({ available: z.literal(true), threads: z.array(contributorThreadSchema) }).strict(), unavailableSchema]);
const startAuthorsResult = z.union([unavailableSchema, z.record(threadIdSchema, authorSchema)]);

/**
 * The team feed (FV-4) in counts: whether it is on and has a webhook, whether its baseline is taken,
 * the runs it follows and how many have a forum post, its outbox rows by state, and its last read of
 * Factory. No run, title or webhook is named.
 */
export const teamFeedStatusSchema = z.object({
  enabled: z.boolean(), configured: z.boolean(), baselined: z.boolean(), trackedRuns: z.number(), posts: z.number(),
  deliveries: z.array(z.object({ status: z.string(), count: z.number() })),
  /** `unavailable`: the sources that decide events (Tasks, Trail, Pull requests) Factory could not read. */
  lastPoll: z.object({ at: z.number(), ok: z.boolean(), error: z.string().nullable(), unavailable: z.array(z.string()) }).nullable(),
});
export type TeamFeedStatus = z.infer<typeof teamFeedStatusSchema>;

export const rpcContract = defineRpcContract({
  overview: { input: z.null(), output: overviewSchema },
  'channels.list': { input: z.null(), output: z.object({ channels: z.array(channelViewSchema) }) },
  'channels.save': { input: z.object({ channel: channelInputSchema, expectedUpdatedAt: z.number().nullable() }).strict(), output: saveResult },
  'channels.remove': { input: z.object({ id: z.string() }).strict(), output: z.object({ ok: z.boolean(), problems: z.array(z.string()) }) },
  /** Write-only. `null` clears it. The default channel's webhook is the existing Discord webhook URL setting. */
  'channels.setWebhook': { input: z.object({ id: z.string(), url: z.string().nullable() }).strict(), output: z.object({ ok: z.boolean(), webhookSet: z.boolean(), problems: z.array(z.string()) }) },
  'channels.try': { input: z.object({ id: z.string(), text: z.string().min(1).max(4000), user: z.string().regex(/^(?:\d{17,20})?$/) }).strict(), output: tryResultSchema },
  'discord.channels': { input: z.null(), output: directorySchema },
  'starts.recent': { input: z.object({ limit: z.number().int().min(1).max(50) }).strict(), output: z.object({ starts: z.array(startViewSchema) }) },
  /**
   * Which of these BB threads this plugin started, and from which channel record (NM-3625). A sidebar
   * reads it to mark a thread with Discord and `#<record id>`. Threads it did not start are left out.
   * Nothing else about the start, and nothing from Discord, is in the answer.
   */
  'threads.channels': {
    input: z.object({ threadIds: z.array(z.string().regex(/^thr_[a-z0-9_-]{1,64}$/)).min(1).max(200) }).strict(),
    output: z.object({ channels: z.record(z.string(), z.string()) }),
  },
  /** The bot's threads under other people's requests, newest first; the owner's are left out. `sinceMs` defaults to 30 days ago, `limit` to 200. */
  'contributors.threads': {
    input: z.object({ sinceMs: z.number().int().nonnegative().optional(), limit: z.number().int().min(1).max(THREADS_MAX_LIMIT).optional() }).strict(),
    output: contributorThreadsResult,
  },
  /** Who started each listed run, for runs this plugin started; the owner included. Others are left out. */
  'starts.authors': {
    input: z.object({ runThreadIds: z.array(threadIdSchema).max(AUTHORS_MAX_IDS) }).strict(),
    output: startAuthorsResult,
  },
  'seats.get': { input: z.null(), output: seatsViewSchema },
  /** Rewrites the routing registry's seats; refused when the path names another file than `token`, or the file changed since. */
  'seats.save': { input: z.object({ token: seatsTokenSchema, changes: z.array(seatChangeSchema).min(1).max(50) }).strict(), output: seatsSaveResult },
  'people.list': { input: z.null(), output: z.object({ people: z.array(personViewSchema) }) },
  'people.save': { input: z.object({ person: personInputSchema, expectedUpdatedAt: z.number().nullable() }).strict(), output: personResult },
  'people.remove': { input: z.object({ id: z.string() }).strict(), output: z.object({ ok: z.boolean(), problems: z.array(z.string()) }) },
  /**
   * Create again: opens the work-type role create whose outcome is unknown, for the attempt the page
   * showed, so the next pass may make it (`roles.ts`). Refused for any other attempt or state, and
   * while that attempt's create is still `sending`.
   */
  /** The Intake page's switch for collaborator starts: writes `discordCollaboratorStarts` and answers the setting as read back. */
  'starts.collaborators': { input: z.object({ on: z.boolean() }).strict(), output: z.object({ on: z.boolean() }) },
  'roles.createAgain': { input: z.object({ guildId: z.string().regex(/^\d{1,20}$/), work: z.string().min(1).max(100), attempt: z.number().int().min(1) }).strict(), output: z.object({ cleared: z.boolean() }) },
  'learning.get': { input: z.null(), output: learningSchema },
  'learning.run': { input: z.null(), output: z.object({ created: z.array(versionViewSchema), problems: z.array(z.string()) }) },
  'learning.apply': { input: z.object({ id: z.number().int() }).strict(), output: versionResult },
  'learning.revert': { input: z.object({ id: z.number().int() }).strict(), output: versionResult },
  /** One stored image copy by its generated name. */
  'learning.image': { input: z.object({ file: z.string().regex(GENERATED_NAME) }).strict(), output: imageResultSchema },
  'teamFeed.status': { input: z.null(), output: teamFeedStatusSchema },
});
export type RpcContract = typeof rpcContract;
