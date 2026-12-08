import type { Intake } from '../intake/service.ts';
import type { Db } from '../db.ts';
import { archiveQuietThread, type BotRequestOptions } from '../discord/webhook.ts';
import { workingAmong, type Threads } from './starts.ts';

// A binding predates the create request and even an "already exists" reply is usable for intake.
// Neither proves creation. Start the archive record only after Discord confirms a new thread.
export const ARCHIVE_MIGRATIONS = [
  `CREATE TABLE bot_run_archives (
    discord_id TEXT PRIMARY KEY, run_id TEXT, outcome TEXT CHECK(outcome IN ('archived','gone'))
  )`,
];

export function recordCreatedRunThread(db: Db, discordId: string) {
  db.prepare(`INSERT OR IGNORE INTO bot_run_archives(discord_id, run_id)
    SELECT t.discord_thread_id, s.run_thread_id FROM bot_threads t
    JOIN bot_starts s ON s.request_id=t.origin_message_id WHERE t.discord_thread_id=?`).run(discordId);
}

export function createArchiveSweep(db: Db, threads: Threads, channels: Pick<Intake['channels'], 'get'>) {
  let busy = false;
  return async (options: BotRequestOptions, signal: AbortSignal) => {
    if (busy || signal.aborted) return;
    busy = true;
    try {
      const rows = db.prepare(`SELECT a.discord_id, a.run_id, t.channel, t.parent_channel_id
        FROM bot_run_archives a JOIN bot_threads t ON t.discord_thread_id=a.discord_id
        WHERE a.outcome IS NULL AND a.run_id IS NOT NULL`)
        .all() as { discord_id: string; run_id: string; channel: string; parent_channel_id: string }[];
      for (const row of rows) {
        if (signal.aborted) return;
        const atRest = async () => (await workingAmong(threads, [row.run_id], signal))?.length === 0;
        const inScope = () => channels.get(row.channel)?.discordChannelId === row.parent_channel_id;
        if (!inScope() || !await atRest()) continue;
        const outcome = await archiveQuietThread(options, { id: row.discord_id, parentId: row.parent_channel_id, inScope, atRest }, signal);
        if (outcome && !signal.aborted && inScope()) db.prepare('UPDATE bot_run_archives SET outcome=? WHERE discord_id=?').run(outcome, row.discord_id);
      }
    } finally { busy = false; }
  };
}
