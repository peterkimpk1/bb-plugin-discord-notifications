/**
 * The rules the Seats page and the server share for picking a seat's effort and pool (NM-3670,
 * NM-3681). Plain data and no Node imports, so the page bundle can use it.
 */

/** A model BB says a provider accepts, with the efforts BB says it takes. */
export interface CatalogModel { model: string; label: string; efforts: string[] }

/**
 * The providers seats used before any provider BB adds could take one (NM-3681). Their seats keep
 * exactly what they did then: a start always names the standard service tier (`startTier`), and a
 * move to one is never offered a new pool (`newPool` on the page). Every other provider follows BB.
 */
export const FIRST_PROVIDERS: ReadonlySet<string> = new Set(['claude-code', 'codex']);

/** Names every JavaScript object already has a meaning for. No seat, work type or new pool may take one. */
export const RESERVED_NAMES: readonly string[] = ['__proto__', 'constructor', 'prototype'];

/**
 * The efforts a seat can take with a model. When BB reports any name the registry orders, they are
 * the registry's order at or above the seat's floor, and only those the model takes, as before
 * NM-3681. A model none of whose names the registry orders takes the names BB reports for it, in
 * BB's order: the floor ranks only names the registry orders.
 * `supported` null means BB did not say, so only the registry limits it.
 */
export function allowedEfforts(order: readonly string[], floor: string | null, supported: readonly string[] | null): string[] {
  if (supported && supported.length && !supported.some(e => order.includes(e))) return [...supported];
  const from = floor === null ? 0 : Math.max(0, order.indexOf(floor));
  return order.slice(from).filter(e => !supported || supported.includes(e));
}

const POOL_NAME = /^[a-z0-9](?:[a-z0-9-]{0,38}[a-z0-9])?$/;
/** Why a name cannot be a new pool, or null when it can. Pools the registry already has are not judged here. */
export function poolNameProblem(name: string): string | null {
  if (RESERVED_NAMES.includes(name)) return `pool name ${name} is reserved; ${RESERVED_NAMES.join(', ')} cannot name a pool`;
  if (!POOL_NAME.test(name)) return `pool name ${JSON.stringify(name)} must be 1 to 40 lower-case letters, digits and dashes`;
  return null;
}

/** The name the page offers for a provider's new pool: its id in lower case, dashes for anything else. Null when that is no pool name. */
export function newPoolName(provider: string): string | null {
  const name = provider.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
  return poolNameProblem(name) ? null : name;
}
