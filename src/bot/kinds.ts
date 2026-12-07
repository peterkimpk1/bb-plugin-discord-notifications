/**
 * What kind of Discord channel an id is. A channel record holds an id someone typed, and a thread
 * has an id like any channel's: Discord is asked before an id is treated as a channel a new request
 * can be posted in. A thread never becomes a channel or a channel a thread, so an answer is kept for
 * as long as the plugin is loaded. Anything else is not kept and is never read as "a channel": no
 * answer (null), or Discord's answer that the bot may not see such a channel (`unseen`), which
 * access granted later changes.
 */
import type { ChannelKind } from '../discord/webhook.ts';

/** The most answers kept. Ids come from channel records, so there are few. */
const KEPT = 500;

export interface Kinds {
  /** What Discord has already said about `id`, or null. Reads nothing. */
  known(id: string): ChannelKind | null;
  /** Asks Discord unless it has already said. Null when it did not say this time; `unseen` when it refused the bot. */
  of(id: string, signal: AbortSignal): Promise<ChannelKind | 'unseen' | null>;
}

export function createKinds(lookup: (id: string, signal: AbortSignal) => Promise<ChannelKind | 'unseen' | null>): Kinds {
  const known = new Map<string, ChannelKind>();
  return {
    known: id => known.get(id) ?? null,
    async of(id, signal) {
      const kept = known.get(id);
      if (kept) return kept;
      const kind = await lookup(id, signal);
      if (kind === null || kind === 'unseen') return kind;
      known.set(id, kind);
      for (const first of known.keys()) { if (known.size <= KEPT) break; known.delete(first); }
      return kind;
    },
  };
}
