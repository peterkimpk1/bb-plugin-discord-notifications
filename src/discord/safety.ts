/**
 * Rules that keep untrusted text safe in Discord: credentials and home paths
 * are redacted, mentions cannot ping or highlight, and links that need BB to
 * open are recognised so they can become plain labels. `scrub` applies the
 * credential and link rules to literal and decoded text alike.
 */

export const REDACTED = '[redacted]';

/**
 * A link that works by itself for whoever holds it: a signed download, a share link, a webhook. What
 * makes it one is a parameter that carries a credential, read from the URL as a parser reads it and
 * not from one host's spelling. A parameter is a credential by its name, or by its value when the
 * value is long and opaque, which every signature is.
 */
const CREDENTIAL_WORD = 'signature|token|secret|password|passwd|credential|api[_-]?key|access[_-]?key|private[_-]?key|authorization';
const CREDENTIAL_NAME = 'sig|sign|hmac|hm|hash|key|code|auth|jwt|sas|st|otp|sid|session|sessionid|policy|key-pair-id|awsaccesskeyid';
const CREDENTIAL_PREFIX = 'x-amz-|x-goog-|x-oss-|x-ms-';

/** Each pattern replaces its whole match, or only group `value` when it has one. */
const CREDENTIALS: { pattern: RegExp; keep?: (match: string, ...groups: string[]) => string }[] = [
  { pattern: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z0-9 ]*PRIVATE KEY-----|$)/g },
  // A URL is matched whatever its spelling: any case, user info, a trailing dot on the host, an explicit port.
  { pattern: /\bhttps?:\/\/(?:[^\s/@]*@)?(?:ptb\.|canary\.)?(?:discord|discordapp)\.com\.?(?::\d*)?\/api(?:\/v\d+)?\/webhooks\/\S+/gi },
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
  // A Discord attachment link is signed in its query (`ex`, `is`, `hm`) and works by itself until it
  // expires: the query goes, the path stays.
  { pattern: /\b(https?:\/\/(?:[^\s/@]*@)?(?:cdn\.discordapp\.com|media\.discordapp\.net)\.?(?::\d*)?\/[^\s?#<>"'`]*)\?[^\s<>"'`()[\]]+/gi, keep: (_m, link) => `${link}?${REDACTED}` },
  // The signature itself, however the link around it is written or cut: on any host, or alone.
  { pattern: /\b(hm=)[0-9a-f]{16,}/gi, keep: (_m, key) => `${key}${REDACTED}` },
  // Credentials inside a URL: scheme://user:password@host.
  { pattern: /\b([a-z][a-z0-9+.-]*:\/\/)[^\s/@:]+:[^\s/@]+@/gi, keep: (_m, scheme) => `${scheme}${REDACTED}@` },
  { pattern: /\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{16,}/g, keep: (_m, kind) => `${kind} ${REDACTED}` },
  // key=value and key: value assignments, including query parameters.
  {
    // The value must look like a secret (a digit or symbol), so prose such as "secret: patience" survives.
    pattern: /\b((?:[A-Za-z0-9_-]*(?:password|passwd|secret|token|api[_-]?key|access[_-]?key|private[_-]?key|client[_-]?secret|auth[_-]?key|credential)[A-Za-z0-9_-]*)["']?\s*[:=]\s*["']?)((?=[^\s"'&,;)}\]]*[0-9+/=_-])[^\s"'&,;)}\]]{6,})/gi,
    keep: (_m, key) => `${key}${REDACTED}`,
  },
  // A credential parameter outside anything a parser reads as a URL: a link with no scheme, or one cut in two.
  {
    pattern: new RegExp(`((?:[?&;#]|&amp;)(?:[A-Za-z0-9_.~%-]*(?:${CREDENTIAL_WORD})[A-Za-z0-9_.~%-]*|${CREDENTIAL_NAME}|(?:${CREDENTIAL_PREFIX})[A-Za-z0-9_.~%-]*)=)(?!\\[redacted\\])[^\\s&;#<>"'\`()[\\]]+`, 'gi'),
    keep: (_m, key) => `${key}${REDACTED}`,
  },
];

/** `/Users/<name>`, `/home/<name>` and `C:\Users\<name>` become `~`. */
const HOME_PATH = /(?:\/Users|\/home)\/(?!Shared\b)[^/\s'"`)\]<>]+|\b[A-Za-z]:\\Users\\[^\\\s'"`)\]<>]+/g;

const credentialName = new RegExp(`^(?:.*(?:${CREDENTIAL_WORD}).*|${CREDENTIAL_NAME}|(?:${CREDENTIAL_PREFIX}).*)$`, 'i');
/** Sixteen or more characters of a hex or base64 alphabet, with a letter and a digit: no word, no date, no page number. */
const opaqueValue = (value: string) => value.length >= 16 && /^[A-Za-z0-9_\-+/=.~]+$/.test(value) && /[A-Za-z]/.test(value) && /\d/.test(value);
const signedParams = (params: string) => [...new URLSearchParams(params)].some(([name, value]) => credentialName.test(name.trim()) || opaqueValue(value));
/** A web URL as written, or a host and path written without its scheme (`discord.com/api/…`, `//host/path?…`). */
const WEB_URL = /(?<![a-z0-9+.@-])(?:(?:https?|wss?):[^\s<>"'`()[\]]+|(?:[a-z0-9-]+\.)+[a-z]{2,}\.?(?::\d+)?[\\/?#][^\s<>"'`()[\]]*)/gi;
const SCHEME = /^(?:https?|wss?):/i;
const DISCORD_HOST = /^(?:ptb\.|canary\.)?(?:discord|discordapp)\.com$/;

/**
 * Every web URL in the text, parsed, with or without its scheme. A Discord webhook URL is the
 * credential itself and goes whole, in any spelling the parser reads as one: no scheme, no slashes
 * after it, backslashes, dot segments, doubled slashes, a port, upper case, a trailing dot. A URL whose query or fragment carries a
 * credential keeps its path and loses the query or fragment; a password before the host goes too.
 */
function sealUrls(text: string): string {
  return text.replace(WEB_URL, match => {
    const raw = match.replace(/[.,;:!?*_~]+$/, '');
    const tail = match.slice(raw.length);
    let url: URL;
    try { url = new URL(SCHEME.test(raw) ? raw : `https://${raw}`); } catch { return match; }
    const host = url.hostname.toLowerCase().replace(/\.$/, '');
    let path = url.pathname;
    try { path = decodeURIComponent(path); } catch { /* read as written */ }
    if (DISCORD_HOST.test(host) && /^\/api(?:\/v\d+)?\/webhooks\//i.test(path.replace(/[\\/]+/g, '/'))) return REDACTED + tail;
    let out = raw;
    const hashAt = out.indexOf('#');
    if (hashAt >= 0 && signedParams(out.slice(hashAt + 1).replace(/^[/!?]+/, ''))) out = `${out.slice(0, hashAt)}#${REDACTED}`;
    const queryAt = out.indexOf('?');
    if (queryAt >= 0 && (hashAt < 0 || queryAt < hashAt) && signedParams(url.search)) out = `${out.slice(0, queryAt)}?${REDACTED}`;
    if (url.password) out = out.replace(/^([a-z]+:[\\/]*)[^\\/@]*@/i, (_m, scheme: string) => `${scheme}${REDACTED}@`);
    return out + tail;
  });
}

export function redact(text: string): string {
  let out = sealUrls(text);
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

const PRIVATE_V4 = [/^127\./, /^10\./, /^192\.168\./, /^172\.(?:1[6-9]|2\d|3[01])\./, /^169\.254\./, /^100\.(?:6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./, /^0\.0\.0\.0$/];
/** Loopback, unique-local (fc00::/7), link-local (fe80::/10) and IPv4-mapped IPv6 addresses. */
const PRIVATE_V6 = /^(?:::1?|f[cd][0-9a-f]{0,2}:.*|fe[89ab][0-9a-f]?:.*|::ffff:.*)$/;

export type LinkKind = 'web' | 'bb' | 'local' | 'file';

function hostKind(hostname: string, bbHosts: readonly string[]): 'web' | 'bb' | 'local' {
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '');
  if (host === 'getbb.app' || host.endsWith('.getbb.app') || bbHosts.some(h => h.toLowerCase() === host)) return 'bb';
  if (host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local') || host.endsWith('.internal')
    || host.endsWith('.ts.net') || PRIVATE_V4.some(p => p.test(host)) || PRIVATE_V6.test(host) || !host.includes('.')) return 'local';
  return 'web';
}

/**
 * Classifies a link target. `web` stays a link; `bb` needs BB to open (a BB
 * Connect or configured BB host); `local` points at this machine or a private
 * network; `file` is a path or a non-web scheme.
 */
export function classifyLink(target: string, bbHosts: readonly string[]): LinkKind {
  let url: URL;
  try { url = new URL(target); } catch { return 'file'; }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') return 'file';
  return hostKind(url.hostname, bbHosts);
}

/**
 * A pull request link with nothing that can carry a token: no query, fragment, user info or port.
 * Null unless the target is a pull request on github.com.
 */
export function gitHubPullUrl(target: string): string | null {
  try {
    const url = new URL(target);
    const m = /^\/([\w.-]+)\/([\w.-]+)\/pull\/(\d+)(?:\/|$)/.exec(url.pathname);
    return url.protocol === 'https:' && url.hostname === 'github.com' && m ? `https://github.com/${m[1]}/${m[2]}/pull/${m[3]}` : null;
  } catch { return null; }
}

/** An http(s) URL from settings without user info, query or fragment, or null. */
export function settingsUrl(target: string): string | null {
  try {
    const url = new URL(target);
    if (url.protocol !== 'https:' && url.protocol !== 'http:') return null;
    url.username = ''; url.password = ''; url.search = ''; url.hash = '';
    return url.href;
  } catch { return null; }
}

const ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', '#39': "'" };

function safeCodePoint(n: number): string | null {
  return Number.isInteger(n) && n > 0 && n <= 0x10ffff && !(n >= 0xd800 && n <= 0xdfff) ? String.fromCodePoint(n) : null;
}

export function decodeEntities(text: string): string {
  return text.replace(/&(#x[0-9a-f]{1,6}|#\d{1,7}|[a-z]+\d*);/gi, (match, name: string) => {
    const lower = name.toLowerCase();
    if (ENTITIES[lower] !== undefined) return ENTITIES[lower]!;
    if (lower.startsWith('#x')) return safeCodePoint(parseInt(lower.slice(2), 16)) ?? match;
    if (lower.startsWith('#')) return safeCodePoint(Number(lower.slice(1))) ?? match;
    return match;
  });
}

/** `%XX` escapes and HTML entities decoded, up to three layers deep. */
function decodeEscapes(text: string): string {
  let out = text;
  for (let layer = 0; layer < 3; layer++) {
    const next = decodeEntities(out.replace(/(?:%[0-9A-Fa-f]{2})+/g, run => {
      try { return decodeURIComponent(run); } catch { return run.replace(/%([0-9A-Fa-f]{2})/g, (_m, hex: string) => String.fromCharCode(parseInt(hex, 16))); }
    }));
    if (next === out) break;
    out = next;
  }
  return out;
}

const LABELS = { bb: '[BB link]', local: '[local link]', file: '[local file]' } as const;

/**
 * Every URL in literal text, such as code, that only this machine or BB can open becomes a label:
 * a `file:` URL, any `scheme://` URL whose host is BB's or on a private network, and a bare BB
 * Connect host name. Each scheme is checked on its own, so a BB URL inside a web URL's query is
 * caught too.
 */
function unlinkPrivate(text: string, bbHosts: readonly string[]): string {
  let out = '';
  let last = 0;
  for (const m of text.matchAll(/(?<![a-z0-9+.-])(?:file:\/+(?=\S)|[a-z][a-z0-9+.-]{0,15}:\/\/)/gi)) {
    if (m.index < last) continue;
    const rest = text.slice(m.index);
    if (/^file:/i.test(rest)) {
      const url = /^file:[^\s<>"'`()[\]]*/i.exec(rest)![0].replace(/[.,;:!?*_~]+$/, '');
      out += text.slice(last, m.index) + LABELS.file;
      last = m.index + url.length;
      continue;
    }
    const url = /^[a-z][a-z0-9+.-]*:\/\/(?:[^\s/?#@()<>"'`]*@)?(?:\[[0-9a-f:.]+\])?[^\s<>"'`()[\]]*/i.exec(rest)![0].replace(/[.,;:!?*_~]+$/, '');
    let host: string;
    try { host = new URL(url).hostname; } catch { host = ''; }
    host ||= /^[a-z][a-z0-9+.-]*:\/\/(?:[^\s/?#@]*@)?(\[[0-9a-f:.]+\]|[a-z0-9.-]+)(?=[:/?#]|$)/i.exec(url)?.[1] ?? '';
    // A host that is not a host name at all, such as `${host}` in a code sample, is left as it is.
    const kind = /^[a-z0-9.-]+$|^\[[0-9a-f:.]+\]$/i.test(host) ? hostKind(host, bbHosts) : 'web';
    if (kind === 'web') continue;
    out += text.slice(last, m.index) + LABELS[kind];
    last = m.index + url.length;
  }
  out += text.slice(last);
  const named = bbHosts.filter(h => /[a-z]/i.test(h) && h.includes('.')).map(h => h.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
  const bare = new RegExp(`(?<![\\w.%-])(?:(?:[a-z0-9-]+\\.)+getbb\\.app${named.map(h => `|${h}`).join('')})(?!\\.?[\\w-])(?::\\d+)?(?:/[^\\s<>"'\`()[\\]]*)?`, 'gi');
  return out.replace(bare, match => {
    const kept = match.replace(/[.,;:!?*_~]+$/, '');
    return LABELS.bb + match.slice(kept.length);
  });
}

/** Configured secret values, longest first, so a webhook URL goes before the token inside it. */
function removeSecrets(text: string, secrets: readonly string[]): string {
  let out = text;
  for (const secret of secrets) if (secret.length >= 8) out = out.split(secret).join(REDACTED);
  return out;
}

/** Configured secrets, credential shapes and home paths, in literal and in escaped text. No link rule. */
export function redactAll(text: string, secrets: readonly string[]): string {
  return throughEscapes(text, s => redact(removeSecrets(s, secrets)));
}

/**
 * Applies `clean` to the literal text and to any run that hides something behind `%XX` escapes or
 * HTML entities. A run whose decoded form needed a change is replaced by that cleaned decoded form,
 * with whitespace and backticks escaped again so it cannot break a code block. Repeated until the
 * text no longer changes, so cleaning clean text changes nothing.
 */
function throughEscapes(text: string, clean: (s: string) => string): string {
  const once = (input: string) => clean(input).replace(/\S+/g, run => {
    if (!/%[0-9A-Fa-f]{2}|&#?[0-9A-Za-z]+;/.test(run)) return run;
    const decoded = decodeEscapes(run);
    const cleaned = clean(decoded);
    return cleaned === decoded ? run : cleaned.replace(/[\s`]/g, ch => encodeURIComponent(ch));
  });
  let out = once(text);
  for (let pass = 0; pass < 3; pass++) {
    const next = once(out);
    if (next === out) break;
    out = next;
  }
  return out;
}

/**
 * The last pass for text that leaves the plugin: configured secret values, credentials and home
 * paths are redacted and BB, private and `file:` links become labels, in the literal text and in
 * any run that hides them behind `%XX` escapes or HTML entities. Call it through the sealer in
 * `src/egress.ts`, which supplies the configured values.
 */
export function scrub(text: string, bbHosts: readonly string[], secrets: readonly string[] = []): string {
  return throughEscapes(text, s => unlinkPrivate(redact(removeSecrets(s, secrets)), bbHosts));
}
