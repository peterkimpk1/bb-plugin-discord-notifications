/**
 * What kind of Discord channel an id is. A channel record holds an id someone typed, and a thread
 * has an id like any channel's: Discord is asked before an id is treated as a channel a new request
 * can be posted in. A thread never becomes a channel or a channel a thread, so an answer is kept for
 * as long as the plugin is loaded. Anything else is not kept and is never read as "a channel": no
 * answer (null), or Discord's answer that the bot may not see such a channel (`unseen`), which
 * access granted later changes.
 */
import { setTimeout as sleep } from 'node:timers/promises';
import { botChannel, type BotRequestOptions, type ChannelKind } from '../discord/webhook.ts';
import { bounded } from '../lifecycle.ts';

const START_LOOKUP_MS = 30_000;
type Answer = ChannelKind | 'unseen' | null;

/** The most answers kept. Ids come from channel records, so there are few. */
const KEPT = 500;

export type Kinds = ReturnType<typeof createKinds>;

export function createKinds(current: () => (BotRequestOptions & { lifetime: AbortSignal }) | null) {
  const known = new Map<string, ChannelKind>();

  /**
   * `serverErrors`, with `waitForLimit`: until it aborts, a 5xx answer is asked again a second later
   * inside the same 30 s budget, instead of ending the lookup at once (NM-3707).
   */
  function of(id: string, signal: AbortSignal): Promise<Answer>;
  function of(id: string, signal: AbortSignal, waitForLimit: boolean, serverErrors?: AbortSignal): Promise<Answer | 'rate-limited'>;
  async function of(id: string, signal: AbortSignal, waitForLimit = false, serverErrors?: AbortSignal): Promise<Answer | 'rate-limited'> {
    const cached = known.get(id);
    if (cached) return cached;
    const bot = current();
    if (!bot) return null;

    // An admitted message belongs to the worker across socket reconnects, but
    // a new token must never continue a lookup started by the previous bot.
    const lifetime = AbortSignal.any([signal, bot.lifetime]);
    const deadline = waitForLimit ? AbortSignal.timeout(START_LOOKUP_MS) : null;
    const request = deadline ? AbortSignal.any([lifetime, deadline]) : lifetime;
    let limited = false;
    const lookup = async (): Promise<Answer> => {
      while (!request.aborted) {
        const r = await botChannel(bot, id, request);
        if (request.aborted) break;
        if (r.ok) {
          known.set(id, r.kind);
          for (const first of known.keys()) { if (known.size <= KEPT) break; known.delete(first); }
          return r.kind;
        }
        if (r.held || r.status === 429) limited = true;
        else if (deadline && serverErrors && !serverErrors.aborted && r.status !== null && r.status >= 500) {
          await sleep(1000, undefined, { signal: AbortSignal.any([request, serverErrors]) }).catch(() => undefined);
          if (serverErrors.aborted) return null;
          continue;
        } else if (r.status !== null) return r.status >= 400 && r.status < 500 ? 'unseen' : null;
        if (!waitForLimit || !limited || r.retryMs === null) return null;
        await sleep(Math.min(START_LOOKUP_MS, Math.max(1, r.retryMs)), undefined, { signal: request });
      }
      return null;
    };
    const answer = await (deadline ? bounded(lookup(), request, START_LOOKUP_MS) : lookup()).catch(() => null);
    return limited && deadline?.aborted && !lifetime.aborted ? 'rate-limited' : answer;
  }
  return { known: (id: string) => known.get(id) ?? null, of };
}
