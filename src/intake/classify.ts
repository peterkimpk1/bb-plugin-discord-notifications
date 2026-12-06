import { randomUUID } from 'node:crypto';
import { buildBrief, requestLabel, shellQuote, spawnArgs } from './brief.ts';
import type { Sealer } from '../egress.ts';
import type { Channel, ChannelStore } from './channels.ts';
import { keptCount, type MessageImage } from './images.ts';
import { buildQuestions, buildState, JevError, ranked, type JevAnswers, type JevClient, type WorkCriteria } from './jev.ts';
import type { Learned, Ledger, MessageRecord } from './ledger.ts';
import type { Predictor } from './learn.ts';
import { hasRequest, parseMessage, SPEC_KEYS, type Parsed } from './parse.ts';
import { channelFor, type Person } from './people.ts';
import { matchRule, route, type Outcome, type SeatRoute } from './route.ts';
import { own } from '../own.ts';
import type { Registry } from './registry.ts';

export interface IntakeContext {
  registry: Registry;
  criteria: WorkCriteria;
  ledger: Ledger;
  jev: JevClient | null;
  threshold: number;
  projects: { id: string; name: string }[];
  owner: string | null;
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
  /** The message as typed holds a word of the sender's own before its tags (`hasRequest`). */
  worded: boolean;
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
    perUserDailyCap: 0, channelDailyCap: 0, unknownSenders: 'silent', startWork: [], runsAtOnce: 0, isDefault: false, updatedAt: 0,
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
  /**
   * The message as its sender typed it, when `text` is a copy the caller sealed already: the bot
   * stores a message sealed and holds the typed one in memory. Whatever makes a start less likely
   * is read from this (`readTwice`). Absent or null: `text` is all there is, and it is read as typed.
   */
  typed?: string | null;
  createdAt?: number; label?: { work: string; source: 'test-set' | 'hand' } | null;
  ran?: MessageRecord['ran']; threadId?: string | null; title?: string | null; signal?: AbortSignal;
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
  const twice = readTwice(ctx, text, input.typed ?? input.text, channel);
  const { askedDry, worded } = twice;
  const parsed = { ...twice.parsed, spec: { ...twice.parsed.spec, dry: input.dry ? true : askedDry } };
  const version = ledger.activeVersion();

  let jev: JevAnswers | null = null;
  let jevError: string | null = null;
  const images = input.images ?? 0;
  if (ctx.jev && parsed.problems.length === 0 && parsed.text.trim()) {
    try {
      const state = buildState(parsed.text, channel, parsed.keywordHits, images);
      const questions = buildQuestions(Object.keys(registry.work), ctx.criteria, examplesOf(version.content));
      const { cached: _cached, ...answers } = await ctx.jev.ask(ctx.seal.data({ state, questions }), input.signal);
      jev = answers;
    } catch (error) {
      if (!(error instanceof JevError)) throw error;
      jevError = error.message;
    }
  }

  const person = input.author === null ? null : ctx.personOf(input.author);
  const taskProject = parsed.spec.task && !parsed.spec.project ? input.taskProject ?? null : null;
  const outcome = routeWith(ctx, { channel, parsed, author: input.author, jev, jevError, replay: input.source === 'seed', images, taskProject, typed: twice.typed });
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
  return { messageId, channel: { id: channel.id, name: channel.name }, text, parsed, jev, jevError, taskProject, outcome, askedDry, worded, plans, version: version.id, row: input.record === 'later' ? row : null };
}

/** Said when the run of tags at the end is not the same in the two texts. Fixed words. */
export const TAGS_CHANGED = 'the tags at the end of the message do not read the same once its links and secrets are hidden; nothing is routed from it';

/**
 * The grammar of one message, read from both of its texts: the sealed one, which is what the
 * classifier, the ledger, the brief and every reply are made from, and the one its sender typed.
 *
 * The seal writes a label where a link only this machine can open stood, takes secrets out and
 * decodes escapes, so the sealed text can lack what the typed one holds. Everything that makes a
 * start less likely is therefore read from the typed text as well, and counts if either text has it:
 * - `#dry`, anywhere;
 * - every problem the grammar reports: a ceiling key, a key with a value it cannot have, a key
 *   given twice. A problem found in the typed text is sealed before it joins the list, since it can
 *   quote a value;
 * - a work tag or a specifier key before the run of tags at the end;
 * - the words a Discord run may never act on, which routing reads from `typed` (`RouteInput.typed`);
 * - the request floor, which reads the typed text only: the seal's own labels are not the
 *   sender's words.
 * The tags themselves are taken from the sealed text. If the typed text gives any of them another
 * value, or has one the sealed text lacks, the message is refused: no run starts on a tag its
 * sender did not type as it was read.
 *
 * The typed text goes nowhere from here: what comes back of it is `typed`, for routing's one check,
 * and fixed words.
 */
export function readTwice(ctx: Pick<IntakeContext, 'registry' | 'seal'>, sealed: string, asTyped: string, channel: Pick<Channel, 'keywords'>): {
  parsed: Parsed; askedDry: boolean; worded: boolean; typed: string;
} {
  const context = { workKeys: Object.keys(ctx.registry.work), keywords: channel.keywords };
  const read = parseMessage(sealed, context);
  const typed = parseMessage(asTyped, context);
  const same = SPEC_KEYS.every(key => read.spec[key] === typed.spec[key]);
  const askedDry = read.spec.dry || typed.spec.dry;
  return {
    parsed: {
      ...read,
      spec: { ...read.spec, dry: askedDry },
      problems: [...new Set([...read.problems, ...typed.problems.map(p => ctx.seal.text(p)), ...(same ? [] : [TAGS_CHANGED])])],
      misplaced: [...new Set([...read.misplaced, ...typed.misplaced])],
    },
    askedDry, worded: hasRequest(typed.text), typed: typed.text,
  };
}

/** What routing reads besides the message and the classifier's answer: the records and settings, as the caller has them. */
export type RouteContext = Pick<IntakeContext, 'registry' | 'criteria' | 'ledger' | 'threshold' | 'projects' | 'owner' | 'personOf' | 'seal'>;

/** One call of `route`, with everything it reads from the records taken from `ctx` at the moment of the call. */
function routeWith(ctx: RouteContext, m: { channel: Channel; parsed: Parsed; author: string | null; jev: JevAnswers | null; jevError: string | null; replay: boolean; images: number; taskProject: string | null; typed: string }): Outcome {
  return route({
    registry: ctx.registry, channel: m.channel, parsed: m.parsed, author: m.author, owner: ctx.owner, person: m.author === null ? null : ctx.personOf(m.author),
    usage: ctx.ledger.usageToday(m.channel.id, m.author), jev: m.jev, jevError: m.jevError, rules: ctx.ledger.activeVersion().content.rules,
    threshold: ctx.threshold, questionWork: ctx.criteria.questionWork, projects: ctx.projects, replay: m.replay, images: m.images, taskProject: m.taskProject, typed: m.typed,
  });
}

/**
 * The route a request the bot already classified gets under the records as `ctx` has them now: the
 * registry, the channel record, the sender's People record, the owner, the learned rules and the
 * threshold, with BB's project list and the tagged task's project as the caller just read them. The
 * grammar is read again too, since the channel's keywords and the registry's work types are part
 * of it, and from both texts as the first time (`readTwice`): `typed` is the message as its sender
 * typed it. The classifier is not asked again: its answer is the one already given.
 * Nothing is awaited and nothing is written, so a caller can decide on it in the same turn.
 *
 * `against` is what the message itself says against a start, read now, for the start gate to check
 * apart from the route.
 */
export function routeNow(
  ctx: RouteContext, was: Pick<Classification, 'text' | 'jev' | 'jevError'> & { typed: string },
  now: { channel: Channel; author: string; images: number; taskProject: string | null },
): { outcome: Outcome; against: Against } {
  const twice = readTwice(ctx, was.text, was.typed, now.channel);
  // As the bot classifies: a dry run whatever the message says.
  const parsed = { ...twice.parsed, spec: { ...twice.parsed.spec, dry: true } };
  const outcome = routeWith(ctx, { channel: now.channel, parsed, author: now.author, jev: was.jev, jevError: was.jevError, replay: false, images: now.images, taskProject: now.taskProject, typed: twice.typed });
  return { outcome, against: { dry: twice.askedDry, worded: twice.worded, misplaced: parsed.misplaced, tagged: parsed.spec.work !== undefined } };
}

/**
 * What a message says against a start by itself, whatever it routes to: it asks for a dry run, it
 * holds no word of its sender's own, it has a tag before its end, or it names no work in a tag.
 * Fixed words and keys of the grammar: nothing of the typed text.
 */
export interface Against { dry: boolean; worded: boolean; misplaced: string[]; tagged: boolean }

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
    const state = buildState(message.parsed.text, channel, message.parsed.keywordHits, keptCount(ctx.images(message.id)));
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
  const seat = (r: SeatRoute) => `${r.seat}, ${r.provider}/${r.model} at ${r.effort}${r.shape === 'one-thread' ? '' : `, ${r.shape.replace(/-/g, ' ')}`}`;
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
