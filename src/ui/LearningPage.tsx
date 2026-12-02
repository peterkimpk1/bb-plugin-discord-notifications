import { Fragment, useState } from 'react';
import type { LearningView, VersionView } from '../rpc.ts';
import { useApi } from './api.ts';
import { MessageImages } from './Images.tsx';
import { Badge, Button, Icon, Problems, cx, pct, useToast, when } from './kit.tsx';

const MODE = {
  off: { label: 'Off', tone: 'neutral', text: 'Messages and corrections are recorded. Nothing is proposed.' },
  propose: { label: 'Propose', tone: 'info', text: 'Proposals are replayed against labelled messages. Routing changes only when you apply one.' },
  apply: { label: 'Apply', tone: 'warn', text: 'A proposal that replays no worse on Discord messages is applied on its own. History alone never applies one.' },
} as const;
const STATUS = { active: 'good', proposed: 'info', retired: 'neutral', rejected: 'bad' } as const;
const KIND = { base: 'Base', rules: 'Keyword rules', examples: 'Jev examples', revert: 'Revert' } as const;

export function LearningPage({ view, onChange, running, onRun, problems }: {
  view: LearningView; onChange: () => Promise<void>; running: boolean; onRun: () => void; problems: string[];
}) {
  const c = view.counts;
  const mode = MODE[view.mode];
  const ready = Math.min(1, c.discordLabelled / view.minDiscord);
  const waiting = view.versions.find(v => v.status === 'proposed' && !v.stale);
  return (
    <div className="space-y-6">
      <section aria-labelledby="mode" className="rounded-lg border border-border bg-card p-4">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="min-w-0 max-w-prose">
            <h2 id="mode" className="flex items-center gap-2 text-sm font-semibold">Learning mode <Badge tone={mode.tone}>{mode.label}</Badge></h2>
            <p className="mt-1 text-sm text-muted-foreground">{mode.text} Change the mode in Settings.</p>
          </div>
          <Button variant="primary" disabled={running || view.mode === 'off'} onClick={onRun} title={view.mode === 'off' ? 'Learning is off in Settings' : undefined}>
            {running ? 'Replaying…' : 'Run learning now'}
          </Button>
        </div>
        <div className="mt-4 max-w-xl">
          <div className="flex items-baseline justify-between text-xs">
            <span className="font-medium">Labelled Discord messages</span>
            <span className="tabular-nums text-muted-foreground">{c.discordLabelled} of {view.minDiscord}</span>
          </div>
          <div className="mt-1 h-1.5 rounded-full bg-muted" role="progressbar" aria-valuemin={0} aria-valuemax={view.minDiscord} aria-valuenow={c.discordLabelled} aria-label="Labelled Discord messages">
            <div className="h-1.5 rounded-full bg-primary" style={{ width: `${ready * 100}%` }} />
          </div>
          <p className="mt-1.5 text-xs text-muted-foreground">
            {ready < 1
              ? `Until then a change is scored on history only, and the most it can reach is Proposed. ${view.lastRun ? `Last run ${when(view.lastRun.at)}, ${view.lastRun.created} proposed.` : 'Learning runs nightly at 04:23.'}`
              : `Changes are judged on Discord messages; history must not get worse either. ${view.lastRun ? `Last run ${when(view.lastRun.at)}.` : ''}`}
          </p>
        </div>
        {waiting && (
          <p className="mt-4 border-t border-border pt-3 text-sm">
            <span className="font-medium">Version {waiting.id} is waiting for you:</span> {waiting.summary}.
            {waiting.replay && <span className="text-muted-foreground"> Replay on Discord {replayText(waiting, 'discord')}, on history {replayText(waiting, 'seed')}. Apply it under Versions.</span>}
          </p>
        )}
        <Problems problems={problems} />
      </section>

      <dl className="grid grid-cols-2 gap-px overflow-hidden rounded-lg border border-border bg-border sm:grid-cols-4">
        <Kpi label="Messages recorded" value={c.messages} />
        <Kpi label="Labelled from Discord" value={c.discordLabelled} />
        <Kpi label="Labelled from history" value={c.seedLabelled} note="Scored apart" />
        <Kpi label="Corrections" value={c.signals} />
      </dl>

      <Versions view={view} onChange={onChange} />
      <Accuracy view={view} />
      <Corrections view={view} />
    </div>
  );
}

function Kpi({ label, value, note }: { label: string; value: number; note?: string }) {
  return (
    <div className="bg-card px-4 py-3">
      <dt className="text-xs text-muted-foreground">{label}</dt>
      <dd className="mt-0.5 flex items-baseline gap-2 text-xl font-semibold tabular-nums">{value.toLocaleString()}{note && <span className="text-xs font-normal text-muted-foreground">{note}</span>}</dd>
    </div>
  );
}

const replayText = (v: VersionView, part: 'discord' | 'seed') => delta(v, part)?.text.toLowerCase() ?? 'not run';
function delta(v: VersionView, part: 'discord' | 'seed') {
  if (!v.replay) return null;
  const b = v.replay.before[part]; const a = v.replay.after[part];
  if (!b.total) return { text: 'No labels', tone: 'neutral' as const };
  const diff = a.correct - b.correct;
  return { text: `${pct(b.correct, b.total)} → ${pct(a.correct, a.total)}`, tone: diff > 0 ? 'good' as const : diff < 0 ? 'bad' as const : 'neutral' as const, n: b.total };
}

function Versions({ view, onChange }: { view: LearningView; onChange: () => Promise<void> }) {
  const api = useApi();
  const toast = useToast();
  const [open, setOpen] = useState<number | null>(null);
  const [busy, setBusy] = useState<number | null>(null);
  const [problems, setProblems] = useState<string[]>([]);
  const act = async (verb: 'apply' | 'revert', v: VersionView) => {
    const before = view.activeId;
    setBusy(v.id);
    const r = await api.call(verb === 'apply' ? 'learning.apply' : 'learning.revert', { id: v.id });
    setBusy(null);
    if (!r.ok) { setProblems(r.problems); return; }
    setProblems([]);
    await onChange();
    toast(verb === 'apply' ? `Version ${v.id} is active` : `Back to version ${v.id}, as version ${r.version.id}`, async () => {
      const u = await api.call('learning.revert', { id: before });
      if (u.ok) { await onChange(); toast(`Back to version ${before}`); } else toast(u.problems.join('; '));
    });
  };
  return (
    <section aria-labelledby="versions">
      <div className="mb-2 flex items-baseline justify-between gap-3">
        <h2 id="versions" className="text-sm font-semibold">Versions</h2>
        <span className="text-xs text-muted-foreground">Every change is replayed first and can be reverted. Seat routing stays in the registry and is never learned.</span>
      </div>
      <Problems problems={problems} />
      <div className="relative overflow-x-auto rounded-lg border border-border bg-card">
        <table className="w-full min-w-[680px] text-sm">
          <thead className="border-b border-border text-left text-xs text-muted-foreground">
            <tr>
              <th className="w-8 px-3 py-2 font-medium"><span className="sr-only">Details</span></th>
              <th className="px-3 py-2 font-medium">Version</th>
              <th className="px-3 py-2 font-medium">Change</th>
              <th className="px-3 py-2 text-right font-medium">Discord replay</th>
              <th className="px-3 py-2 text-right font-medium">History replay</th>
              <th className="px-3 py-2 font-medium">Status</th>
              <th className="px-3 py-2 text-right font-medium"><span className="sr-only">Actions</span></th>
            </tr>
          </thead>
          <tbody>
            {view.versions.map(v => {
              const d = delta(v, 'discord'); const s = delta(v, 'seed');
              const expandable = v.rules.length > 0 || v.examples.length > 0 || !!v.replay;
              const isOpen = open === v.id;
              return (
                <Fragment key={v.id}>
                  <tr className={cx('border-b border-border last:border-0', v.id === view.activeId && 'bg-accent/40')}>
                    <td className="px-3 py-2">
                      {expandable && (
                        <button type="button" aria-expanded={isOpen} aria-label={`${isOpen ? 'Hide' : 'Show'} version ${v.id}`} onClick={() => setOpen(isOpen ? null : v.id)}
                          className="grid size-6 place-items-center rounded text-muted-foreground hover:bg-accent hover:text-foreground">
                          <Icon name="chevron" className={cx('transition-transform', !isOpen && '-rotate-90')} />
                        </button>
                      )}
                    </td>
                    <td className="px-3 py-2 align-top">
                      <div className="font-medium tabular-nums">v{v.id}</div>
                      <div className="text-xs text-muted-foreground">{when(v.createdAt)}</div>
                    </td>
                    <td className="max-w-sm px-3 py-2 align-top">
                      <div className="text-xs text-muted-foreground">{KIND[v.kind]}</div>
                      <div className="truncate" title={v.summary}>{v.summary}</div>
                    </td>
                    <td className="px-3 py-2 text-right align-top tabular-nums">{d ? <span className={tone(d.tone)}>{d.text}</span> : <span className="text-muted-foreground">–</span>}</td>
                    <td className="px-3 py-2 text-right align-top tabular-nums">{s ? <span className={tone(s.tone)}>{s.text}</span> : <span className="text-muted-foreground">–</span>}</td>
                    <td className="px-3 py-2 align-top">
                      <Badge tone={STATUS[v.status]}>{v.status === 'active' ? 'Active' : v.status === 'proposed' ? (v.stale ? 'Proposed, out of date' : 'Proposed') : v.status === 'retired' ? 'Retired' : 'Rejected'}</Badge>
                    </td>
                    <td className="px-3 py-2 text-right align-top">
                      {v.status === 'proposed' && !v.stale && <Button size="sm" disabled={busy !== null} onClick={() => act('apply', v)}>{busy === v.id ? 'Applying…' : 'Apply'}</Button>}
                      {v.status === 'retired' && <Button size="sm" variant="ghost" disabled={busy !== null} onClick={() => act('revert', v)}><Icon name="undo" className="size-3.5" />{busy === v.id ? 'Reverting…' : 'Revert to'}</Button>}
                    </td>
                  </tr>
                  {isOpen && (
                    <tr className="border-b border-border bg-muted/30 last:border-0">
                      <td />
                      <td colSpan={6} className="px-3 py-3"><VersionDetail v={v} /></td>
                    </tr>
                  )}
                </Fragment>
              );
            })}
          </tbody>
        </table>
      </div>
    </section>
  );
}

const tone = (t: 'good' | 'bad' | 'neutral') => (t === 'good' ? 'font-medium text-foreground' : t === 'bad' ? 'text-destructive' : 'text-muted-foreground');

function VersionDetail({ v }: { v: VersionView }) {
  return (
    <div className="grid gap-4 text-xs md:grid-cols-2">
      {v.replay && (
        <div className="md:col-span-2">
          <p className="text-muted-foreground">{v.replay.reason}</p>
          <p className="mt-1 text-muted-foreground">Judged on {v.replay.gate === 'discord' ? 'Discord messages, with history as a floor' : 'history only, so it can be proposed but not applied on its own'}.</p>
        </div>
      )}
      {v.rules.length > 0 && (
        <div>
          <h4 className="mb-1 font-medium">Keyword rules</h4>
          <ul className="space-y-1">
            {v.rules.map(r => (
              <li key={r.phrase} className="flex items-baseline gap-2">
                <span className="font-mono">"{r.phrase}"</span><span className="text-muted-foreground">→</span><span className="font-mono">{r.work}</span>
                <span className="ml-auto tabular-nums text-muted-foreground">{r.support} seen · {Math.round(r.precision * 100)}% agree</span>
              </li>
            ))}
          </ul>
        </div>
      )}
      {v.examples.length > 0 && (
        <div>
          <h4 className="mb-1 font-medium">Examples sent to Jev</h4>
          <ul className="space-y-1">
            {v.examples.map((e, i) => <li key={i} className="flex gap-2"><span className="shrink-0 font-mono">{e.work}</span><span className="truncate text-muted-foreground" title={e.text}>{e.text}</span></li>)}
          </ul>
        </div>
      )}
    </div>
  );
}

function Accuracy({ view }: { view: LearningView }) {
  return (
    <section aria-labelledby="accuracy">
      <div className="mb-2 flex items-baseline justify-between gap-3">
        <h2 id="accuracy" className="text-sm font-semibold">Accuracy by work type</h2>
        <span className="text-xs text-muted-foreground">Routed to the labelled work type, at {Math.round(view.threshold * 100)}% confidence or more</span>
      </div>
      {view.byWork.length === 0 ? (
        <p className="rounded-lg border border-dashed border-border px-4 py-6 text-center text-sm text-muted-foreground">No labelled messages yet. Corrections on Discord requests and the history seed fill this in.</p>
      ) : (
        <div className="relative overflow-x-auto rounded-lg border border-border bg-card">
          <table className="w-full min-w-[520px] text-sm">
            <thead className="border-b border-border text-left text-xs text-muted-foreground">
              <tr>
                <th className="px-3 py-2 font-medium">Work type</th>
                <th className="px-3 py-2 text-right font-medium">Discord</th>
                <th className="px-3 py-2 text-right font-medium">History</th>
                <th className="px-3 py-2 text-right font-medium">Asked instead</th>
              </tr>
            </thead>
            <tbody>
              {view.byWork.map(w => (
                <tr key={w.work} className="border-b border-border last:border-0">
                  <td className="px-3 py-2 font-mono">{w.work}</td>
                  <td className="px-3 py-2 text-right tabular-nums">{cell(w.discord)}</td>
                  <td className="px-3 py-2 text-right tabular-nums">{cell(w.seed)}</td>
                  <td className="px-3 py-2 text-right tabular-nums text-muted-foreground">{w.discord.asked + w.seed.asked || '–'}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
}
const cell = (b: { total: number; correct: number }) => (b.total ? <>{pct(b.correct, b.total)} <span className="text-muted-foreground">of {b.total}</span></> : <span className="text-muted-foreground">–</span>);

const SIGNAL = { override: 'Override', reroute: 'Re-route', escalation: 'Escalation', choice: 'Choice' } as const;
function Corrections({ view }: { view: LearningView }) {
  return (
    <section aria-labelledby="corrections">
      <div className="mb-2 flex items-baseline justify-between gap-3">
        <h2 id="corrections" className="text-sm font-semibold">Recent corrections</h2>
        <span className="text-xs text-muted-foreground">A changed work type teaches. A changed seat does not.</span>
      </div>
      {view.signals.length === 0 ? (
        <p className="rounded-lg border border-dashed border-border px-4 py-6 text-center text-sm text-muted-foreground">No corrections yet.</p>
      ) : (
        <ul className="divide-y divide-border rounded-lg border border-border bg-card">
          {view.signals.map(s => (
            <li key={s.id} className="grid gap-1 px-4 py-2.5 sm:grid-cols-[7rem_1fr_auto] sm:items-baseline sm:gap-3">
              <span className="text-xs text-muted-foreground">{SIGNAL[s.kind]} · {when(s.at)}</span>
              <div className="min-w-0">
                <p className="truncate text-sm" title={s.text}>{s.text}</p>
                <MessageImages images={view.images[s.messageId]} />
              </div>
              <span className="flex items-center gap-2 text-xs">
                <span className="font-mono">{s.toWork ? (s.fromWork ? `${s.fromWork} → ${s.toWork}` : `picked ${s.toWork}`) : `${s.fromSeat ?? 'seat'} → ${s.toSeat ?? 'seat'}`}</span>
                {s.teaches ? <Badge tone="info">Teaches</Badge> : <Badge>Seat only</Badge>}
              </span>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
