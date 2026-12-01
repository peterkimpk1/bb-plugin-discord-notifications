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
import { buildFollowUp, SERVICE_TIER, threadTitle } from '../intake/brief.ts';
import type { Channel } from '../intake/channels.ts';
import { classify, type Classification } from '../intake/classify.ts';
import { outOfBoundsWhy } from '../intake/guard.ts';
import { checkDispatch, defaultEffort } from '../intake/registry.ts';
import type { Outcome } from '../intake/route.ts';
import type { Intake } from '../intake/service.ts';
import { notOwnTypedText, PERSON_MESSAGE_TYPES, type DiscordMessage } from './discord.ts';
import * as say from './replies.ts';
import type { DiscordRest } from './rest.ts';
import type { Outbound, RunRef } from './seam.ts';
import type { BotStore, BoundThread, MessageState } from './store.ts';

type Sdk = BbPluginApi['sdk'];
export interface BotIntakeDeps {
  pluginId: string;
  intake: Pick<Intake, 'channels' | 'ledger' | 'people' | 'context' | 'requireRegistry' | 'hosts'>;
  store: BotStore;
  rest: Pick<DiscordRest, 'startThread'>;
  outbound: Outbound;
  threads: Pick<Sdk['threads'], 'spawn' | 'send'>;
  environments: Pick<Sdk['environments'], 'pullRequest'>;
  hosts: Pick<Sdk['hosts'], 'get' | 'pathsExist'>;
  projects: Pick<Sdk['projects'], 'get'>;
  system: Pick<Sdk['system'], 'providerStates'>;
  /** Read on every decision, never cached: a setting changed mid-request applies to that request. */
  current(): { owner: string | null; paused: boolean; starts: boolean; botUserId: string | null };
  now?: () => number;
}

export type Handled = { action: MessageState | 'skipped' | 'duplicate'; why: string };

const REASONING_LEVELS = ['none', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra', 'ultracode'] as const;
const reasoningLevel = z.enum(REASONING_LEVELS);
export const TASK_KEY = /^[A-Z][A-Z0-9]{1,9}-\d{1,6}$/;

type Route = Extract<Outcome, { kind: 'route' }>;
interface Place {
  thread: string; channel: Channel; author: string; live: boolean; notLive: say.NotLive; messageId: string; ledgerId: string;
  /** Why the message is more than the owner's own typed text, or null. Such a message starts nothing. */
  untyped: string | null;
}

const PERMISSION_ORDER = ['accept-edits', 'auto', 'full'] as const;
type PermissionMode = typeof PERMISSION_ORDER[number];
const lowerMode = (a: PermissionMode, b: PermissionMode) => PERMISSION_ORDER[Math.min(PERMISSION_ORDER.indexOf(a), PERMISSION_ORDER.indexOf(b))]!;

export function createBotIntake(d: BotIntakeDeps) {
  const now = d.now ?? Date.now;
  const owner = () => d.current().owner || null;

  const runRef = (bound: Pick<BoundThread, 'bbThreadId' | 'request' | 'taskKey' | 'run'>): RunRef => ({
    id: bound.bbThreadId ?? '', title: threadTitle(bound.request), taskKey: bound.taskKey, seat: bound.run?.seat ?? null,
  });
  const post = (thread: string, markdown: string, run?: RunRef) => d.outbound.post(thread, run
    ? { kind: 'run.message', run, markdown, screenshots: [], at: now() }
    : { kind: 'message', title: null, markdown, screenshots: [], at: now() });

  async function onMessage(m: DiscordMessage): Promise<Handled> {
    const channel = d.intake.channels.byDiscordId(m.channel_id);
    const bound = channel ? null : d.store.thread(m.channel_id);
    if (!channel && !bound) return { action: 'skipped', why: 'not a channel or thread the bot reads' };
    if (m.webhook_id) return { action: 'skipped', why: 'a webhook posted it' };
    if (m.author.bot || m.author.system) return { action: 'skipped', why: 'a bot posted it' };
    if (m.edited_timestamp) return { action: 'skipped', why: 'it was edited' };
    if (!PERSON_MESSAGE_TYPES.has(m.type)) return { action: 'skipped', why: `message type ${m.type} is not a request` };
    // Claim before any side effect: a replay after a reconnect or a restart finds the row and stops here.
    if (!d.store.claim({ id: m.id, channelId: m.channel_id, authorId: m.author.id }, now())) return { action: 'duplicate', why: 'this message was already handled' };
    const settle = (h: Handled & { action: MessageState }) => { d.store.settle(m.id, h.action, h.why, now()); return h; };
    // Paused messages stay claimed, so unpausing never starts them later.
    if (d.current().paused) return settle({ action: 'paused', why: 'intake is paused' });
    try {
      return settle(channel ? await fromChannel(m, channel) : await fromThread(m, bound!));
    } catch (error) {
      settle({ action: 'failed', why: error instanceof Error ? error.message : String(error) });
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
    const c = await classify(await d.intake.context(), {
      text: m.content, channel, author, source: 'discord', id: `discord:${m.id}`, record: true, createdAt: now(), dry: !live,
    });
    if (c.outcome.kind === 'ignore') return { action: 'ignored', why: c.outcome.why.join('; ') };
    const thread = await d.rest.startThread(m.channel_id, m.id, threadTitle(c.parsed.text || m.content));
    d.store.bind({ discordThreadId: thread.id, originMessageId: m.id, channel: channel.id, authorId: author, request: m.content }, now());
    return act(c, { thread: thread.id, channel, author, live, notLive: isOwner ? 'channel-dry' : 'not-owner', messageId: m.id, ledgerId: c.messageId!, untyped: notOwnTypedText(m, d.current().botUserId) });
  }

  async function fromThread(m: DiscordMessage, bound: BoundThread): Promise<Handled & { action: MessageState }> {
    const channel = d.intake.channels.get(bound.channel);
    if (!channel) return { action: 'ignored', why: 'the thread\'s channel was removed' };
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
      return continueRun(m, bound);
    }

    let text = m.content;
    if (bound.choice) {
      const n = Number(m.content.trim().replace(/[.)]$/, ''));
      const pick = Number.isInteger(n) ? bound.choice[n - 1] : undefined;
      if (!pick) {
        await post(bound.discordThreadId, say.pickAgain(bound.choice.length));
        return { action: 'asked', why: 'the answer was not one of the numbers' };
      }
      // The original request, now with the work the owner picked; routing checks it like any message.
      text = `${bound.request} #${pick}`;
    }
    const c = await classify(await d.intake.context(), {
      text, channel, author: m.author.id, source: 'discord', id: `discord:${m.id}`, record: true, createdAt: now(), dry: !live,
    });
    if (c.outcome.kind === 'ignore') return { action: 'ignored', why: c.outcome.why.join('; ') };
    return act(c, { thread: bound.discordThreadId, channel, author: m.author.id, live, notLive: 'channel-dry', messageId: m.id, ledgerId: c.messageId!, untyped: notOwnTypedText(m, d.current().botUserId) });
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
    const person = d.intake.people.get(at.author);
    const narrowed = person ? lowerMode(at.channel.ceiling.permissionMode, person.ceiling.permissionMode) : at.channel.ceiling.permissionMode;
    const permissionMode = lowerMode(narrowed, ready.maxPermissionMode);
    d.store.settle(at.messageId, 'starting', null, now());
    let thread;
    try {
      thread = await d.threads.spawn({
        projectId: o.projectId,
        title: threadTitle(c.parsed.text),
        prompt: c.plans[0]!.brief,
        environment: { type: 'host', hostId: ready.hostId, workspace: { type: 'managed-worktree', baseBranch: { kind: 'default' } } },
        providerId: seat.provider, model: seat.model, reasoningLevel: effort.data, serviceTier: SERVICE_TIER, permissionMode,
        executionInputSources: { providerId: 'explicit', model: 'explicit', reasoningLevel: 'explicit', serviceTier: 'explicit', permissionMode: 'explicit' },
        origin: 'plugin', originPluginId: d.pluginId,
        pluginMetadata: { discordMessageId: at.messageId, discordThreadId: at.thread, channel: at.channel.id, hostId: ready.hostId },
      });
    } catch (error) {
      const why = `Could not start on ${ready.name}: ${error instanceof Error ? error.message : String(error)}. Nothing ran on any other machine.`;
      await post(at.thread, say.refused([why]));
      return { action: 'failed', why };
    }
    d.intake.ledger.markSpawned(at.ledgerId, thread.id);
    const pin = {
      seat: seat.seat, work: o.work, provider: seat.provider, effort: effort.data, effortGiven: !!c.parsed.spec.effort,
      projectId: o.projectId, permissionMode,
    };
    d.store.setRun(at.thread, thread.id, pin, o.task);
    await post(at.thread, say.started(o, seat, o.task, ready.name), runRef({ bbThreadId: thread.id, request: c.parsed.text, taskKey: o.task, run: pin }));
    return { action: 'started', why: `${o.work} → ${seat.seat} as ${thread.id}` };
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
    const reg = d.intake.requireRegistry();
    const seat = reg.seats[pin.seat];
    const effort = pin.effortGiven ? pin.effort : defaultEffort(reg, pin.seat, pin.work);
    const problems = !seat ? [`seat ${pin.seat} is no longer in the registry`]
      : seat.provider !== pin.provider ? [`seat ${pin.seat} moved from ${pin.provider} to ${seat.provider}`]
        : checkDispatch(reg, pin.seat, pin.work, seat.model, effort);
    const level = reasoningLevel.safeParse(effort);
    if (!level.success) problems.push(`effort ${effort} is not a BB reasoning level`);
    if (problems.length || !seat || !level.success) {
      const why = [...problems, 'post a new message in the channel to start a fresh run'];
      await post(bound.discordThreadId, say.refused(why), runRef(bound));
      return { action: 'refused', why: why.join('; ') };
    }
    try {
      await d.threads.send({
        threadId: bound.bbThreadId!,
        input: [{ type: 'text', text: buildFollowUp(m.author.id, m.content), mentions: [] }],
        mode: 'queue-if-active',
        model: seat.model, reasoningLevel: level.data, serviceTier: SERVICE_TIER, permissionMode: pin.permissionMode,
        executionInputSources: { model: 'explicit', reasoningLevel: 'explicit', serviceTier: 'explicit', permissionMode: 'explicit' },
      });
    } catch (error) {
      const why = `Could not reach the run: ${error instanceof Error ? error.message : String(error)}`;
      await post(bound.discordThreadId, say.refused([why]), runRef(bound));
      return { action: 'failed', why };
    }
    await post(bound.discordThreadId, say.continued({ model: seat.model, effort: level.data }), runRef(bound));
    return { action: 'continued', why: `sent to ${bound.bbThreadId}` };
  }

  /** A Discord-started run went idle or failed: name its task and pull request in its Discord thread. */
  async function onRunStopped(thread: { id: string; environmentId: string | null }, failed: boolean) {
    if (d.current().paused) return;
    const bound = d.store.threadByRun(thread.id);
    if (!bound) return;
    let pullRequest: say.RunReport['pullRequest'] = null;
    if (thread.environmentId) {
      const r = await d.environments.pullRequest({ environmentId: thread.environmentId }).catch(() => null);
      if (r?.outcome === 'available') pullRequest = { number: r.pullRequest.number, state: r.pullRequest.state, checks: r.pullRequest.checks.state.replace('_', ' ') };
    }
    await post(bound.discordThreadId, say.stopped({ failed, taskKey: bound.taskKey, pullRequest }), runRef(bound));
  }

  return { onMessage, onRunStopped };
}
export type BotIntake = ReturnType<typeof createBotIntake>;
