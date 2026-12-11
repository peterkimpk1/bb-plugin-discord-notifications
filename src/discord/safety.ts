/**
 * Rules that keep untrusted text safe in Discord: credentials and home paths
 * are redacted, mentions cannot ping or highlight, and links that need BB to
 * open are recognised so they can become plain labels. `scrub` applies the
 * credential and link rules to literal and decoded text alike.
 */

export const REDACTED = '[redacted]';

/**
 * Each pattern replaces its whole match, or what `keep` makes of it and its numbered groups, or what
 * `named` makes of its named groups.
 */
type Rule = {
  pattern: RegExp;
  keep?: (match: string, ...groups: string[]) => string;
  named?: (match: string, groups: Record<string, string | undefined>) => string;
};
/** Discord's hosts: `discord.com`, `discordapp.com` and every host under them, such as `canary.` and `ptb.`. */
const DISCORD_HOST = /(?:^|[^a-z0-9-])discord(?:app)?\.com$/;
/** A host as text: what runs back from its end up to `:`, `@` or a code point the URL standard forbids in a host. */
const HOST_TEXT = /[^\0\t\n\r #/:<>?@[\\\]^|]*$/;
/** Punctuation that text or Markdown puts around a link, after which a link starts: `(`, `<`, `"`, `=`, `**`. */
const AROUND_LINK = /[<>()[\]{}"'`|*~,;=!]/;

/** `text` with `%XX` escapes and HTML entities decoded (`decodeEscapes`), when it has any. */
const unescaped = (text: string) => (/[%&]/.test(text) ? decodeEscapes(text) : text);

/**
 * True when `part`, the text before a `/` or `\`, ends in one of Discord's hosts as a URL parser
 * reads it: after any user info and before any port, with `%XX` escapes, any case, full-width
 * letters or a trailing dot.
 */
function isDiscordHost(part: string): boolean {
  const host = HOST_TEXT.exec(unescaped(part.slice(part.lastIndexOf('@') + 1)).replace(/:\d*$/, ''))![0];
  // Only letters outside ASCII can map to `discord`; in ASCII a host is only lowered in case.
  if (!/discord/i.test(host) && !/[^\x00-\x7f]/.test(host)) return false;
  try { return DISCORD_HOST.test(new URL(`https://${host}`).hostname.replace(/\.+$/, '')); } catch { return false; }
}

/**
 * The segments of a path as each reading builds them, after each segment it adds. A URL parser reads
 * `\` as `/`, resolves `.` and `..` (escaped too) and keeps empty segments; a server may also drop
 * empty segments and decode `%2F`. Each segment is compared decoded and in lower case.
 */
function* pathReadings(path: string): Generator<readonly string[]> {
  for (const text of new Set([path, unescaped(path)])) {
    for (const keepEmpty of [true, false]) {
      const segments: string[] = [];
      for (const raw of text.split(/[/\\]/)) {
        const segment = unescaped(raw).toLowerCase();
        if (segment === '.') continue;
        if (segment === '..') { segments.pop(); continue; }
        if (!segment && !keepEmpty) continue;
        segments.push(segment);
        if (segment) yield segments;
      }
    }
  }
}
const someReading = (path: string, test: (segments: readonly string[]) => boolean) => {
  for (const segments of pathReadings(path)) if (test(segments)) return true;
  return false;
};
/** Discord's webhook API: `api`, then `v<N>` if any, then `webhooks` and a segment after it. */
const isWebhookApi = (s: readonly string[]) => s[0] === 'api' && (s[1] === 'webhooks' ? s.length > 2 : /^v\d+$/.test(s[1] ?? '') && s[2] === 'webhooks' && s.length > 3);
/** `webhooks`, then an id and a token in the shapes Discord issues: a webhook's credential on any host. */
const endsInWebhookKey = (s: readonly string[]) => s.length >= 3 && /(?:^|[^a-z0-9_-])webhooks$/.test(s.at(-3)!) && /^\d{17,20}$/.test(s.at(-2)!) && /^[a-z0-9_-]{60}/.test(s.at(-1)!);

/** How many of Discord's hosts in one run have the path after them read (`webhookStart`). */
const MAX_HOSTS_READ = 16;

/** Where a link that ends past `before` starts: just after the last punctuation around it, or at the run's start. */
function linkStart(run: string, before: number): number {
  for (let i = before - 1; i >= 0; i--) if (AROUND_LINK.test(run[i]!)) return i + 1;
  return 0;
}

/**
 * Where a Discord webhook URL starts in `run`, text with no whitespace, or -1. It is read the way a
 * URL parser and Discord read it, not by one spelling: one of Discord's hosts (`isDiscordHost`), then a
 * path that reaches `/api[/v<N>]/webhooks/<id>` in some reading (`pathReadings`). Like a signed
 * attachment link's `hm=`, the webhook's id and token are a secret on any host or none, so
 * `webhooks/<id>/<token>` in the shapes Discord issues is one too. Every step of a path is read, so a
 * `..` after the token does not hide it.
 */
function webhookStart(run: string): number {
  const plain = unescaped(run);
  if (!/webhooks/i.test(plain)) return -1;
  const starts: number[] = [];
  // A host ends at `/`, `\`, `?` or `#`, and a path at `?` or `#`.
  const parts = run.split(/[/\\?#]/);
  let end = -1;
  let hosts = 0;
  for (const part of parts) {
    const start = end + 1;
    end = start + part.length;
    if ((run[end] !== '/' && run[end] !== '\\') || !isDiscordHost(part)) continue;
    // Each host's path is read from there on, so a run naming more hosts than this costs too much to read: it goes whole.
    if (++hosts > MAX_HOSTS_READ) { starts.push(0); break; }
    // With user info the link starts before the host's part; without, that part may start with text before the link (`url=https:discord.com`).
    if (someReading(/^[^?#]*/.exec(run.slice(end + 1))![0], isWebhookApi)) { starts.push(linkStart(run, part.includes('@') ? start : end)); break; }
  }
  if (/\d{17}/.test(plain) && someReading(run.replace(/[?#]/g, '/'), endsInWebhookKey)) {
    // The link starts before the first part that names `webhooks`.
    let offset = 0;
    for (const part of parts) {
      if (/webhooks/i.test(unescaped(part))) break;
      offset += part.length + 1;
    }
    starts.push(offset > run.length ? 0 : linkStart(run, offset));
  }
  return starts.length ? Math.min(...starts) : -1;
}

/**
 * The webhook URL in `run` redacted to the run's end. Up to four closing marks at the end stay, so
 * Markdown around it still closes, unless they follow a `/` or `\` and are a path segment (`/..`).
 */
function sealWebhook(run: string): string {
  const start = webhookStart(run);
  if (start < 0) return run;
  const rest = run.slice(start);
  const marks = /[)\]}>"'`*~.,;:!]{0,4}$/.exec(rest)![0];
  return `${run.slice(0, start)}${REDACTED}${/[/\\]$/.test(rest.slice(0, rest.length - marks.length)) ? '' : marks}`;
}

const CREDENTIALS: Rule[] = [
  { pattern: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z0-9 ]*PRIVATE KEY-----|$)/g },
  // A Discord webhook URL in any spelling (`webhookStart`). Only a run that names `webhooks`, or holds an escape that may, is read.
  { pattern: /(?<!\S)(?=\S*?(?:webhooks|[%&]))\S+/gi, keep: sealWebhook },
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
];

/** `/Users/<name>`, `/home/<name>` and `C:\Users\<name>` become `~`. */
const HOME_PATH = /(?:\/Users|\/home)\/(?!Shared\b)[^/\s'"`)\]<>]+|\b[A-Za-z]:\\Users\\[^\\\s'"`)\]<>]+/g;

function applyRules(text: string, rules: readonly Rule[]): string {
  let out = text;
  for (const { pattern, keep, named } of rules) {
    out = out.replace(pattern, (...args) => {
      const last = args.at(-1);
      if (named) return named(args[0] as string, typeof last === 'object' && last ? last as Record<string, string | undefined> : {});
      if (!keep) return REDACTED;
      const groups = args.slice(1, -2).map(g => (typeof g === 'string' ? g : ''));
      return keep(args[0] as string, ...groups);
    });
  }
  return out;
}

export function redact(text: string): string {
  return applyRules(text, CREDENTIALS).replace(HOME_PATH, '~');
}

/** What a link's path may hold, up to the first character that ends a link in text or Markdown. */
const PATH = String.raw`[^\s<>"'\x60()[\]]+`;
/** A host's own spelling: any case, a trailing dot, an explicit port. */
const at = (host: string) => new RegExp(String.raw`\b(https?:\/\/${host}\.?(?::\d*)?\/)${PATH}`, 'gi');
const keepBase = (_m: string, base: string) => `${base}${REDACTED}`;
/**
 * Rules for text an agent wrote that goes to Discord: a run's final reply (`src/bot/run-replies.ts`).
 * They are kept apart from `CREDENTIALS`, so intake reads and stores every message as before.
 * Tokens that ride in a link come first.
 */
const LINK_TOKENS: Rule[] = [
  // User info of any shape, a bare token included (`https://<token>@github.com/...`), JSON-escaped too: it goes whole.
  { pattern: /\b([a-z][a-z0-9+.-]*:(?:\\?\/){2})[^\s/@?#]+@/gi, keep: (_m, scheme) => scheme },
  // Webhooks whose path is the secret: Slack, Microsoft Teams and Office 365 connectors, Zapier, IFTTT.
  { pattern: at(String.raw`hooks\.slack(?:-gov)?\.com`), keep: keepBase },
  { pattern: at(String.raw`[a-z0-9-]+(?:\.[a-z0-9-]+)*\.webhook\.office\.com`), keep: keepBase },
  { pattern: at(String.raw`outlook\.office(?:365)?\.com\/webhook`), keep: keepBase },
  { pattern: at(String.raw`hooks\.zapier\.com`), keep: keepBase },
  { pattern: at(String.raw`maker\.ifttt\.com`), keep: keepBase },
  // A Telegram bot token, in the bot API's path (`/bot<id>:<token>/`, `/file/bot…`) or alone.
  { pattern: /\bbot\d{3,}:[A-Za-z0-9_-]{20,}/g, keep: () => `bot${REDACTED}` },
  { pattern: /\b\d{6,}:AA[A-Za-z0-9_-]{30,}\b/g },
  // A Hugging Face token, in user info or alone.
  { pattern: /\bhf_[A-Za-z0-9]{30,}\b/g },
];

/**
 * Where a link starts: a scheme and two slashes, JSON-escaped (`https:\/\/`) or not, or, with no
 * scheme, a host name followed by a path (`acct.blob.core.windows.net/c/b`).
 */
const LINK_START = /\b[a-z][a-z0-9+.-]*:(?:\\?\/){2}|(?<![\w@./\\-])(?:[a-z0-9-]+\.)+[a-z]{2,}\.?(?::\d+)?(?=\\?\/)/i;

/**
 * Every link loses its query and fragment, where a signed link's signature or a token rides. From
 * the link's start, everything from the first `?` or `#` to the end of its whitespace-delimited run
 * goes, whatever characters the path holds; up to four closing marks at the end of the run stay, so
 * Markdown around the link still closes.
 */
function withoutQueries(text: string): string {
  return text.replace(/\S+/g, run => {
    const start = LINK_START.exec(run);
    if (!start) return run;
    const mark = run.slice(start.index).search(/[?#]/);
    if (mark < 0) return run;
    const end = start.index + mark;
    return run.slice(0, end) + /[)\]}>"'`*_.,;:!]{0,4}$/.exec(run.slice(end + 1))![0];
  });
}

/** A key that names a secret by its last word, any case: `APP_KEY`, `DB_PASS`, `"client_secret"`. */
const SECRET_KEY = String.raw`[A-Za-z0-9_.-]*(?:KEY|PASS|PWD|PASSPHRASE|PASSWORD|PASSWD|SALT|DSN|SECRET|TOKEN|CREDENTIAL|CREDENTIALS)`;
/** Markdown around a key or a separator: backticks, `*` and `_` (two of each makes six). */
const WRAP = String.raw`[*_\x60]{0,6}`;
/** The key, quoted or not, with any Markdown around it. */
const KEY = String.raw`${WRAP}(?<q>["']?)${SECRET_KEY}\k<q>${WRAP}`;
/** A quoted or backticked string. */
const QUOTED = String.raw`"(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*'|\x60[^\x60\n]+\x60`;
/** A YAML block scalar: `|` or `>`, then the indented lines under it. */
const BLOCK = String.raw`[|>][-+]?[ \t]*\r?\n(?:[ \t]+\S[^\n]*(?:\r?\n|$))+`;
/**
 * A value: a quoted or backticked string, a YAML block scalar, or else up to the next space or
 * quote. Emphasis just before it (`**`, `_`) is not part of it.
 */
const VALUE = String.raw`(?<value>${QUOTED}|${BLOCK}|[^\s"'\x60]+)`;
/** `=`, `:`, `:=`, `=>`, `->`, `→`, an em or en dash, or a hyphen with space on both sides; not `==` or `::`. */
const SEPARATOR = String.raw`(?:[ \t]*(?::=|=>|->|→|[—–]|[:=](?![=:]))|[ \t]+-(?=[ \t]))`;
const BEFORE_VALUE = String.raw`[ \t]*(?<open>[*_]{0,2})[ \t]*`;
const STARTS = String.raw`(?<![\w.-])`;

/**
 * Every way a reply pairs a secret-named key with its value, each ending in the value:
 * - the key, a `SEPARATOR` and the value, with Markdown around the key, the separator or the value
 *   (`` - `DB_PASS`: `x` ``, `**Password:** x`, `'password' => 'x'`, `` **DB_PASS** — `x` ``)
 * - `KEY is` or `KEY was` and a quoted or backticked value
 * - prose that sets one: `set|sets|setting|change(d)|update(d)|rotate(d) [the] KEY to|as value`
 * - a command-line flag and its next word: `--password x`
 * - a Kubernetes pair: `name: KEY` with `value: x` on the next line
 */
const SECRET_PAIRS = [
  String.raw`(?<head>${STARTS}${KEY}${SEPARATOR}${BEFORE_VALUE})${VALUE}`,
  String.raw`(?<head>${STARTS}${KEY}[ \t]+(?:is|was)${BEFORE_VALUE})(?<value>${QUOTED})`,
  String.raw`(?<head>(?<![\w-])(?:set|sets|setting|changed?|changing|updated?|updating|rotated?|rotating)[ \t]+(?:(?:the|my|your|its|our|a|an)[ \t]+)?${KEY}[ \t]+(?:to|as)${BEFORE_VALUE})${VALUE}`,
  String.raw`(?<head>(?<![\w-])--${SECRET_KEY}[ \t]+${BEFORE_VALUE})(?!-)${VALUE}`,
  String.raw`(?<head>${STARTS}name:[ \t]*${KEY}[ \t]*\r?\n[ \t]*-?[ \t]*value:${BEFORE_VALUE})${VALUE}`,
].map(source => new RegExp(source, 'gi'));
/** A type or literal word (`string`, `true`, `null`) or a variable reference (`$DB_PASS`, `${DB_PASS}`) is not a secret. */
const NOT_SECRET = /^(?:string|number|boolean|true|false|null|undefined|none|\$\{?[A-Za-z_][\w.]*\}?)[,;)\]}]*$/i;

/**
 * The value redacted, its quotes or backticks kept. Emphasis opened just before an unquoted value
 * (`**x**`) still closes after it.
 */
function redactValue(head: string, open: string, value: string): string {
  if (/^[|>]/.test(value) && value.includes('\n')) return `${head}${REDACTED}${value.endsWith('\n') ? '\n' : ''}`;
  const bare = value.replace(/^(["'\x60])([\s\S]*)\1$/, '$2');
  if (NOT_SECRET.test(bare)) return `${head}${value}`;
  if (bare !== value) return `${head}${value[0]}${REDACTED}${value[0]}`;
  const close = [...open].reverse().join('');
  return close && value.length > close.length && value.endsWith(close) ? `${head}${REDACTED}${close}` : `${head}${REDACTED}`;
}

const SECRET_KEYS: Rule[] = [
  ...SECRET_PAIRS.map((pattern): Rule => ({
    pattern,
    named: (_m, g) => redactValue(g.head ?? '', g.open ?? '', g.value ?? ''),
  })),
  // A Markdown table row whose first cell is a secret-named key: the next cell goes, unless the row
  // is a header (the next line is the `|---|` delimiter row). A first cell of just `pass` is a test
  // result, not a key.
  {
    pattern: new RegExp(String.raw`(?<head>^[ \t]*\|[ \t]*(?![*_\x60"']*pass[*_\x60"']*[ \t]*\|)${KEY}[ \t]*\|[ \t]*)(?<cell>[^|\n]*?)(?=[ \t]*(?:\||$))(?![^\n]*\n[ \t]*\|?[ \t]*:?-{3,})`, 'gim'),
    named: (match, { head, cell }) => (!cell || NOT_SECRET.test(cell.replace(/^\x60(.*)\x60$/, '$1')) ? match : `${head}${REDACTED}`),
  },
  // An XML element named for a secret: `<password>x</password>`.
  {
    pattern: new RegExp(String.raw`(<(${SECRET_KEY})>)([^<\n]+)(?=</\2>)`, 'gi'),
    keep: (match, open, _name, value) => (NOT_SECRET.test(value) ? match : `${open}${REDACTED}`),
  },
];

/**
 * True when a run reads as random rather than as words: split the way a reader splits it (`Thread`,
 * `UUID`, `2`, `x`), its pieces average under three characters. Identifiers, paths and slugs read as
 * words; base64 and random hex do not.
 */
function randomLooking(run: string): boolean {
  const pieces = run.match(/[A-Z]{2,}(?![a-z])|[A-Z]?[a-z]+|[A-Z]|\d+/g) ?? [];
  const chars = pieces.reduce((n, piece) => n + piece.length, 0);
  return pieces.length > 0 && chars / pieces.length < 3;
}
const mixed = (run: string) => /[A-Z]/.test(run) && /[a-z]/.test(run) && /\d/.test(run);
/**
 * A catch-all for tokens no rule names. A git SHA (lowercase hex of up to 40 characters) stays
 * readable.
 */
const BARE_TOKENS: Rule[] = [
  // A prefixed key (`shpat_…`, `lin_api_…`, `pypi-…`, `dop_v1_…`): a lowercase prefix of up to two
  // words, then a random-looking run of at least 16 letters and digits. The prefix stays.
  {
    pattern: /(?<![A-Za-z0-9_-])([a-z][a-z0-9]{1,9}(?:[_-][a-z0-9]{1,8})?[_-])([A-Za-z0-9_-]{20,})/g,
    keep: (match, prefix, tail) => {
      const longest = tail.split(/[_-]/).reduce((a, b) => (b.length > a.length ? b : a), '');
      const sha = prefix.endsWith('-') && /^[0-9a-f]{1,40}$/.test(tail);
      return longest.length >= 16 && /[a-z]/i.test(longest) && /\d/.test(longest) && randomLooking(longest) && !sha ? `${prefix}${REDACTED}` : match;
    },
  },
  // Hex of 32 or more characters, unless it is lowercase and no longer than a SHA-1.
  {
    pattern: /(?<![A-Za-z0-9])[0-9A-Fa-f]{32,}(?![A-Za-z0-9])/g,
    keep: match => (/[a-f]/i.test(match) && /\d/.test(match) && !/^[0-9a-f]{1,40}$/.test(match) ? REDACTED : match),
  },
  // Base64 or base64url of 32 or more characters that mixes upper case, lower case and digits and reads as random.
  {
    pattern: /(?<![A-Za-z0-9+/_=-])[A-Za-z0-9+/_-]{32,}={0,2}(?![A-Za-z0-9+/_=-])/g,
    keep: match => (mixed(match) && randomLooking(match) ? REDACTED : match),
  },
];

const RUN_TEXT: Rule[] = [...LINK_TOKENS, ...SECRET_KEYS, ...BARE_TOKENS];

/**
 * What a run's final reply still needs after the sealer, in literal text and behind `%XX` escapes or
 * HTML entities: every link loses its query and fragment, tokens carried in links go, the value of
 * any key that names a secret goes, and so does any long random-looking run.
 */
export function redactRunText(text: string): string {
  return throughEscapes(text, s => applyRules(withoutQueries(s), RUN_TEXT));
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
