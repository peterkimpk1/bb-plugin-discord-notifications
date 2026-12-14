/**
 * Who posts in each channel the bot reads (Peter, 2026-12-14): one row per channel and author, with
 * the name Discord shows and whether the author is a bot. The Channels page shows it, so a
 * collaborator already in a channel is seen without anyone typing an id: a person with no People
 * record can be added in one click, and a bot is most likely a collaborator's own BB.
 * Only the name and the time are kept, never anything the message says.
 */
import type { Db } from '../db.ts';
import type { DiscordMessage } from './discord.ts';

export const SENDER_MIGRATIONS = [
  `CREATE TABLE IF NOT EXISTS bot_channel_senders (channel_id TEXT NOT NULL, author_id TEXT NOT NULL, name TEXT NOT NULL, bot INTEGER NOT NULL,
    last_at INTEGER NOT NULL, PRIMARY KEY(channel_id, author_id))`,
];

export interface Sender { channelId: string; id: string; name: string; bot: boolean; lastAt: number }

/** How long a sender stays listed after their last message. */
export const SENDER_DAYS = 30;
const MAX_NAME = 80;

/** The name Discord shows for the author: the server nickname, then the display name, then the username. */
export function senderName(m: Pick<DiscordMessage, 'author' | 'member'>): string {
  const raw = m.member?.nick || m.author.global_name || m.author.username || m.author.id;
  // Control and zero-width characters can hide what a name says.
  return raw.replace(/[\u0000-\u001f\u007f\u200b-\u200f\u2028-\u202e\u2060-\u2064\ufeff]/g, '').trim().slice(0, MAX_NAME) || m.author.id;
}

export function createSenders(db: Db) {
  return {
    /**
     * Records the author of a message in a channel the bot reads. A webhook is nobody's. A message
     * that carries no name at all keeps the name already known.
     */
    seen(m: Pick<DiscordMessage, 'author' | 'member' | 'channel_id' | 'webhook_id'>, at: number) {
      if (m.webhook_id) return;
      db.prepare(`INSERT INTO bot_channel_senders(channel_id,author_id,name,bot,last_at) VALUES(?,?,?,?,?)
        ON CONFLICT(channel_id,author_id) DO UPDATE SET name=CASE WHEN excluded.name=excluded.author_id THEN name ELSE excluded.name END,
          bot=excluded.bot, last_at=max(last_at, excluded.last_at)`)
        .run(m.channel_id, m.author.id, senderName(m), m.author.bot ? 1 : 0, at);
    },
    /** Everyone who posted in the last `SENDER_DAYS` days, newest first. */
    recent(now: number): Sender[] {
      const rows = db.prepare('SELECT channel_id, author_id, name, bot, last_at FROM bot_channel_senders WHERE last_at>=? ORDER BY last_at DESC')
        .all(now - SENDER_DAYS * 86_400_000) as { channel_id: string; author_id: string; name: string; bot: number; last_at: number }[];
      return rows.map(r => ({ channelId: r.channel_id, id: r.author_id, name: r.name, bot: r.bot === 1, lastAt: r.last_at }));
    },
  };
}
export type Senders = ReturnType<typeof createSenders>;
