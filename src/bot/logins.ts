/**
 * Whether a seat's provider is signed in on the machine a run would use. BB's provider list says only
 * whether a provider is enabled on this BB (`available`, with no machine). Whether it is signed in is
 * per machine: `system.providerStates({ hostId })`, the same health check BB's own settings show. A
 * route whose provider is not `ready` there starts nothing, and no other seat or provider is tried.
 */
import type { BbPluginApi } from '@get-bb/plugin-sdk';
import { bounded } from '../lifecycle.ts';

export const LOGIN_STATUSES = ['ready', 'unauthenticated', 'expired', 'not_installed', 'unsupported_version', 'unknown'] as const;
export type LoginStatus = typeof LOGIN_STATUSES[number];
export interface ProviderLogin { displayName: string; status: LoginStatus; loginCommand: string | null }
/** One machine's providers, by provider id. */
export type Logins = ReadonlyMap<string, ProviderLogin>;
/** The machine's providers, or null when BB could not say. Never cached. */
export type LoginSource = (hostId: string, signal: AbortSignal) => Promise<Logins | null>;

/** The longest one read may take. The host's calls take no signal. */
const HOST_MS = 10_000;
/** A provider's name when BB could not be read for it. */
const NAMES: Record<string, string> = { codex: 'Codex', 'claude-code': 'Claude Code' };

export function providerLoginSource(bb: Pick<BbPluginApi, 'sdk'>): LoginSource {
  return async (hostId, signal) => {
    try {
      const { providers } = await bounded(bb.sdk.system.providerStates({ hostId, signal }), signal, HOST_MS);
      return new Map(providers.map(p => [p.providerId, {
        displayName: p.displayName,
        status: (LOGIN_STATUSES as readonly string[]).includes(p.status) ? p.status as LoginStatus : 'unknown',
        loginCommand: p.loginCommand,
      }]));
    } catch (error) {
      if (signal.aborted) throw error;
      return null;
    }
  };
}

/**
 * What stops this seat on that machine, in words the owner can act on: the seat, the work and the
 * login it needs. Null when its provider is signed in there.
 */
export function loginProblem(logins: Logins | null, at: { provider: string; seat: string; work: string; machine: string }): string | null {
  const login = logins?.get(at.provider);
  if (login?.status === 'ready') return null;
  const name = login?.displayName ?? NAMES[at.provider] ?? at.provider;
  const why = `${at.work} work runs on the ${at.seat} seat, which uses ${name}`;
  const signIn = login?.loginCommand ? ` Sign in there with \`${login.loginCommand}\`.` : '';
  if (!logins) return `BB could not say whether ${name} is signed in on ${at.machine}, and ${why}.`;
  switch (login?.status) {
    case 'expired': return `the ${name} login on your BB (${at.machine}) has expired, and ${why}.${signIn}`;
    case 'not_installed': return `this needs ${name} installed and signed in on your BB (${at.machine}): ${why}.`;
    case 'unsupported_version': return `${name} on your BB (${at.machine}) is too old for BB to run, and ${why}. Update it there.`;
    case 'unknown': return `BB cannot tell whether ${name} is signed in on your BB (${at.machine}), and ${why}.${signIn}`;
    case 'unauthenticated':
    case undefined:
    default: return `this needs a ${name} login on your BB (${at.machine}): ${why}.${signIn}`;
  }
}
