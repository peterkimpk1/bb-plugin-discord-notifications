import { randomUUID } from 'node:crypto';
import { buildBrief, requestLabel, shellQuote, spawnArgs } from './brief.ts';
import type { Sealer } from '../egress.ts';
import type { Channel, ChannelStore } from './channels.ts';
import { keptCount, type MessageImage } from './images.ts';
import { buildQuestions, buildState, criteriaHints, JevError, ranked, type JevAnswers, type JevClient, type WorkCriteria } from './jev.ts';
import type { Learned, Ledger, MessageRecord } from './ledger.ts';
import type { Predictor } from './learn.ts';
import { parseMessage, type Parsed } from './parse.ts';
import { channelFor, type Person } from './people.ts';
import { matchRule, route, type Outcome, type SeatRoute } from './route.ts';
import { own } from '../own.ts';
import type { Registry } from './registry.ts';
import { effortShown } from './seat-rules.ts';

export interface IntakeContext {
  registry: Registry;
  criteria: WorkCriteria;
  ledger: Ledger;
  jev: JevClient | null;
  threshold: number;
  projects: { id: string; name: string }[];
  owner: string | null;
  /** Collaborators may start runs (`RouteInput.collaboratorStarts`). Unset: only the owner may. */
  collaboratorStarts?: boolean;
  /** The sender's People record, by Discord user id. */
  personOf(discordUserId: string): Person | null;
  /** The plugin's one sealer. A request passes through it before it is read, sent to Jev or stored. */
  seal: Sealer;
  /**
   * A past message's images, from the stored copies (`ImageStore.of`). A replay reads its count
   * here, as the live classification did, and never asks Discord.
   */
  images(messageId: string): MessageImage[];
}

export interface Plan { seat: SeatRoute; command: string[]; brief: string }
export interface Classification {
  messageId: string | null;
  channel: { id: string; name: string };
  /** The request as it was read: sealed, before the grammar took its specifiers out. */
  text: string;
  parsed: Parsed;
  jev: JevAnswers | null;
  jevError: string | null;
  /** The tagged task's BB project, when the caller's `taskProject` gave one and the request was routed under it. */
  taskProject: string | null;
  outcome: Outcome;
  /** The sender wrote `#dry` themselves, as opposed to the caller classifying as a dry run. */
  askedDry: boolean;
  /** The command each seat's run would use, as a dry run prints it. Nothing in this plugin executes one. */
  plans: Plan[];
  version: number;
  /** The ledger row not yet written, when the caller asked to record it later. */
  row: MessageRecord | null;
}

export const examplesOf = (learned: Learned) =>
  Object.fromEntries(Object.entries(learned.examples).map(([w, list]) => [w, list.map(e => e.text)]));

/** Seeds and other replays read through a channel that can reach every seat. */
export function historyChannel(registry: Registry): Channel {
  return {
    id: 'history', name: 'history', area: 'BB work across projects', projectId: 'proj_history', otherProjectIds: [],
    discordChannelId: '', keywords: [], allowedUserIds: [],
    ceiling: { seats: Object.keys(registry.seats), permissionMode: 'accept-edits', pullRequest: 'draft' },
    perUserDailyCap: 0, channelDailyCap: 0, unknownSenders: 'silent', runsAtOnce: 0, trigger: 'every', level: 'full',
    isDefault: false, updatedAt: 0,
  };
}

/** `channel` is the channel as the sender sees it: its ceiling already narrowed by theirs. */
export function plansFor(outcome: Outcome, channel: Channel, request: string, author: string | null, collaborator: boolean): Plan[] {
  if (outcome.kind !== 'route' && outcome.kind !== 'choose') return [];
  const machine = outcome.machine;
  const plan = (seat: SeatRoute, work: string, why: string[], projectId: string, task: string | null, needsDecision: boolean): Plan => ({
    seat,
    command: spawnArgs(seat, { projectId, permissionMode: channel.ceiling.permissionMode, title: requestLabel({ channel: channel.name, work, task }), machine }),
    brief: buildBrief({ channel, seat, work, why, task, needsDecision, author, collaborator, request }),
  });
  if (outcome.kind === 'route') return outcome.seats.map(s => plan(s, outcome.work, outcome.why, outcome.projectId, outcome.task, outcome.needsDecision));
  return outcome.options.map(o => plan(o.seats[0]!, o.work, [`picked from a choice (${Math.round(o.p * 100)}%)`], outcome.projectId, outcome.task, false));
}

export async function classify(ctx: IntakeContext, input: {
  text: string; channel: Channel; author: string | null; source: MessageRecord['source']; id?: string;
  /** How many images the request carried that intake kept. The classifier sees the count, never an image. */
  images?: number;
  /**
   * `true` writes the message to the ledger here. `'later'` writes nothing and returns the row as
   * `Classification.row`, for a caller that records it in a transaction with its other effects.
   */
  record: boolean | 'later';
  /** Classify as a dry run whatever the message says. The Discord bot always sets it. */
  dry?: boolean;
  createdAt?: number; label?: { work: string; source: 'test-set' | 'hand' } | null;
  ran?: MessageRecord['ran']; threadId?: string | null; title?: string | null; signal?: AbortSignal;
  /** The message is meant for the bot (`RouteInput.addressed`). */
  addressed?: boolean;
  /** The work-type roles the message mentions that are tags now, role id to work (`tagRoles`, `parseMessage`). */
  roles?: Record<string, string>;
  /**
   * The BB project of the task the request tags, as the caller read it from BB Tasks, or null when
   * it cannot be told. It counts only for a request with a `task:` tag and no `project:` tag: its
   * project is its task's (`RouteInput.taskProject`).
   */
  taskProject?: string | null;
}): Promise<Classification> {
  const { registry, ledger } = ctx;
  const channel = input.channel;
  // Before anything reads it: Jev, the ledger, the brief and every reply see the sealed text only.
  const text = ctx.seal.text(input.text);
  // The one text there is. A message the seal changed is read as sealed, and the bot starts no run
  // from it (`BotStore.unchanged`), so nothing the seal took out can be what a start was decided on.
  const read = parseMessage(text, { workKeys: Object.keys(registry.work), keywords: channel.keywords, roles: input.roles ?? {} });
  const askedDry = read.spec.dry;
  const parsed = { ...read, spec: { ...read.spec, dry: input.dry ? true : askedDry } };
  const version = ledger.activeVersion();

  const images = input.images ?? 0;
  const { jev, jevError } = await askJev(ctx, parsed, channel, images, input.signal);

  const person = input.author === null ? null : ctx.personOf(input.author);
  const taskProject = parsed.spec.task && !parsed.spec.project ? input.taskProject ?? null : null;
  const outcome = routeWith(ctx, { channel, parsed, author: input.author, jev, jevError, replay: input.source === 'seed', images, taskProject, addressed: input.addressed });
  const collaborator = input.author !== null && input.author !== ctx.owner;
  const plans = plansFor(outcome, channelFor(channel, person), parsed.text, input.author, collaborator);
  let messageId: string | null = null;
  let row: MessageRecord | null = null;
  if (input.record) {
    messageId = input.id ?? `${input.source}:${randomUUID()}`;
    row = {
      id: messageId, source: input.source, channel: channel.id, author: input.author, text,
      createdAt: input.createdAt ?? Date.now(), parsed, jev, outcome, version: version.id,
      labelWork: input.label?.work ?? null, labelSource: input.label?.source ?? null, ran: input.ran ?? null,
      threadId: input.threadId ?? null, title: input.title ?? null,
    };
    if (input.record === true) ledger.record(row);
  }
  return { messageId, channel: { id: channel.id, name: channel.name }, text, parsed, jev, jevError, taskProject, outcome, askedDry, plans, version: version.id, row: input.record === 'later' ? row : null };
}

/**
 * The classifier's answers for a parsed request, or why there are none: no classifier, a grammar
 * problem, no words, or the classifier's own error (`JevError`). Asked with the sealed state only.
 * A message's classification and an untagged spawn command (`spawn.ts`) both ask it here.
 */
export async function askJev(ctx: Pick<IntakeContext, 'jev' | 'registry' | 'criteria' | 'ledger' | 'seal'>, parsed: Parsed, channel: Channel, images: number, signal?: AbortSignal): Promise<{ jev: JevAnswers | null; jevError: string | null }> {
  if (!ctx.jev || parsed.problems.length > 0 || !parsed.text.trim()) return { jev: null, jevError: null };
  try {
    const state = buildState(parsed.text, channel, hintsFor(ctx, parsed), images);
    const questions = buildQuestions(Object.keys(ctx.registry.work), ctx.criteria, examplesOf(ctx.ledger.activeVersion().content));
    const { cached: _cached, ...answers } = await ctx.jev.ask(ctx.seal.data({ state, questions }), signal);
    return { jev: answers, jevError: null };
  } catch (error) {
    if (!(error instanceof JevError)) throw error;
    return { jev: null, jevError: error.message };
  }
}

/** What routing reads besides the message and the classifier's answer: the records and settings, as the caller has them. */
export type RouteContext = Pick<IntakeContext, 'registry' | 'criteria' | 'ledger' | 'threshold' | 'projects' | 'owner' | 'collaboratorStarts' | 'personOf'>;

/** One call of `route`, with everything it reads from the records taken from `ctx` at the moment of the call. */
export function routeWith(ctx: RouteContext, m: { channel: Channel; parsed: Parsed; author: string | null; jev: JevAnswers | null; jevError: string | null; replay: boolean; images: number; taskProject: string | null; addressed?: boolean | undefined }): Outcome {
  return route({
    registry: ctx.registry, channel: m.channel, parsed: m.parsed, author: m.author, owner: ctx.owner, person: m.author === null ? null : ctx.personOf(m.author),
    usage: ctx.ledger.usageToday(m.channel.id, m.author), jev: m.jev, jevError: m.jevError, rules: ctx.ledger.activeVersion().content.rules,
    threshold: ctx.threshold, questionWork: ctx.criteria.questionWork, projects: ctx.projects, replay: m.replay, images: m.images, taskProject: m.taskProject,
    ...(m.addressed === undefined ? {} : { addressed: m.addressed }), ...(ctx.collaboratorStarts ? { collaboratorStarts: true } : {}),
  });
}

/**
 * The route a request the bot already classified gets under the records as `ctx` has them now: the
 * registry, the channel record, the sender's People record, the owner, the learned rules and the
 * threshold, with BB's project list and the tagged task's project as the caller just read them. The
 * grammar is read again too, since the channel's keywords and the registry's work types are part
 * of it. The classifier is not asked again: its answer is the one already given.
 * Nothing is awaited and nothing is written, so a caller can decide on it in the same turn.
 */
export function routeNow(ctx: RouteContext, was: Pick<Classification, 'text' | 'jev' | 'jevError'> & { addressed?: boolean | undefined }, now: { channel: Channel; author: string; images: number; taskProject: string | null; roles?: Record<string, string> }): Outcome {
  const read = parseMessage(was.text, { workKeys: Object.keys(ctx.registry.work), keywords: now.channel.keywords, roles: now.roles ?? {} });
  // As the bot classifies: a dry run whatever the message says.
  const parsed = { ...read, spec: { ...read.spec, dry: true } };
  return routeWith(ctx, { channel: now.channel, parsed, author: now.author, jev: was.jev, jevError: was.jevError, replay: false, images: now.images, taskProject: now.taskProject, addressed: was.addressed });
}

/**
 * Replays a recorded message under a learned state. A rule decides first, as in routing.
 * Jev is asked only the work question; answers are cached, so an unchanged state costs nothing.
 */
export function createPredictor(ctx: IntakeContext, channelFor: (id: string) => Channel, signal?: AbortSignal): Predictor {
  return async (message, learned) => {
    signal?.throwIfAborted();
    // Only images: live, the person was asked, so a replay predicts nothing either.
    if (!message.parsed.text.trim()) return null;
    const rule = matchRule(learned.rules, message.parsed.text);
    if (rule) return { work: rule.work, p: rule.precision };
    if (!ctx.jev) return null;
    const channel = channelFor(message.channel);
    const state = buildState(message.parsed.text, channel, hintsFor(ctx, message.parsed), keptCount(ctx.images(message.id)));
    const questions = buildQuestions(Object.keys(ctx.registry.work), ctx.criteria, examplesOf(learned), 'work');
    try {
      const answers = await ctx.jev.ask(ctx.seal.data({ state, questions }), signal);
      const top = ranked(answers.work).find(r => own(ctx.registry.work, r.option));
      return top ? { work: top.option, p: top.p } : null;
    } catch (error) {
      if (error instanceof JevError) return null;
      throw error;
    }
  };
}

const pct = (p: number) => `${Math.round(p * 100)}%`;

/** What Jev is told usually means a work type: the channel's keyword hits, then the criteria's own hints (`criteriaHints`). */
const hintsFor = (ctx: Pick<IntakeContext, 'criteria' | 'registry'>, parsed: Pick<Parsed, 'text' | 'keywordHits'>) =>
  [...parsed.keywordHits, ...criteriaHints(ctx.criteria, Object.keys(ctx.registry.work), parsed.text)];

export function formatClassification(c: Classification, registry: Registry): string {
  const lines: string[] = [];
  const row = (label: string, value: string) => lines.push(`${label.padEnd(9)} ${value}`);
  row('Channel', `#${c.channel.name}`);
  row('Request', JSON.stringify(c.parsed.text.length > 200 ? `${c.parsed.text.slice(0, 200)}…` : c.parsed.text));
  const s = c.parsed.spec;
  const given = [s.work && `work:${s.work}`, s.seat && `seat:${s.seat}`, s.model && `model:${s.model}`, s.effort && `effort:${s.effort}`,
    s.project && `project:${s.project}`, s.task && `task:${s.task}`, s.dry && '#dry'].filter(Boolean);
  row('Given', given.length ? given.join(' ') : 'nothing');
  row('Keywords', c.parsed.keywordHits.length ? c.parsed.keywordHits.map(h => `${h.word} → ${h.work}`).join(', ') : 'none hit');
  if (c.parsed.problems.length) row('Grammar', c.parsed.problems.join('; '));
  if (c.parsed.misplaced.length) row('Not read', `${c.parsed.misplaced.join(', ')} (tags count only at the end of the message)`);
  if (c.jev) {
    row('Jev', `work ${ranked(c.jev.work).slice(0, 3).map(r => `${r.option} ${pct(r.p)}`).join(' · ')}`);
    row('', `intent ${ranked(c.jev.intent).map(r => `${r.option} ${pct(r.p)}`).join(' · ')}`);
    row('', `needs a decision ${pct(c.jev.needsDecision ?? 0)} · production ${pct(c.jev.production ?? 0)}`);
  } else row('Jev', c.jevError ? `not asked: ${c.jevError}` : 'not asked');
  const o = c.outcome;
  const seat = (r: SeatRoute) => `${r.seat}, ${r.provider}/${r.model} at ${effortShown(r.effort)}${r.shape === 'one-thread' ? '' : `, ${r.shape.replace(/-/g, ' ')}`}`;
  if (o.kind === 'route') row('Route', `${o.work} → ${o.seats.map(seat).join(' + ')} (${o.source}, ${pct(o.confidence)})${o.dry ? ', dry run' : ''}`);
  if (o.kind === 'choose') row('Route', `ask the person to pick: ${o.options.map((opt, i) => `${i + 1}) ${opt.work} → ${opt.seats.map(seat).join(' + ')} (${pct(opt.p)})`).join('  ')}`);
  if (o.kind === 'ignore') row('Route', 'none: not addressed to the factory');
  if (o.kind === 'refused') row('Route', 'refused');
  o.why.forEach((w, i) => row(i === 0 ? 'Why' : '', `- ${w}`));
  for (const [i, p] of c.plans.entries()) {
    row(c.plans.length > 1 ? `Command ${i + 1}` : 'Command', `${shellQuote(p.command)} <<'BRIEF'`);
    lines.push(p.brief, 'BRIEF');
  }
  if (c.plans.length) lines.push('', 'Nothing was started. This plugin only prints the command.');
  lines.push(`Learning version ${c.version}; registry v${registry.version}`);
  return lines.join('\n') + '\n';
}
