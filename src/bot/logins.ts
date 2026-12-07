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
/** One machine's providers' sign-in states, by provider id. Nothing else BB says about a provider is kept. */
export type Logins = ReadonlyMap<string, { status: LoginStatus }>;
/** The machine's providers, or null when BB could not say. Never cached. */
export type LoginSource = (hostId: string, signal: AbortSignal) => Promise<Logins | null>;

/** The longest one read may take. The host's calls take no signal. */
const HOST_MS = 10_000;
/**
 * The providers this plugin can name and how each is signed in: fixed words of its own. BB's display
 * name and login command for a provider are text BB supplies, and no reply repeats them.
 */
const KNOWN = new Map<string, { name: string; signIn: string }>([
  ['codex', { name: 'Codex', signIn: 'codex login' }],
  ['claude-code', { name: 'Claude Code', signIn: 'claude /login' }],
]);

export function providerLoginSource(bb: Pick<BbPluginApi, 'sdk'>): LoginSource {
  return async (hostId, signal) => {
    try {
      const { providers } = await bounded(bb.sdk.system.providerStates({ hostId, signal }), signal, HOST_MS);
      return new Map(providers.map(p => [p.providerId, { status: (LOGIN_STATUSES as readonly string[]).includes(p.status) ? p.status as LoginStatus : 'unknown' }]));
    } catch (error) {
      if (signal.aborted) throw error;
      return null;
    }
  };
}

/**
 * What stops this seat on the sender's machine, in words the owner can act on: the seat, the work
 * and the login it needs. Null when its provider is signed in there. Fixed words over registry keys:
 * the machine is named by whoever calls this, by its id.
 */
export function loginProblem(logins: Logins | null, at: { provider: string; seat: string; work: string }): string | null {
  const login = logins?.get(at.provider);
  if (login?.status === 'ready') return null;
  const known = KNOWN.get(at.provider);
  const name = known?.name ?? 'its provider';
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
