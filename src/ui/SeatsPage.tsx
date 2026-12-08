import { useEffect, useMemo, useState } from 'react';
import type { SeatsView } from '../rpc.ts';
import { useApi } from './api.ts';
import { Badge, Button, Card, Field, Icon, Listbox, Problems, useToast } from './kit.tsx';
import { draftOf, effortOptions, modelKey, modelOptions, poolOptions, providerLabel, retarget, seatChanges, type SeatDraft } from './seats.ts';

const draftsOf = (view: SeatsView): Record<string, SeatDraft> => Object.fromEntries(view.seats.map(s => [s.name, draftOf(s)]));

/**
 * Each routing registry seat's model and effort (NM-3670). Models are what BB lists for each
 * provider; efforts stop at the seat's floor; a provider change asks for the registry pool. One Save
 * rewrites the routing file for every changed seat. Service tiers are not edited here.
 */
export function SeatsPage({ view, onSaved, onReload }: { view: SeatsView; onSaved: (v: SeatsView) => void; onReload: () => Promise<void> }) {
  const api = useApi();
  const toast = useToast();
  const saved = useMemo(() => draftsOf(view), [view]);
  const [drafts, setDrafts] = useState(saved);
  const [problems, setProblems] = useState<string[]>([]);
  const [stale, setStale] = useState(false);
  const [saving, setSaving] = useState(false);
  useEffect(() => { setDrafts(saved); setProblems([]); setStale(false); }, [saved]);

  if (!view.ok) {
    return (
      <Card title="Seats" description="Each seat's model and effort, from the routing registry.">
        <Problems problems={[`Routing registry: ${view.error ?? 'not set'}`]} />
        <p className="text-xs text-muted-foreground">Set the routing registry path in plugin settings. Until it can be read, no seat can change and nothing starts from Discord.</p>
      </Card>
    );
  }

  const changes = seatChanges(view, drafts);
  const waiting = view.seats.filter(s => drafts[s.name] && !drafts[s.name]!.pool).length;
  const save = async () => {
    if (!view.token) return;
    setSaving(true);
    try {
      const r = await api.call('seats.save', { token: view.token, changes });
      if (!r.ok) { setProblems(r.problems); setStale(r.stale); return; }
      const what = `Saved ${changes.length} seat${changes.length === 1 ? '' : 's'}. The next start uses ${changes.length === 1 ? 'it' : 'them'}.`;
      if (r.view) { onSaved(r.view); toast(what); }
      // The file is saved; only reading it back failed. Read it again rather than keep a page that no longer matches it.
      else { toast(`${what} ${r.refreshProblem ?? ''}`.trim()); void onReload(); }
    } finally { setSaving(false); }
  };
  const listErrors = view.providers.filter(p => p.error).map(p => `${p.error}. A seat on it cannot be saved until it moves to another provider.`);

  return (
    <Card
      title="Seats"
      description="Each seat's model and effort. The next run started from Discord uses what you save; a run already started keeps its model."
      dirty={changes.length + waiting} saving={saving} onSave={save} onDiscard={() => { setDrafts(saved); setProblems([]); setStale(false); }}
    >
      <Problems problems={[...problems, ...(waiting ? [`Pick a pool for ${waiting === 1 ? 'the seat' : `${waiting} seats`} moving to another provider.`] : [])]} />
      {stale && (
        <div className="-mt-1 mb-3 flex justify-end">
          <Button size="sm" onClick={() => { void onReload(); }}><Icon name="undo" className="size-3.5" />Reload the registry</Button>
        </div>
      )}
      {listErrors.length > 0 && (
        <p className="mb-3 rounded-md border border-amber-500/40 bg-amber-500/10 px-3 py-2 text-xs text-muted-foreground">{listErrors.join(' ')}</p>
      )}
      <ul className="divide-y divide-border">
        {view.seats.map(seat => {
          const d = drafts[seat.name] ?? draftOf(seat);
          const moves = d.provider !== seat.provider;
          const efforts = effortOptions(view, seat, d.provider, d.model);
          const changed = d.provider !== seat.provider || d.model !== seat.model || d.effort !== seat.effort || d.pool !== seat.pool;
          const set = (next: SeatDraft) => setDrafts(x => ({ ...x, [seat.name]: next }));
          return (
            <li key={seat.name} className="grid gap-3 py-3 first:pt-0 last:pb-0 sm:grid-cols-[minmax(0,13rem)_minmax(0,1fr)_minmax(0,8rem)_minmax(0,8rem)] sm:items-start">
              <div className="min-w-0">
                <div className="flex items-center gap-2">
                  <span className="truncate text-sm font-medium">{seat.name}</span>
                  {changed && <span className="size-1.5 shrink-0 rounded-full bg-amber-500" aria-label="Not saved" />}
                </div>
                <div className="mt-1 flex flex-wrap gap-1">
                  <Badge tone={moves ? 'warn' : 'neutral'}>{providerLabel(view, d.provider)}</Badge>
                  {seat.work.length
                    ? seat.work.map(w => <Badge key={w} tone="info">{w}</Badge>)
                    : <span className="text-xs text-muted-foreground">No work type uses it</span>}
                </div>
                {seat.subagents && <p className="mt-1 text-xs text-muted-foreground">Subagents: {seat.subagents.model} · {seat.subagents.effort}</p>}
              </div>
              <Field label="Model" hint={moves ? `Moves to ${providerLabel(view, d.provider)}` : undefined}>
                <Listbox label={`${seat.name} model`} value={modelKey(d.provider, d.model)} options={modelOptions(view, seat)} onChange={key => set(retarget(view, seat, d, key))} />
              </Field>
              <Field label="Effort" hint={seat.floor ? `Not below ${seat.floor}` : undefined} error={efforts.length ? undefined : 'This model takes no effort at or above the floor'}>
                <Listbox
                  label={`${seat.name} effort`} value={efforts.includes(d.effort) ? d.effort : ''} invalid={!efforts.includes(d.effort)}
                  options={efforts.map(e => ({ value: e, label: e }))}
                  onChange={effort => set({ ...d, effort })}
                />
              </Field>
              {moves ? (
                <Field label="Pool" hint="The usage pool its runs count against" error={d.pool ? undefined : 'Pick a pool'}>
                  <Listbox label={`${seat.name} pool`} value={d.pool} invalid={!d.pool} options={poolOptions(view).map(p => ({ value: p, label: p }))} onChange={pool => set({ ...d, pool })} />
                </Field>
              ) : (
                <div className="min-w-0">
                  <span className="text-xs font-medium text-muted-foreground">Pool</span>
                  <p className="mt-1.5 truncate text-sm">{seat.pool}</p>
                </div>
              )}
            </li>
          );
        })}
      </ul>
      <p className="mt-3 border-t border-border pt-3 text-xs text-muted-foreground">
        Saved to <span className="font-mono">{view.path}</span>, with the file as it was kept beside it. Models are the ones BB lists for each provider; efforts never go below the registry's floor ({view.effortFloor ?? 'none'}). A saved seat runs on its provider's standard service tier.
      </p>
    </Card>
  );
}
