/**
 * What the Seats page offers for one seat, from the Seats view: each provider's models as their own
 * choices, the efforts the seat's floor and the chosen model allow, and on a provider change the
 * registry pool. Plain data, so the page and its tests read the same answer.
 */
import { allowedEfforts } from '../intake/seat-rules.ts';
import type { SeatsView } from '../rpc.ts';

type Seat = SeatsView['seats'][number];
/** `pool` is empty until one is picked for a provider no other seat uses. */
export interface SeatDraft { provider: string; model: string; effort: string; pool: string }
export interface ModelOption { value: string; label: string; group: string; detail: string }

const providerIn = (view: SeatsView, id: string) => view.providers.find(p => p.id === id);
export const providerLabel = (view: SeatsView, id: string) => providerIn(view, id)?.label ?? id;

/** A model choice's value: its provider and model, so one model id under two providers is two choices. */
export const modelKey = (provider: string, model: string) => JSON.stringify([provider, model]);
export const fromModelKey = (key: string) => {
  const [provider, model] = JSON.parse(key) as [string, string];
  return { provider, model };
};

export const draftOf = (seat: Seat): SeatDraft => ({ provider: seat.provider, model: seat.model, effort: seat.effort, pool: seat.pool });

const listedModel = (view: SeatsView, provider: string, model: string) => providerIn(view, provider)?.models.find(m => m.model === model);
/** Whether BB lists this model for this provider now. */
export const listed = (view: SeatsView, provider: string, model: string) => !!listedModel(view, provider, model);

/**
 * Every model BB lists for an available provider. The seat's current model, and the model an edit
 * picked, stay on the list while BB does not list them, marked, so the row shows what it holds.
 */
export function modelOptions(view: SeatsView, seat: Seat, draft: SeatDraft = draftOf(seat)): ModelOption[] {
  const out: ModelOption[] = view.providers.flatMap(p => p.models.map(m => ({
    value: modelKey(p.id, m.model), label: m.label, group: p.label,
    detail: p.id === seat.provider ? m.model : `${m.model} · moves the seat to ${p.label}`,
  })));
  for (const [held, detail] of [[seat, 'Current model. BB does not list it now'], [draft, 'Picked. BB does not list it now']] as const) {
    const value = modelKey(held.provider, held.model);
    if (!out.some(o => o.value === value)) out.unshift({ value, label: held.model, group: providerLabel(view, held.provider), detail });
  }
  return out;
}

/**
 * The efforts a seat can take with a provider's model: at or above its floor, and only those BB
 * reports for the model now. None for a model BB does not list.
 */
export function effortOptions(view: SeatsView, seat: Seat, provider: string, model: string): string[] {
  const m = listedModel(view, provider, model);
  return m ? allowedEfforts(view.effortOrder, seat.floor, m.efforts) : [];
}

/**
 * The effort kept when the model changes: the same one when the new model takes it, else the
 * nearest one above it, else the highest the model takes. Empty when it takes none.
 */
export function fitEffort(view: SeatsView, seat: Seat, provider: string, model: string, effort: string): string {
  const options = effortOptions(view, seat, provider, model);
  if (options.includes(effort)) return effort;
  const rank = (e: string) => view.effortOrder.indexOf(e);
  return options.find(e => rank(e) > rank(effort)) ?? options.at(-1) ?? '';
}

export const poolOptions = (view: SeatsView) => view.pools;

/**
 * A draft after picking another model: the effort fitted. The pool stays while the provider does;
 * a provider change presets it: the seat's own pool back on its own provider, else the pool that
 * provider's other seats use, else none until the person picks.
 */
export function retarget(view: SeatsView, seat: Seat, draft: SeatDraft, key: string): SeatDraft {
  const { provider, model } = fromModelKey(key);
  const pool = provider === draft.provider ? draft.pool : provider === seat.provider ? seat.pool : providerIn(view, provider)?.seatPool ?? '';
  return { provider, model, effort: fitEffort(view, seat, provider, model, draft.effort), pool };
}

const same = (a: SeatDraft, b: SeatDraft) => a.provider === b.provider && a.model === b.model && a.effort === b.effort && a.pool === b.pool;
export const edited = (seat: Seat, d: SeatDraft) => !same(draftOf(seat), d);

/**
 * The change one seat's Save sends, or null unless the draft differs from the file and is valid in
 * full: a model BB lists for its provider now, an effort BB reports for that model at or above the
 * seat's floor, and a registry pool.
 */
export function seatChange(view: SeatsView, seat: Seat, d: SeatDraft) {
  const valid = listed(view, d.provider, d.model) && effortOptions(view, seat, d.provider, d.model).includes(d.effort) && view.pools.includes(d.pool);
  return valid && edited(seat, d) ? { seat: seat.name, provider: d.provider, model: d.model, effort: d.effort, pool: d.pool } : null;
}

/**
 * Unsaved edits by seat name, the file they were made on (its token), and the seat whose save is
 * awaiting its reply. A Map, so any seat name is only ever its own key. The Intake page keeps this,
 * so leaving the Seats tab mid-save loses nothing.
 */
export interface SeatEdits { token: string | null; drafts: ReadonlyMap<string, SeatDraft>; saving: string | null }
export const NO_EDITS: SeatEdits = { token: null, drafts: new Map(), saving: null };
export const tokenKey = (token: SeatsView['token']) => token ? JSON.stringify([token.path, token.hash]) : null;

/**
 * The token rule, the one check every use of it goes through: whether the drafts apply to this view.
 * Drafts live only on the file they were made on, so a view with another token (a reload, a refresh,
 * a changed path) does not keep them. A view with no file (an error) does. So does every view while
 * a save is in flight: its reply decides which file the drafts are on.
 */
export const draftsApply = (view: SeatsView, edits: SeatEdits) =>
  !view.ok || edits.saving !== null || edits.drafts.size === 0 || edits.token === tokenKey(view.token);

/** The drafts that apply to this view, and the seats whose drafts it drops, named. */
export function editsFor(view: SeatsView, edits: SeatEdits): { drafts: ReadonlyMap<string, SeatDraft>; dropped: string[] } {
  return draftsApply(view, edits) ? { drafts: edits.drafts, dropped: [] } : { drafts: new Map(), dropped: [...edits.drafts.keys()] };
}

/** A new draft for a seat. While a save is in flight the drafts stay on its file; its reply moves them. */
export function withDraft(view: SeatsView, edits: SeatEdits, seat: Seat, next: SeatDraft): SeatEdits {
  const drafts = new Map(draftsApply(view, edits) ? edits.drafts : []);
  if (edited(seat, next)) drafts.set(seat.name, next);
  else drafts.delete(seat.name);
  return { ...edits, token: edits.saving !== null ? edits.token : tokenKey(view.token), drafts };
}

/**
 * Where the drafts are once a save is answered. A committed save moves the others to the token it
 * wrote: the server writes only over the token it was sent, so that file is theirs plus this save
 * alone. A refusal or an error moves nothing. Either way the save is no longer in flight.
 */
export function afterSave(edits: SeatEdits, seat: string, from: string | null, written: SeatsView['token'] | null): SeatEdits {
  if (!written || edits.token !== from) return { ...edits, saving: null };
  const drafts = new Map(edits.drafts);
  drafts.delete(seat);
  return { token: tokenKey(written), drafts, saving: null };
}
