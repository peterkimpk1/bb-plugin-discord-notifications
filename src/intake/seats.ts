/**
 * Switching a seat's model and effort in the routing registry (NM-3670). The page offers only models
 * BB reports for a provider and efforts at or above the seat's floor; this module checks the same
 * again, rewrites the file through a rename with a backup beside it, and reads the result back with
 * the reader the starts path uses. A file that changed since the page read it is never overwritten.
 */
import { createHash, randomUUID } from 'node:crypto';
import { closeSync, fsyncSync, openSync, readFileSync, realpathSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import type { BbPluginApi } from '@get-bb/plugin-sdk';
import { bounded } from '../lifecycle.ts';
import { own } from '../own.ts';
import type { SeatsView } from '../rpc.ts';
import { floorFor, parseRegistry, readRegistryFile, RegistryError, type Registry } from './registry.ts';
import { allowedEfforts, type CatalogModel } from './seat-rules.ts';

/** What BB reported per provider id: its models, or why it could not list them. */
export type Catalog = Record<string, { models: CatalogModel[] } | { error: string }>;
export interface SeatChange { seat: string; model: string; effort: string }

export const registryHash = (text: string) => createHash('sha256').update(text).digest('hex');

/** The longest BB may take to list one provider's models. */
const MODELS_MS = 10_000;

/** BB's model list for each provider, asked of BB now. A provider BB cannot list is kept with the reason. */
export async function catalogFrom(providers: Pick<BbPluginApi['sdk']['providers'], 'models'>, ids: readonly string[], signal?: AbortSignal): Promise<Catalog> {
  const entries = await Promise.all(ids.map(async (id): Promise<[string, Catalog[string]]> => {
    try {
      const r = await bounded(providers.models({ providerId: id, ...(signal ? { signal } : {}) }), signal, MODELS_MS);
      if (!r.models.length && r.modelLoadError) return [id, { error: `BB could not list the ${id} models (${r.modelLoadError.code})` }];
      return [id, { models: r.models.map(m => ({ model: m.model, label: m.displayName || m.model, efforts: m.supportedReasoningEfforts.map(e => e.reasoningEffort) })) }];
    } catch (e) {
      if (signal?.aborted) throw e;
      return [id, { error: `BB did not list the ${id} models` }];
    }
  }));
  return Object.fromEntries(entries);
}

/** The providers the registry's seats use, in the order they first appear. */
export const registryProviders = (reg: Registry) => [...new Set(Object.values(reg.seats).map(s => s.provider))];

/**
 * What a seat moved to a provider takes from it: the pool its seats share and their service tier.
 * `pool` is null when its seats disagree on one, and then no seat can move to it from here.
 */
export function providerProfiles(reg: Registry): Record<string, { pool: string | null; serviceTier: string | undefined }> {
  const out: Record<string, { pool: string | null; serviceTier: string | undefined }> = {};
  for (const provider of registryProviders(reg)) {
    const seats = Object.values(reg.seats).filter(s => s.provider === provider);
    const pools = new Set(seats.map(s => s.pool));
    const tiers = new Set(seats.map(s => s.serviceTier));
    out[provider] = { pool: pools.size === 1 ? [...pools][0]! : null, serviceTier: tiers.size === 1 ? [...tiers][0] : undefined };
  }
  return out;
}

/** The lowest effort a seat may take: the highest floor among the registry's and those of the work types it serves. */
export function seatFloor(reg: Registry, seat: string): string | null {
  const floors = [floorFor(reg), ...Object.entries(reg.work).filter(([, seats]) => seats.includes(seat)).map(([work]) => floorFor(reg, work))]
    .filter((f): f is string => f !== null);
  if (!floors.length) return null;
  return floors.reduce((a, b) => (reg.effortOrder.indexOf(b) > reg.effortOrder.indexOf(a) ? b : a));
}

const modelsOf = (catalog: Catalog, provider: string) => {
  const entry = own(catalog, provider);
  return entry && 'models' in entry ? entry.models : [];
};

/**
 * Applies the changes to the registry's own JSON, keeping every key the reader does not know, and
 * re-reads the result with the starts path's reader. A model must be one BB lists for a provider the
 * registry uses; a seat's current model may keep its place while BB cannot list it, so its effort can still change.
 */
export function applySeatChanges(raw: unknown, changes: readonly SeatChange[], catalog: Catalog):
  { ok: true; raw: Record<string, any>; registry: Registry } | { ok: false; problems: string[] } {
  let reg: Registry;
  try { reg = parseRegistry(raw); } catch (e) { return { ok: false, problems: [e instanceof Error ? e.message : String(e)] }; }
  const next = structuredClone(raw) as Record<string, any>;
  const profiles = providerProfiles(reg);
  const providers = Object.keys(profiles);
  const rank = (effort: string) => reg.effortOrder.indexOf(effort);
  const problems: string[] = [];
  const seen = new Set<string>();
  for (const c of changes) {
    if (seen.has(c.seat)) { problems.push(`seat ${c.seat} is changed twice`); continue; }
    seen.add(c.seat);
    const seat = own(reg.seats, c.seat);
    if (!seat) { problems.push(`seat ${c.seat} is not in the registry`); continue; }
    // The seat's own provider first: a model two providers list stays where it is.
    const provider = [seat.provider, ...providers].find(p => modelsOf(catalog, p).some(m => m.model === c.model))
      ?? (c.model === seat.model ? seat.provider : null);
    if (!provider) { problems.push(`${c.model} is not a model BB lists for ${providers.join(' or ')}`); continue; }
    const listed = modelsOf(catalog, provider).find(m => m.model === c.model);
    if (rank(c.effort) < 0) { problems.push(`${c.effort} is not an effort in the registry (${reg.effortOrder.join(', ')})`); continue; }
    const floor = seatFloor(reg, c.seat);
    if (floor && rank(c.effort) < rank(floor)) { problems.push(`seat ${c.seat}: effort ${c.effort} is below its floor ${floor}`); continue; }
    if (listed && !allowedEfforts(reg.effortOrder, floor, listed.efforts).includes(c.effort)) { problems.push(`${c.model} does not take effort ${c.effort}`); continue; }
    const entry = next.seats[c.seat] as Record<string, unknown>;
    entry.model = c.model;
    entry.effort = c.effort;
    if (provider !== seat.provider) {
      const profile = profiles[provider]!;
      if (profile.pool === null) { problems.push(`${provider} seats use more than one pool, so seat ${c.seat} cannot move to ${provider} here`); continue; }
      entry.provider = provider;
      entry.pool = profile.pool;
      if (profile.serviceTier === undefined) delete entry.serviceTier;
      else entry.serviceTier = profile.serviceTier;
    }
  }
  if (problems.length) return { ok: false, problems };
  try { return { ok: true, raw: next, registry: parseRegistry(next) }; }
  catch (e) { return { ok: false, problems: [e instanceof Error ? e.message : String(e)] }; }
}

export type WriteResult = { ok: true; hash: string; backup: string } | { ok: false; stale: boolean; problems: string[] };

const STALE = 'The routing registry changed since this page read it. Reload the seats and try again.';

/**
 * Rewrites the registry with the changes, only when the file still hashes to `hash`: written to a
 * temporary file beside it, read back with the starts path's reader, then renamed over it. The file
 * as it was is kept beside it as `<name>.bak-<UTC time>`. A refused save writes nothing.
 */
export function writeSeats(path: string, request: { hash: string; changes: readonly SeatChange[] }, catalog: Catalog, now = new Date()): WriteResult {
  let target: string;
  let read: ReturnType<typeof readRegistryFile>;
  try { target = realpathSync(path); read = readRegistryFile(target); }
  catch (e) { return { ok: false, stale: false, problems: [e instanceof RegistryError ? e.message : `Cannot read the registry at ${path}`] }; }
  if (registryHash(read.text) !== request.hash) return { ok: false, stale: true, problems: [STALE] };
  const applied = applySeatChanges(read.json, request.changes, catalog);
  if (!applied.ok) return { ok: false, stale: false, problems: applied.problems };

  const text = `${JSON.stringify(applied.raw, null, 2)}\n`;
  const mode = statSync(target).mode & 0o777;
  const backup = `${target}.bak-${now.toISOString().replace(/[-:.]/g, '')}`;
  const temp = join(dirname(target), `.${basename(target)}.${randomUUID()}.tmp`);
  try {
    const fd = openSync(temp, 'wx', mode);
    try { writeFileSync(fd, text); fsyncSync(fd); } finally { closeSync(fd); }
    readRegistryFile(temp);
    // The last look before the rename: an edit that landed while this one was checked wins.
    if (registryHash(readFileSync(target, 'utf8')) !== request.hash) { unlinkSync(temp); return { ok: false, stale: true, problems: [STALE] }; }
    writeFileSync(backup, read.text, { flag: 'wx', mode });
    renameSync(temp, target);
  } catch (e) {
    try { unlinkSync(temp); } catch { /* never written, or already renamed */ }
    return { ok: false, stale: false, problems: [`The registry was not changed: ${e instanceof RegistryError ? e.message : e instanceof Error ? e.message : String(e)}`] };
  }
  return { ok: true, hash: registryHash(text), backup };
}

/** What the Seats page shows: each seat, the work types that use it, and the models BB lists per provider. */
export function seatsView(path: string, read: ReturnType<typeof readRegistryFile> | RegistryError, catalog: Catalog): SeatsView {
  if (read instanceof RegistryError) return { ok: false, error: read.message, path, hash: null, effortOrder: [], effortFloor: null, seats: [], providers: [] };
  const reg = read.registry;
  const profiles = providerProfiles(reg);
  return {
    ok: true, error: null, path, hash: registryHash(read.text), effortOrder: reg.effortOrder, effortFloor: reg.effortFloor ?? null,
    seats: Object.entries(reg.seats).map(([name, s]) => ({
      name, provider: s.provider, model: s.model, effort: s.effort, pool: s.pool, serviceTier: s.serviceTier ?? null,
      subagents: s.subagents ? { model: s.subagents.model, effort: s.subagents.effort } : null,
      floor: seatFloor(reg, name), work: Object.entries(reg.work).filter(([, seats]) => seats.includes(name)).map(([work]) => work),
    })),
    providers: Object.entries(profiles).map(([id, p]) => {
      const entry = own(catalog, id);
      return { id, pool: p.pool, error: !entry ? `BB did not list the ${id} models` : 'error' in entry ? entry.error : null, models: modelsOf(catalog, id) };
    }),
  };
}
