/** The plugin's own secret values, as the sealer in `src/egress.ts` removes them from everything that leaves. */

/**
 * A configured secret in the one form it is used in. Whitespace around it is not part of it: `fetch`
 * drops it from a header value, so a padded key authenticates as the bare one. Whoever sends a
 * secret and the sealer that removes it from text both take it through here, so the value that is
 * sent is exactly the value that is removed.
 */
export const secretValue = (raw: string | undefined): string => (raw ?? '').trim();

/** The plugin's own secret values, and the token half of each webhook URL, which is a secret alone. */
export function configuredSecrets(values: readonly (string | undefined)[]): string[] {
  const out: string[] = [];
  for (const raw of values) {
    const v = secretValue(raw);
    if (!v) continue;
    out.push(v);
    const token = /\/webhooks\/\d+\/([^/?#\s]+)/.exec(v)?.[1];
    if (token) out.push(token);
  }
  return out.filter(s => s.length >= 8).sort((a, b) => b.length - a.length);
}
