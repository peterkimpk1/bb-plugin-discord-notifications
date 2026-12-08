/**
 * Switching a seat's model and effort in the routing registry (NM-3670). The page offers only models
 * BB reports for a provider BB has, efforts at or above the seat's floor, and the service tiers BB
 * reports for the provider; this module checks the same again. A save rewrites the file the page read,
 * and only that file with those bytes, through a rename, with the old file kept beside it as a hard
 * link, then reads the result back with the reader the starts path uses.
 */
import { createHash, randomUUID } from 'node:crypto';
import { closeSync, fsyncSync, linkSync, openSync, readFileSync, realpathSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import type { BbPluginApi } from '@get-bb/plugin-sdk';
import { bounded } from '../lifecycle.ts';
import { own } from '../own.ts';
import type { SeatsView } from '../rpc.ts';
import { floorFor, parseRegistry, readRegistryFile, RegistryError, type Registry } from './registry.ts';
import { allowedEfforts, type CatalogModel } from './seat-rules.ts';

/** A provider BB has, with its models and service tiers, or why it is unavailable. */
export type ProviderEntry = { label: string; models: CatalogModel[]; tiers: string[] } | { label: string; error: string };
/** Every provider BB has, by id. A provider not in it is one BB does not have. */
export type Catalog = Record<string, ProviderEntry>;
/** `serviceTier` is explicit: one BB reports for the provider, or null when it reports none. */
export interface SeatChange { seat: string; model: string; effort: string; serviceTier: string | null }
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
        models: r.models.map(m => ({ model: m.model, label: m.displayName || m.model, efforts: m.supportedReasoningEfforts.map(e => e.reasoningEffort) })),
      }];
    } catch (e) {
      if (signal?.aborted) throw e;
      return [p.id, { label, error: unavailable(p.id, 'BB did not list its models') }];
    }
  }));
  return Object.fromEntries(entries);
}

/** The registry pool a provider's seats go in: the one named for it (`codex`, or `claude` for `claude-code`). Never read from seat rows. */
export function poolFor(reg: Registry, provider: string): string | null {
  const named = Object.keys(reg.pools).filter(k => provider === k || provider.startsWith(`${k}-`));
  return named.length === 1 ? named[0]! : null;
}

/** The lowest effort a seat may take: the highest floor among the registry's and those of the work types it serves. */
export function seatFloor(reg: Registry, seat: string): string | null {
  const floors = [floorFor(reg), ...Object.entries(reg.work).filter(([, seats]) => seats.includes(seat)).map(([work]) => floorFor(reg, work))]
    .filter((f): f is string => f !== null);
  if (!floors.length) return null;
  return floors.reduce((a, b) => (reg.effortOrder.indexOf(b) > reg.effortOrder.indexOf(a) ? b : a));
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
 * Applies the changes to the registry's own JSON, keeping every key the reader does not know, and
 * re-reads the result with the starts path's reader. A seat ends on a provider BB has, with a model
 * BB lists for it, an effort its floor and the model allow, and exactly the tier the change names.
 */
export function applySeatChanges(raw: unknown, changes: readonly SeatChange[], catalog: Catalog):
  { ok: true; raw: Record<string, any>; registry: Registry } | { ok: false; problems: string[] } {
  let reg: Registry;
  try { reg = parseRegistry(raw); } catch (e) { return { ok: false, problems: [e instanceof Error ? e.message : String(e)] }; }
  const next = structuredClone(raw) as Record<string, any>;
  const providers = Object.keys(catalog).filter(id => available(catalog, id));
  const rank = (effort: string) => reg.effortOrder.indexOf(effort);
  const problems: string[] = [];
  const seen = new Set<string>();
  for (const c of changes) {
    if (seen.has(c.seat)) { problems.push(`seat ${c.seat} is changed twice`); continue; }
    seen.add(c.seat);
    const seat = own(reg.seats, c.seat);
    if (!seat) { problems.push(`seat ${c.seat} is not in the registry`); continue; }
    // The seat's own provider first: a model two providers list stays where it is.
    const provider = [seat.provider, ...providers].find(p => available(catalog, p)?.models.some(m => m.model === c.model))
      ?? (c.model === seat.model ? seat.provider : null);
    if (!provider) { problems.push(`${c.model} is not a model BB lists for ${providers.join(' or ') || 'any provider'}`); continue; }
    const entry = available(catalog, provider);
    if (!entry) {
      const known = own(catalog, provider);
      problems.push(known && 'error' in known ? `seat ${c.seat}: ${known.error}` : `seat ${c.seat}: ${unavailable(provider, 'BB does not have it')}`);
      continue;
    }
    const listed = entry.models.find(m => m.model === c.model);
    if (rank(c.effort) < 0) { problems.push(`${c.effort} is not an effort in the registry (${reg.effortOrder.join(', ')})`); continue; }
    const floor = seatFloor(reg, c.seat);
    if (floor && rank(c.effort) < rank(floor)) { problems.push(`seat ${c.seat}: effort ${c.effort} is below its floor ${floor}`); continue; }
    if (listed && !allowedEfforts(reg.effortOrder, floor, listed.efforts).includes(c.effort)) { problems.push(`${c.model} does not take effort ${c.effort}`); continue; }
    if (entry.tiers.length && c.serviceTier === null) { problems.push(`seat ${c.seat}: ${provider} needs a service tier (${entry.tiers.join(', ')})`); continue; }
    if (entry.tiers.length && !entry.tiers.includes(c.serviceTier!)) { problems.push(`${c.serviceTier} is not a service tier BB reports for ${provider}`); continue; }
    if (!entry.tiers.length && c.serviceTier !== null) { problems.push(`seat ${c.seat}: ${provider} reports no service tiers`); continue; }
    const pool = provider === seat.provider ? seat.pool : poolFor(reg, provider);
    if (pool === null) { problems.push(`seat ${c.seat}: the registry has no pool named for ${provider}`); continue; }
    const out = next.seats[c.seat] as Record<string, unknown>;
    out.provider = provider;
    out.model = c.model;
    out.effort = c.effort;
    out.pool = pool;
    if (c.serviceTier === null) delete out.serviceTier;
    else out.serviceTier = c.serviceTier;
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

/** What the Seats page shows: each seat, the work types that use it, and BB's providers with their models and tiers. */
export function seatsView(path: string, read: (ReturnType<typeof readRegistryFile> & { real: string }) | RegistryError, catalog: Catalog): SeatsView {
  if (read instanceof RegistryError) return { ok: false, error: read.message, path, token: null, effortOrder: [], effortFloor: null, seats: [], providers: [] };
  const reg = read.registry;
  const ids = [...new Set([...Object.keys(catalog), ...Object.values(reg.seats).map(s => s.provider)])];
  return {
    ok: true, error: null, path, token: { path: read.real, hash: registryHash(read.text) }, effortOrder: reg.effortOrder, effortFloor: reg.effortFloor ?? null,
    seats: Object.entries(reg.seats).map(([name, s]) => ({
      name, provider: s.provider, model: s.model, effort: s.effort, pool: s.pool, serviceTier: s.serviceTier ?? null,
      subagents: s.subagents ? { model: s.subagents.model, effort: s.subagents.effort } : null,
      floor: seatFloor(reg, name), work: Object.entries(reg.work).filter(([, seats]) => seats.includes(name)).map(([work]) => work),
    })),
    providers: ids.map(id => {
      const entry = own(catalog, id);
      if (!entry) return { id, label: id, pool: null, error: `BB does not have provider ${id}; the seat keeps it until you move it`, models: [], tiers: [] };
      if ('error' in entry) return { id, label: entry.label, pool: null, error: entry.error, models: [], tiers: [] };
      return { id, label: entry.label, pool: poolFor(reg, id), error: null, models: entry.models, tiers: entry.tiers };
    }),
  };
}
