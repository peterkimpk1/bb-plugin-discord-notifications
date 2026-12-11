/**
 * Where a start runs when its seat cannot (FV-42, NM-3756; Peter: "if they have any AI subscription,
 * it can fill in the seat for them if other seats aren't available"). The seat first, then each entry
 * of its `fallbacks` list in order, then a last resort: the first model BB lists, provider by
 * provider in `LAST_RESORT_PROVIDERS` order and then every other provider BB has in BB's own order.
 *
 * A model is available when:
 * - its provider is on in BB (BB lists it, available, with models);
 * - BB lists the model for it, and the model takes the effort (`effortChoices`, the Seats page's rule);
 * - the provider is signed in on the sender's machine (`system.providerStates`: `ready`);
 * - the provider is not at a usage limit there (`system.usageLimits`: a window at 100% used).
 *
 * A last-resort model runs at the route's effort when it takes it, else at BB's default effort for it,
 * else at its model default when BB lists no efforts for it. An effort the person typed (`effort:`) is
 * theirs, like a typed `model:`: then a fallback or last-resort model runs only if it takes that
 * effort, and at it; one that does not is passed over. Only a provider and model whose ids are
 * plain (`PLAIN_ID`) are picked, since the Started reply and the brief name them.
 *
 * Plain data and no Node imports beyond types: the start gate decides on it in the same turn as the
 * spawn call.
 */
import type { Logins } from '../bot/logins.ts';
import { own } from '../own.ts';
import { startTier } from './brief.ts';
import { atEffort, type Fallback, type Seat } from './registry.ts';
import { effortChoices, type CatalogModel } from './seat-rules.ts';
import type { Catalog } from './seats.ts';

/** The fixed order the last resort tries providers in; any other provider BB has comes after, in BB's order. */
export const LAST_RESORT_PROVIDERS: readonly string[] = ['claude-code', 'codex', 'acp-antigravity'];
/** A provider or model id a reply and a brief may name. */
export const PLAIN_ID = /^[A-Za-z0-9][A-Za-z0-9._:+-]{0,63}$/;

export interface RunTarget { provider: string; model: string; effort: string | null; serviceTier: string | null }
/** What decides availability, read just before the gate: BB's providers and models, and the sender's machine's logins and usage. */
export interface Availability { catalog: Catalog; logins: Logins; overLimit: ReadonlySet<string> }
/** A model that was not available, and why, in fixed words over ids. */
export interface Skip { provider: string; model: string; why: string }
export type RunPick =
  | { ok: true; via: 'seat' | 'fallback' | 'last-resort'; /** 1-based, for a fallback. */ index?: number; run: RunTarget; skipped: Skip[] }
  | { ok: false; skipped: Skip[] };
export interface EffortRules { order: readonly string[]; floor: string | null }

const takes = (provider: string, m: CatalogModel, effort: string | null, rules: EffortRules) => effortChoices(provider, rules.order, rules.floor, m).includes(effort);

/** Why this provider cannot run anything for the sender now, or null. */
function providerDown(a: Availability, provider: string): string | null {
  const entry = own(a.catalog, provider);
  if (!entry || 'error' in entry) return `${provider} is not on in BB`;
  if (a.logins.get(provider)?.status !== 'ready') return `${provider} is not signed in on your machine`;
  if (a.overLimit.has(provider)) return `${provider} is at its usage limit`;
  return null;
}

/** Why this provider, model and effort cannot run now, or null when it can. */
export function unavailableWhy(a: Availability, t: Omit<RunTarget, 'serviceTier'>, rules: EffortRules): string | null {
  const entry = own(a.catalog, t.provider);
  if (!entry || 'error' in entry) return `${t.provider} is not on in BB`;
  const listed = entry.models.find(m => m.model === t.model);
  if (!listed) return `BB does not list ${t.model} for ${t.provider}`;
  if (!takes(t.provider, listed, t.effort, rules)) return `${t.model} does not take ${atEffort(t.effort)}`;
  return providerDown(a, t.provider);
}

/**
 * Why the seat's own model, listed by BB, does not take `effort`; null when it does or when BB does
 * not list it. A seat set to an effort its model does not take is the registry's mistake, not an
 * outage, so the start gate refuses it rather than trying anything else.
 */
export function seatEffortProblem(catalog: Catalog, t: Omit<RunTarget, 'serviceTier'>, rules: EffortRules): string | null {
  const entry = own(catalog, t.provider);
  const listed = entry && 'models' in entry ? entry.models.find(m => m.model === t.model) : undefined;
  return listed && !takes(t.provider, listed, t.effort, rules) ? `${t.model} does not take ${atEffort(t.effort)}` : null;
}

/**
 * Where a start of `seat` runs: `effort` is the route's effort for the seat (the registry's for the
 * work, or a typed one). Every model tried and not available is in `skipped`, in order. `seatOnly`:
 * the seat or nothing (a typed `model:`). `typedEffort`: `effort` was typed, so every model tried
 * runs at it or is passed over.
 */
export function pickRun(seat: Pick<Seat, 'provider' | 'model' | 'serviceTier' | 'fallbacks'>, effort: string | null, a: Availability, rules: EffortRules, o: { seatOnly?: boolean; typedEffort?: boolean } = {}): RunPick {
  const skipped: Skip[] = [];
  const tryTarget = (t: RunTarget) => {
    const why = unavailableWhy(a, t, rules);
    if (why) skipped.push({ provider: t.provider, model: t.model, why });
    return !why;
  };
  const own_ = { provider: seat.provider, model: seat.model, effort, serviceTier: startTier(seat) };
  if (tryTarget(own_)) return { ok: true, via: 'seat', run: own_, skipped };
  if (o.seatOnly) return { ok: false, skipped };
  const list: readonly Fallback[] = seat.fallbacks ?? [];
  for (const [i, f] of list.entries()) {
    const t = { provider: f.provider, model: f.model, effort: o.typedEffort ? effort : f.effort, serviceTier: startTier(f) };
    if (tryTarget(t)) return { ok: true, via: 'fallback', index: i + 1, run: t, skipped };
  }
  const others = Object.keys(a.catalog).filter(p => !LAST_RESORT_PROVIDERS.includes(p));
  for (const provider of [...LAST_RESORT_PROVIDERS, ...others]) {
    const entry = own(a.catalog, provider);
    if (!entry || !PLAIN_ID.test(provider)) continue;
    const down = providerDown(a, provider);
    if (down) { skipped.push({ provider, model: '*', why: down }); continue; }
    if (!('models' in entry)) continue;
    for (const m of entry.models) {
      if (!PLAIN_ID.test(m.model)) continue;
      const at = (o.typedEffort ? [effort] : [effort, m.bbDefault ?? null, null]).find(e => takes(provider, m, e, rules));
      if (at === undefined) { skipped.push({ provider, model: m.model, why: `${m.model} takes no effort this start can use` }); continue; }
      return { ok: true, via: 'last-resort', run: { provider, model: m.model, effort: at, serviceTier: startTier({ provider }) }, skipped };
    }
  }
  return { ok: false, skipped };
}

/**
 * Why a start moved, as the Started reply and the brief say it after "moved to <model> (<effort>)":
 * which step ran it and why the seat could not. Fixed words over ids.
 */
export function movedWhy(pick: Extract<RunPick, { ok: true }>): string | null {
  if (pick.via === 'seat') return null;
  const step = pick.via === 'fallback' ? `as its fallback ${pick.index}` : 'as the first model available on your machine';
  return `${step} because ${pick.skipped[0]!.why}`;
}
