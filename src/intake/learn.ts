import { createHash } from 'node:crypto';
import { EXAMPLE_LIMIT } from './jev.ts';
import type { Learned, LabelledMessage, Ledger, Replay, ReplayScore, Score, Version } from './ledger.ts';
import { proseOf, phraseIn } from './parse.ts';
import type { Rule } from './route.ts';

/**
 * Learning runs as a script or a plugin schedule, never as an agent turn. It learns the work type only;
 * the seat, model and effort for each work type always come from the registry, so corrections cannot
 * drift seats. Each run proposes changes, replays the recorded messages under the change and under the
 * active version, and keeps every proposal as a version.
 *
 * Modes: `off` records only. `propose` (the default) replays and keeps proposals for the owner to apply.
 * `apply` also applies a proposal by itself, but only when enough labelled Discord messages exist for the
 * replay to mean something. Seeded thread briefs are scored apart and never gate an automatic change.
 */
export const LEARNING_MODES = ['off', 'propose', 'apply'] as const;
export type LearningMode = typeof LEARNING_MODES[number];
export interface Prediction { work: string; p: number }
export type Predictor = (message: LabelledMessage, learned: Learned) => Promise<Prediction | null>;

/**
 * One labelled message in four, chosen by a hash of its id, is held out: learning never proposes from it,
 * and every proposal is scored on held-out messages only. A keyword rule fires only on messages with its
 * phrase, and every training message with that phrase helped choose it, so scoring on them would grade
 * the rule on its own evidence. The split is stable: a message stays on its side as more are labelled.
 */
export function isHeldOut(id: string): boolean {
  return createHash('sha256').update(id).digest()[0]! % 4 === 0;
}

export const LEARNING_DEFAULTS = {
  minSupport: 3, minConsistency: 0.9, minPrecision: 0.9, maxNewRules: 5, examplesPerWork: 6,
};

const STOP = new Set(('the and for with that this from into onto when then than your you our are was were will would should could can not but '
  + 'please thanks thank have has had any all its it\'s also just more most some what which who how why where there here they them their '
  + 'one two use using make made get got let lets new now out over under per via run runs add fix need needs want wants task tasks thread threads '
  + 'work pr prs peter bb npi nm').split(' '));

/** Single words and adjacent pairs of meaningful words, as a person would type a keyword. */
export function phrasesOf(text: string): Set<string> {
  const words = proseOf(text).split(/[^\p{L}\p{N}]+/u).filter(w => w.length >= 3 && !/^\d+$/.test(w));
  const out = new Set<string>();
  words.forEach((w, i) => {
    if (!STOP.has(w)) out.add(w);
    const next = words[i + 1];
    if (next && !STOP.has(w) && !STOP.has(next)) out.add(`${w} ${next}`);
  });
  return out;
}

const emptyScore = (): Score => ({ total: 0, correct: 0, wrong: 0, asked: 0, byWork: {} });

export async function replay(messages: LabelledMessage[], learned: Learned, predict: Predictor, threshold: number): Promise<ReplayScore> {
  const score: ReplayScore = { discord: emptyScore(), seed: emptyScore() };
  for (const m of messages) {
    const s = m.source === 'discord' ? score.discord : score.seed;
    const p = await predict(m, learned);
    const bucket = s.byWork[m.label] ??= { total: 0, correct: 0 };
    s.total++; bucket.total++;
    if (!p || p.p < threshold) { s.asked++; continue; }
    if (p.work === m.label) { s.correct++; bucket.correct++; } else s.wrong++;
  }
  return score;
}

/** No worse means no fewer right answers and no more wrong ones on the same messages. */
export const noWorse = (before: Score, after: Score) =>
  after.total === before.total && after.correct >= before.correct && after.wrong <= before.wrong;

export interface Gate { minDiscord: number; mode: LearningMode }

/**
 * Decide what a proposal becomes. Only Discord messages can let a change apply by itself, once
 * `discordLabelled` (every labelled Discord message, held out or not) reaches the gate. The scores are
 * on held-out messages; with none held out yet, nothing can be judged and the proposal is rejected.
 * An ask is neither right nor wrong: a change may turn wrong answers into asks, never right ones.
 */
export function judge(before: ReplayScore, after: ReplayScore, gate: Gate, discordLabelled = before.discord.total): { status: 'active' | 'proposed' | 'rejected'; replay: Replay } {
  const scored = after.discord.total + after.seed.total;
  if (scored === 0) return { status: 'rejected', replay: { before, after, gate: 'seed-only', heldOut: true, reason: 'no held-out labelled message to score it on yet' } };
  const discordOk = noWorse(before.discord, after.discord);
  const seedOk = noWorse(before.seed, after.seed);
  if (discordLabelled >= gate.minDiscord) {
    const replay: Replay = { before, after, gate: 'discord', heldOut: true, reason: discordOk ? `no worse on ${after.discord.total} held-out Discord messages` : 'worse on held-out Discord messages' };
    if (!discordOk) return { status: 'rejected', replay };
    return { status: gate.mode === 'apply' ? 'active' : 'proposed', replay };
  }
  const ok = discordOk && seedOk;
  const replay: Replay = {
    before, after, gate: 'seed-only', heldOut: true,
    reason: ok ? `no worse on ${scored} held-out messages, ${after.discord.total} from Discord; only ${discordLabelled} of ${gate.minDiscord} Discord messages are labelled`
      : `worse on held-out ${!discordOk ? 'Discord messages' : 'seeded briefs'}`,
  };
  return { status: ok ? 'proposed' : 'rejected', replay };
}

/** Repeated, consistent corrections become keyword rules, if the phrase is precise across every labelled message. */
export function proposeRules(messages: LabelledMessage[], current: Learned, options = LEARNING_DEFAULTS): Rule[] {
  const corrections = messages.filter(m => m.labelSource === 'signal');
  const seen = new Map<string, Map<string, number>>();
  for (const m of corrections) {
    for (const phrase of phrasesOf(m.parsed.text)) {
      const byWork = seen.get(phrase) ?? new Map<string, number>();
      byWork.set(m.label, (byWork.get(m.label) ?? 0) + 1);
      seen.set(phrase, byWork);
    }
  }
  const existing = new Set(current.rules.map(r => r.phrase));
  const out: Rule[] = [];
  for (const [phrase, byWork] of seen) {
    if (existing.has(phrase)) continue;
    const total = [...byWork.values()].reduce((a, b) => a + b, 0);
    const [work, support] = [...byWork.entries()].sort((a, b) => b[1] - a[1])[0]!;
    if (support < options.minSupport || support / total < options.minConsistency) continue;
    const containing = messages.filter(m => phraseIn(phrase, m.parsed.text));
    const precision = containing.filter(m => m.label === work).length / containing.length;
    if (precision < options.minPrecision) continue;
    out.push({ phrase, work, support, precision: Math.round(precision * 1000) / 1000 });
  }
  // Prefer the longer phrase when a word and its pair say the same thing.
  const kept = out.filter(r => !out.some(o => o !== r && o.work === r.work && o.phrase.includes(r.phrase) && o.support >= r.support));
  return kept.sort((a, b) => b.support - a.support || b.precision - a.precision || a.phrase.localeCompare(b.phrase)).slice(0, options.maxNewRules);
}

/** Corrected messages that Jev got wrong become examples for the work they really were. */
export function proposeExamples(messages: LabelledMessage[], current: Learned, options = LEARNING_DEFAULTS): Learned['examples'] | null {
  const inUse = new Set(Object.values(current.examples).flat().map(e => e.id));
  const fresh = messages.filter(m => m.labelSource === 'signal' && m.predicted !== null && m.predicted !== m.label && !inUse.has(m.id));
  if (fresh.length === 0) return null;
  const next: Learned['examples'] = Object.fromEntries(Object.entries(current.examples).map(([w, list]) => [w, [...list]]));
  for (const m of fresh) {
    const text = m.parsed.text.replace(/\s+/g, ' ').trim().slice(0, EXAMPLE_LIMIT);
    (next[m.label] ??= []).push({ id: m.id, text });
  }
  for (const w of Object.keys(next)) next[w] = next[w]!.slice(-options.examplesPerWork);
  return next;
}

export interface LearnRun { kind: 'rules' | 'examples'; version: Version }

/**
 * `owner` is the owner's Discord user id: only their corrections teach (see `Ledger.labelled`).
 * `holdOut` picks the held-out messages; tests name them, production hashes the id.
 */
export async function learn(ledger: Ledger, predict: Predictor, options: {
  threshold: number; gate: Gate; now?: number; owner?: string | null; holdOut?: (id: string) => boolean;
}): Promise<LearnRun[]> {
  if (options.gate.mode === 'off') return [];
  const now = options.now ?? Date.now();
  const all = ledger.labelled(options.owner ?? null);
  const held = options.holdOut ?? isHeldOut;
  const messages = all.filter(m => !held(m.id));
  const test = all.filter(m => held(m.id));
  const discordLabelled = all.filter(m => m.source === 'discord').length;
  const runs: LearnRun[] = [];

  const base = ledger.activeVersion();
  const rules = proposeRules(messages, base.content);
  if (rules.length) {
    const candidate: Learned = { ...base.content, rules: [...base.content.rules, ...rules] };
    const before = await replay(test, base.content, predict, options.threshold);
    const after = await replay(test, candidate, predict, options.threshold);
    const { status, replay: r } = judge(before, after, options.gate, discordLabelled);
    const summary = `+${rules.length} rule${rules.length === 1 ? '' : 's'}: ${rules.map(x => `"${x.phrase}" → ${x.work}`).join(', ')}`;
    runs.push({ kind: 'rules', version: ledger.addVersion({ kind: 'rules', status, summary, content: candidate, replay: r, now }) });
  }

  // Examples build on whatever is active now, so an applied rule change is kept.
  const current = ledger.activeVersion();
  const examples = proposeExamples(messages, current.content);
  if (examples) {
    const candidate: Learned = { ...current.content, examples };
    // A message cannot grade an example made from itself, including one chosen before the split existed.
    const used = new Set([...Object.values(examples).flat(), ...Object.values(current.content.examples).flat()].map(e => e.id));
    const graded = test.filter(m => !used.has(m.id));
    const before = await replay(graded, current.content, predict, options.threshold);
    const after = await replay(graded, candidate, predict, options.threshold);
    const { status, replay: r } = judge(before, after, options.gate, discordLabelled);
    const added = Object.values(examples).flat().length - Object.values(current.content.examples).flat().length;
    const works = Object.keys(examples).filter(w => examples[w]!.some(e => !current.content.examples[w]?.some(c => c.id === e.id)));
    const summary = `+${Math.max(added, 0)} example${added === 1 ? '' : 's'} for ${works.join(', ')}`;
    runs.push({ kind: 'examples', version: ledger.addVersion({ kind: 'examples', status, summary, content: candidate, replay: r, now }) });
  }
  return runs;
}
