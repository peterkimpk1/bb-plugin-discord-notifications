/**
 * What the Seats page offers for one seat, from the Seats view: the models BB lists, grouped by
 * provider, the efforts the seat's floor and the chosen model allow, and the provider's service
 * tiers. Plain data, so the page and its tests read the same answer.
 */
import { allowedEfforts } from '../intake/seat-rules.ts';
import type { SeatsView } from '../rpc.ts';

type Seat = SeatsView['seats'][number];
/** `serviceTier` is null for a provider BB reports no tiers for. */
export interface SeatDraft { model: string; effort: string; serviceTier: string | null }
export interface ModelOption { value: string; label: string; group: string; detail: string }

const providerIn = (view: SeatsView, id: string) => view.providers.find(p => p.id === id);
export const providerLabel = (view: SeatsView, id: string) => providerIn(view, id)?.label ?? id;

/** The provider that lists a model, the seat's own first; the seat's own when no provider lists it. */
export function providerOf(view: SeatsView, seat: Seat, model: string): string {
  const order = [seat.provider, ...view.providers.map(p => p.id).filter(id => id !== seat.provider)];
  return order.find(id => providerIn(view, id)?.models.some(m => m.model === model)) ?? seat.provider;
}

/**
 * The models a seat can take: every model BB lists for an available provider with a registry pool.
 * Its current model stays on the list while BB does not list it, so the page can show it.
 */
export function modelOptions(view: SeatsView, seat: Seat): ModelOption[] {
  const out: ModelOption[] = [];
  for (const p of view.providers) {
    if (p.pool === null && p.id !== seat.provider) continue;
    const moves = p.id !== seat.provider;
    for (const m of p.models) {
      out.push({ value: m.model, label: m.label, group: p.label, detail: moves ? `${m.model} · moves the seat to ${p.label}, pool ${p.pool}` : m.model });
    }
  }
  if (!out.some(o => o.value === seat.model)) {
    out.unshift({ value: seat.model, label: seat.model, group: providerLabel(view, seat.provider), detail: 'Current model. BB does not list it now' });
  }
  return out;
}

/** The efforts a seat can take with a model: at or above its floor, and only those BB says the model takes. */
export function effortOptions(view: SeatsView, seat: Seat, model: string): string[] {
  const listed = providerIn(view, providerOf(view, seat, model))?.models.find(m => m.model === model);
  return allowedEfforts(view.effortOrder, seat.floor, listed ? listed.efforts : null);
}

/** The service tiers BB reports for the provider a model runs on; empty when it reports none. */
export const tierOptions = (view: SeatsView, seat: Seat, model: string): string[] => providerIn(view, providerOf(view, seat, model))?.tiers ?? [];

/**
 * The effort kept when the model changes: the same one when the new model takes it, else the
 * nearest one above it, else the highest the model takes. Empty when it takes none.
 */
export function fitEffort(view: SeatsView, seat: Seat, model: string, effort: string): string {
  const options = effortOptions(view, seat, model);
  if (options.includes(effort)) return effort;
  const rank = (e: string) => view.effortOrder.indexOf(e);
  return options.find(e => rank(e) > rank(effort)) ?? options.at(-1) ?? '';
}

/** A draft after picking another model: the effort fitted, the tier back to `default`, or none where the provider has no tiers. */
export function retarget(view: SeatsView, seat: Seat, draft: SeatDraft, model: string): SeatDraft {
  return { model, effort: fitEffort(view, seat, model, draft.effort), serviceTier: tierOptions(view, seat, model).length ? 'default' : null };
}

/** The changes to send: only seats whose model, effort or tier differs from the file. */
export function seatChanges(view: SeatsView, drafts: Record<string, SeatDraft>) {
  return view.seats.flatMap(s => {
    const d = drafts[s.name];
    return d && (d.model !== s.model || d.effort !== s.effort || d.serviceTier !== s.serviceTier)
      ? [{ seat: s.name, model: d.model, effort: d.effort, serviceTier: d.serviceTier }] : [];
  });
}
