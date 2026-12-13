import type { Channel } from './channels.ts';
import { ranked, type JevAnswers } from './jev.ts';
import type { Parsed } from './parse.ts';
import { outOfBoundsWhy } from './guard.ts';
import { own } from '../own.ts';
import { phraseIn } from './parse.ts';
import { FIRST_PROVIDERS } from './seat-rules.ts';
import type { Person } from './people.ts';
import {
  checkDispatch, defaultEffort, fallbackWork, isEffort, resolveModel, seatsForModel, shapeOf, type Registry,
} from './registry.ts';

export interface Rule { phrase: string; work: string; support: number; precision: number }
export interface SeatRoute {
  /** `effort` null: the seat's model runs at BB's default for it (`effortMode`). */
  seat: string; provider: string; model: string; effort: string | null; serviceTier?: string;
  shape: ReturnType<typeof shapeOf>;
}
export interface Candidate { work: string; p: number; seats: SeatRoute[]; refusals: string[] }
export type RouteSource = 'specifier' | 'rule' | 'jev';
export type Outcome =
  | { kind: 'route'; source: RouteSource; work: string; confidence: number; seats: SeatRoute[]; projectId: string; task: string | null; dry: boolean; needsDecision: boolean; machine: string | null; why: string[] }
  /** `kinds`: nothing read what the request means, so the options are the kinds of work the channel takes. */
  | { kind: 'choose'; options: Candidate[]; projectId: string; task: string | null; dry: boolean; machine: string | null; why: string[]; kinds?: true }
  | { kind: 'ignore'; why: string[] }
  /**
   * `route`: the work and seats a refusal was for, when one is on a provider other than Claude Code
   * and Codex, so every reply names the seat (review read 4 of PR #18, finding 2).
   */
  | { kind: 'refused'; why: string[]; route?: { work: string; seats: string[] } };

export interface RouteInput {
  registry: Registry;
  channel: Channel;
  parsed: Parsed;
  /** The Discord author. `null` means the BB CLI, where the person is already inside BB. */
  author: string | null;
  /**
   * The sender's People record: their machine, projects and ceiling. `null` when they have none,
   * and for the BB CLI.
   */
  person?: Person | null;
  /** Peter's Discord id. Every other allowed person is a collaborator. */
  owner: string | null;
  /**
   * Collaborators may start runs (`discordCollaboratorStarts`, NM-3455): a collaborator's request is
   * routed as the owner's is, under their own People record. Unset is false: everyone but the owner
   * stays dry run, exactly as before.
   */
  collaboratorStarts?: boolean;
  usage: { userToday: number; channelToday: number };
  jev: JevAnswers | null;
  jevError?: string | null;
  rules: Rule[];
  threshold: number;
  questionWork: string;
  projects: { id: string; name: string }[];
  /**
   * The BB project of the task the request tags, when the caller resolved it in BB Tasks. A request
   * with a `task:` tag and no `project:` tag is in its task's project, and that is the project the
   * channel's list and the sender's access are checked against. Null or absent: not resolved, and
   * the channel's own project stands.
   */
  taskProject?: string | null;
  /**
   * Scoring BB history, not a Discord message: the owner already ran this work inside BB, so the
   * daily caps and the production refusal do not apply. A production reading becomes a note instead.
   */
  replay?: boolean;
  /**
   * The message is meant for the bot: it mentions the bot, it is in the bot's own thread, or it comes
   * from BB. Unset counts as meant. In a channel that reads every message, a plain message nobody
   * classified is answered only when it is meant for the bot.
   */
  addressed?: boolean;
  /** Images the message carried that intake kept. With no words, they decide nothing: the person picks. */
  images?: number;
}

const pct = (p: number) => `${Math.round(p * 100)}%`;
/** A refusal of a route to these seats: it carries them when any is on a provider other than Claude Code and Codex. */
const refusedFor = (work: string, seats: readonly SeatRoute[], why: string[]): Extract<Outcome, { kind: 'refused' }> =>
  seats.some(s => !FIRST_PROVIDERS.has(s.provider)) ? { kind: 'refused', why, route: { work, seats: seats.map(s => s.seat) } } : { kind: 'refused', why };
const noEffort = (reg: Registry) => `effort: names no effort level; the levels are ${reg.effortOrder.join(', ')}`;

/**
 * The verbs a request that only reads and reports opens with: what it asks for is an answer or a
 * finding, never a build. Closed, like the grammar's other word lists.
 */
const READ_VERBS = new Set([
  'review', 'audit', 'check', 'verify', 'confirm', 'inspect', 'investigate', 'assess', 'evaluate', 'examine', 'analyze', 'analyse',
  'explain', 'summarize', 'summarise', 'describe', 'diagnose',
]);
/** Words a request may open with before its verb: `please review`, `can you check`, `could we audit`. */
const POLITE = new Set(['please', 'pls', 'can', 'could', 'would', 'will', 'you', 'we', 'u', 'kindly', 'hey', 'hi', 'quickly', 'just', 'also']);

/**
 * Whether a request only reads and reports: the classifier reads a question, or its first verb is a
 * review, an audit, a check or the like (`READ_VERBS`). Such a request has no choice to make before a
 * build, whatever the classifier's decision score says.
 */
export function readsOnly(text: string, jev: JevAnswers | null): boolean {
  if (ranked(jev?.intent)[0]?.option === 'question') return true;
  for (const raw of text.toLowerCase().split(/\s+/u)) {
    const word = raw.replace(/^[^\p{L}]+|[^\p{L}]+$/gu, '');
    if (!word || /^<[@#]/.test(raw)) continue;
    if (POLITE.has(word)) continue;
    return READ_VERBS.has(word);
  }
  return false;
}

/** The learned rule this text triggers, or none when rules disagree. */
export function matchRule(rules: Rule[], text: string): Rule | null {
  const hits = rules.filter(r => phraseIn(r.phrase, text));
  if (hits.length === 0) return null;
  if (new Set(hits.map(r => r.work)).size > 1) return null;
  return [...hits].sort((a, b) => b.precision - a.precision || b.support - a.support)[0]!;
}

function seatRoute(reg: Registry, seat: string, work: string, effort?: string): SeatRoute {
  const s = own(reg.seats, seat)!;
  return {
    seat, provider: s.provider, model: s.model, effort: effort ?? defaultEffort(reg, seat, work),
    ...(s.serviceTier ? { serviceTier: s.serviceTier } : {}), shape: shapeOf(reg, work, seat),
  };
}

/** Candidate for one work type at the registry defaults, checked like `check_routing.py`. */
function candidateFor(reg: Registry, work: string, p: number): Candidate {
  const seats = (own(reg.work, work) ?? []).map(seat => seatRoute(reg, seat, work));
  const refusals = seats.flatMap(s => checkDispatch(reg, s.seat, work, s.model, s.effort));
  return { work, p, seats, refusals };
}

function ceilingRefusals(channel: Channel, person: Person | null, seats: SeatRoute[]): string[] {
  const allowed = channel.ceiling.seats;
  const mine = person?.ceiling.seats;
  return [
    ...seats.filter(s => !allowed.includes(s.seat))
      .map(s => `#${channel.name} cannot start ${s.seat} work; its ceiling allows ${allowed.length ? allowed.join(', ') : 'no seats'}`),
    ...(person && mine ? seats.filter(s => allowed.includes(s.seat) && !mine.includes(s.seat))
      .map(s => `${person.name} cannot start ${s.seat} work; their ceiling allows ${mine.length ? mine.join(', ') : 'no seats'}`) : []),
  ];
}

/**
 * Resolve a typed specifier against the registry. Every refusal is returned; nothing is guessed.
 * A refusal names the key whose value is wrong and never the value: what a message holds is not
 * repeated into a reply, a log or the ledger's outcome. What it lists is the registry's own.
 */
function explicitRoute(input: RouteInput): { work: string; seats: SeatRoute[]; why: string[] } | { refused: string[]; route?: { work: string; seats: SeatRoute[] } } {
  const { registry: reg, parsed: { spec }, jev } = input;
  const refused: string[] = [];
  let model: string | undefined;
  if (spec.model) {
    const r = resolveModel(reg, spec.model);
    if ('error' in r) refused.push(r.error === 'ambiguous' ? `model: fits more than one registry model (${r.models.join(', ')})` : `model: names no registry model (${r.models.join(', ')})`);
    else model = r.model;
  }
  const badEffort = spec.effort && !isEffort(reg, spec.effort) ? noEffort(reg) : null;
  if (badEffort) refused.push(badEffort);
  if (spec.seat && !own(reg.seats, spec.seat)) refused.push(`seat: names no seat in the registry (${Object.keys(reg.seats).join(', ')})`);
  if (spec.work && !own(reg.work, spec.work)) refused.push(`work: names no work type in the registry (${Object.keys(reg.work).join(', ')})`);
  // An effort the registry does not order is the only key left wrong: the seat and work it was for
  // are still worked out, so the refusal can name them (FV-37). Anything else wrong names nothing.
  if (refused.length > (badEffort ? 1 : 0)) return { refused };

  const why: string[] = [];
  let seats: string[];
  if (spec.seat) seats = [spec.seat];
  else if (model && !spec.work) seats = seatsForModel(reg, model).slice(0, 1);
  else if (spec.work) seats = model ? (own(reg.work, spec.work)!.filter(s => own(reg.seats, s)!.model === model).slice(0, 1)) : own(reg.work, spec.work)!;
  else seats = [];
  if (model && seats.length === 0) seats = seatsForModel(reg, model).slice(0, 1);

  let work = spec.work;
  if (!work) {
    const seat = seats[0]!;
    const owned = Object.entries(reg.work).filter(([, owners]) => owners.includes(seat)).map(([w]) => w);
    const byJev = ranked(jev?.work).find(r => owned.includes(r.option));
    work = byJev?.option ?? owned[0];
    if (!work) return { refused: [badEffort ?? `seat ${seat} takes no work in the registry`] };
    why.push(byJev ? `${seat} was asked for; of its work types Jev reads ${work} (${pct(byJev.p)})` : `${seat} was asked for; it takes ${work}`);
  } else {
    why.push(spec.workFrom === 'keyword' ? `a channel keyword hashtag picked ${work}` : `#${work} was given`);
  }
  if (badEffort) {
    // Claude Code and Codex seats keep main's words; a seat on a provider BB added is named.
    const routes = seats.map(seat => seatRoute(reg, seat, work!));
    if (routes.every(r => FIRST_PROVIDERS.has(r.provider))) return { refused: [badEffort] };
    return { refused: [badEffort, `it was for ${work} work on ${seats.join(' + ')}`], route: { work, seats: routes } };
  }
  const routes = seats.map(seat => seatRoute(reg, seat, work!, spec.effort));
  const refusals = routes.flatMap(r => checkDispatch(reg, r.seat, work!, r.model, r.effort));
  if (model && !routes.some(r => r.model === model)) refusals.push(`model ${model} is not the model of any seat that takes ${work} work`);
  if (refusals.length) return { refused: refusals, route: { work, seats: routes } };
  if (spec.effort) why.push(`effort ${spec.effort} was given`);
  return { work, seats: routes, why };
}

export function route(input: RouteInput): Outcome {
  const { registry: reg, channel, parsed, jev } = input;
  const { spec } = parsed;

  // Whether the message is answered at all comes first, read from the channel as it is now, so no
  // refusal, `work:` or `project:` answers a message nobody addressed to the bot.
  if (input.addressed === false) {
    // A channel that answers only a mention: a message that does not mention the bot is not read,
    // whatever the channel was set to when it arrived.
    if (channel.trigger === 'mention') return { kind: 'ignore', why: ['the channel answers only when the bot is mentioned'] };
    // Without a classifier (no key, or no answer) nothing tells chatter from a request. In a channel
    // that reads every message the bot then answers only a message meant for it: one that mentions
    // it, or names its work with a hashtag or a channel keyword.
    if (!jev?.work && !parsed.tagged && parsed.keywordHits.length === 0) {
      const reason = input.jevError ? 'nothing read what the message means: the classifier did not answer' : 'nothing read what the message means: no classifier is set up';
      return { kind: 'ignore', why: [reason, 'in a channel that reads every message, only a hashtag, a keyword or a mention is answered'] };
    }
  }

  // Refusals that do not depend on what the message means.
  const gate: string[] = [...parsed.problems];
  const collaborator = input.author !== null && input.author !== input.owner;
  if (input.author !== null && !channel.allowedUserIds.includes(input.author)) {
    gate.push(`Discord user ${input.author} is not allowed to start work in #${channel.name}`);
  } else if (collaborator && !spec.dry && input.collaboratorStarts !== true) {
    gate.push('Only the owner\'s messages start runs; everyone else stays dry run');
  }
  const person = input.person ?? null;
  if (input.author !== null && !spec.dry && !input.replay) {
    // A run goes to the sender's own machine or nowhere: never to anyone else's.
    if (!person) gate.push(`Discord user ${input.author} has no People record, so there is no machine to run on`);
    else if (!person.hostId) gate.push(`${person.name}'s People record names no machine`);
  }
  const projectIds = [channel.projectId, ...channel.otherProjectIds].filter(Boolean);
  let projectId = channel.projectId;
  if (spec.project) {
    const want = spec.project.toLowerCase();
    const found = input.projects.find(p => p.id === want || p.name.toLowerCase() === want);
    if (!found) gate.push('project: names no BB project');
    else if (!projectIds.includes(found.id)) gate.push(`#${channel.name} cannot start work in project ${found.id}`);
    else projectId = found.id;
  } else if (spec.task && input.taskProject) {
    // The task decides the project before anything is checked against one.
    if (!projectIds.includes(input.taskProject)) gate.push(`task: names a task in project ${input.taskProject}, which #${channel.name} does not use`);
    else projectId = input.taskProject;
  }
  if (!projectId) gate.push(`#${channel.name} has no BB project yet`);
  else if (person && !person.projectIds.includes(projectId)) {
    gate.push(`${person.name} may not start work in project ${projectId}`);
  }
  if (!spec.dry && !input.replay) {
    if (input.author !== null && input.usage.userToday >= channel.perUserDailyCap) gate.push(`you have used today's ${channel.perUserDailyCap} runs in #${channel.name}`);
    if (input.usage.channelToday >= channel.channelDailyCap) gate.push(`#${channel.name} has used today's ${channel.channelDailyCap} runs`);
  }
  const forbidden = input.replay ? null : outOfBoundsWhy(parsed.text);
  if (forbidden) gate.push(forbidden);
  const production = jev?.production !== undefined && jev.production >= 0.5 ? `Discord requests cannot merge, deploy or change production (Jev ${pct(jev.production)}); ask in BB` : null;
  if (production && !input.replay) gate.push(production);
  if (gate.length) {
    // What the classifier reads as chatter, from someone who did not address the bot, is left alone:
    // a refusal is an answer too, and chatter gets none.
    const first = ranked(jev?.intent)[0];
    if (input.addressed === false && first?.option === 'chatter' && first.p >= input.threshold) return { kind: 'ignore', why: [`Jev reads chatter (${pct(first.p)})`] };
    return { kind: 'refused', why: gate };
  }
  const replayNote = production ? [`from Discord this would be refused: ${production}`] : [];

  const task = spec.task ?? null;
  const machine = person?.hostId ?? null;
  // A review, an audit, a check or a question reads and reports, so it has nothing to decide before a
  // build (NM-3854): "review whether X is set up" asks whether X holds, not which way to build.
  const needsDecision = (jev?.needsDecision ?? 0) >= 0.5 && !readsOnly(parsed.text, jev);
  const decisionWhy = needsDecision ? [`it needs a decision before a build (Jev ${pct(jev!.needsDecision!)}), so the brief stops at a decision task`] : [];

  // Tags are read only at the end of the message. One typed earlier was not read, and the route says so.
  // A parse stored before this list existed has none.
  const misplaced = parsed.misplaced ?? [];
  const placeNote = misplaced.length ? [`not read, because tags count only at the end of the message: ${misplaced.join(', ')}`] : [];

  const finish = (source: RouteSource, work: string, confidence: number, seats: SeatRoute[], why: string[]): Outcome => {
    const over = ceilingRefusals(channel, person, seats);
    if (over.length) return refusedFor(work, seats, over);
    return { kind: 'route', source, work, confidence, seats, projectId, task, dry: spec.dry, needsDecision, machine, why: [...why, ...decisionWhy, ...replayNote, ...placeNote] };
  };

  // 1. The person said what they want.
  if (spec.work || spec.seat || spec.model) {
    const r = explicitRoute(input);
    if ('refused' in r) return r.route ? refusedFor(r.route.work, r.route.seats, r.refused) : { kind: 'refused', why: r.refused };
    return finish('specifier', r.work, 1, r.seats, r.why);
  }
  // A lone effort still routes by meaning. The registry's floor for the chosen work decides whether it stands.
  if (spec.effort && !isEffort(reg, spec.effort)) {
    return { kind: 'refused', why: [noEffort(reg)] };
  }
  const withEffort = (c: Candidate): Candidate => {
    if (!spec.effort) return c;
    const seats = c.seats.map(s => ({ ...s, effort: spec.effort! }));
    return { ...c, seats, refusals: seats.flatMap(s => checkDispatch(reg, s.seat, c.work, s.model, s.effort)) };
  };
  /**
   * The refusal when no option fits. An option the channel's ceiling allows was dropped only for its
   * own refusals, a typed effort its seat does not run at: when that seat is on a provider other than
   * Claude Code and Codex the refusal names it, its work type and why (FV-37). Otherwise main's.
   */
  const noneFit = (candidates: Candidate[], why: string[]): Outcome => {
    const dropped = candidates.find(c => c.refusals.length > 0 && c.seats.some(s => !FIRST_PROVIDERS.has(s.provider))
      && ceilingRefusals(channel, person, c.seats).length === 0);
    return dropped ? refusedFor(dropped.work, dropped.seats, [...why, ...dropped.refusals]) : { kind: 'refused', why };
  };

  // 2. No words to read. The bot reads no image, so a message that is only images is never guessed at:
  //    the person picks from the channel's keyword work types, then the registry's, that the ceiling allows.
  //    Classifying asks Jev nothing without words; a replay that carries Jev's recorded answer is read on.
  if (!parsed.text.trim() && !input.jev) {
    const images = input.images ?? 0;
    if (images === 0) return { kind: 'refused', why: ['the message has no text, and no image the bot could keep', 'add a few words, or #<work>, and send it again'] };
    const order = [...new Set([...channel.keywords.map(k => k.work), ...Object.keys(reg.work)])].filter(w => own(reg.work, w));
    const candidates = order.map(w => withEffort(candidateFor(reg, w, 0)));
    const options = candidates.filter(c => c.refusals.length === 0 && ceilingRefusals(channel, person, c.seats).length === 0).slice(0, 2);
    const only = `the message is only ${images === 1 ? 'an image' : `${images} images`}, and the bot reads no image, so it does not guess the work`;
    if (options.length === 0) return noneFit(candidates, [only, `no work type fits #${channel.name}'s ceiling`]);
    return { kind: 'choose', options, projectId, task, dry: spec.dry, machine, why: [only, 'pick the work it is'] };
  }

  // 3. A learned keyword rule that survived replay.
  const rule = matchRule(input.rules, parsed.text);
  if (rule && own(reg.work, rule.work)) {
    const c = withEffort(candidateFor(reg, rule.work, rule.precision));
    if (c.refusals.length) return refusedFor(c.work, c.seats, c.refusals);
    return finish('rule', rule.work, rule.precision, c.seats, [`a learned rule picked ${rule.work} (${rule.support} corrections, ${pct(rule.precision)} precise on replay)`]);
  }

  // 4. Jev. Without it (no key, or no answer) nothing reads what a plain message means, and nothing
  // reads chatter, a question, production or a decision. A plain request still never dead-ends: it gets
  // the kinds of work this channel takes to pick from. These reasons can reach a reply, so they name
  // no classifier and no setting.
  if (!jev?.work) {
    const fits = (c: Candidate) => c.refusals.length === 0 && ceilingRefusals(channel, person, c.seats).length === 0;
    const hinted = [...new Set(parsed.keywordHits.map(h => h.work))].filter(w => own(reg.work, w));
    const options = hinted.slice(0, 2).map(w => withEffort(candidateFor(reg, w, 0))).filter(fits);
    const reason = input.jevError ? 'nothing read what the message means: the classifier did not answer' : 'nothing read what the message means: no classifier is set up';
    if (options.length) return { kind: 'choose', options, projectId, task, dry: spec.dry, machine, why: [reason, 'channel keywords suggest these; pick one'] };
    const kinds = Object.keys(reg.work).map(w => withEffort(candidateFor(reg, w, 0)));
    const offered = kinds.filter(fits);
    if (offered.length) return { kind: 'choose', options: offered, projectId, task, dry: spec.dry, machine, why: [reason, `#${channel.name}'s kinds of work to pick from`], kinds: true };
    return noneFit(kinds, [reason, `none of #${channel.name}'s kinds of work fits its ceiling`]);
  }

  const intents = ranked(jev.intent);
  const topIntent = intents[0];
  // The registry's own question work, else the criteria's, as on main.
  const questionWork = reg.questionWork ?? input.questionWork;
  if (topIntent?.option === 'chatter' && topIntent.p >= input.threshold) {
    return { kind: 'ignore', why: [`Jev reads chatter (${pct(topIntent.p)})`] };
  }
  if (topIntent?.option === 'question' && topIntent.p >= input.threshold && own(reg.work, questionWork)) {
    const c = withEffort(candidateFor(reg, questionWork, topIntent.p));
    if (c.refusals.length) return refusedFor(c.work, c.seats, c.refusals);
    return finish('jev', questionWork, topIntent.p, c.seats, [`Jev reads a question (${pct(topIntent.p)}); questions go to ${questionWork}`]);
  }

  const works = ranked(jev.work).filter(r => own(reg.work, r.option));
  const top = works[0];
  const requestP = jev.intent?.probabilities.request ?? 1;
  const hintNote = parsed.keywordHits.length ? [`keywords hit: ${parsed.keywordHits.map(h => `${h.word} → ${h.work}`).join(', ')}`] : [];
  if (top && top.p >= input.threshold && requestP >= input.threshold) {
    const c = withEffort(candidateFor(reg, top.option, top.p));
    if (c.refusals.length) return refusedFor(c.work, c.seats, c.refusals);
    return finish('jev', top.option, top.p, c.seats, [`Jev reads ${top.option} (${pct(top.p)}), a request (${pct(requestP)})`, ...hintNote]);
  }

  const low = top && top.p < input.threshold
    ? `Jev's best reading, ${top.option}, is ${pct(top.p)}, below ${pct(input.threshold)}`
    : `Jev is not sure this is a request (${pct(requestP)})`;
  // 5. Below the threshold, with a fallback work type in the registry (FV-42): the request goes there
  //    instead of asking, when its seats fit this channel. Its confidence is Jev's reading of it.
  const fallback = fallbackWork(reg);
  const fallen = fallback ? [withEffort(candidateFor(reg, fallback, own(jev.work?.probabilities, fallback) ?? 0))] : [];
  for (const c of fallen) {
    if (c.refusals.length === 0 && ceilingRefusals(channel, person, c.seats).length === 0) {
      return finish('jev', c.work, c.p, c.seats, [`${low}; unsure requests go to ${c.work}`, ...hintNote]);
    }
  }
  // Without one, never guess, as on main: offer the two most likely routes this channel allows.
  const likely = works.map(w => withEffort(candidateFor(reg, w.option, w.p)));
  const options = likely.filter(c => c.refusals.length === 0 && ceilingRefusals(channel, person, c.seats).length === 0).slice(0, 2);
  if (options.length === 0) return noneFit([...fallen, ...likely], [low, `no likely route fits #${channel.name}'s ceiling`]);
  return { kind: 'choose', options, projectId, task, dry: spec.dry, machine, why: [low, ...hintNote] };
}
