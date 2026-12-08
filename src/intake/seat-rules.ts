/**
 * The rules the Seats page and the server share for picking a seat's effort (NM-3670). Plain data and
 * no Node imports, so the page bundle can use it.
 */

/** A model BB says a provider accepts, with the efforts BB says it takes. */
export interface CatalogModel { model: string; label: string; efforts: string[] }

/**
 * The efforts a seat can take: the registry's order, at or above the seat's floor, and only those the
 * model takes. `supported` null means BB did not say, so only the registry limits it.
 */
export function allowedEfforts(order: readonly string[], floor: string | null, supported: readonly string[] | null): string[] {
  const from = floor === null ? 0 : Math.max(0, order.indexOf(floor));
  return order.slice(from).filter(e => !supported || supported.includes(e));
}
