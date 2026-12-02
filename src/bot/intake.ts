/**
 * What the bot does with one Discord message. Only gateway fields decide who sent it; the text is
 * routed and, for a run, quoted as untrusted data in the brief.
 *
 * - A message in a configured channel opens a thread under it and replies there: the route it would
 *   take, the two-option question, or a refusal. It starts a run only when the owner sent it and the
 *   channel is live; everyone else, and every dry-run channel, gets the dry run.
 * - A reply in one of the bot's threads continues there: the owner's answer to the question starts
 *   the run in the same thread, and once a run is bound to the thread, the owner's replies go to that
 *   same BB thread instead of spawning another. The thread is looked up from what the bot stored,
 *   never from the text.
 */
import type { BbPluginApi } from '@get-bb/plugin-sdk';
import { z } from 'zod';
import { buildFollowUp, requestLabel, SERVICE_TIER } from '../intake/brief.ts';
import { PULL_REQUEST_LIMITS, type Channel } from '../intake/channels.ts';
import { classify, type Classification } from '../intake/classify.ts';
import { outOfBoundsWhy } from '../intake/guard.ts';
import { checkDispatch, defaultEffort } from '../intake/registry.ts';
import type { Outcome } from '../intake/route.ts';
import { parseMessage } from '../intake/parse.ts';
import { channelFor } from '../intake/people.ts';
import type { Intake } from '../intake/service.ts';
import { notOwnTypedText, PERSON_MESSAGE_TYPES, type DiscordMessage } from './discord.ts';
import * as say from './replies.ts';
import { safeReason, type DiscordRest } from './rest.ts';
import { runDestination, type Outbound, type RunFeed, type RunRef } from './seam.ts';
import type { FormatEvent, RunStatus } from '../discord/types.ts';
import type { BotStore, BoundThread, MessageState } from './store.ts';

type Sdk = BbPluginApi['sdk'];
export interface BotIntakeDeps {
  pluginId: string;
  intake: Pick<Intake, 'channels' | 'ledger' | 'people' | 'context' | 'requireRegistry' | 'hosts' | 'scrub'>;
  store: BotStore;
  rest: Pick<DiscordRest, 'startThread'>;
  outbound: Outbound;
  /** Status cards, stop reports, screenshots and questions of started runs, through FV-12's queue. */
  feed: RunFeed;
  threads: Pick<Sdk['threads'], 'spawn' | 'send'>;
  environments: Pick<Sdk['environments'], 'pullRequest'>;
  hosts: Pick<Sdk['hosts'], 'get' | 'pathsExist'>;
  projects: Pick<Sdk['projects'], 'get'>;
  system: Pick<Sdk['system'], 'providerStates'>;
  /** Read on every decision, never cached: a setting changed mid-request applies to that request. */
  current(): { owner: string | null; paused: boolean; starts: boolean; botUserId: string | null };
  now?: () => number;
}

export type Handled = { action: MessageState; why: string };

const SETUP_UNAVAILABLE = 'the routing registry or the project list could not be read';

type PullRequestView = Extract<Awaited<ReturnType<Sdk['environments']['pullRequest']>>, { outcome: 'available' }>['pullRequest'];

const REASONING_LEVELS = ['none', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra', 'ultracode'] as const;
const reasoningLevel = z.enum(REASONING_LEVELS);
export const TASK_KEY = /^[A-Z][A-Z0-9]{1,9}-\d{1,6}$/;

type Route = Extract<Outcome, { kind: 'route' }>;
interface Place {
  thread: string; channel: Channel; author: string; live: boolean; notLive: say.NotLive; messageId: string; ledgerId: string;
  /** The Discord channel the request came from; a start needs the channel to still point there. */
  parentChannelId: string;
  /** Why the message is more than the owner's own typed text, or null. Such a message starts nothing. */
  untyped: string | null;
}

const PERMISSION_ORDER = ['accept-edits', 'auto', 'full'] as const;
type PermissionMode = typeof PERMISSION_ORDER[number];
const lowerMode = (a: PermissionMode, b: PermissionMode) => PERMISSION_ORDER[Math.min(PERMISSION_ORDER.indexOf(a), PERMISSION_ORDER.indexOf(b))]!;
type PullRequestLimit = typeof PULL_REQUEST_LIMITS[number];
const below = <T extends string>(order: readonly T[], a: T, b: T) => order.indexOf(a) < order.indexOf(b);

/** What a start or a send is allowed to do, read at the moment it happens. */
interface Grant { permissionMode: PermissionMode; pullRequest: PullRequestLimit; perUserCap: number; channelCap: number }
interface Ask {
  author: string; channelId: string; parentChannelId: string; hostId: string; projectId: string;
  seat: string; work: string; provider: string; model: string; effort: string;
}

/** The longest any one Discord, Jev or BB call may hold a message. */
const IO_MS = 60_000;

export function createBotIntake(d: BotIntakeDeps) {
  const now = d.now ?? Date.now;
  const owner = () => d.current().owner || null;
  /**
   * The stop signal of the message being handled. Messages are handled one at a time, so one slot is
   * enough; run reports run beside them and carry their own signal instead.
   */
  let stop: AbortSignal = new AbortController().signal;
  const io = () => AbortSignal.any([stop, AbortSignal.timeout(IO_MS)]);

  const runRef = (bound: Pick<BoundThread, 'bbThreadId' | 'channel' | 'originMessageId' | 'taskKey' | 'run'>): RunRef => ({
    id: bound.bbThreadId ?? '',
    title: requestLabel({ channel: bound.channel, work: bound.run?.work ?? null, task: bound.taskKey, messageId: bound.originMessageId }),
    taskKey: bound.taskKey, seat: bound.run?.seat ?? null,
  });
  /**
   * Queues a run event for the run's own Discord thread. False when it could not be queued (the bot was
   * paused or turned off meanwhile); the run itself is unaffected.
   */
  const queue = (discordThreadId: string, eventId: string, event: FormatEvent, images?: ReadonlyMap<string, Uint8Array>) => {
    try { d.feed.post(`discord-run:${eventId}`, runDestination(discordThreadId), event, images); return true; } catch { return false; }
  };
  const card = (discordThreadId: string, eventId: string, run: RunRef, status: RunStatus, pr: PullRequestView | null = null) =>
    queue(discordThreadId, eventId, {
      kind: 'run.status', run, status, summary: null, at: now(),
      pullRequest: pr && { number: pr.number, url: pr.url, title: pr.title },
      checks: pr && { passed: pr.checks.passedCount, failed: pr.checks.failedCount, pending: pr.checks.pendingCount },
    });
  const post = (thread: string, markdown: string, run?: RunRef, signal: AbortSignal = io()) => d.outbound.post(thread, run
    ? { kind: 'run.message', run, markdown, screenshots: [], at: now() }
    : { kind: 'message', title: null, markdown, screenshots: [], at: now() }, signal);

  /** Why the bot never looks at this message, or null when it is one to admit. Read from gateway fields only. */
  function skip(m: DiscordMessage): string | null {
    if (!d.intake.channels.byDiscordId(m.channel_id) && !d.store.thread(m.channel_id)) return 'not a channel or thread the bot reads';
    if (m.webhook_id) return 'a webhook posted it';
    if (m.author.bot || m.author.system) return 'a bot posted it';
    if (m.edited_timestamp) return 'it was edited';
    if (!PERSON_MESSAGE_TYPES.has(m.type)) return `message type ${m.type} is not a request`;
    return null;
  }

  /**
   * Handles one admitted message (see `BotStore.admit`), which the caller has taken with `begin`. Every
   * path settles it, so it is never handled twice.
   */
  async function onMessage(m: DiscordMessage, signal: AbortSignal): Promise<Handled> {
    stop = signal;
    const skipped = skip(m);
    const settle = (h: Handled & { action: MessageState }) => { d.store.settle(m.id, h.action, h.why, now()); return h; };
    if (skipped) return settle({ action: 'ignored', why: skipped });
    const channel = d.intake.channels.byDiscordId(m.channel_id);
    const bound = channel ? null : d.store.thread(m.channel_id);
    // Paused messages stay claimed, so unpausing never starts them later.
    if (d.current().paused) return settle({ action: 'paused', why: 'intake is paused' });
    try {
      return settle(channel ? await fromChannel(m, channel) : await fromThread(m, bound!));
    } catch (error) {
      settle({ action: 'failed', why: safeReason(error) });
      throw error;
    }
  }

  async function fromChannel(m: DiscordMessage, channel: Channel): Promise<Handled & { action: MessageState }> {
    const author = m.author.id;
    if (!channel.allowedUserIds.includes(author)) return { action: 'ignored', why: 'the author is not on this channel\'s list' };
    // In a shared channel, a sender without a People record here has their own BB, whose bot answers them.
    if (!d.intake.people.get(author) && channel.unknownSenders === 'silent') return { action: 'ignored', why: 'the sender has no People record and the channel stays silent for them' };
    const isOwner = author === owner();
    const live = channel.mode === 'live' && isOwner;
    const opened = async (work: string | null, task: string | null) => {
      const thread = await d.rest.startThread(m.channel_id, m.id, requestLabel({ channel: channel.name, work, task, messageId: m.id }), io());
      d.store.bind({ discordThreadId: thread.id, originMessageId: m.id, channel: channel.id, parentChannelId: m.channel_id, authorId: author, request: d.intake.scrub(m.content) }, now());
      return thread;
    };
    const context = await readContext();
    if (!context) {
      // Fail closed, but say so: the sender is allowed here and would otherwise hear nothing.
      await post((await opened(null, null)).id, say.setupUnavailable);
      return { action: 'refused', why: SETUP_UNAVAILABLE };
    }
    const c = await classify(context, {
      text: m.content, channel, author, source: 'discord', id: `discord:${m.id}`, record: true, createdAt: now(), dry: !live, signal: io(),
    });
    if (c.outcome.kind === 'ignore') return { action: 'ignored', why: c.outcome.why.join('; ') };
    const work = c.outcome.kind === 'route' ? c.outcome.work : null;
    const task = c.outcome.kind === 'route' || c.outcome.kind === 'choose' ? c.outcome.task : null;
    const thread = await opened(work, task);
    return act(c, { thread: thread.id, channel, author, live, notLive: isOwner ? 'channel-dry' : 'not-owner', messageId: m.id, ledgerId: c.messageId!, parentChannelId: m.channel_id, untyped: notOwnTypedText(m, d.current().botUserId) });
  }

  async function fromThread(m: DiscordMessage, bound: BoundThread): Promise<Handled & { action: MessageState }> {
    const channel = d.intake.channels.get(bound.channel);
    if (!channel) return { action: 'ignored', why: 'the thread\'s channel was removed' };
    // Read now, not when the thread was opened: a moved channel or a removed person ends the thread.
    if (channel.discordChannelId !== bound.parentChannelId) return { action: 'ignored', why: 'the channel now points at another Discord channel' };
    if (!channel.allowedUserIds.includes(m.author.id)) return { action: 'ignored', why: 'the author is no longer on the channel\'s list' };
    // Collaborators stay dry run, so their threads have nothing to continue. Only the owner's replies in
    // the owner's own threads act: answering someone else's request would start it under the owner's name.
    if (m.author.id !== owner() || bound.authorId !== owner()) return { action: 'ignored', why: 'only the owner\'s replies in the owner\'s threads act' };
    const live = channel.mode === 'live';
    const forbidden = outOfBoundsWhy(m.content);
    if (forbidden) {
      await post(bound.discordThreadId, say.refused([forbidden]));
      return { action: 'refused', why: forbidden };
    }
    if (bound.bbThreadId && bound.run) {
      if (!live) {
        await post(bound.discordThreadId, say.dryFollowUp);
        return { action: 'replied', why: 'the channel is in dry run' };
      }
      if (!d.current().starts) {
        await post(bound.discordThreadId, say.startsOffFollowUp);
        return { action: 'replied', why: 'starting runs from Discord is off' };
      }
      const untyped = notOwnTypedText(m, d.current().botUserId);
      if (untyped) {
        await post(bound.discordThreadId, say.notTyped(untyped));
        return { action: 'refused', why: untyped };
      }
      if (parseMessage(m.content, { workKeys: [], keywords: [] }).spec.dry) {
        await post(bound.discordThreadId, say.dryReply);
        return { action: 'replied', why: '#dry was given' };
      }
      return continueRun(m, bound);
    }

    let text = m.content;
    const typed = notOwnTypedText(m, d.current().botUserId) === null;
    if (bound.choice) {
      const n = Number(m.content.trim().replace(/[.)]$/, ''));
      const pick = Number.isInteger(n) ? bound.choice[n - 1] : undefined;
      if (!pick) {
        await post(bound.discordThreadId, say.pickAgain(bound.choice.length));
        return { action: 'asked', why: 'the answer was not one of the numbers' };
      }
      if (typed) learn(bound, 'choice', pick);
      // The original request, now with the work the owner picked; routing checks it like any message.
      text = `${bound.request} #${pick}`;
    }
    const context = await readContext();
    if (!context) {
      await post(bound.discordThreadId, say.setupUnavailable);
      return { action: 'refused', why: SETUP_UNAVAILABLE };
    }
    const c = await classify(context, {
      text, channel, author: m.author.id, source: 'discord', id: `discord:${m.id}`, record: true, createdAt: now(), dry: !live, signal: io(),
    });
    // A `#work` reply before any run started corrects the route the bot gave the request.
    if (!bound.choice && typed && c.parsed.spec.work) learn(bound, 'reroute', c.parsed.spec.work);
    if (c.outcome.kind === 'ignore') return { action: 'ignored', why: c.outcome.why.join('; ') };
    return act(c, { thread: bound.discordThreadId, channel, author: m.author.id, live, notLive: 'channel-dry', messageId: m.id, ledgerId: c.messageId!, parentChannelId: bound.parentChannelId, untyped: notOwnTypedText(m, d.current().botUserId) });
  }

  /** The routing context, or null when the registry or BB's project list cannot be read. */
  async function readContext() {
    try { return await d.intake.context(); } catch { return null; }
  }

  /**
   * The owner said which work their earlier request was, by picking from the question or by naming it
   * in a reply. The signal goes on that request, so learning reads it as the request's label. Only the
   * owner's own typed answers in their own threads reach here.
   */
  function learn(bound: BoundThread, kind: 'choice' | 'reroute', toWork: string) {
    const original = `discord:${bound.originMessageId}`;
    const before = d.intake.ledger.get(original);
    if (!before) return;
    const o = before.outcomeValue;
    const fromWork = o.kind === 'route' ? o.work : o.kind === 'choose' ? o.options[0]?.work ?? null : null;
    if (kind === 'reroute' && fromWork === toWork) return;
    d.intake.ledger.signal(original, { kind, toWork, fromWork, by: bound.authorId, at: now() });
  }

  async function machineNote(author: string): Promise<say.MachineNote> {
    const person = d.intake.people.get(author);
    if (!person) return { none: 'no-record' };
    if (!person.hostId) return { none: 'no-machine' };
    const host = (await d.intake.hosts()).find(h => h.id === person.hostId);
    return { name: host?.name ?? person.hostId };
  }

  async function act(c: Classification, at: Place): Promise<Handled & { action: MessageState }> {
    const o = c.outcome;
    // On a path that could start a run, anything but the owner's own typed text is refused first.
    if (at.untyped && at.live && d.current().starts) {
      await post(at.thread, say.notTyped(at.untyped));
      return { action: 'refused', why: at.untyped };
    }
    if (o.kind === 'refused') {
      await post(at.thread, say.refused(o.why));
      return { action: 'refused', why: o.why.join('; ') };
    }
    if (o.kind === 'choose') {
      d.store.setChoice(at.thread, o.options.map(x => x.work));
      await post(at.thread, say.question(o.options, at.live && !o.dry && d.current().starts, await machineNote(at.author)));
      return { action: 'asked', why: o.options.map(x => x.work).join(' or ') };
    }
    if (o.kind !== 'route') return { action: 'ignored', why: o.why.join('; ') };
    const notLive: say.NotLive | null = !at.live ? at.notLive : o.dry ? 'asked-dry' : !d.current().starts ? 'starts-off' : null;
    if (notLive) {
      await post(at.thread, say.dryRoute(o, notLive, await machineNote(at.author)));
      return { action: 'replied', why: `would route ${o.work} → ${o.seats.map(s => s.seat).join(' + ')}` };
    }
    if (o.seats.length !== 1) {
      const why = `${o.work} needs ${o.seats.length} seats working together; start paired work in BB`;
      await post(at.thread, say.refused([why]));
      return { action: 'refused', why };
    }
    return start(c, o, at);
  }

  async function start(c: Classification, o: Route, at: Place): Promise<Handled & { action: MessageState }> {
    const seat = o.seats[0]!;
    const effort = reasoningLevel.safeParse(seat.effort);
    if (!effort.success) {
      const why = `effort ${seat.effort} is not a BB reasoning level`;
      await post(at.thread, say.refused([why]));
      return { action: 'refused', why };
    }
    // The sender's own machine, checked before anything starts. No fallback to any other machine.
    const ready = o.machine ? await preflight(o.machine, o.projectId, seat.provider) : { problem: 'your People record names no machine' };
    if ('problem' in ready) {
      const why = `Not started: ${ready.problem}. Nothing ran on any other machine.`;
      await post(at.thread, say.refused([why]));
      return { action: 'refused', why };
    }
    const plan = c.plans[0]!;
    const grant = await stillAllowed({
      author: at.author, channelId: at.channel.id, parentChannelId: at.parentChannelId, hostId: ready.hostId, projectId: o.projectId,
      seat: seat.seat, work: o.work, provider: seat.provider, model: seat.model, effort: effort.data,
    });
    const stale = 'problem' in grant ? grant.problem
      : below(PULL_REQUEST_LIMITS, grant.pullRequest, plan.pullRequest) ? 'the pull-request limit was lowered while this request waited' : null;
    if (d.current().paused) return { action: 'paused', why: 'intake was paused while the request waited' };
    if (stale || 'problem' in grant) {
      const why = `Not started: ${stale}. Send the request again to route it under the current settings.`;
      await post(at.thread, say.refused([why]));
      return { action: 'refused', why };
    }
    // Nothing awaits between the check above and the spawn below. A stopping bot starts nothing.
    stop.throwIfAborted();
    // The caps are reserved now, by today's date, so a request that waited past midnight or a start that
    // never reported back still counts.
    const capped = d.intake.ledger.reserve({ messageId: at.ledgerId, channel: at.channel.id, author: at.author, perUserCap: grant.perUserCap, channelCap: grant.channelCap, now: now() });
    if (capped) {
      const why = `Not started: ${capped}.`;
      await post(at.thread, say.refused([why]));
      return { action: 'refused', why };
    }
    const permissionMode = grant.permissionMode;
    d.store.settle(at.messageId, 'starting', null, now());
    let thread;
    try {
      thread = await d.threads.spawn({
        projectId: o.projectId,
        title: requestLabel({ channel: at.channel.name, work: o.work, task: o.task, messageId: at.messageId }),
        prompt: plan.brief,
        environment: { type: 'host', hostId: ready.hostId, workspace: { type: 'managed-worktree', baseBranch: { kind: 'default' } } },
        providerId: seat.provider, model: seat.model, reasoningLevel: effort.data, serviceTier: SERVICE_TIER, permissionMode,
        executionInputSources: { providerId: 'explicit', model: 'explicit', reasoningLevel: 'explicit', serviceTier: 'explicit', permissionMode: 'explicit' },
        origin: 'plugin', originPluginId: d.pluginId,
        pluginMetadata: { discordMessageId: at.messageId, discordThreadId: at.thread, channel: at.channel.id, hostId: ready.hostId },
      });
    } catch (error) {
      d.intake.ledger.release(at.ledgerId);
      const why = `Could not start on ${ready.name} (${safeReason(error)}). Nothing ran on any other machine.`;
      await post(at.thread, say.refused([why]));
      return { action: 'failed', why };
    }
    d.intake.ledger.markSpawned(at.ledgerId, thread.id);
    const pin = {
      seat: seat.seat, work: o.work, provider: seat.provider, effort: effort.data, effortGiven: !!c.parsed.spec.effort,
      projectId: o.projectId, hostId: ready.hostId, permissionMode, pullRequest: plan.pullRequest,
    };
    d.store.setRun(at.thread, thread.id, pin, o.task);
    const ref = runRef({ bbThreadId: thread.id, channel: at.channel.id, originMessageId: at.messageId, taskKey: o.task, run: pin });
    // The run's status card: posted once in its thread, then edited in place as the run goes on.
    card(at.thread, `${thread.id}:started`, ref, 'started');
    await post(at.thread, say.started(o, seat, o.task, ready.name), ref);
    return { action: 'started', why: `${o.work} → ${seat.seat} as ${thread.id}` };
  }

  /**
   * Everything that allows a start or a send, read now rather than trusted from earlier: a setting,
   * channel, list, People record, registry or ceiling change made while a request waited applies to
   * it. The one await (the host) comes first, so nothing changes between these checks and the caller's
   * spawn or send.
   */
  async function stillAllowed(a: Ask): Promise<{ problem: string } | Grant> {
    const host = await d.hosts.get({ hostId: a.hostId }).catch(() => null);
    const s = d.current();
    if (s.paused) return { problem: 'intake was paused' };
    if (!s.starts) return { problem: 'starting runs from Discord was turned off' };
    if (!s.owner || s.owner !== a.author) return { problem: 'only the owner\'s messages start runs' };
    const channel = d.intake.channels.get(a.channelId);
    if (!channel) return { problem: 'the channel was removed' };
    if (channel.discordChannelId !== a.parentChannelId) return { problem: 'the channel now points at another Discord channel' };
    if (channel.mode !== 'live') return { problem: 'the channel was switched to dry run' };
    if (!channel.allowedUserIds.includes(a.author)) return { problem: 'you are no longer on the channel\'s list' };
    if (channel.projectId !== a.projectId && !channel.otherProjectIds.includes(a.projectId)) return { problem: 'the channel no longer uses this project' };
    const person = d.intake.people.get(a.author);
    if (!person) return { problem: 'your People record was removed' };
    if (person.hostId !== a.hostId) return { problem: 'your People record now names another machine' };
    if (!person.projectIds.includes(a.projectId)) return { problem: 'your People record no longer includes this project' };
    const ceiling = channelFor(channel, person).ceiling;
    if (!ceiling.seats.includes(a.seat)) return { problem: `the ceiling no longer allows ${a.seat}` };
    let reg;
    try { reg = d.intake.requireRegistry(); } catch { return { problem: 'the routing registry is unavailable' }; }
    const seat = reg.seats[a.seat];
    if (!seat || seat.provider !== a.provider || seat.model !== a.model) return { problem: `the registry changed ${a.seat}` };
    const dispatch = checkDispatch(reg, a.seat, a.work, a.model, a.effort);
    if (dispatch.length) return { problem: dispatch.join('; ') };
    if (!host || host.status !== 'connected') return { problem: 'your machine went offline' };
    return { permissionMode: lowerMode(ceiling.permissionMode, host.maxPermissionMode), pullRequest: ceiling.pullRequest, perUserCap: channel.perUserDailyCap, channelCap: channel.channelDailyCap };
  }

  /** Machine online, the project checked out on it, and the seat's agent signed in there. */
  async function preflight(hostId: string, projectId: string, provider: string)
    : Promise<{ problem: string } | { hostId: string; name: string; maxPermissionMode: PermissionMode }> {
    const host = await d.hosts.get({ hostId }).catch(() => null);
    if (!host) return { problem: `machine ${hostId} is not a BB machine` };
    if (host.status !== 'connected') return { problem: `${host.name} is offline` };
    const project = await d.projects.get({ projectId }).catch(() => null);
    const source = project?.sources.find(s => s.hostId === hostId);
    if (!project || !source) return { problem: `${project?.name ?? projectId} has no checkout on ${host.name}` };
    const exists = await d.hosts.pathsExist({ hostId, paths: [source.path] }).catch(() => null);
    if (!exists?.existence[source.path]) return { problem: `the ${project.name} checkout is missing on ${host.name}` };
    const states = await d.system.providerStates({ hostId }).catch(() => null);
    const agent = states?.providers.find(p => p.providerId === provider);
    if (agent?.status !== 'ready') return { problem: `${agent?.displayName ?? provider} is not signed in on ${host.name}${agent ? ` (${agent.status.replace('_', ' ')})` : ''}` };
    return { hostId, name: host.name, maxPermissionMode: host.maxPermissionMode };
  }

  /** The owner's reply goes to the run already bound to this Discord thread, on the registry's current seat. */
  async function continueRun(m: DiscordMessage, bound: BoundThread): Promise<Handled & { action: MessageState }> {
    const pin = bound.run!;
    let reg: ReturnType<typeof d.intake.requireRegistry>;
    try { reg = d.intake.requireRegistry(); } catch {
      await post(bound.discordThreadId, say.setupUnavailable, runRef(bound));
      return { action: 'refused', why: SETUP_UNAVAILABLE };
    }
    const seat = reg.seats[pin.seat];
    const effort = pin.effortGiven ? pin.effort : defaultEffort(reg, pin.seat, pin.work);
    const problems = !seat ? [`seat ${pin.seat} is no longer in the registry`]
      : seat.provider !== pin.provider ? [`seat ${pin.seat} moved from ${pin.provider} to ${seat.provider}`]
        : checkDispatch(reg, pin.seat, pin.work, seat.model, effort);
    const level = reasoningLevel.safeParse(effort);
    if (!level.success) problems.push(`effort ${effort} is not a BB reasoning level`);
    const grant = problems.length || !seat ? null : await stillAllowed({
      author: m.author.id, channelId: bound.channel, parentChannelId: bound.parentChannelId, hostId: pin.hostId, projectId: pin.projectId,
      seat: pin.seat, work: pin.work, provider: pin.provider, model: seat.model, effort,
    });
    if (d.current().paused) return { action: 'paused', why: 'intake was paused while the reply waited' };
    if (grant && 'problem' in grant) problems.push(grant.problem);
    // The run was started under its pin. A ceiling lowered since then makes the binding stale; it is never raised.
    else if (grant && below(PERMISSION_ORDER, grant.permissionMode, pin.permissionMode)) problems.push('the permission mode was lowered since this run started');
    else if (grant && below(PULL_REQUEST_LIMITS, grant.pullRequest, pin.pullRequest)) problems.push('the pull-request limit was lowered since this run started');
    if (problems.length || !seat || !level.success) {
      const why = [...problems, 'post a new message in the channel to start a fresh run'];
      await post(bound.discordThreadId, say.refused(why), runRef(bound));
      return { action: 'refused', why: why.join('; ') };
    }
    // Nothing awaits between the check above and the send below. A stopping bot sends nothing.
    stop.throwIfAborted();
    try {
      await d.threads.send({
        threadId: bound.bbThreadId!,
        input: [{ type: 'text', text: buildFollowUp(m.author.id, d.intake.scrub(m.content)), mentions: [] }],
        mode: 'queue-if-active',
        model: seat.model, reasoningLevel: level.data, serviceTier: SERVICE_TIER, permissionMode: pin.permissionMode,
        executionInputSources: { model: 'explicit', reasoningLevel: 'explicit', serviceTier: 'explicit', permissionMode: 'explicit' },
      });
    } catch (error) {
      const why = `Could not reach the run (${safeReason(error)})`;
      await post(bound.discordThreadId, say.refused([why]), runRef(bound));
      return { action: 'failed', why };
    }
    await post(bound.discordThreadId, say.continued({ model: seat.model, effort: level.data }), runRef(bound));
    return { action: 'continued', why: `sent to ${bound.bbThreadId}` };
  }

  /**
   * A Discord-started run went idle or failed. Its status card is edited to the outcome, and its thread
   * gets the stop report by task key and pull request number, with the screenshots attached to its BB
   * task. All of it goes through FV-12's queue, with no ping and no BB link.
   */
  async function onRunStopped(thread: { id: string; environmentId: string | null; updatedAt?: number }, failed: boolean, signal: AbortSignal) {
    if (d.current().paused || signal.aborted) return;
    const bound = d.store.threadByRun(thread.id);
    if (!bound) return;
    let pr: PullRequestView | null = null;
    if (thread.environmentId) {
      const r = await d.environments.pullRequest({ environmentId: thread.environmentId }).catch(() => null);
      if (r?.outcome === 'available') pr = r.pullRequest;
    }
    const prState = pr?.state ?? null;
    const checks = pr ? String(pr.checks.state) : null;
    const status: RunStatus = failed ? 'failed' : prState === 'merged' ? 'merged' : checks === 'failing' ? 'checks_failing' : prState === 'open' ? 'pr_ready' : 'done';
    const none = { shots: [], images: new Map<string, Uint8Array>() };
    const screenshots = bound.taskKey ? await d.feed.screenshots(bound.taskKey, signal).catch(() => none) : none;
    if (signal.aborted || d.current().paused) return;
    const stamp = `${thread.id}:${thread.updatedAt ?? now()}`;
    const ref = runRef(bound);
    card(bound.discordThreadId, `${stamp}:card`, ref, status, pr);
    const report = say.stopped({ failed, taskKey: bound.taskKey, pullRequest: pr && { number: pr.number, state: pr.state, checks: String(pr.checks.state).replace('_', ' ') } });
    queue(bound.discordThreadId, `${stamp}:stop`, { kind: 'run.message', run: ref, markdown: report, screenshots: screenshots.shots, at: now() }, screenshots.images);
  }

  /**
   * A Discord-started run asked a question in BB. Its card shows that it needs input, and its thread
   * says so, with the question as agent text: no ping and no BB link. The answer is given in BB.
   */
  function onQuestion(threadId: string, interactionId: string, detail: string): void {
    if (d.current().paused) return;
    const bound = d.store.threadByRun(threadId);
    if (!bound) return;
    const ref = runRef(bound);
    card(bound.discordThreadId, `question:${interactionId}:card`, ref, 'needs_input');
    queue(bound.discordThreadId, `question:${interactionId}`, { kind: 'run.message', run: ref, markdown: say.runAsks(d.intake.scrub(detail)), screenshots: [], at: now() });
  }

  return { skip, onMessage, onRunStopped, onQuestion };
}
export type BotIntake = ReturnType<typeof createBotIntake>;
