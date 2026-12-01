/**
 * Keeps credentials out of everything intake stores or sends on. A request is scrubbed before it is
 * parsed, sent to Jev, recorded in the ledger, bound to a Discord thread or quoted in a brief.
 */
import { REDACTED, redact } from '../discord/safety.ts';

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

/** Configured secret values first (longest first, so a URL goes before its token), then known credential shapes. */
export function scrub(text: string, secrets: readonly string[]): string {
  let out = text;
  for (const s of secrets) out = out.split(s).join(REDACTED);
  return redact(out);
}
