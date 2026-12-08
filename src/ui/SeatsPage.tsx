import { useEffect, useState, type Dispatch, type SetStateAction } from 'react';
import type { SeatsView } from '../rpc.ts';
import { useApi } from './api.ts';
import { Badge, Button, Card, Field, Icon, Listbox, Problems, useToast } from './kit.tsx';
import { draftOf, edited, editsFor, effortOptions, listed, modelKey, modelOptions, poolOptions, providerLabel, retarget, seatChange, tokenKey, type SeatDraft, type SeatEdits } from './seats.ts';

type Seat = SeatsView['seats'][number];
const withEntry = <V,>(map: ReadonlyMap<string, V>, key: string, value: V) => new Map(map).set(key, value);
const without = <V,>(map: ReadonlyMap<string, V>, key: string) => {
  const next = new Map(map);
  next.delete(key);
  return next;
};

/**
 * Each routing registry seat's model and effort (NM-3670). Models are what BB lists for each
 * provider; efforts stop at the seat's floor; a provider change asks for the registry pool. Each
 * seat saves on its own, and saving one leaves the others' unsaved edits as they are. Service tiers
 * are not edited here.
 *
 * The edits are kept by the page's owner, above any error view, so a failed load never loses them.
 * They live only on the file they were made on: a view with another token drops them all, and the
 * page names the seats that lost an edit.
 */
export function SeatsPage({ view, edits: [stored, setEdits], onSaved, onReload }: {
  view: SeatsView; edits: [SeatEdits, Dispatch<SetStateAction<SeatEdits>>]; onSaved: (v: SeatsView) => void; onReload: () => Promise<void>;
}) {
  const api = useApi();
  const toast = useToast();
  const [problems, setProblems] = useState<ReadonlyMap<string, string[]>>(new Map());
  const [discarded, setDiscarded] = useState<string[]>([]);
  const [stale, setStale] = useState(false);
  const [saving, setSaving] = useState<string | null>(null);
  const key = tokenKey(view.token);
  const { drafts, dropped } = editsFor(view, stored);
  useEffect(() => { setStale(false); }, [view]);
  useEffect(() => {
    if (!dropped.length) return;
    setEdits(e => editsFor(view, e).dropped.length ? { token: key, drafts: new Map() } : e);
    setDiscarded(dropped);
  }, [view, dropped.join('\n')]);

  if (!view.ok) {
    return (
      <Card title="Seats" description="Each seat's model and effort, from the routing registry.">
        <Problems problems={[`Routing registry: ${view.error ?? 'not set'}`]} />
        <p className="text-xs text-muted-foreground">Set the routing registry path in plugin settings. Until it can be read, no seat can change and nothing starts from Discord.</p>
      </Card>
    );
  }

  const discard = (seat: string) => { setEdits(e => ({ ...e, drafts: without(e.drafts, seat) })); setProblems(p => without(p, seat)); };
  const save = async (seat: Seat, draft: SeatDraft) => {
    const change = seatChange(view, seat, draft);
    if (!view.token || !change) return;
    setSaving(seat.name);
    try {
      const r = await api.call('seats.save', { token: view.token, changes: [change] });
      if (!r.ok) { setProblems(p => withEntry(p, seat.name, r.problems)); setStale(r.stale); return; }
      // The file at the new token is the file these drafts were made on plus this save alone: the
      // server writes only over the token it was sent. So the other drafts move to the new token.
      setEdits(e => e.token === key ? { token: tokenKey(r.token), drafts: without(e.drafts, seat.name) } : e);
      setProblems(p => without(p, seat.name));
      const what = `Saved ${seat.name}. The next start uses it.`;
      if (r.view) { onSaved(r.view); toast(what); }
      // The file is saved; only reading it back failed. Read it again rather than keep a page that no longer matches it.
      else { toast(`${what} ${r.refreshProblem ?? ''}`.trim()); void onReload(); }
    } finally { setSaving(null); }
  };
  const listErrors = view.providers.filter(p => p.error).map(p => `${p.error}. A seat on it cannot be saved until it moves to another provider.`);

  return (
    <Card title="Seats" description="Each seat's model and effort. The next run started from Discord uses what you save; a run already started keeps its model.">
      {stale && (
        <div className="mb-3 flex items-center justify-between gap-3 rounded-md border border-border px-3 py-2 text-xs text-muted-foreground">
          The routing registry changed since this page read it.
          <Button size="sm" onClick={() => { void onReload(); }}><Icon name="undo" className="size-3.5" />Reload the registry</Button>
        </div>
      )}
      {discarded.length > 0 && (
        <p role="status" className="mb-3 rounded-md border border-amber-500/40 bg-amber-500/10 px-3 py-2 text-xs text-muted-foreground">
          The routing file changed since you edited it, so the unsaved {discarded.length === 1 ? 'edit' : 'edits'} to {discarded.join(', ')} {discarded.length === 1 ? 'was' : 'were'} discarded. The seats show the file as it is now.
        </p>
      )}
      {listErrors.length > 0 && (
        <p className="mb-3 rounded-md border border-amber-500/40 bg-amber-500/10 px-3 py-2 text-xs text-muted-foreground">{listErrors.join(' ')}</p>
      )}
      <ul className="divide-y divide-border">
        {view.seats.map(seat => {
          const d = drafts.get(seat.name) ?? draftOf(seat);
          const moves = d.provider !== seat.provider;
          const efforts = effortOptions(view, seat, d.provider, d.model);
          const changed = edited(seat, d);
          const set = (next: SeatDraft) => {
            setEdits(e => {
              const current = e.token === key ? e.drafts : new Map<string, SeatDraft>();
              return { token: key, drafts: edited(seat, next) ? withEntry(current, seat.name, next) : without(current, seat.name) };
            });
            setProblems(p => without(p, seat.name));
            setDiscarded([]);
          };
          const problem = problems.get(seat.name);
          return (
            <li key={seat.name} className="py-3 first:pt-0 last:pb-0">
              <div className="grid gap-3 sm:grid-cols-[minmax(0,13rem)_minmax(0,1fr)_minmax(0,8rem)_minmax(0,8rem)_8rem] sm:items-start">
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
                  <Listbox label={`${seat.name} model`} value={modelKey(d.provider, d.model)} options={modelOptions(view, seat, d)} onChange={key => set(retarget(view, seat, d, key))} />
                </Field>
                <Field label="Effort" hint={seat.floor ? `Not below ${seat.floor}` : undefined} error={!listed(view, d.provider, d.model) ? 'BB does not list this model now. Pick another model' : efforts.length ? undefined : 'This model takes no effort at or above the floor'}>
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
                <div className="flex items-center justify-end gap-1.5 sm:pt-5">
                  {changed && <Button size="sm" variant="ghost" aria-label={`Discard ${seat.name}`} disabled={saving !== null} onClick={() => discard(seat.name)}>Discard</Button>}
                  <Button size="sm" variant={changed ? 'primary' : 'outline'} aria-label={`Save ${seat.name}`} disabled={saving !== null || !seatChange(view, seat, d)} onClick={() => { void save(seat, d); }}>
                    {saving === seat.name ? 'Saving…' : 'Save'}
                  </Button>
                </div>
              </div>
              {problem && <div className="mt-3"><Problems problems={problem} /></div>}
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
