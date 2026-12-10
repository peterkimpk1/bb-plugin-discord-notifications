import type { BbPluginApi } from '@get-bb/plugin-sdk';
import type { Sealer } from '../egress.ts';
import { formatEvent } from './format.ts';
import { createDiscordQueue, laneFor, type Claim, type OutboxRecorder, type Resolve } from './queue.ts';
import type { DiscordPayload, FormatEvent } from './types.ts';

/** The destination backed by the plugin's own webhook setting. */
export const NOTIFICATIONS = 'notifications';
/** The team feed's forum webhook (`src/team-feed/`): one forum post per Factory run. */
export const TEAM_FEED = 'team-feed';
/**
 * The team feed destination for one webhook, named by its id alone. A row queued for one webhook
 * never goes out through another, which could not edit the first one's messages.
 */
export const teamFeedDestination = (webhookId: string) => `${TEAM_FEED}:${webhookId}`;

/**
 * Formats events and sends them through the outbox. A producer (the team
 * feed, the intake) calls `post`; the plugin's delivery service calls
 * `deliverNext`. Destinations are names resolved at send time, so no
 * webhook URL is ever stored with a queued message.
 */
export function createDiscordDelivery(bb: Pick<BbPluginApi, 'storage'>, outbox: OutboxRecorder, options: {
  resolve: Resolve;
  seal: Sealer;
}) {
  const queue = createDiscordQueue(bb, outbox, options.seal);
  return {
    queue,
    /**
     * Formats `event` for `destination` and queues it under `eventId`; a
     * repeated id adds nothing. `images` holds the bytes for each screenshot ref.
     */
    post(eventId: string, destination: string, event: FormatEvent, images: ReadonlyMap<string, Uint8Array> = new Map()): { added: boolean; payloads: DiscordPayload[] } {
      const transport = options.resolve(destination);
      if (!transport || 'refuse' in transport || 'skip' in transport) throw new Error(`Discord destination "${destination}" is not configured`);
      const payloads = formatEvent(event, { capabilities: transport.capabilities, seal: options.seal });
      return { added: queue.enqueue(eventId, laneFor(event, eventId), destination, payloads, images), payloads };
    },
    /** Each row of an event, in order: whether it went out. */
    status(eventId: string) {
      return queue.status(eventId);
    },
    /** How many times a row was taken to be sent; null when there is no such row. */
    /** Each row of an event, in order, with the form of the message it carries. */
    parts(eventId: string) {
      return queue.parts(eventId);
    },
    attempts(rowId: string) {
      return queue.attempts(rowId);
    },
    /** Queues payloads that were already formatted, such as the sample post. */
    postPayloads(eventId: string, lane: string, destination: string, payloads: DiscordPayload[], images: ReadonlyMap<string, Uint8Array>) {
      return queue.enqueue(eventId, lane, destination, payloads, images);
    },
    /** `postPayloads` for something that may be queued once per `key`: see `enqueueOnce` in the queue. */
    postOnce(key: string, again: boolean, inherited: Claim | null, eventId: string, lane: string, destination: string, payloads: DiscordPayload[], images: ReadonlyMap<string, Uint8Array>, now?: number) {
      return queue.enqueueOnce(key, again, inherited, eventId, lane, destination, payloads, images, now);
    },
    /** Sends the next due payload. `id` is null when nothing was due. */
    async deliverNext(signal: AbortSignal): Promise<{ sent: boolean; error: string | null; id: string | null }> {
      const item = queue.next(Date.now(), destination => {
        const target = options.resolve(destination);
        return target !== null && ('refuse' in target || 'skip' in target || (target.blockedMs?.() ?? 0) === 0);
      });
      if (!item) return { sent: false, error: null, id: null };
      // Asked again for this row: its destination may refuse it, or not need it, for a reason of its own.
      const row = { id: item.id, write: item.payload.write, ...(item.payload.shows ? { shows: item.payload.shows } : {}) };
      const target = options.resolve(item.destination, row);
      if (!target) return { sent: false, error: null, id: null };
      if ('refuse' in target) {
        queue.refuse(item.id, target.refuse);
        return { sent: false, error: target.refuse, id: item.id };
      }
      if ('skip' in target) {
        queue.skip(item.id, target.skip);
        return { sent: false, error: null, id: item.id };
      }
      // Asked again before every request the row makes: see `deliver`.
      const result = await queue.deliver(item, target, signal, Date.now, () => options.resolve(item.destination, row));
      return { sent: result.ok, error: result.ok ? null : result.error, id: item.id };
    },
  };
}

export type DiscordDelivery = ReturnType<typeof createDiscordDelivery>;
