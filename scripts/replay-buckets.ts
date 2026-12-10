/**
 * Scores the routing change of FV-42 (NM-3756) with the learning replay (`replay` in learn.ts), on
 * the hand-labelled seeded threads of a Phase A ledger, before and after the fold into four work types.
 *
 *   node scripts/replay-buckets.ts --ledger <ledger.db> [--threshold 0.7]
 *
 * It asks Jev nothing and needs no key: each message's Jev answer is the one the ledger recorded for
 * the nine-option question. So "after" scores the mapping (`foldAnswer`, the `buckets` table in
 * routing/hand-labels.json) and not the four-bucket criteria and hints, which only a live Jev run with
 * the TypeSafe key can score. The ledger is opened read-only; nothing is written.
 *
 * - before: the nine-type label against Jev's top nine-type answer.
 * - after: the label's bucket against the bucket with the highest summed probability.
 * - after, unsure to general: as after, with an answer below the threshold read as general, which is
 *   where routing now sends it instead of asking.
 */
import Database from 'better-sqlite3';
import { foldAnswer, bucketOf } from '../src/intake/buckets.ts';
import { ranked, type JevAnswers } from '../src/intake/jev.ts';
import type { LabelledMessage, Learned } from '../src/intake/ledger.ts';
import { replay, type Predictor } from '../src/intake/learn.ts';

const args = process.argv.slice(2);
const flag = (name: string) => { const i = args.indexOf(`--${name}`); return i >= 0 ? args[i + 1] : undefined; };
const ledger = flag('ledger');
if (!ledger) { console.error('Usage: node scripts/replay-buckets.ts --ledger <ledger.db> [--threshold 0.7]'); process.exit(1); }
const threshold = Number(flag('threshold') ?? 0.7);

const db = new Database(ledger, { readonly: true, fileMustExist: true });
const rows = db.prepare(`SELECT id, label_work, label_source, jev FROM intake_messages WHERE source='seed' AND label_source IN ('hand','test-set') ORDER BY created_at, id`).all() as
  { id: string; label_work: string; label_source: string; jev: string | null }[];
db.close();

const learned: Learned = { rules: [], examples: {} } as unknown as Learned;
const message = (r: typeof rows[number], label: string) => ({ id: r.id, source: 'seed', label, labelSource: r.label_source, jev: r.jev ? JSON.parse(r.jev) as JevAnswers : null }) as unknown as LabelledMessage;
const top = (m: LabelledMessage) => m.jev?.work ? ranked(m.jev.work)[0] ?? null : null;
const nine: Predictor = async m => { const t = top(m); return t ? { work: t.option, p: t.p } : null; };
const four: Predictor = async m => { if (!m.jev?.work) return null; const f = foldAnswer(m.jev.work); return { work: f.choice, p: f.confidence }; };
const fourGeneral: Predictor = async (m, l) => { const p = await four(m, l); return p && p.p < threshold ? { work: 'general', p: 1 } : p; };

const pct = (n: number, d: number) => (d ? `${Math.round((n / d) * 1000) / 10}%` : 'n/a');
async function score(source: string) {
  const set = rows.filter(r => r.label_source === source);
  const before = (await replay(set.map(r => message(r, r.label_work)), learned, nine, threshold)).seed;
  const folded = set.map(r => message(r, bucketOf(r.label_work) ?? r.label_work));
  const after = (await replay(folded, learned, four, threshold)).seed;
  const unsure = (await replay(folded, learned, fourGeneral, threshold)).seed;
  const line = (s: typeof before) => ({ total: s.total, correct: s.correct, wrong: s.wrong, asked: s.asked, accuracy: pct(s.correct, s.total), precisionWhenRouted: pct(s.correct, s.correct + s.wrong) });
  return { messages: set.length, withJev: set.filter(r => r.jev).length, before: line(before), after: line(after), afterUnsureToGeneral: line(unsure) };
}
console.log(JSON.stringify({ threshold, hand: await score('hand'), testSet: await score('test-set') }, null, 2));
