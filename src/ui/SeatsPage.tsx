import { useEffect, type Dispatch, type SetStateAction } from 'react';
import type { SeatsView } from '../rpc.ts';
import { useApi } from './api.ts';
import { effortShown } from '../intake/seat-rules.ts';
import { Badge, Button, Card, Field, Icon, Listbox, Problems, TextInput, useToast } from './kit.tsx';
import {
  addFallback, draftOf, fallbacksOf, edited, effortFromKey, effortKey, effortOptions, fallbackEffortOptions, fallbackModelOptions, listed, modelKey, modelOptions, NEW_POOL, newPoolProblem, poolKey, otherFile, pickPool,
  poolChoices, providerLabel, raiseFallback, removeFallback, retarget, retargetFallback, routeBlockers, seatChange, showsTier, tierOptions, tierValid, type SeatDraft, type SeatsState,
} from './seats.ts';

/** A tier choice's value: the tier, or null for none, so no tier name can stand for "none". */
const tierKey = (tier: string | null) => JSON.stringify(tier);

/**
 * Each routing registry seat's model and effort (NM-3670), on any provider BB has (NM-3681). Models
 * are what BB lists for each provider; efforts are what BB reports for the model, stopping at the
 * seat's floor where the registry orders them; a provider change asks for the registry pool, or the
 * owner picks a new one for a provider no seat uses yet. A seat on a provider other than Claude Code
 * and Codex picks its service tier from those BB reports for the provider, or none; Claude Code and
 * Codex seats stay on their standard tier, as before.
 *
 * One seat is edited at a time, and its draft belongs to the file it was started on. While a save is
 * in flight the tab is read-only. A committed save ends the draft and the tab reads its view from
 * the server again. A view of another file discards the draft, and the tab says so. The state lives
 * in the Intake page, so leaving the tab loses nothing.
 */
export function SeatsPage({ view, state: [state, setState], onSaved, onReload }: {
  view: SeatsView; state: [SeatsState, Dispatch<SetStateAction<SeatsState>>]; onSaved: () => void; onReload: () => Promise<void>;
}) {
  const api = useApi();
  const toast = useToast();
  const { saving } = state;
  // While a save is in flight its reply ends or keeps the draft; after it, a view of another file discards it.
  const stray = !saving && otherFile(view, state.edit);
  useEffect(() => {
    if (!stray) return;
    setState(s => !s.saving && s.edit && otherFile(view, s.edit) ? { ...s, edit: null, refused: null, discarded: s.edit.seat } : s);
  }, [stray, view]);
  const edit = stray ? null : state.edit;

  if (!view.ok) {
    return (
      <Card title="Seats" description="Each seat's model and effort, from the routing registry.">
        <Problems problems={[`Routing registry: ${view.error ?? 'not set'}`]} />
        <p className="text-xs text-muted-foreground">Set the routing registry path in plugin settings. Until it can be read, no seat can change and nothing starts from Discord.</p>
      </Card>
    );
  }

  const discard = () => setState(s => s.saving ? s : { ...s, edit: null, refused: null });
  const save = async () => {
    const seat = edit && view.seats.find(s => s.name === edit.seat);
    const change = seat && seatChange(view, seat, edit.draft);
    if (!edit || !change || saving) return;
    setState(s => ({ ...s, saving: true, refused: null }));
    let committed = false;
    try {
      const r = await api.call('seats.save', { token: edit.token, changes: [change] });
      if (r.ok) { committed = true; toast(`Saved ${edit.seat}. The next start uses it.`); }
      else setState(s => ({ ...s, refused: { problems: r.problems, stale: r.stale } }));
    } catch (e) {
      setState(s => ({ ...s, refused: { problems: [`The save got no answer (${e instanceof Error ? e.message : String(e)}). Reload the registry to see whether it was written.`], stale: true } }));
    } finally {
      // A committed save ends the draft, and the tab reads its view from the server again.
      setState(s => committed ? { ...s, edit: null, saving: false, refused: null, loads: s.loads + 1 } : { ...s, saving: false });
      if (committed) onSaved();
    }
  };
  const listErrors = view.providers.filter(p => p.error).map(p => `${p.error}. A seat on it cannot be saved until it moves to another provider.`);

  return (
    <Card title="Seats" description="Each seat's model and effort, one seat at a time. The next run started from Discord uses what you save; a run already started keeps its model.">
      {saving && edit && (
        <p role="status" className="mb-3 rounded-md border border-border px-3 py-2 text-xs text-muted-foreground">Saving {edit.seat}… The seats are read-only until BB answers.</p>
      )}
      {state.refused?.stale && (
        <div className="mb-3 flex items-center justify-between gap-3 rounded-md border border-border px-3 py-2 text-xs text-muted-foreground">
          The routing registry changed since this page read it.
          <Button size="sm" onClick={() => { void onReload(); }}><Icon name="undo" className="size-3.5" />Reload the registry</Button>
        </div>
      )}
      {state.discarded && (
        <p role="status" className="mb-3 rounded-md border border-amber-500/40 bg-amber-500/10 px-3 py-2 text-xs text-muted-foreground">
          The routing file changed since you started editing {state.discarded}, so that unsaved edit was discarded. The seats show the file as it is now.
        </p>
      )}
      {listErrors.length > 0 && (
        <p className="mb-3 rounded-md border border-amber-500/40 bg-amber-500/10 px-3 py-2 text-xs text-muted-foreground">{listErrors.join(' ')}</p>
      )}
      <ul className="divide-y divide-border">
        {view.seats.map(seat => {
          const mine = edit?.seat === seat.name;
          const d = mine ? edit.draft : draftOf(seat);
          const locked = saving || (!!edit && !mine);
          const moves = d.provider !== seat.provider;
          const efforts = effortOptions(view, seat, d.provider, d.model);
          // BB's own effort names the registry's order leaves out: the floor does not rank them.
          const unranked = efforts.some(e => e !== null && !view.effortOrder.includes(e));
          // BB lists the model with no effort control: it runs at BB's default for it.
          const modelDefault = efforts.length === 1 && efforts[0] === null;
          const poolProblem = newPoolProblem(view, d);
          const blocked = mine ? routeBlockers(view, seat, d) : [];
          const changed = mine && edited(seat, d);
          const set = (next: SeatDraft) => setState(s => {
            // A draft of another file is no draft here: its discard is on its way.
            const current = s.edit && !otherFile(view, s.edit) ? s.edit : null;
            if (s.saving || (current && current.seat !== seat.name)) return s;
            const token = current?.token ?? view.token!;
            return { ...s, edit: edited(seat, next) ? { seat: seat.name, token, draft: next } : null, refused: null, discarded: null };
          });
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
                  {edit && !mine && !saving && <p className="mt-1 text-xs text-muted-foreground">Save or discard {edit.seat} first.</p>}
                </div>
                <Field label="Model" hint={moves ? `Moves to ${providerLabel(view, d.provider)}` : undefined}>
                  <Listbox label={`${seat.name} model`} disabled={locked} value={modelKey(d.provider, d.model)} options={modelOptions(view, seat, d)} onChange={key => set(retarget(view, seat, d, key))} />
                </Field>
                <Field label="Effort" hint={modelDefault ? 'BB lists no effort setting for this model; it runs at its default' : unranked ? `BB's names for this model${seat.floor ? `; ranked ones not below ${seat.floor}` : ''}` : seat.floor ? `Not below ${seat.floor}` : undefined} error={!listed(view, d.provider, d.model) ? 'BB does not list this model now. Pick another model' : efforts.length ? undefined : 'This model takes no effort at or above the floor'}>
                  <Listbox
                    label={`${seat.name} effort`} disabled={locked} value={efforts.includes(d.effort) ? effortKey(d.effort) : ''} invalid={!efforts.includes(d.effort)}
                    options={efforts.map(e => ({ value: effortKey(e), label: effortShown(e) }))}
                    onChange={key => set({ ...d, effort: effortFromKey(key) })}
                  />
                </Field>
                <div className="grid min-w-0 gap-3">
                  {moves ? (
                    <Field label="Pool" hint="The usage pool its runs count against" error={d.pool || d.newPool ? undefined : 'Pick a pool'}>
                      <Listbox
                        label={`${seat.name} pool`} disabled={locked} value={d.newPool ? NEW_POOL : view.pools.includes(d.pool) ? poolKey(d.pool) : ''} invalid={!d.pool || !!poolProblem}
                        options={poolChoices(view, seat, d)} onChange={value => set(pickPool(view, seat, d, value))}
                      />
                    </Field>
                  ) : (
                    <div className="min-w-0">
                      <span className="text-xs font-medium text-muted-foreground">Pool</span>
                      <p className="mt-1.5 truncate text-sm">{seat.pool}</p>
                    </div>
                  )}
                  {moves && d.newPool && (
                    <Field label="New pool name" hint="Lower-case letters, digits and dashes" error={poolProblem ?? undefined}>
                      <TextInput
                        aria-label={`${seat.name} new pool`} disabled={locked} value={d.pool} invalid={!!poolProblem} spellCheck={false}
                        onChange={e => set({ ...d, pool: e.currentTarget.value, newPool: true })}
                      />
                    </Field>
                  )}
                  {showsTier(view, d) && (
                    <Field label="Tier" error={tierValid(view, d) ? undefined : `BB no longer reports service tier ${d.serviceTier} for ${providerLabel(view, d.provider)}. Pick one it reports`}>
                      <Listbox
                        label={`${seat.name} tier`} disabled={locked} value={tierValid(view, d) ? tierKey(d.serviceTier) : ''} invalid={!tierValid(view, d)}
                        options={[{ value: tierKey(null), label: 'No tier' }, ...tierOptions(view, d.provider).map(t => ({ value: tierKey(t), label: t }))]}
                        onChange={key => set({ ...d, serviceTier: JSON.parse(key) as string | null })}
                      />
                    </Field>
                  )}
                </div>
                <div className="flex items-center justify-end gap-1.5 sm:pt-5">
                  {changed && <Button size="sm" variant="ghost" aria-label={`Discard ${seat.name}`} disabled={saving} onClick={discard}>Discard</Button>}
                  <Button size="sm" variant={changed ? 'primary' : 'outline'} aria-label={`Save ${seat.name}`} disabled={saving || !mine || !seatChange(view, seat, d)} onClick={() => { void save(); }}>
                    {saving && mine ? 'Saving…' : 'Save'}
                  </Button>
                </div>
              </div>
              <div className="mt-3 grid gap-2 sm:pl-[13rem]">
                <span className="text-xs font-medium text-muted-foreground">Fallbacks</span>
                {fallbacksOf(seat, d).length === 0 && <p className="text-xs text-muted-foreground">None. When this seat cannot run, a start takes the first model BB lists for a provider you are signed in to.</p>}
                {fallbacksOf(seat, d).map((f, i) => {
                  const n = i + 1;
                  const fEfforts = fallbackEffortOptions(view, seat, f);
                  return (
                    <div key={i} className="grid gap-2 sm:grid-cols-[2rem_minmax(0,1fr)_minmax(0,8rem)_auto] sm:items-center">
                      <span className="text-xs text-muted-foreground">{n}.</span>
                      <Listbox label={`${seat.name} fallback ${n} model`} disabled={locked} value={modelKey(f.provider, f.model)} options={fallbackModelOptions(view, f)}
                        onChange={key => set({ ...d, fallbacks: fallbacksOf(seat, d).map((x, j) => (j === i ? retargetFallback(view, seat, x, key) : x)) })} />
                      <Listbox label={`${seat.name} fallback ${n} effort`} disabled={locked} value={fEfforts.includes(f.effort) ? effortKey(f.effort) : ''} invalid={!fEfforts.includes(f.effort)}
                        options={fEfforts.map(e => ({ value: effortKey(e), label: effortShown(e) }))}
                        onChange={key => set({ ...d, fallbacks: fallbacksOf(seat, d).map((x, j) => (j === i ? { ...x, effort: effortFromKey(key) } : x)) })} />
                      <div className="flex items-center gap-1">
                        <Button size="sm" variant="ghost" aria-label={`Move ${seat.name} fallback ${n} up`} disabled={locked || i === 0} onClick={() => set(raiseFallback(seat, d, i))}>Up</Button>
                        <Button size="sm" variant="ghost" aria-label={`Remove ${seat.name} fallback ${n}`} disabled={locked} onClick={() => set(removeFallback(seat, d, i))}>Remove</Button>
                      </div>
                      {!listed(view, f.provider, f.model) && <p className="text-xs text-destructive sm:col-start-2">BB does not list this model now. Pick another model</p>}
                      {f.subagents && <p className="text-xs text-muted-foreground sm:col-start-2">Fallback {n}: subagents {f.subagents.model} · {f.subagents.effort}</p>}
                    </div>
                  );
                })}
                <div>
                  <Button size="sm" variant="outline" aria-label={`Add a fallback to ${seat.name}`} disabled={locked || !view.providers.some(p => p.models.length > 0)} onClick={() => set(addFallback(view, seat, d))}>Add fallback</Button>
                </div>
              </div>
              {blocked.length > 0 && <div className="mt-3"><Problems problems={blocked} /></div>}
              {mine && state.refused && <div className="mt-3"><Problems problems={state.refused.problems} /></div>}
            </li>
          );
        })}
      </ul>
      <p className="mt-3 border-t border-border pt-3 text-xs text-muted-foreground">
        Saved to <span className="font-mono">{view.path}</span>, with the file as it was kept beside it. A start tries the seat, then its fallbacks in order, then the first model BB lists for a provider you are signed in to. Models and efforts are the ones BB lists for each provider and model; efforts the registry orders never go below its floor ({view.effortFloor ?? 'none'}). A Claude Code or Codex seat runs on its standard service tier; a seat on another provider runs on the tier picked here from BB's, or none, and BB is not asked again when it starts.
      </p>
    </Card>
  );
}
