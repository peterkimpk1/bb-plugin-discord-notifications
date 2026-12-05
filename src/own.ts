/**
 * The table's own entry for `key`, or undefined.
 *
 * A table written as an object also answers for what every object inherits: `constructor`,
 * `toString`, `hasOwnProperty`, `__proto__`. A key that comes from a message, a setting or another
 * system can be any of those words, so a table keyed by one is read through here and never with
 * `table[key]` or `key in table`.
 */
export function own<T>(table: Readonly<Record<string, T>> | undefined, key: string): T | undefined {
  return table !== undefined && Object.hasOwn(table, key) ? table[key] : undefined;
}
