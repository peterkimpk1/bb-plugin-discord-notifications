import { readFileSync } from 'node:fs';
import { z } from 'zod';
import { own, recordOf } from '../own.ts';
import { FIRST_PROVIDERS, passesFloor, RESERVED_NAMES } from './seat-rules.ts';

/**
 * The routing registry (NM-3411) is the only source for seat, model and effort.
 * This module reads it and applies the same refusals as `check_routing.py`;
 * it never carries a copy of the registry's table.
 */
/**
 * A seat. `effortMode: "model-default"` marks a seat whose model BB lists with no effort control
 * (review read 4 of PR #18, finding 1): its `effort` then keeps BB's name for the model's default,
 * for tools that read every seat's effort, and this plugin reads the seat's effort as null, never as
 * a name. A seat without it runs at its `effort`, whatever that name is.
 */
const seatSchema = z.object({
  provider: z.string(),
  model: z.string(),
  effort: z.string(),
  effortMode: z.literal('model-default').optional(),
  serviceTier: z.string().optional(),
  pool: z.string(),
  subagents: z.union([z.literal(false), z.object({ model: z.string(), effort: z.string() })]),
  coverWhenPoolLow: z.string().optional(),
}).transform(({ effortMode, ...seat }): Omit<typeof seat, 'effort'> & { effort: string | null } => (effortMode ? { ...seat, effort: null } : seat));
const registrySchema = z.object({
  version: z.number(),
  effortOrder: z.array(z.string()).min(1),
  /** The floor for every work type unless `effortFloorByWork` names one. Optional: the registry decides. */
  effortFloor: z.string().optional(),
  // Tables keyed by names from the file: any name, `__proto__` and `constructor` included, is its own entry.
  effortFloorByWork: recordOf(z.string()).optional(),
  pools: recordOf(z.string()),
  seats: recordOf(seatSchema),
  work: recordOf(z.array(z.string()).min(1)),
  effortByWork: recordOf(z.string()).optional(),
});
export type Registry = z.infer<typeof registrySchema>;
export type Seat = z.infer<typeof seatSchema>;

export class RegistryError extends Error { override name = 'RegistryError'; }

export function parseRegistry(json: unknown): Registry {
  const parsed = registrySchema.safeParse(json);
  if (!parsed.success) throw new RegistryError(`Registry is not in the expected shape: ${parsed.error.issues[0]?.message ?? 'invalid'}`);
  const problems = validateRegistry(parsed.data);
  if (problems.length) throw new RegistryError(`Registry refused: ${problems.join('; ')}`);
  return parsed.data;
}

export function loadRegistry(path: string): Registry {
  return readRegistryFile(path).registry;
}

/** The registry and the exact text it was read from, in one read: the Seats page hashes that text. */
export function readRegistryFile(path: string): { text: string; json: unknown; registry: Registry } {
  if (!path) throw new RegistryError('Set registryPath to the routing registry.json');
  let text: string;
  try { text = readFileSync(path, 'utf8'); }
  catch { throw new RegistryError(`Cannot read the registry at ${path}`); }
  let json: unknown;
  try { json = JSON.parse(text); }
  catch { throw new RegistryError(`The registry at ${path} is not JSON`); }
  return { text, json, registry: parseRegistry(json) };
}

const rank = (reg: Registry, effort: string | undefined) => effort ? reg.effortOrder.indexOf(effort) : -1;
/** The lowest effort the registry allows for a kind of work, or null when it sets none. */
export const floorFor = (reg: Registry, work?: string): string | null =>
  (work ? own(reg.effortFloorByWork, work) : undefined) ?? reg.effortFloor ?? null;
/**
 * Whether an effort a seat on `provider` takes is below the floor for a kind of work: main's rule on
 * Claude Code and Codex, and on any other provider only names the registry orders are ranked
 * (`passesFloor`, NM-3681).
 */
export const belowFloor = (reg: Registry, provider: string, effort: string | null | undefined, work?: string) =>
  effort !== null && !passesFloor(provider, reg.effortOrder, floorFor(reg, work), effort ?? '');
/** How a reason names an effort: by its name, or a seat's model default (`effortMode`). */
export const atEffort = (effort: string | null) => (effort === null ? 'the model default' : `effort ${effort}`);
/**
 * The provider whose effort rule a work type's per-work effort follows: Claude Code's or Codex's
 * (main's rule) when any seat of the work is on one, or the work has none; else its seats' provider,
 * every other provider sharing one rule.
 */
const workProvider = (reg: Registry, work: string): string => {
  // A seat the work names that does not exist has no provider; the reader refuses it on its own.
  const providers = (own(reg.work, work) ?? []).flatMap(n => { const seat = own(reg.seats, n); return seat ? [seat.provider] : []; });
  return providers.find(p => FIRST_PROVIDERS.has(p)) ?? providers[0] ?? [...FIRST_PROVIDERS][0]!;
};
export const isEffort = (reg: Registry, effort: string) => reg.effortOrder.includes(effort);

/**
 * Same checks as `validate_registry` in check_routing.py, plus per-work floors when the registry has
 * them, and reserved names: this reader is the one gate, so no seat or work type named `__proto__`,
 * `constructor` or `prototype` reaches the page, the RPC or the ledger. Unlike check_routing.py, an
 * effort the registry does not order is not below the floor on a provider other than Claude Code and
 * Codex (`belowFloor`).
 */
export function validateRegistry(reg: Registry): string[] {
  const reserved = [
    ...Object.keys(reg.seats).filter(n => RESERVED_NAMES.includes(n)).map(n => `seat name ${n} is reserved`),
    ...Object.keys(reg.work).filter(n => RESERVED_NAMES.includes(n)).map(n => `work name ${n} is reserved`),
  ];
  if (reserved.length) return [`${reserved.join('; ')}. Rename it in the registry; ${RESERVED_NAMES.join(', ')} cannot name a seat or work type`];
  const floors = [reg.effortFloor, ...Object.values(reg.effortFloorByWork ?? {})].filter((f): f is string => f !== undefined);
  const badFloor = floors.find(f => rank(reg, f) < 0);
  if (badFloor) return [`effort floor ${badFloor} is not in effortOrder`];
  const out: string[] = [];
  for (const [name, seat] of Object.entries(reg.seats)) {
    // A model without effort control is allowed at any floor; only a provider other than Claude Code and Codex has one.
    if (seat.effort === null && FIRST_PROVIDERS.has(seat.provider)) out.push(`seat ${name}: effortMode model-default is only for a provider other than Claude Code and Codex`);
    if (belowFloor(reg, seat.provider, seat.effort)) out.push(`seat ${name}: effort ${seat.effort} is below ${reg.effortFloor}`);
    if (own(reg.pools, seat.pool) === undefined) out.push(`seat ${name}: unknown pool ${seat.pool}`);
    if (seat.subagents && seat.provider === 'codex') out.push(`seat ${name}: a Codex seat cannot run subagents`);
    if (seat.subagents && belowFloor(reg, seat.provider, seat.subagents.effort)) out.push(`seat ${name}: subagent effort ${seat.subagents.effort} is below ${reg.effortFloor}`);
    if (seat.coverWhenPoolLow && !own(reg.seats, seat.coverWhenPoolLow)) out.push(`seat ${name}: cover seat ${seat.coverWhenPoolLow} does not exist`);
  }
  for (const [work, names] of Object.entries(reg.work)) {
    for (const n of names) if (!own(reg.seats, n)) out.push(`work ${work}: seat ${n} does not exist`);
  }
  for (const [work, effort] of Object.entries(reg.effortByWork ?? {})) {
    if (!own(reg.work, work)) out.push(`effortByWork ${work}: work does not exist`);
    if (belowFloor(reg, workProvider(reg, work), effort, work)) out.push(`effortByWork ${work}: effort ${effort} is below ${floorFor(reg, work)}`);
  }
  for (const work of Object.keys(reg.effortFloorByWork ?? {})) {
    if (!own(reg.work, work)) out.push(`effortFloorByWork ${work}: work does not exist`);
  }
  return out;
}

/**
 * Same refusals as `check_dispatch` in check_routing.py. An empty list admits the dispatch. On a
 * provider other than Claude Code and Codex, the only effort admitted is the one the seat runs at for
 * the work (`defaultEffort`): the Seats save checked that one against the model's efforts, and a
 * start asks BB nothing, so a typed `effort:` that differs is refused, ranked or not (review read 3 of
 * PR #18, finding 1). Claude Code and Codex keep main's floor check.
 */
export function checkDispatch(reg: Registry, seat: string, work: string, model: string, effort: string | null): string[] {
  const entry = own(reg.seats, seat);
  if (!entry) return [`seat ${seat} is not in the registry`];
  const owners = own(reg.work, work);
  if (!owners) return [`work ${work} is not in the registry`];
  const out: string[] = [];
  if (!owners.includes(seat)) out.push(`seat ${seat} does not take ${work} work; it goes to ${owners.join(', ')}`);
  if (model !== entry.model) out.push(`model ${model} is not the ${seat} model (${entry.model})`);
  const runs = defaultEffort(reg, seat, work);
  if (!FIRST_PROVIDERS.has(entry.provider) && effort !== runs) {
    out.push(`seat ${seat} runs at ${atEffort(runs)} for ${work} work; ${atEffort(effort)} is not one the Seats page saved for ${entry.model}`);
  } else if (belowFloor(reg, entry.provider, effort, work)) out.push(`effort ${effort} is below ${floorFor(reg, work)}`);
  return out;
}

export const registryModels = (reg: Registry) => [...new Set(Object.values(reg.seats).map(s => s.model))];

/**
 * Resolve what a person typed (`opus`, `opus-5.5`, `gpt-6.2-sol`) to one registry model.
 * Only models a registry seat names can resolve; anything else is refused.
 */
export function resolveModel(reg: Registry, typed: string): { model: string } | { error: 'ambiguous' | 'unknown'; models: string[] } {
  const models = registryModels(reg);
  const want = typed.toLowerCase().replace(/\./g, '-');
  if (models.includes(want)) return { model: want };
  const hits = models.filter(m => `-${m}-`.includes(`-${want}-`));
  if (hits.length === 1) return { model: hits[0]! };
  if (hits.length > 1) return { error: 'ambiguous', models: hits };
  return { error: 'unknown', models };
}

/** The seats whose own model is this model. */
export const seatsForModel = (reg: Registry, model: string) =>
  Object.entries(reg.seats).filter(([, s]) => s.model === model).map(([name]) => name);

/** The registry's default effort for a seat doing a kind of work; null for a seat at its model default. */
export function defaultEffort(reg: Registry, seat: string, work: string): string | null {
  return own(reg.effortByWork, work) ?? own(reg.seats, seat)!.effort;
}

/** How the registry shapes a dispatch: two seats on one work type pair; a seat with subagents leads. */
export function shapeOf(reg: Registry, work: string, seat: string): 'one-thread' | 'pair-then-consolidate' | 'lead-with-subagents' {
  if ((own(reg.work, work)?.length ?? 0) > 1) return 'pair-then-consolidate';
  if (own(reg.seats, seat)?.subagents) return 'lead-with-subagents';
  return 'one-thread';
}
