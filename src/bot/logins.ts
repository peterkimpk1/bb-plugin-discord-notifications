/**
 * Whether a seat's provider is signed in on the machine a run would use. BB's provider list says only
 * whether a provider is enabled on this BB (`available`, with no machine). Whether it is signed in is
 * per machine: `system.providerStates({ hostId })`, the same health check BB's own settings show. A
 * route whose provider is not `ready` there starts nothing, and no other seat or provider is tried.
 */
import type { BbPluginApi } from '@get-bb/plugin-sdk';
import { redact } from '../discord/safety.ts';
import { bounded } from '../lifecycle.ts';

export const LOGIN_STATUSES = ['ready', 'unauthenticated', 'expired', 'not_installed', 'unsupported_version', 'unknown'] as const;
export type LoginStatus = typeof LOGIN_STATUSES[number];
/**
 * One machine's providers' sign-in states, by provider id, and BB's display name for each. Nothing
 * else BB says about a provider is kept.
 */
export type Logins = ReadonlyMap<string, { status: LoginStatus; name?: string }>;
/** The machine's providers, or null when BB could not say. Never cached. */
export type LoginSource = (hostId: string, signal: AbortSignal) => Promise<Logins | null>;

/** The longest one read may take. The host's calls take no signal. */
const HOST_MS = 10_000;
/**
 * The providers this plugin names, and how each is signed in, in fixed words of its own. Any other
 * provider (NM-3681) is named as BB names it, when that name is plain (`plainName`), and otherwise by
 * its id. BB's login command is text BB supplies, and no reply repeats it.
 */
const KNOWN = new Map<string, { name: string; signIn: string }>([
  ['codex', { name: 'Codex', signIn: 'codex login' }],
  ['claude-code', { name: 'Claude Code', signIn: 'claude /login' }],
]);
/**
 * BB's display name for a provider, when it is plain words a reply can carry: letters, digits,
 * spaces, dots, pluses and dashes, at most 32 of them. A name with a link, a mention or markup is not.
 */
const PLAIN_NAME = /^[\p{L}\p{N}](?:[\p{L}\p{N} .+-]{0,30}[\p{L}\p{N}+.])?$/u;
const plainName = (name: string | undefined) => (name && PLAIN_NAME.test(name) && redact(name) === name ? name : null);
/** A provider's name in a reply: the plugin's own words, BB's plain name, or the registry's id for it as code. */
function providerName(provider: string, login: { name?: string } | undefined): string {
  const id = provider.replace(/[^\w.+-]/g, '');
  return KNOWN.get(provider)?.name ?? plainName(login?.name) ?? (id ? `\`${id}\`` : 'its provider');
}

export function providerLoginSource(bb: Pick<BbPluginApi, 'sdk'>): LoginSource {
  return async (hostId, signal) => {
    try {
      const { providers } = await bounded(bb.sdk.system.providerStates({ hostId, signal }), signal, HOST_MS);
      return new Map(providers.map(p => [p.providerId, {
        status: (LOGIN_STATUSES as readonly string[]).includes(p.status) ? p.status as LoginStatus : 'unknown', name: p.displayName,
      }]));
    } catch (error) {
      if (signal.aborted) throw error;
      return null;
    }
  };
}

/**
 * The providers at a usage limit on a machine, or null when BB could not say. BB's
 * `system.usageLimits({ hostId })` reports each provider's usage windows; a provider with a window at
 * 100% used or more is at its limit (FV-42). A provider BB reports no windows for, or an error for,
 * is not. Only the provider ids are kept: never the account or plan BB names with them.
 */
export type UsageSource = (hostId: string, signal: AbortSignal) => Promise<ReadonlySet<string> | null>;

export function providerUsageSource(bb: Pick<BbPluginApi, 'sdk'>): UsageSource {
  return async (hostId, signal) => {
    try {
      const usage = await bounded(bb.sdk.system.usageLimits({ hostId, signal }), signal, HOST_MS);
      const out = new Set<string>();
      for (const [providerId, u] of Object.entries(usage ?? {})) {
        if (u?.status === 'ok' && Array.isArray(u.windows) && u.windows.some(w => typeof w?.usedPercent === 'number' && w.usedPercent >= 100)) out.add(providerId);
      }
      return out;
    } catch (error) {
      if (signal.aborted) throw error;
      return null;
    }
  };
}

/**
 * What stops this seat on the sender's machine, in words the owner can act on: the seat, the work
 * and the login it needs. Null when its provider is signed in there. Fixed words over registry keys,
 * and the provider as `providerName` names it: the machine is named by whoever calls this, by its id.
 */
export function loginProblem(logins: Logins | null, at: { provider: string; seat: string; work: string }): string | null {
  const login = logins?.get(at.provider);
  if (login?.status === 'ready') return null;
  const known = KNOWN.get(at.provider);
  const name = providerName(at.provider, login);
  const why = `${at.work} work runs on the ${at.seat} seat, which uses ${name}`;
  const signIn = known ? ` Sign in there with \`${known.signIn}\`.` : '';
  if (!logins) return `BB could not say whether ${name} is signed in on your BB machine, and ${why}.`;
  switch (login?.status) {
    case 'expired': return `the ${name} login on your BB machine has expired, and ${why}.${signIn}`;
    case 'not_installed': return `this needs ${name} installed and signed in on your BB machine: ${why}.`;
    case 'unsupported_version': return `${name} on your BB machine is too old for BB to run, and ${why}. Update it there.`;
    case 'unknown': return `BB cannot tell whether ${name} is signed in on your BB machine, and ${why}.${signIn}`;
    case 'unauthenticated':
    case undefined:
    default: return `this needs a ${name} login on your BB machine: ${why}.${signIn}`;
  }
}
