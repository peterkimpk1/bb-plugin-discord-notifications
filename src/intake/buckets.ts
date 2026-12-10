/**
 * How the nine work types of the routing table before FV-42 fold into the four (NM-3756, Peter
 * 2026-12-10): ui-small and ui-revamp-pair into ui; review, chore, planning and triage into
 * general. The table is `buckets` in `routing/hand-labels.json`, the one place it is written: the
 * hand labels keep the work type they were read as, and a score of the four buckets reads each
 * label, and each recorded classifier answer, through it.
 */
import hand from '../../routing/hand-labels.json' with { type: 'json' };
import { own, table } from '../own.ts';
import type { ChoiceAnswer } from './jev.ts';

export const BUCKETS: Readonly<Record<string, string>> = hand.buckets;

/** The bucket a nine-type work type folds into, or undefined for a name the table does not know. */
export const bucketOf = (work: string): string | undefined => own(BUCKETS, work);

/**
 * A recorded answer to the nine-option work question, read as an answer to the four-option one: each
 * bucket's probability is the sum of its work types'. An option the table does not know is dropped.
 * Deterministic: it asks Jev nothing, so it scores the mapping, not the new criteria.
 */
export function foldAnswer(answer: ChoiceAnswer): ChoiceAnswer {
  const probabilities = table<number>();
  for (const [option, p] of Object.entries(answer.probabilities)) {
    const bucket = bucketOf(option);
    if (bucket) probabilities[bucket] = (probabilities[bucket] ?? 0) + p;
  }
  const [choice, confidence] = Object.entries(probabilities).sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))[0] ?? ['', 0];
  return { type: 'choice', choice, confidence, probabilities };
}
