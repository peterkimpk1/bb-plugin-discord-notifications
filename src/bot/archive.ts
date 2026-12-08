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

export function createArchiveSweep(db: Db, threads: Threads) {
  let busy = false;
  return async (options: BotRequestOptions, signal: AbortSignal) => {
    if (busy || signal.aborted) return;
    busy = true;
    try {
      const rows = db.prepare('SELECT discord_id, run_id FROM bot_run_archives WHERE outcome IS NULL AND run_id IS NOT NULL')
        .all() as { discord_id: string; run_id: string }[];
      for (const row of rows) {
        if (signal.aborted) return;
        const atRest = async () => (await workingAmong(threads, [row.run_id], signal))?.length === 0;
        if (!await atRest()) continue;
        const outcome = await archiveQuietThread(options, row.discord_id, signal, atRest);
        if (outcome && !signal.aborted) db.prepare('UPDATE bot_run_archives SET outcome=? WHERE discord_id=?').run(outcome, row.discord_id);
      }
    } finally { busy = false; }
  };
}
