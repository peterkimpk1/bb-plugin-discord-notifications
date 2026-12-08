import { z } from 'zod';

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

/**
 * A table keyed by names from outside (seats, work types, pools): an object with no prototype, so
 * every name, `__proto__` and `constructor` included, is only ever its own entry.
 */
export function table<T>(entries: Iterable<readonly [string, T]> = []): Record<string, T> {
  const out: Record<string, T> = Object.create(null);
  for (const [key, value] of entries) out[key] = value;
  return out;
}

/**
 * A zod record read into a `table`, keeping every key the input has. zod's own records drop a
 * `__proto__` key and build on a plain `{}`.
 */
export function recordOf<T extends z.ZodType>(entry: T) {
  const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
  return z.custom<Record<string, unknown>>(isObject, 'expected an object').transform((input, ctx) => {
    const out = table<z.output<T>>();
    for (const [key, value] of Object.entries(input)) {
      const read = entry.safeParse(value);
      if (!read.success) {
        ctx.issues.push({ code: 'custom', message: `${key}: ${read.error.issues[0]?.message ?? 'invalid'}`, input: value });
        return z.NEVER;
      }
      out[key] = read.data;
    }
    return out;
  });
}
