/** The plugin's own secret values, as the sealer in `src/egress.ts` removes them from everything that leaves. */

/** The plugin's own secret values, and the token half of each webhook URL, which is a secret alone. */
export function configuredSecrets(values: readonly (string | undefined)[]): string[] {
  const out: string[] = [];
  for (const v of values) {
    if (!v) continue;
    out.push(v);
    const token = /\/webhooks\/\d+\/([^/?#\s]+)/.exec(v)?.[1];
    if (token) out.push(token);
  }
  return out.filter(s => s.length >= 8).sort((a, b) => b.length - a.length);
}
