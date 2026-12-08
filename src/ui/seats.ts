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

/** Every model BB lists for an available provider. The seat's current model stays on the list while BB does not list it. */
export function modelOptions(view: SeatsView, seat: Seat): ModelOption[] {
  const out: ModelOption[] = view.providers.flatMap(p => p.models.map(m => ({
    value: modelKey(p.id, m.model), label: m.label, group: p.label,
    detail: p.id === seat.provider ? m.model : `${m.model} · moves the seat to ${p.label}`,
  })));
  if (!out.some(o => o.value === modelKey(seat.provider, seat.model))) {
    out.unshift({ value: modelKey(seat.provider, seat.model), label: seat.model, group: providerLabel(view, seat.provider), detail: 'Current model. BB does not list it now' });
  }
  return out;
}

/** The efforts a seat can take with a provider's model: at or above its floor, and only those BB says the model takes. */
export function effortOptions(view: SeatsView, seat: Seat, provider: string, model: string): string[] {
  const listed = providerIn(view, provider)?.models.find(m => m.model === model);
  return allowedEfforts(view.effortOrder, seat.floor, listed ? listed.efforts : null);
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
 * full: a model, an effort that model takes at or above the seat's floor, and a registry pool.
 */
export function seatChange(view: SeatsView, seat: Seat, d: SeatDraft) {
  const valid = d.model !== '' && effortOptions(view, seat, d.provider, d.model).includes(d.effort) && view.pools.includes(d.pool);
  return valid && edited(seat, d) ? { seat: seat.name, provider: d.provider, model: d.model, effort: d.effort, pool: d.pool } : null;
}

/** An unsaved edit to one seat: the seat as the file had it when the edit began, and the edit. */
export interface SeatEdit { base: SeatDraft; draft: SeatDraft }
/** Unsaved edits by seat name. A Map, so any seat name is only ever its own key. */
export type SeatEdits = ReadonlyMap<string, SeatEdit>;

/**
 * The edits that still apply to this view. An edit is kept only while its seat is in the file as it
 * was when the edit began; any other is dropped and named, never carried onto a newer file.
 */
export function carryEdits(view: SeatsView, edits: SeatEdits): { kept: SeatEdits; dropped: string[] } {
  const kept = new Map<string, SeatEdit>();
  const dropped: string[] = [];
  for (const [name, edit] of edits) {
    const seat = view.seats.find(s => s.name === name);
    if (seat && same(draftOf(seat), edit.base)) kept.set(name, edit);
    else dropped.push(name);
  }
  return { kept, dropped };
}
