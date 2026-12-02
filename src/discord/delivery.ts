import type { BbPluginApi } from '@get-bb/plugin-sdk';
import type { Sealer } from '../egress.ts';
import { formatEvent } from './format.ts';
import { createDiscordQueue, laneFor, type OutboxRecorder, type Resolve } from './queue.ts';
import type { DiscordPayload, FormatEvent } from './types.ts';

/** The destination backed by the plugin's own webhook setting. */
export const NOTIFICATIONS = 'notifications';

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
      if (!transport) throw new Error(`Discord destination "${destination}" is not configured`);
      const payloads = formatEvent(event, { capabilities: transport.capabilities, seal: options.seal });
      return { added: queue.enqueue(eventId, laneFor(event, eventId), destination, payloads, images), payloads };
    },
    /** Queues payloads that were already formatted, such as the sample post. */
    postPayloads(eventId: string, lane: string, destination: string, payloads: DiscordPayload[], images: ReadonlyMap<string, Uint8Array>) {
      return queue.enqueue(eventId, lane, destination, payloads, images);
    },
    /** Sends the next due payload. False when nothing was sent. */
    async deliverNext(signal: AbortSignal): Promise<{ sent: boolean; error: string | null; id: string | null }> {
      const item = queue.next(Date.now(), destination => options.resolve(destination) !== null);
      if (!item) return { sent: false, error: null, id: null };
      const transport = options.resolve(item.destination);
      if (!transport) return { sent: false, error: null, id: null };
      const result = await queue.deliver(item, transport, signal);
      return { sent: result.ok, error: result.ok ? null : result.error, id: item.id };
    },
  };
}

export type DiscordDelivery = ReturnType<typeof createDiscordDelivery>;
