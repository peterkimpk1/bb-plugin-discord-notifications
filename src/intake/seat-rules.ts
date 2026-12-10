/**
 * The rules the Seats page and the server share for picking a seat's effort and pool (NM-3670,
 * NM-3681). Plain data and no Node imports, so the page bundle can use it.
 */

/**
 * A model BB says a provider accepts, with the efforts BB says it takes. `defaultEffort` is BB's
 * name for its default effort, kept only for a model BB lists with no efforts: a seat on it is saved
 * at its model default (`effortChoices`).
 */
export interface CatalogModel {
  model: string; label: string; efforts: string[]; defaultEffort?: string;
  /** BB's default effort for the model, whatever else it lists: what a last-resort start runs at when the route's effort is not one it takes (`fallback.ts`). Never shown on the Seats page. */
  bbDefault?: string;
}

/**
 * The providers seats used before any provider BB adds could take one (NM-3681). Their seats keep
 * exactly what they did on main, on every path: a start always names the standard service tier
 * (`startTier`), an effort the registry does not order is below any floor (`passesFloor`), the
 * efforts offered are the registry's order (`allowedEfforts`), a seat moving to one gets none of
 * the new route checks (`routeProblems`), and a move to one is never offered a new pool (`newPool`).
 * Every other provider follows BB.
 */
export const FIRST_PROVIDERS: ReadonlySet<string> = new Set(['claude-code', 'codex']);

/**
 * How a seat's effort is shown: its name, or "model default" for a seat whose model BB lists with no
 * effort control (`effortMode`, read as null). For people only: never compared, written or sent.
 */
export const effortShown = (effort: string | null) => effort ?? 'model default';

/** Names every JavaScript object already has a meaning for. No seat, work type or new pool may take one. */
export const RESERVED_NAMES: readonly string[] = ['__proto__', 'constructor', 'prototype'];

/**
 * Whether an effort a seat on `provider` takes meets the floor. With no floor, any does. On Claude
 * Code and Codex, main's rule: the effort must be one the registry orders, at or above the floor. On
 * any other provider, one rule (review read 1 of PR #18, finding 2): a name the registry orders must
 * be at or above the floor, and a name it does not order always passes. The reader, the start gate,
 * the Seats page and its save all decide through here.
 */
export function passesFloor(provider: string, order: readonly string[], floor: string | null, effort: string): boolean {
  if (floor === null) return true;
  if (!effort) return false;
  const rank = order.indexOf(effort);
  if (rank < 0) return !FIRST_PROVIDERS.has(provider);
  return rank >= order.indexOf(floor);
}

/**
 * The efforts a seat on `provider` can take with a model BB reports `supported` for. On Claude Code
 * and Codex under a floor, main's rule: the registry's order at or above the floor, and only those
 * the model takes. With no floor (FV-42, Peter: "Every reasoning level is allowed"), and on any
 * other provider: the names BB reports, in BB's order, that pass the floor (`passesFloor`).
 * `supported` null means BB did not say, so only the registry limits it.
 */
export function allowedEfforts(provider: string, order: readonly string[], floor: string | null, supported: readonly string[] | null): string[] {
  if (!supported || (FIRST_PROVIDERS.has(provider) && floor !== null)) {
    const from = floor === null ? 0 : Math.max(0, order.indexOf(floor));
    return order.slice(from).filter(e => !supported || supported.includes(e));
  }
  return supported.filter(e => passesFloor(provider, order, floor, e));
}

/**
 * What a seat can run at with `model`: the efforts `allowedEfforts` gives, by name, or null alone, the
 * model's default, for a model BB lists with no efforts and a default, on a provider other than Claude
 * Code and Codex (review read 3 of PR #18, finding 2). The floor does not apply to the model default.
 * Null is never an effort name, so a real effort called anything stays that effort (read 4, finding 1).
 */
export function effortChoices(provider: string, order: readonly string[], floor: string | null, model: CatalogModel): (string | null)[] {
  if (!FIRST_PROVIDERS.has(provider) && model.efforts.length === 0 && model.defaultEffort) return [null];
  return allowedEfforts(provider, order, floor, model.efforts);
}

/** What else in the registry routes to a seat and depends on its model: the per-work efforts set for work it serves, and its subagents. */
export interface SeatRoutes {
  name: string;
  /** Each work type the seat serves that `effortByWork` sets an effort for, with that work's floor. */
  overrides: { work: string; effort: string; floor: string | null }[];
  subagents: { model: string; effort: string } | null;
}

/**
 * Why moving a seat to `model` on `provider` would leave a route to it that the model cannot run
 * (review read 1 of PR #18, finding 3), as at most two sentences: the per-work efforts the model
 * does not take, by work type, and subagents BB does not list for the provider. A save is refused
 * with them; nothing rewrites or clears what the registry sets. None for a seat moving to Claude
 * Code or Codex, as on main.
 */
export function routeProblems(seat: SeatRoutes, provider: string, model: CatalogModel, models: readonly CatalogModel[], order: readonly string[]): string[] {
  if (FIRST_PROVIDERS.has(provider)) return [];
  const out: string[] = [];
  const takes = (m: CatalogModel, effort: string, floor: string | null) => allowedEfforts(provider, order, floor, m.efforts).includes(effort);
  const misses = seat.overrides.filter(o => !takes(model, o.effort, o.floor));
  if (misses.length) {
    out.push(`seat ${seat.name}: ${misses.map(o => `${model.model} does not take effort ${o.effort}, which effortByWork sets for ${o.work}`).join('; ')}. Change effortByWork in the registry first; the page never rewrites it`);
  }
  const sub = seat.subagents;
  if (sub) {
    const listed = models.find(m => m.model === sub.model);
    if (!listed) out.push(`seat ${seat.name}: it runs subagents on ${sub.model} at effort ${sub.effort}, which BB does not list for ${provider}. Change its subagents in the registry first; the page never rewrites them`);
    else if (!takes(listed, sub.effort, null)) out.push(`seat ${seat.name}: it runs subagents on ${sub.model} at effort ${sub.effort}, which ${sub.model} on ${provider} does not take. Change its subagents in the registry first; the page never rewrites them`);
  }
  return out;
}

const POOL_NAME = /^[a-z0-9](?:[a-z0-9-]{0,38}[a-z0-9])?$/;
/** Why a name cannot be a new pool, or null when it can. Pools the registry already has are not judged here. */
export function poolNameProblem(name: string): string | null {
  if (RESERVED_NAMES.includes(name)) return `pool name ${name} is reserved; ${RESERVED_NAMES.join(', ')} cannot name a pool`;
  if (!POOL_NAME.test(name)) return `pool name ${JSON.stringify(name)} must be 1 to 40 lower-case letters, digits and dashes`;
  return null;
}

/**
 * Why `name` cannot be a new pool next to `pools`, the pools the registry has: the writer's and the
 * Seats page's one check (review read 3 of PR #18, finding 3).
 */
export function newPoolNameProblem(pools: readonly string[], name: string): string | null {
  return poolNameProblem(name) ?? (pools.includes(name) ? `pool ${name} is already in the registry; pick it instead of a new one` : null);
}

/** The name the page offers for a provider's new pool: its id in lower case, dashes for anything else. Null when that is no pool name. */
export function newPoolName(provider: string): string | null {
  const name = provider.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
  return poolNameProblem(name) ? null : name;
}
