import { ranked, type JevAnswers } from './jev.ts';
import type { Ledger } from './ledger.ts';
import type { Outcome } from './route.ts';
import { own, table } from '../own.ts';
import { seatsForModel, type Registry } from './registry.ts';
import { effortShown } from './seat-rules.ts';

/** TypeSafe bills input tokens only: $0.042 per million for Jev 1.13 and 1.14 (docs.typesafe.ai/models). */
export const JEV_USD_PER_MTOK = 0.042;

interface Row {
  id: string; thread: string | null; title: string | null; kind: string; label: string | null; labelSource: string | null;
  labelSeat: string | null; ranSeat: string | null; ranModel: string | null; ranEffort: string | null;
  jevTop: { work: string; p: number } | null; jevSecond: { work: string; p: number } | null; intent: { option: string; p: number } | null;
  outcome: Outcome['kind']; routedWork: string | null; routedSeat: string | null; routedEffort: string | null; options: string[];
}
export interface AccuracyBucket { work: string; n: number; correct: number; wrong: number; asked: number; askedWithLabel: number; other: number }

export interface Report {
  generatedAt: string;
  summary: {
    messages: number; seeded: { root: number; child: number }; labelled: number; testSet: number; hand: number;
    threshold: number; inputTokens: number; usd: number;
    testSetSeatsRight: number; labelledRouted: number; labelledCorrect: number; labelledAsked: number;
  };
  testSet: Row[];
  byWork: AccuracyBucket[];
  history: { seat: string; n: number; same: number; different: number; asked: number }[];
  calibration: { threshold: number; covered: number; correct: number; n: number }[];
  confusion: Record<string, Record<string, number>>;
  rows: Row[];
}

export async function accuracyReport(ledger: Ledger, registry: Registry, options: { threshold: number; testSet: string[] }): Promise<Report> {
  const seatOf = (work: string | null) => work ? own(registry.work, work)?.[0] ?? null : null;
  const rows: Row[] = ledger.all(100_000).filter(m => m.source === 'seed').map(m => {
    const jev = m.jev ? JSON.parse(m.jev) as JevAnswers : null;
    const outcome = JSON.parse(m.outcome) as Outcome;
    const r = ranked(jev?.work);
    const intent = ranked(jev?.intent)[0] ?? null;
    const routed = outcome.kind === 'route' ? outcome : null;
    return {
      id: m.id, thread: m.thread_id, title: m.title, kind: m.id.startsWith('seed:') ? 'seed' : m.source,
      label: m.label_work, labelSource: m.label_source, labelSeat: seatOf(m.label_work),
      ranSeat: m.ran_model ? seatsForModel(registry, m.ran_model)[0] ?? `off-registry (${m.ran_model})` : null,
      ranModel: m.ran_model, ranEffort: m.ran_effort,
      jevTop: r[0] ? { work: r[0].option, p: r[0].p } : null, jevSecond: r[1] ? { work: r[1].option, p: r[1].p } : null,
      intent: intent ? { option: intent.option, p: intent.p } : null,
      outcome: outcome.kind, routedWork: routed?.work ?? null, routedSeat: routed?.seats.map(s => s.seat).join(' + ') ?? null,
      routedEffort: routed?.seats.map(s => effortShown(s.effort)).join(' + ') ?? null,
      options: outcome.kind === 'choose' ? outcome.options.map(o => o.work) : [],
    };
  });
  const testIds = new Set(options.testSet);
  const testSet = rows.filter(r => r.thread && testIds.has(r.thread));
  const labelled = rows.filter(r => r.label);

  const byWorkMap = new Map<string, AccuracyBucket>();
  const confusion = table<Record<string, number>>();
  for (const r of labelled) {
    const b = byWorkMap.get(r.label!) ?? { work: r.label!, n: 0, correct: 0, wrong: 0, asked: 0, askedWithLabel: 0, other: 0 };
    b.n++;
    if (r.outcome === 'route') { if (r.routedWork === r.label) b.correct++; else b.wrong++; }
    else if (r.outcome === 'choose') { b.asked++; if (r.options.includes(r.label!)) b.askedWithLabel++; }
    else b.other++;
    byWorkMap.set(r.label!, b);
    const got = r.outcome === 'route' ? r.routedWork! : r.outcome === 'choose' ? `asked (${r.options.join(' / ')})` : r.outcome;
    const row = confusion[r.label!] ??= table();
    row[got] = (row[got] ?? 0) + 1;
  }
  const order = Object.keys(registry.work);
  const byWork = [...byWorkMap.values()].sort((a, b) => order.indexOf(a.work) - order.indexOf(b.work));

  const historyMap = new Map<string, { seat: string; n: number; same: number; different: number; asked: number }>();
  for (const r of rows) {
    if (!r.ranSeat) continue;
    const h = historyMap.get(r.ranSeat) ?? { seat: r.ranSeat, n: 0, same: 0, different: 0, asked: 0 };
    h.n++;
    if (r.outcome === 'route') { if (r.routedSeat?.split(' + ').includes(r.ranSeat)) h.same++; else h.different++; } else h.asked++;
    historyMap.set(r.ranSeat, h);
  }

  const calibration = [0.5, 0.6, 0.7, 0.8, 0.9].map(t => {
    const covered = labelled.filter(r => r.jevTop && r.jevTop.p >= t);
    return { threshold: t, n: labelled.length, covered: covered.length, correct: covered.filter(r => r.jevTop!.work === r.label).length };
  });

  const tokens = ledger.all(100_000).reduce((sum, m) => sum + ((m.jev ? (JSON.parse(m.jev) as JevAnswers).inputTokens : 0) ?? 0), 0);
  return {
    generatedAt: new Date().toISOString(),
    summary: {
      messages: rows.length,
      seeded: { root: rows.filter(r => !(r.thread && isChild(ledger, r.thread))).length, child: rows.filter(r => r.thread && isChild(ledger, r.thread)).length },
      labelled: labelled.length, testSet: testSet.length, hand: labelled.filter(r => r.labelSource === 'hand').length,
      threshold: options.threshold, inputTokens: tokens, usd: Math.round(tokens / 1e6 * JEV_USD_PER_MTOK * 10000) / 10000,
      testSetSeatsRight: testSet.filter(r => r.outcome === 'route' && r.routedSeat === r.labelSeat).length,
      labelledRouted: labelled.filter(r => r.outcome === 'route').length,
      labelledCorrect: labelled.filter(r => r.outcome === 'route' && r.routedWork === r.label).length,
      labelledAsked: labelled.filter(r => r.outcome === 'choose').length,
    },
    testSet, byWork, history: [...historyMap.values()].sort((a, b) => b.n - a.n), calibration, confusion, rows,
  };
}

function isChild(ledger: Ledger, thread: string): boolean {
  const row = ledger.db.prepare('SELECT kind FROM seed_cursor WHERE thread_id=?').get(thread) as { kind: string } | undefined;
  return row?.kind === 'child';
}

const esc = (s: string) => s.replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]!));
const pct = (n: number, d: number) => d ? `${Math.round(100 * n / d)}%` : '–';

/** `notes` are this run's reading of the numbers, one paragraph each, shown before the tables. */
export function renderReportHtml(r: Report, notes: string[] = []): string {
  const s = r.summary;
  const table = (head: string[], body: string[][], cls = '') => `<table class="${cls}"><thead><tr>${head.map(h => `<th>${esc(h)}</th>`).join('')}</tr></thead><tbody>${body.map(row => `<tr>${row.map(c => `<td>${c}</td>`).join('')}</tr>`).join('')}</tbody></table>`;
  const mark = (ok: boolean) => ok ? '<span class="ok">✓</span>' : '<span class="bad">✗</span>';
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Discord intake accuracy</title><style>
:root{--bg:#fff;--fg:#1c1d1f;--muted:#6b6f76;--line:#e4e5e7;--ok:#1a7f4b;--bad:#b42318;--chip:#f3f4f6}
@media (prefers-color-scheme:dark){:root{--bg:#141517;--fg:#e8e9eb;--muted:#9a9ea6;--line:#2a2c30;--ok:#4ac285;--bad:#f0675d;--chip:#1f2124}}
body{background:var(--bg);color:var(--fg);font:14px/1.5 ui-sans-serif,system-ui,-apple-system,sans-serif;margin:0;padding:24px 16px}
main{max-width:1040px;margin:0 auto}h1{font-size:22px;margin:0 0 4px}h2{font-size:16px;margin:28px 0 8px}p{margin:6px 0;max-width:760px}
.muted{color:var(--muted)}table{border-collapse:collapse;width:100%;font-variant-numeric:tabular-nums;margin:8px 0}
th,td{text-align:left;padding:6px 8px;border-bottom:1px solid var(--line);vertical-align:top}th{font-weight:600;color:var(--muted);font-size:12px}
.ok{color:var(--ok);font-weight:600}.bad{color:var(--bad);font-weight:600}.kpis{display:grid;grid-template-columns:repeat(auto-fit,minmax(150px,1fr));gap:8px;margin:16px 0}
.kpi{border:1px solid var(--line);border-radius:8px;padding:10px 12px}.kpi b{display:block;font-size:20px}code{background:var(--chip);padding:1px 4px;border-radius:4px;font-size:12px}
.scroll{overflow-x:auto}.notes{max-width:820px;padding-left:18px}.notes li{margin:6px 0}</style></head><body><main>
<h1>Discord intake: routing accuracy</h1>
<p class="muted">FV-8 (NM-3439) Phase A. Generated ${esc(r.generatedAt)}. Jev ${esc('jev-1.14.0')}, routing threshold ${Math.round(s.threshold * 100)}%. Registry: NM-3411 <code>registry.json</code>.</p>
<div class="kpis">
<div class="kpi"><b>${s.testSetSeatsRight} of ${s.testSet}</b>AE-1 dispatches routed to the skill's seat</div>
<div class="kpi"><b>${pct(s.labelledCorrect, s.labelled)}</b>labelled messages routed right (${s.labelledCorrect} of ${s.labelled})</div>
<div class="kpi"><b>${pct(s.labelledCorrect, s.labelledRouted)}</b>right when it routed (${s.labelledRouted} routed, ${s.labelledAsked} asked)</div>
<div class="kpi"><b>${s.messages}</b>seeded messages (${s.seeded.root} root, ${s.seeded.child} child briefs)</div>
<div class="kpi"><b>$${s.usd.toFixed(4)}</b>Jev cost for ${s.inputTokens.toLocaleString('en-US')} input tokens</div>
</div>
${notes.length ? `<h2>What this run shows</h2><ul class="notes">${notes.map(n => `<li>${esc(n)}</li>`).join('')}</ul>` : ''}
<h2>The AE-1 test set</h2>
<p>The six dispatches from the dry read on NM-3410. "Skill" is the seat that dry read names.</p>
<div class="scroll">${table(['Thread', 'Work (dry read)', 'Skill seat', 'Ran as', 'Jev', 'Outcome', 'Routed', ''], r.testSet.map(x => [
    `<code>${esc(x.thread ?? '')}</code><br>${esc(x.title ?? '')}`, esc(x.label ?? ''), esc(x.labelSeat ?? ''),
    esc(`${x.ranModel ?? '?'} ${x.ranEffort ?? ''}`),
    x.jevTop ? `${esc(x.jevTop.work)} ${Math.round(x.jevTop.p * 100)}%${x.jevSecond ? `<br><span class="muted">${esc(x.jevSecond.work)} ${Math.round(x.jevSecond.p * 100)}%</span>` : ''}` : '–',
    esc(x.outcome === 'choose' ? `asked: ${x.options.join(' / ')}` : x.outcome),
    esc(x.routedSeat ? `${x.routedSeat} at ${x.routedEffort}` : '–'),
    mark(x.outcome === 'route' && x.routedSeat === x.labelSeat),
  ]))}</div>
<h2>Accuracy by work type</h2>
<p>Every message with a work-type label: the six above plus the hand-labelled sample. "Asked" means below the threshold, so the person picks from the top two routes; "label offered" counts those whose right answer was one of the two.</p>
${table(['Work', 'Messages', 'Routed right', 'Routed wrong', 'Asked', 'Label offered', 'Other', 'Accuracy'], r.byWork.map(b => [
    esc(b.work), String(b.n), String(b.correct), String(b.wrong), String(b.asked), String(b.askedWithLabel), String(b.other), pct(b.correct, b.n),
  ]))}
<h2>Threshold</h2>
<p>How many labelled messages Jev's top work type covers at each threshold, and how often it is right there. Intent is not applied here.</p>
${table(['Threshold', 'Covered', 'Right when covered'], r.calibration.map(c => [`${Math.round(c.threshold * 100)}%`, `${c.covered} of ${c.n}`, pct(c.correct, c.covered)]))}
<h2>Where labelled messages went</h2>
${table(['Label', 'Outcome', 'Count'], Object.entries(r.confusion).flatMap(([label, got]) => Object.entries(got).map(([g, n]) => [esc(label), esc(g), String(n)])))}
<h2>Agreement with what threads actually ran on</h2>
<p>Every seeded message, grouped by the seat whose model the thread ran on. Most of this history predates the routing skill (for example, backend work on Opus at high), so disagreement here is not an error. It shows how far the skill moves today's habits.</p>
${table(['Ran on seat', 'Messages', 'Routed to that seat', 'Routed elsewhere', 'Asked or refused'], r.history.map(h => [esc(h.seat), String(h.n), `${h.same} (${pct(h.same, h.n)})`, String(h.different), String(h.asked)]))}
</main></body></html>
`;
}
