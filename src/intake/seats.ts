/**
 * Switching a seat's model and effort in the routing registry (NM-3670), on any provider BB has
 * (NM-3681). The page offers only models BB reports for a provider BB has, the efforts BB reports for
 * the model (at or above the seat's floor where the registry orders them), and on a provider change
 * the registry's pools, or a new pool the owner picks for a provider no seat uses yet; this module
 * checks the same again. A Claude Code or Codex seat is saved on the standard tier Discord starts pin
 * (`SERVICE_TIER`), or none where BB reports no tiers, as on main. A seat on any other provider is
 * saved with the tier the owner picked from those BB reports for the provider, or none.
 * A save rewrites the file the page read, and only that file with those bytes, through a rename, with
 * the old file kept beside it as a hard link, then reads the result back with the starts path's reader.
 */
import { createHash, randomUUID } from 'node:crypto';
import { closeSync, fsyncSync, linkSync, openSync, readFileSync, realpathSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import type { BbPluginApi } from '@get-bb/plugin-sdk';
import { bounded } from '../lifecycle.ts';
import { own } from '../own.ts';
import type { SeatsView } from '../rpc.ts';
import { SERVICE_TIER } from './brief.ts';
import { floorFor, parseRegistry, readRegistryFile, RegistryError, seatFloorOf, type Registry } from './registry.ts';
import { allowedEfforts, effortChoices, FIRST_PROVIDERS, newPoolNameProblem, passesFloor, routeProblems, type CatalogModel, type SeatRoutes } from './seat-rules.ts';

/** A provider BB has, with its models and service tiers, or why it is unavailable. */
export type ProviderEntry = { label: string; models: CatalogModel[]; tiers: string[] } | { label: string; error: string };
/** Every provider BB has, by id. A provider not in it is one BB does not have. */
export type Catalog = Record<string, ProviderEntry>;
/**
 * Exactly what the person picked: the provider and its model, the effort, and the registry pool.
 * `newPool` is the owner asking for `pool` to be added to the registry; without it, a pool the
 * registry does not have is refused. A change names an `effort`, or `effortMode: "model-default"`
 * for a model BB lists with no effort control, never both (review read 4 of PR #18, finding 1).
 */
export interface SeatChange { seat: string; provider: string; model: string; effort?: string; effortMode?: 'model-default'; pool: string; newPool?: true; serviceTier?: string; fallbacks?: FallbackChange[] }
/**
 * One entry of the fallback list a change sets for its seat (FV-42), in order. Like a seat it names
 * an effort or the model default, one of them. `subagents` is sent back as the view gave it: the page
 * never edits it. A change without `fallbacks` leaves the seat's list as it is.
 */
export interface FallbackChange { provider: string; model: string; effort?: string; effortMode?: 'model-default'; serviceTier?: string; subagents?: false | { model: string; effort: string } }
/** What the page read: the file's real path and its content hash. A save writes only that file with those bytes. */
export interface SeatsToken { path: string; hash: string }

export const registryHash = (text: string) => createHash('sha256').update(text).digest('hex');

/** The longest BB may take to list its providers, or one provider's models. */
const BB_MS = 10_000;
const unavailable = (id: string, why: string) => `${id} is unavailable: ${why}`;

/**
 * BB's providers and each one's models, asked of BB now. An answer that is not for the provider asked
 * about (BB answers for a provider it no longer has with another's models) makes it unavailable.
 */
export async function catalogFrom(providers: Pick<BbPluginApi['sdk']['providers'], 'models' | 'list'>, signal?: AbortSignal): Promise<Catalog> {
  const listed = await bounded(providers.list(signal ? { signal } : {}), signal, BB_MS);
  const entries = await Promise.all(listed.map(async (p): Promise<[string, ProviderEntry]> => {
    const label = p.displayName || p.id;
    if (!p.available) return [p.id, { label, error: unavailable(p.id, 'BB has it turned off') }];
    try {
      const r = await bounded(providers.models({ providerId: p.id, ...(signal ? { signal } : {}) }), signal, BB_MS);
      if (!r.providers.some(x => x.id === p.id) || r.modelLoadError && r.modelLoadError.providerId !== p.id
        || r.models.some(m => m.routeProviderId !== undefined && m.routeProviderId !== p.id)) {
        return [p.id, { label, error: unavailable(p.id, 'BB answered with another provider\'s models') }];
      }
      if (!r.models.length && r.modelLoadError) return [p.id, { label, error: unavailable(p.id, `BB could not list its models (${r.modelLoadError.code})`) }];
      return [p.id, {
        label, tiers: (p.serviceTiers ?? []).map(t => t.id),
        models: r.models.map(m => {
          const efforts = m.supportedReasoningEfforts.map(e => e.reasoningEffort);
          // BB's default is kept only for a model with no efforts: a seat on it runs at that default.
          const fallback = efforts.length === 0 && typeof m.defaultReasoningEffort === 'string' && m.defaultReasoningEffort ? { defaultEffort: m.defaultReasoningEffort } : {};
          const bbDefault = typeof m.defaultReasoningEffort === 'string' && m.defaultReasoningEffort ? { bbDefault: m.defaultReasoningEffort } : {};
          return { model: m.model, label: m.displayName || m.model, efforts, ...fallback, ...bbDefault };
        }),
      }];
    } catch (e) {
      if (signal?.aborted) throw e;
      return [p.id, { label, error: unavailable(p.id, 'BB did not list its models') }];
    }
  }));
  return Object.fromEntries(entries);
}

/** The pool a provider's seats in the registry share, to preset on a provider change; null when none uses it or they differ. */
export function seatPool(reg: Registry, provider: string): string | null {
  const pools = new Set(Object.values(reg.seats).filter(x => x.provider === provider).map(x => x.pool));
  return pools.size === 1 ? [...pools][0]! : null;
}

/** The lowest effort a seat may take: the highest floor among the registry's and those of the work types it serves. */
export const seatFloor = seatFloorOf;

/** What routes to a seat besides its own effort and depends on its model: per-work efforts for its work types, and its subagents. */
export function seatRoutes(reg: Registry, seat: string): SeatRoutes {
  const overrides = Object.entries(reg.work).filter(([, seats]) => seats.includes(seat)).flatMap(([work]) => {
    const effort = own(reg.effortByWork, work);
    return effort === undefined ? [] : [{ work, effort, floor: floorFor(reg, work) }];
  });
  const sub = own(reg.seats, seat)?.subagents;
  return { name: seat, overrides, subagents: sub ? { model: sub.model, effort: sub.effort } : null };
}

const available = (catalog: Catalog, provider: string) => {
  const entry = own(catalog, provider);
  return entry && 'models' in entry ? entry : null;
};

/**
 * Number tokens in a JSON text whose value would change, or whose text would, through a parse and a
 * stringify: a save normalises the file's formatting, never its values.
 */
export function unsafeNumbers(text: string): string[] {
  const out: string[] = [];
  const number = /-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?/y;
  for (let i = 0; i < text.length;) {
    const c = text[i]!;
    if (c === '"') {
      for (i++; i < text.length && text[i] !== '"'; i++) if (text[i] === '\\') i++;
      i++;
    } else if (c === '-' || (c >= '0' && c <= '9')) {
      number.lastIndex = i;
      const token = number.exec(text)?.[0] ?? c;
      if (JSON.stringify(JSON.parse(token)) !== token) out.push(token);
      i += token.length;
    } else i++;
  }
  return out;
}

/**
 * Why a change cannot have its service tier, or null. Claude Code and Codex keep main's tier, so a
 * change names none for them. Any other provider takes only a tier BB reports for it now: a start
 * sends the stored tier as it is and asks BB nothing (review read 2 of PR #18).
 */
function serviceTierProblem(c: SeatChange, tiers: readonly string[]): string | null {
  if (c.serviceTier === undefined) return null;
  if (FIRST_PROVIDERS.has(c.provider)) return `seat ${c.seat}: ${c.provider} runs on its standard tier; a save names no tier for it`;
  if (!tiers.includes(c.serviceTier)) return `seat ${c.seat}: BB reports no service tier ${c.serviceTier} for ${c.provider} (it reports ${tiers.join(', ') || 'none'})`;
  return null;
}

/**
 * Why a change cannot add its pool, or null. A new pool is only for a seat moving to a provider no
 * registry seat uses yet, other than Claude Code and Codex, under a pool name no table refuses that
 * the registry, with this batch's other changes, does not have.
 */
function newPoolProblem(reg: Registry, next: Record<string, any>, from: string, c: SeatChange): string | null {
  if (c.provider === from) return `seat ${c.seat}: a new pool is only for a seat moving to another provider`;
  if (FIRST_PROVIDERS.has(c.provider)) return `seat ${c.seat}: ${c.provider} takes one of the registry's pools, never a new one`;
  const user = Object.entries(reg.seats).find(([, s]) => s.provider === c.provider);
  if (user) return `seat ${c.seat}: ${c.provider} already has a seat in pool ${user[1].pool}; pick a registry pool`;
  const bad = newPoolNameProblem(Object.keys(next.pools), c.pool);
  return bad && `seat ${c.seat}: ${bad}`;
}

/** Whether a change names exactly the seat's own provider, model, effort, pool and tier. */
function keepsSeat(seat: Registry['seats'][string], c: SeatChange): boolean {
  const effort = c.effortMode === 'model-default' ? seat.effort === null : c.effort !== undefined && c.effort === seat.effort;
  const tier = FIRST_PROVIDERS.has(c.provider) ? c.serviceTier === undefined : c.serviceTier === seat.serviceTier;
  return c.provider === seat.provider && c.model === seat.model && effort && c.pool === seat.pool && !c.newPool && tier;
}

/**
 * Why a seat's new fallback list cannot be saved: each entry is checked as a seat is, against what BB
 * lists now. The provider is one BB has on, the model one BB lists for it, the effort one the model
 * takes at or above the seat's floor when the registry sets one, or the model default for a model BB
 * lists with no effort control, a tier BB reports for a provider other than Claude Code and Codex, and
 * no Codex subagents.
 */
function fallbackListProblems(reg: Registry, seat: string, list: readonly FallbackChange[], catalog: Catalog): string[] {
  const floor = seatFloorOf(reg, seat);
  return list.flatMap((f, i): string[] => {
    const at = `seat ${seat}: fallback ${i + 1}`;
    const entry = available(catalog, f.provider);
    if (!entry) {
      const known = own(catalog, f.provider);
      return [`${at}: ${known && 'error' in known ? known.error : unavailable(f.provider, 'BB does not have it')}`];
    }
    const listed = entry.models.find(m => m.model === f.model);
    if (!listed) return [`${at}: ${f.model} is not a model BB lists for ${f.provider}`];
    if ((f.effort === undefined) === (f.effortMode === undefined)) return [`${at}: name an effort or the model default, one of them`];
    if (f.effort === undefined) {
      if (!effortChoices(f.provider, reg.effortOrder, floor, listed).includes(null)) return [`${at}: BB lists effort settings for ${f.model}; pick one of them`];
    } else {
      if (!passesFloor(f.provider, reg.effortOrder, floor, f.effort)) return [`${at}: effort ${f.effort} is below its floor ${floor}`];
      if (!allowedEfforts(f.provider, reg.effortOrder, floor, listed.efforts).includes(f.effort)) return [`${at}: ${f.model} does not take effort ${f.effort}`];
    }
    if (f.serviceTier !== undefined) {
      if (FIRST_PROVIDERS.has(f.provider)) return [`${at}: ${f.provider} runs on its standard tier; a save names no tier for it`];
      if (!entry.tiers.includes(f.serviceTier)) return [`${at}: BB reports no service tier ${f.serviceTier} for ${f.provider} (it reports ${entry.tiers.join(', ') || 'none'})`];
    }
    if (f.subagents && f.provider === 'codex') return [`${at}: a Codex fallback cannot run subagents`];
    return [];
  });
}

/** A checked fallback as the registry stores it: at the model default, `effort` keeps BB's name for it, as a seat's does. */
function fallbackJson(f: FallbackChange, catalog: Catalog): Record<string, unknown> {
  const listed = available(catalog, f.provider)!.models.find(m => m.model === f.model)!;
  return {
    provider: f.provider, model: f.model,
    ...(f.effortMode ? { effort: listed.defaultEffort, effortMode: f.effortMode } : { effort: f.effort }),
    ...(f.serviceTier !== undefined ? { serviceTier: f.serviceTier } : {}),
    ...(f.subagents ? { subagents: f.subagents } : {}),
  };
}

/**
 * Applies the changes to the registry's own JSON, keeping every key the reader does not know, and
 * re-reads the result with the starts path's reader. Each seat gets exactly the provider and model
 * picked, when BB lists that model for that provider, an effort its floor and the model allow, and a
 * pool the registry has, or a new one the change asks for (`newPoolProblem`).
 */
export function applySeatChanges(raw: unknown, changes: readonly SeatChange[], catalog: Catalog):
  { ok: true; raw: Record<string, any>; registry: Registry } | { ok: false; problems: string[] } {
  let reg: Registry;
  try { reg = parseRegistry(raw); } catch (e) { return { ok: false, problems: [e instanceof Error ? e.message : String(e)] }; }
  const next = structuredClone(raw) as Record<string, any>;
  const rank = (effort: string) => reg.effortOrder.indexOf(effort);
  const problems: string[] = [];
  const seen = new Set<string>();
  for (const c of changes) {
    if (seen.has(c.seat)) { problems.push(`seat ${c.seat} is changed twice`); continue; }
    seen.add(c.seat);
    const seat = own(reg.seats, c.seat);
    if (!seat) { problems.push(`seat ${c.seat} is not in the registry`); continue; }
    if (c.fallbacks !== undefined) {
      const why = fallbackListProblems(reg, c.seat, c.fallbacks, catalog);
      if (why.length) { problems.push(...why); continue; }
      const out = next.seats[c.seat] as Record<string, unknown>;
      if (c.fallbacks.length) out.fallbacks = c.fallbacks.map(f => fallbackJson(f, catalog));
      else delete out.fallbacks;
      // A change that keeps the seat's own fields sets only its list: a seat whose provider BB has off
      // can still be given somewhere to fall back to.
      if (keepsSeat(seat, c)) continue;
    }
    const entry = available(catalog, c.provider);
    if (!entry) {
      const known = own(catalog, c.provider);
      problems.push(`seat ${c.seat}: ${known && 'error' in known ? known.error : unavailable(c.provider, 'BB does not have it')}`);
      continue;
    }
    const listed = entry.models.find(m => m.model === c.model);
    // Only a model BB lists now, even the seat's own: its efforts are what BB reports for it.
    if (!listed) { problems.push(`${c.model} is not a model BB lists for ${c.provider}`); continue; }
    const floor = seatFloor(reg, c.seat);
    const effort = c.effort;
    if ((effort === undefined) === (c.effortMode === undefined)) { problems.push(`seat ${c.seat}: name an effort or the model default, one of them`); continue; }
    if (effort === undefined) {
      // A model with no effort control: its default, at any floor, only off Claude Code and Codex.
      if (FIRST_PROVIDERS.has(c.provider)) { problems.push(`seat ${c.seat}: ${c.provider} runs at an effort the registry orders; it has no model default`); continue; }
      if (!effortChoices(c.provider, reg.effortOrder, floor, listed).includes(null)) { problems.push(`seat ${c.seat}: BB lists effort settings for ${c.model}; pick one of them`); continue; }
    } else if (FIRST_PROVIDERS.has(c.provider) && floor !== null) {
      // Main's checks, in main's words. With no floor, any effort BB lists for the model (FV-42).
      if (rank(effort) < 0) { problems.push(`${effort} is not an effort in the registry (${reg.effortOrder.join(', ')})`); continue; }
      if (floor && rank(effort) < rank(floor)) { problems.push(`seat ${c.seat}: effort ${effort} is below its floor ${floor}`); continue; }
    } else {
      if (!listed.efforts.includes(effort)) { problems.push(`${c.model} does not take effort ${effort}`); continue; }
      if (!passesFloor(c.provider, reg.effortOrder, floor, effort)) { problems.push(`seat ${c.seat}: effort ${effort} is below its floor ${floor}`); continue; }
    }
    if (effort !== undefined && !allowedEfforts(c.provider, reg.effortOrder, floor, listed.efforts).includes(effort)) { problems.push(`${c.model} does not take effort ${effort}`); continue; }
    const tierProblem = serviceTierProblem(c, entry.tiers);
    if (tierProblem) { problems.push(tierProblem); continue; }
    if (c.newPool) {
      const why = newPoolProblem(reg, next, seat.provider, c);
      if (why) { problems.push(why); continue; }
      next.pools[c.pool] = `${c.provider} usage, added on the Seats page`;
    } else if (own(reg.pools, c.pool) === undefined) { problems.push(`pool ${c.pool} is not in the registry (${Object.keys(reg.pools).join(', ')})`); continue; }
    const blocked = routeProblems(seatRoutes(reg, c.seat), c.provider, listed, entry.models, reg.effortOrder);
    if (blocked.length) { problems.push(...blocked); continue; }
    const out = next.seats[c.seat] as Record<string, unknown>;
    out.provider = c.provider;
    out.model = c.model;
    // At the model default, `effort` keeps BB's name for it, for tools that read every seat's effort; this plugin reads the mode.
    if (c.effortMode !== undefined) Object.assign(out, { effort: listed.defaultEffort, effortMode: c.effortMode });
    else { out.effort = c.effort; delete out.effortMode; }
    out.pool = c.pool;
    const tier = FIRST_PROVIDERS.has(c.provider) ? (entry.tiers.length ? SERVICE_TIER : undefined) : c.serviceTier;
    if (tier !== undefined) out.serviceTier = tier;
    else delete out.serviceTier;
  }
  if (problems.length) return { ok: false, problems };
  try { return { ok: true, raw: next, registry: parseRegistry(next) }; }
  catch (e) { return { ok: false, problems: [e instanceof Error ? e.message : String(e)] }; }
}

/** The token for the file a path names now: its real path and its content's hash. */
export function readToken(path: string): SeatsToken {
  const real = realpathSync(path);
  return { path: real, hash: registryHash(readFileSync(real, 'utf8')) };
}

export type WriteResult = { ok: true; token: SeatsToken; backup: string } | { ok: false; stale: boolean; problems: string[] };

const CHANGED = 'The routing registry changed since this page read it. Reload the seats and try again.';
const ELSEWHERE = 'The routing registry path now names another file than the one this page read. Reload the seats and try again.';
const sameFile = (a: string, b: string) => {
  const x = statSync(a);
  const y = statSync(b);
  return x.ino === y.ino && x.dev === y.dev;
};

/**
 * Rewrites the registry with the changes, only when `path` still names the file the token names and
 * that file still has the token's hash. The new file is written beside it and read back with the
 * starts path's reader. The old file is hard-linked as `<name>.bak-<UTC time>`; right before the
 * rename, the link must still have the token's hash and the path still name that same file, or the
 * save is refused and the link removed. A refused save writes nothing. `beforeCheck` is for tests: an
 * edit landing there is one the last check has to catch.
 */
export function writeSeats(path: string, request: { token: SeatsToken; changes: readonly SeatChange[] }, catalog: Catalog, now = new Date(), beforeCheck?: () => void): WriteResult {
  const { token } = request;
  let read: ReturnType<typeof readRegistryFile>;
  try {
    if (realpathSync(path) !== token.path) return { ok: false, stale: true, problems: [ELSEWHERE] };
    read = readRegistryFile(token.path);
  } catch (e) { return { ok: false, stale: false, problems: [e instanceof RegistryError ? e.message : `Cannot read the registry at ${path}`] }; }
  if (registryHash(read.text) !== token.hash) return { ok: false, stale: true, problems: [CHANGED] };
  const unsafe = unsafeNumbers(read.text);
  if (unsafe.length) return { ok: false, stale: false, problems: [`The registry holds numbers a save would change (${unsafe.slice(0, 3).join(', ')}), so the page cannot save it. Edit the file by hand.`] };
  const applied = applySeatChanges(read.json, request.changes, catalog);
  if (!applied.ok) return { ok: false, stale: false, problems: applied.problems };

  const target = token.path;
  const text = `${JSON.stringify(applied.raw, null, 2)}\n`;
  const backup = `${target}.bak-${now.toISOString().replace(/[-:.]/g, '')}`;
  const temp = join(dirname(target), `.${basename(target)}.${randomUUID()}.tmp`);
  const drop = (file: string) => { try { unlinkSync(file); } catch { /* not there */ } };
  let linked = false;
  try {
    const fd = openSync(temp, 'wx', statSync(target).mode & 0o777);
    try { writeFileSync(fd, text); fsyncSync(fd); } finally { closeSync(fd); }
    readRegistryFile(temp);
    linkSync(target, backup);
    linked = true;
    beforeCheck?.();
    // The last look: the linked file still holds what the page read, and the path still names it.
    if (registryHash(readFileSync(backup, 'utf8')) !== token.hash || realpathSync(path) !== target || !sameFile(target, backup)) {
      drop(temp);
      drop(backup);
      return { ok: false, stale: true, problems: [CHANGED] };
    }
    renameSync(temp, target);
  } catch (e) {
    drop(temp);
    // Only a link this save made, and only while nothing was renamed over the file.
    if (linked) drop(backup);
    return { ok: false, stale: false, problems: [`The registry was not changed: ${e instanceof RegistryError ? e.message : e instanceof Error ? e.message : String(e)}`] };
  }
  return { ok: true, token: { path: target, hash: registryHash(text) }, backup };
}

/** What the Seats page shows: each seat, the work types that use it, the registry's pools, and BB's providers with their models. */
export function seatsView(path: string, read: (ReturnType<typeof readRegistryFile> & { real: string }) | RegistryError, catalog: Catalog): SeatsView {
  if (read instanceof RegistryError) return { ok: false, error: read.message, path, token: null, effortOrder: [], effortFloor: null, pools: [], seats: [], providers: [] };
  const reg = read.registry;
  const ids = [...new Set([...Object.keys(catalog), ...Object.values(reg.seats).map(s => s.provider)])];
  return {
    ok: true, error: null, path, token: { path: read.real, hash: registryHash(read.text) }, effortOrder: reg.effortOrder, effortFloor: reg.effortFloor ?? null,
    pools: Object.keys(reg.pools),
    seats: Object.entries(reg.seats).map(([name, s]) => ({
      name, provider: s.provider, model: s.model, effort: s.effort, pool: s.pool,
      subagents: s.subagents ? { model: s.subagents.model, effort: s.subagents.effort } : null,
      floor: seatFloor(reg, name), work: Object.entries(reg.work).filter(([, seats]) => seats.includes(name)).map(([work]) => work),
      overrides: seatRoutes(reg, name).overrides, serviceTier: s.serviceTier ?? null,
      fallbacks: (s.fallbacks ?? []).map(f => ({
        provider: f.provider, model: f.model, effort: f.effort, serviceTier: f.serviceTier ?? null, subagents: f.subagents ? { model: f.subagents.model, effort: f.subagents.effort } : null,
      })),
    })),
    providers: ids.map(id => {
      const entry = own(catalog, id);
      const base = { id, seatPool: seatPool(reg, id) };
      if (!entry) return { ...base, label: id, error: `BB does not have provider ${id}; the seat keeps it until you move it`, models: [], tiers: [] };
      if ('error' in entry) return { ...base, label: entry.label, error: entry.error, models: [], tiers: [] };
      return { ...base, label: entry.label, error: null, models: entry.models.map(({ bbDefault: _, ...m }) => m), tiers: entry.tiers };
    }),
  };
}
