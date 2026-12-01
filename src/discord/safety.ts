/**
 * Rules that keep untrusted text safe in Discord: credentials and home paths
 * are redacted, mentions cannot ping or highlight, and links that need BB to
 * open are recognised so they can become plain labels.
 */

export const REDACTED = '[redacted]';

/** Each pattern replaces its whole match, or only group `value` when it has one. */
const CREDENTIALS: { pattern: RegExp; keep?: (match: string, ...groups: string[]) => string }[] = [
  { pattern: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z0-9 ]*PRIVATE KEY-----|$)/g },
  { pattern: /https:\/\/(?:ptb\.|canary\.)?(?:discord|discordapp)\.com\/api(?:\/v\d+)?\/webhooks\/\S+/gi },
  { pattern: /\b(?:gh[pousr]_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{20,})\b/g },
  { pattern: /\bglpat-[A-Za-z0-9_-]{20,}\b/g },
  { pattern: /\bxox[abposr]-[A-Za-z0-9-]{10,}\b/g },
  { pattern: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g },
  { pattern: /\bsk-(?:ant-|proj-)?[A-Za-z0-9_-]{20,}\b/g },
  { pattern: /\bAIza[0-9A-Za-z_-]{35}\b/g },
  { pattern: /\b(?:sk|rk|pk|whsec)_(?:live|test)_[A-Za-z0-9]{16,}\b/g },
  { pattern: /\bnpm_[A-Za-z0-9]{36}\b/g },
  { pattern: /\b(?:sbp|sb_secret)_[A-Za-z0-9_-]{20,}\b/g },
  { pattern: /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g },
  { pattern: /\b[MNO][A-Za-z\d_-]{23,27}\.[A-Za-z\d_-]{6}\.[A-Za-z\d_-]{27,40}\b/g },
  // Credentials inside a URL: scheme://user:password@host.
  { pattern: /\b([a-z][a-z0-9+.-]*:\/\/)[^\s/@:]+:[^\s/@]+@/gi, keep: (_m, scheme) => `${scheme}${REDACTED}@` },
  { pattern: /\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{16,}/g, keep: (_m, kind) => `${kind} ${REDACTED}` },
  // key=value and key: value assignments, including query parameters.
  {
    // The value must look like a secret (a digit or symbol), so prose such as "secret: patience" survives.
    pattern: /\b((?:[A-Za-z0-9_-]*(?:password|passwd|secret|token|api[_-]?key|access[_-]?key|private[_-]?key|client[_-]?secret|auth[_-]?key|credential)[A-Za-z0-9_-]*)["']?\s*[:=]\s*["']?)((?=[^\s"'&,;)}\]]*[0-9+/=_-])[^\s"'&,;)}\]]{6,})/gi,
    keep: (_m, key) => `${key}${REDACTED}`,
  },
];

/** `/Users/<name>`, `/home/<name>` and `C:\Users\<name>` become `~`. */
const HOME_PATH = /(?:\/Users|\/home)\/(?!Shared\b)[^/\s'"`)\]<>]+|\b[A-Za-z]:\\Users\\[^\\\s'"`)\]<>]+/g;

export function redact(text: string): string {
  let out = text;
  for (const { pattern, keep } of CREDENTIALS) {
    out = out.replace(pattern, (...args) => {
      if (!keep) return REDACTED;
      const groups = args.slice(1, -2).map(g => (typeof g === 'string' ? g : ''));
      return keep(args[0] as string, ...groups);
    });
  }
  return out.replace(HOME_PATH, '~');
}

/**
 * Mentions in untrusted text. `allowed_mentions` already stops pings; this
 * also stops the highlight and keeps a reader from mistaking text for a ping.
 */
export function neutralizeMentions(text: string): string {
  return text
    .replace(/@(everyone|here)\b/gi, '@\u200b$1')
    .replace(/<@!?\d+>/g, '@user')
    .replace(/<@&\d+>/g, '@role')
    .replace(/<#\d+>/g, '#channel')
    .replace(/<id:[a-z_]+>/gi, 'a server page');
}

const PRIVATE_V4 = [/^127\./, /^10\./, /^192\.168\./, /^172\.(?:1[6-9]|2\d|3[01])\./, /^169\.254\./, /^0\.0\.0\.0$/];

export type LinkKind = 'web' | 'bb' | 'local' | 'file';

/**
 * Classifies a link target. `web` stays a link; `bb` needs BB to open (a BB
 * Connect or configured BB host); `local` points at this machine or a private
 * network; `file` is a path or a non-web scheme.
 */
export function classifyLink(target: string, bbHosts: readonly string[]): LinkKind {
  let url: URL;
  try { url = new URL(target); } catch { return 'file'; }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') return 'file';
  const host = url.hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (host === 'getbb.app' || host.endsWith('.getbb.app') || bbHosts.some(h => h.toLowerCase() === host)) return 'bb';
  if (host === 'localhost' || host.endsWith('.localhost') || host === '::1' || host.endsWith('.local')
    || host.endsWith('.internal') || host.endsWith('.ts.net') || PRIVATE_V4.some(p => p.test(host)) || !host.includes('.')) return 'local';
  return 'web';
}

export function isGitHubUrl(target: string): boolean {
  try {
    const url = new URL(target);
    return url.protocol === 'https:' && (url.hostname === 'github.com' || url.hostname.endsWith('.github.com'));
  } catch { return false; }
}
