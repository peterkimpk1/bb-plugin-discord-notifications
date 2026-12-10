/**
 * What the Seats page offers for one seat, from the Seats view: each provider's models as their own
 * choices, the efforts the seat's floor and the chosen model allow, and on a provider change the
 * registry pool, or a new one for a provider no seat uses yet, and on a provider other than Claude
 * Code and Codex the service tiers BB reports for it (NM-3681). Plain data, so the page and its
 * tests read the same answer.
 */
import { effortChoices, effortShown, FIRST_PROVIDERS, newPoolName, newPoolNameProblem, routeProblems } from '../intake/seat-rules.ts';
import type { SeatsView } from '../rpc.ts';

type Seat = SeatsView['seats'][number];
/**
 * `pool` is empty until one is picked for a provider no other seat uses. A pool the registry does not
 * have is the new one `newPool` offers. `serviceTier` is the seat's stored tier, or null for none; on
 * Claude Code and Codex it is never sent, as they stay on main's tier. `newPool` is the owner naming
 * a new pool: `pool` is then that name, offered or typed, and never a registry pool.
 */
export interface SeatDraft { provider: string; model: string; effort: string | null; pool: string; serviceTier: string | null; newPool?: true; /** Absent: the seat's list as the registry has it. */ fallbacks?: FallbackDraft[] }
/**
 * One entry of the seat's fallback list (FV-42), in order: any model BB lists on any provider it has
 * on, at an effort the model takes, or its model default. `subagents` is carried as the registry has
 * it; the page never edits it.
 */
export interface FallbackDraft { provider: string; model: string; effort: string | null; serviceTier: string | null; subagents: { model: string; effort: string } | null }
export interface ModelOption { value: string; label: string; group: string; detail: string }

const providerIn = (view: SeatsView, id: string) => view.providers.find(p => p.id === id);
export const providerLabel = (view: SeatsView, id: string) => providerIn(view, id)?.label ?? id;

/** A model choice's value: its provider and model, so one model id under two providers is two choices. */
export const modelKey = (provider: string, model: string) => JSON.stringify([provider, model]);
export const fromModelKey = (key: string) => {
  const [provider, model] = JSON.parse(key) as [string, string];
  return { provider, model };
};

export const draftOf = (seat: Seat): SeatDraft => ({
  provider: seat.provider, model: seat.model, effort: seat.effort, pool: seat.pool, serviceTier: seat.serviceTier,
});

/**
 * The tiers a seat on a provider can pick: those BB reports for it now. None on Claude Code and Codex,
 * whose seats stay on main's tier, and none on a provider BB reports no tiers for.
 */
export const tierOptions = (view: SeatsView, provider: string): string[] => FIRST_PROVIDERS.has(provider) ? [] : providerIn(view, provider)?.tiers ?? [];
/** Whether the page shows a tier for the draft: on a provider with tiers, or holding one to clear. */
export const showsTier = (view: SeatsView, d: SeatDraft) => !FIRST_PROVIDERS.has(d.provider) && (tierOptions(view, d.provider).length > 0 || d.serviceTier !== null);
/** Whether the draft's tier can be saved: none, or one BB reports. Always on Claude Code and Codex. */
export const tierValid = (view: SeatsView, d: SeatDraft) => FIRST_PROVIDERS.has(d.provider) || d.serviceTier === null || tierOptions(view, d.provider).includes(d.serviceTier);

const listedModel = (view: SeatsView, provider: string, model: string) => providerIn(view, provider)?.models.find(m => m.model === model);
/**
 * A choice's value in the page's lists: JSON of what it picks, so no name BB, the registry or the
 * owner can write is ever read as another choice (review read 4 of PR #18, findings 1 and 3). An
 * effort is its name, or null for the model default; a pool is `["pool", name]`, a new pool `["new"]`.
 */
export const effortKey = (effort: string | null) => JSON.stringify(effort);
export const effortFromKey = (key: string) => JSON.parse(key) as string | null;
export const poolKey = (pool: string) => JSON.stringify(['pool', pool]);
export const NEW_POOL = JSON.stringify(['new']);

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
export function effortOptions(view: SeatsView, seat: Seat, provider: string, model: string): (string | null)[] {
  const m = listedModel(view, provider, model);
  return m ? effortChoices(provider, view.effortOrder, seat.floor, m) : [];
}

/** Why the draft would leave a route to the seat its model cannot run (`routeProblems`); the server refuses the same. */
export function routeBlockers(view: SeatsView, seat: Seat, d: SeatDraft): string[] {
  const m = listedModel(view, d.provider, d.model);
  if (!m) return [];
  return routeProblems({ name: seat.name, overrides: seat.overrides, subagents: seat.subagents }, d.provider, m, providerIn(view, d.provider)?.models ?? [], view.effortOrder);
}

/**
 * The effort kept when the model changes: the same one when the new model takes it, else the
 * nearest one above it, else the highest the model takes. Empty when it takes none.
 */
export function fitEffort(view: SeatsView, seat: Seat, provider: string, model: string, effort: string | null): string | null {
  const options = effortOptions(view, seat, provider, model);
  if (options.includes(effort)) return effort;
  const rank = (e: string | null) => (e === null ? -1 : view.effortOrder.indexOf(e));
  // `find` and `at` give undefined for none; null is the model default, a choice.
  const above = options.find(e => rank(e) > rank(effort));
  return above !== undefined ? above : options.length ? options[options.length - 1]! : '';
}

export const poolOptions = (view: SeatsView) => view.pools;

/**
 * The new pool the page offers a seat moving to a provider no registry seat uses yet: named for the
 * provider, when that is a pool name the registry does not have. Null otherwise, and for Claude Code
 * and Codex, which are offered the registry's pools only, as before NM-3681. The registry gets it
 * only when the owner picks it and saves.
 */
export function newPool(view: SeatsView, seat: Seat, provider: string): string | null {
  if (!newPoolAllowed(view, seat, provider)) return null;
  const name = newPoolName(provider);
  return name && !view.pools.includes(name) ? name : null;
}

/** Whether a seat moving to `provider` may get a new pool: a provider no registry seat uses, other than Claude Code and Codex. */
export const newPoolAllowed = (view: SeatsView, seat: Seat, provider: string) =>
  !FIRST_PROVIDERS.has(provider) && provider !== seat.provider && !view.seats.some(s => s.provider === provider);


/**
 * Why the draft's new pool name cannot be saved, or null: the writer's check (`newPoolNameProblem`),
 * or no name yet. Null when the draft names no new pool.
 */
export function newPoolProblem(view: SeatsView, d: SeatDraft): string | null {
  if (!d.newPool) return null;
  return d.pool ? newPoolNameProblem(view.pools, d.pool) : 'Name the new pool';
}

/**
 * The pools a seat moving to `provider` can pick: the registry's, then a new pool where one is
 * allowed (`newPoolAllowed`). It shows the name the owner typed, else the one `newPool` offers.
 */
export function poolChoices(view: SeatsView, seat: Seat, d: SeatDraft): { value: string; label: string; detail?: string }[] {
  const offered = newPool(view, seat, d.provider);
  const name = d.newPool && d.pool ? d.pool : offered;
  return [
    ...poolOptions(view).map(p => ({ value: poolKey(p), label: p })),
    ...(newPoolAllowed(view, seat, d.provider) ? [{ value: NEW_POOL, label: name ? `New pool: ${name}` : 'New pool…', detail: 'Added to the routing registry when you save' }] : []),
  ];
}

/** The draft after a pool choice: a registry pool, or a new pool named as offered (or not yet, for the owner to type). */
export function pickPool(view: SeatsView, seat: Seat, d: SeatDraft, value: string): SeatDraft {
  const { newPool: _, ...rest } = d;
  if (value !== NEW_POOL) return { ...rest, pool: (JSON.parse(value) as ['pool', string])[1] };
  return { ...rest, pool: d.newPool ? d.pool : newPool(view, seat, d.provider) ?? '', newPool: true };
}

/**
 * A draft after picking another model: the effort fitted. The pool stays while the provider does;
 * a provider change presets it: the seat's own pool back on its own provider, else the pool that
 * provider's other seats use, else none until the person picks.
 */
export function retarget(view: SeatsView, seat: Seat, draft: SeatDraft, key: string): SeatDraft {
  const { provider, model } = fromModelKey(key);
  const pool = provider === draft.provider ? draft.pool : provider === seat.provider ? seat.pool : providerIn(view, provider)?.seatPool ?? '';
  // The tier stays while the provider does; back on its own provider the seat's own; else none until the owner picks one.
  const serviceTier = provider === draft.provider ? draft.serviceTier : provider === seat.provider ? seat.serviceTier : null;
  return { provider, model, effort: fitEffort(view, seat, provider, model, draft.effort), pool, serviceTier, ...(draft.fallbacks ? { fallbacks: draft.fallbacks } : {}), ...(provider === draft.provider && draft.newPool ? { newPool: true as const } : {}) };
}

/** Every model BB lists on a provider it has on, for a fallback: the entry's own stays on the list, marked, while BB does not list it. */
export function fallbackModelOptions(view: SeatsView, held: { provider: string; model: string } | null): ModelOption[] {
  const out: ModelOption[] = view.providers.flatMap(p => p.models.map(m => ({ value: modelKey(p.id, m.model), label: m.label, group: p.label, detail: m.model })));
  if (held && !out.some(o => o.value === modelKey(held.provider, held.model))) out.unshift({ value: modelKey(held.provider, held.model), label: held.model, group: providerLabel(view, held.provider), detail: 'BB does not list it now' });
  return out;
}

/** The efforts a fallback can take with its model: as for the seat, at or above the seat's floor when the registry sets one. */
export const fallbackEffortOptions = (view: SeatsView, seat: Seat, f: Pick<FallbackDraft, 'provider' | 'model'>) => effortOptions(view, seat, f.provider, f.model);

/** A fallback on another model: the effort kept when the model takes it, else the nearest above, else the highest it takes. The tier goes with a provider change. */
export function retargetFallback(view: SeatsView, seat: Seat, f: FallbackDraft, key: string): FallbackDraft {
  const { provider, model } = fromModelKey(key);
  return { ...f, provider, model, effort: fitEffort(view, seat, provider, model, f.effort), serviceTier: provider === f.provider ? f.serviceTier : null, subagents: provider === f.provider ? f.subagents : null };
}

/** The draft with a new fallback at the end: the first model BB lists, at the seat's effort when it takes it. Unchanged when BB lists none. */
export function addFallback(view: SeatsView, seat: Seat, d: SeatDraft): SeatDraft {
  const first = view.providers.find(p => p.models.length > 0);
  if (!first) return d;
  const model = first.models[0]!.model;
  return { ...d, fallbacks: [...fallbacksOf(seat, d), { provider: first.id, model, effort: fitEffort(view, seat, first.id, model, d.effort ?? 'high'), serviceTier: null, subagents: null }] };
}
/** The draft with fallback `i` (0-based) one place earlier. */
export const raiseFallback = (seat: Seat, d: SeatDraft, i: number): SeatDraft => {
  const list = [...fallbacksOf(seat, d)];
  if (i <= 0 || i >= list.length) return d;
  [list[i - 1], list[i]] = [list[i]!, list[i - 1]!];
  return { ...d, fallbacks: list };
};
export const removeFallback = (seat: Seat, d: SeatDraft, i: number): SeatDraft => ({ ...d, fallbacks: fallbacksOf(seat, d).filter((_, j) => j !== i) });

/** Whether a fallback can be saved: a model BB lists now, an effort it takes, and a tier BB reports or none. */
export function fallbackValid(view: SeatsView, seat: Seat, f: FallbackDraft): boolean {
  return listed(view, f.provider, f.model) && fallbackEffortOptions(view, seat, f).includes(f.effort)
    && (f.serviceTier === null || (!FIRST_PROVIDERS.has(f.provider) && tierOptions(view, f.provider).includes(f.serviceTier)));
}

const sameFallbacks = (a: readonly FallbackDraft[], b: readonly FallbackDraft[]) => JSON.stringify(a) === JSON.stringify(b);
/** The draft's fallback list: its own, or the seat's as the registry has it. */
export const fallbacksOf = (seat: Seat, d: SeatDraft): FallbackDraft[] => d.fallbacks ?? seat.fallbacks.map(f => ({ ...f }));
const sameSeat = (a: SeatDraft, b: SeatDraft) => a.provider === b.provider && a.model === b.model && a.effort === b.effort && a.pool === b.pool && a.serviceTier === b.serviceTier
  && !!a.newPool === !!b.newPool;
export const edited = (seat: Seat, d: SeatDraft) => !sameSeat(draftOf(seat), d) || !sameFallbacks(fallbacksOf(seat, draftOf(seat)), fallbacksOf(seat, d));

/**
 * The change one seat's Save sends, or null unless the draft differs from the file and is valid in
 * full: a model BB lists for its provider now, an effort the seat may take with that model, a
 * registry pool or a new pool the owner named that the writer would take (`newPoolProblem`), which
 * the change then asks for, a tier BB reports
 * or none (`tierValid`), and no route to the seat its model cannot run (`routeBlockers`). The tier is
 * sent only for a provider other than Claude Code and Codex, and only when there is one.
 */
export function seatChange(view: SeatsView, seat: Seat, d: SeatDraft) {
  const fresh = !!d.newPool && newPoolAllowed(view, seat, d.provider) && newPoolProblem(view, d) === null;
  // A draft that keeps the seat's own fields changes only its fallbacks: the seat's own model need not be one BB lists now (FV-42).
  const keeps = sameSeat(draftOf(seat), d);
  const valid = keeps || (listed(view, d.provider, d.model) && effortOptions(view, seat, d.provider, d.model).includes(d.effort) && (fresh || (!d.newPool && view.pools.includes(d.pool)))
    && tierValid(view, d) && routeBlockers(view, seat, d).length === 0);
  const list = fallbacksOf(seat, d);
  const fallbacksChanged = !sameFallbacks(fallbacksOf(seat, draftOf(seat)), list);
  if (!valid || !edited(seat, d) || (fallbacksChanged && !list.every(f => fallbackValid(view, seat, f)))) return null;
  const tier = FIRST_PROVIDERS.has(d.provider) ? null : d.serviceTier;
  const effort = d.effort === null ? { effortMode: 'model-default' as const } : { effort: d.effort };
  const fallbacks = list.map(f => ({
    provider: f.provider, model: f.model, ...(f.effort === null ? { effortMode: 'model-default' as const } : { effort: f.effort }),
    ...(f.serviceTier !== null ? { serviceTier: f.serviceTier } : {}), ...(f.subagents ? { subagents: f.subagents } : {}),
  }));
  return {
    seat: seat.name, provider: d.provider, model: d.model, ...effort, pool: d.pool, ...(fresh ? { newPool: true as const } : {}), ...(tier !== null ? { serviceTier: tier } : {}),
    ...(fallbacksChanged ? { fallbacks } : {}),
  };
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
