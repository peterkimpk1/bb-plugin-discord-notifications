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

type Token = NonNullable<SeatsView['token']>;
export const tokenKey = (token: SeatsView['token']) => token ? JSON.stringify([token.path, token.hash]) : null;

/** The one seat being edited, its draft, and the file it was started on: that file's token. */
export interface SeatEdit { seat: string; token: Token; draft: SeatDraft }

/**
 * The Seats tab's state, kept by the Intake page so leaving the tab loses nothing. One draft at a
 * time. While a save is in flight the tab is read-only; a committed save ends the draft and bumps
 * `loads`, so the tab reads its view from the server again.
 */
export interface SeatsState {
  edit: SeatEdit | null;
  saving: boolean;
  /** Why the last save was refused, and whether the file had changed under it. */
  refused: { problems: string[]; stale: boolean } | null;
  /** The seat whose draft a view of another file discarded, to say so. */
  discarded: string | null;
  loads: number;
}
export const SEATS_START: SeatsState = { edit: null, saving: false, refused: null, discarded: null, loads: 0 };

/** Whether a view shows another file than the one the draft was started on. A view with no file (an error) does not. */
export const otherFile = (view: SeatsView, edit: SeatEdit | null) => !!edit && view.ok && tokenKey(view.token) !== tokenKey(edit.token);
