import type { Intake } from '../intake/service.ts';
import type { Db } from '../db.ts';
import { archiveQuietThread, botScope, type BotRequestOptions } from '../discord/webhook.ts';
import { workingAmong } from './starts.ts';

// A binding predates the create request and even an "already exists" reply is usable for intake.
// Neither proves creation. Start the archive record only after Discord confirms a new thread.
export const ARCHIVE_MIGRATIONS = [
  `CREATE TABLE bot_run_archives (
    discord_id TEXT PRIMARY KEY, run_id TEXT, outcome TEXT CHECK(outcome IN ('archived','gone'))
  )`,
  `ALTER TABLE bot_run_archives ADD COLUMN last_checked_at INTEGER`,
];

// A thread that holds an open question has no start yet, and its answer can make one (NM-3886):
// that Discord confirmed the thread is recorded now, with no run, and the start's confirmation
// writes the run on the row (`StartStore.confirm`). Every reader skips a row with no run.
export function recordCreatedRunThread(db: Db, discordId: string) {
  db.prepare(`INSERT OR IGNORE INTO bot_run_archives(discord_id, run_id)
    SELECT t.discord_thread_id, s.run_thread_id FROM bot_threads t
    LEFT JOIN bot_starts s ON s.request_id=t.origin_message_id
    WHERE t.discord_thread_id=? AND (s.request_id IS NOT NULL OR t.choice IS NOT NULL)`).run(discordId);
}

export function createArchiveSweep(db: Db, threads: Parameters<typeof workingAmong>[0], channels: Pick<Intake['channels'], 'get'>) {
  let busy = false;
  return async (options: BotRequestOptions, signal: AbortSignal) => {
    if (busy || signal.aborted) return;
    busy = true;
    try {
      const scope = botScope(options.token);
      const globallyHeld = () => options.limiter.waitMs(scope, null) > 0;
      if (globallyHeld()) return;
      const parentGuilds = new Map<string, string | null>();
      const rows = db.prepare(`SELECT a.discord_id, a.run_id, t.channel, t.parent_channel_id
        FROM bot_run_archives a JOIN bot_threads t ON t.discord_thread_id=a.discord_id
        WHERE a.outcome IS NULL AND a.run_id IS NOT NULL
        ORDER BY a.rowid`)
        .all() as { discord_id: string; run_id: string; channel: string; parent_channel_id: string }[];
      // SQLite appends each new candidate at the next rowid. A completed check joins the
      // same end of the queue atomically. The thread's stable identity is its discord_id.
      const record = db.prepare(`UPDATE bot_run_archives SET
        rowid=(SELECT MAX(rowid) + 1 FROM bot_run_archives), outcome=? WHERE discord_id=?`);
      for (const row of rows) {
        if (signal.aborted || globallyHeld()) return;
        const atRest = async () => (await workingAmong(threads, [row.run_id], signal))?.length === 0;
        const inScope = () => channels.get(row.channel)?.discordChannelId === row.parent_channel_id;
        const outcome = inScope()
          ? await archiveQuietThread(options, { id: row.discord_id, parentId: row.parent_channel_id, inScope, atRest }, signal, parentGuilds)
          : null;
        if (signal.aborted) return;
        // Resume an interrupted check first. If even the first candidate exhausts the bucket,
        // rotate that attempt behind the others so a persistent 429 cannot monopolize the queue.
        if (!outcome && globallyHeld() && row !== rows[0]) return;
        record.run(outcome && inScope() ? outcome : null, row.discord_id);
      }
    } finally { busy = false; }
  };
}
