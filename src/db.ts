import { ARCHIVE_MIGRATIONS } from './bot/archive.ts';
import type { BbPluginApi } from '@get-bb/plugin-sdk';
import { SENDER_MIGRATIONS } from './bot/senders.ts';
import { BOT_MIGRATIONS, MENTION_MIGRATIONS, SEAL_MIGRATIONS } from './bot/store.ts';
import { CHANNEL_MIGRATIONS } from './intake/channels.ts';
import { IMAGE_MIGRATIONS } from './intake/images.ts';
import { LEDGER_MIGRATIONS } from './intake/ledger.ts';
import { LIMITER_MIGRATIONS } from './discord/limiter.ts';
import { CLAIM_MIGRATIONS, DISCORD_MIGRATIONS } from './discord/queue.ts';
import { GITHUB_LOGIN_MIGRATIONS, PEOPLE_MIGRATIONS } from './intake/people.ts';
import { RUN_CHANNEL_MIGRATIONS, START_MIGRATIONS, START_MOVED_MIGRATIONS } from './bot/starts.ts';
import { WORKSPACE_MIGRATIONS } from './bot/workspace.ts';
import { DIRECTORY_MIGRATIONS } from './bot/directory.ts';
import { ROLE_MIGRATIONS } from './bot/roles.ts';
import { RUN_REPLY_MIGRATIONS } from './bot/run-replies.ts';
import { HARNESS_MIGRATIONS } from './bot/harness.ts';
import { TEAM_FEED_EVIDENCE_MIGRATIONS, TEAM_FEED_MIGRATIONS } from './team-feed/store.ts';
import { EVIDENCE_MIGRATIONS } from './evidence/collect.ts';
import { OUTSIDE_MIGRATIONS } from './intake/outside.ts';

/** The plugin database handle, typed from the SDK so plugin code never imports the driver. */
export type Db = ReturnType<BbPluginApi['storage']['database']>;

/**
 * One append-only list for the whole plugin database: the statement index is the migration id,
 * so every store must share it. Never reorder or edit a shipped statement.
 */
export const MIGRATIONS: string[] = [
  // The first three are the installed plugin's (da9239f), character for character, line breaks and
  // indentation included: the host records a hash of each statement's text and refuses to load a
  // plugin whose statement differs from the one it applied. Do not reformat them.
  `CREATE TABLE notices (id TEXT PRIMARY KEY, notice TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'pending',
      attempts INTEGER NOT NULL DEFAULT 0, next_at INTEGER NOT NULL, created_at INTEGER NOT NULL, error TEXT)`,
  `CREATE INDEX notices_due ON notices(status, next_at)`,
  `CREATE TABLE delivery_state (id INTEGER PRIMARY KEY CHECK(id=1), blocked_until INTEGER NOT NULL);
     INSERT INTO delivery_state VALUES(1,0)`,
  ...CHANNEL_MIGRATIONS,
  ...LEDGER_MIGRATIONS,
  ...DISCORD_MIGRATIONS,
  ...BOT_MIGRATIONS,
  ...PEOPLE_MIGRATIONS,
  ...LIMITER_MIGRATIONS,
  ...CLAIM_MIGRATIONS,
  ...IMAGE_MIGRATIONS,
  ...START_MIGRATIONS,
  ...WORKSPACE_MIGRATIONS,
  ...SEAL_MIGRATIONS,
  ...DIRECTORY_MIGRATIONS,
  ...MENTION_MIGRATIONS,
  ...RUN_CHANNEL_MIGRATIONS,
  ...ARCHIVE_MIGRATIONS,
  ...ROLE_MIGRATIONS,
  `CREATE TABLE bot_history (enrollment INTEGER PRIMARY KEY AUTOINCREMENT, token_hash TEXT NOT NULL, place TEXT NOT NULL, window_start TEXT, enrolled_from TEXT, latest TEXT, live_checkpoint TEXT, last_fetch INTEGER NOT NULL DEFAULT 0,
    pending INTEGER NOT NULL DEFAULT 1, lower_bound TEXT, problem TEXT, UNIQUE(token_hash,place));
   CREATE INDEX bot_history_fetch_order ON bot_history(token_hash,last_fetch);
   CREATE TABLE bot_history_uncertain (enrollment INTEGER NOT NULL REFERENCES bot_history(enrollment) ON DELETE CASCADE,
     message_id TEXT NOT NULL, PRIMARY KEY(enrollment,message_id));
   CREATE TABLE bot_history_skips (token_hash TEXT NOT NULL, message_id TEXT NOT NULL, PRIMARY KEY(token_hash,message_id))`,
  // Coverage moves to its own columns; main's columns, which decide paging, are left as PR #15
  // wrote them. A place whose start was unknown at upgrade gets its verified end as a one-time
  // baseline for admission and proof: the window before it is dropped, and only a message strictly
  // older than the end proves coverage.
  `ALTER TABLE bot_history ADD COLUMN proof_bound TEXT;
   ALTER TABLE bot_history ADD COLUMN unproven INTEGER NOT NULL DEFAULT 1;
   ALTER TABLE bot_history ADD COLUMN upgrade_baseline INTEGER NOT NULL DEFAULT 0;
   UPDATE bot_history SET proof_bound=lower_bound, unproven=pending WHERE window_start IS NOT NULL;
   UPDATE bot_history SET upgrade_baseline=1, proof_bound=enrolled_from, unproven=pending WHERE window_start IS NULL;
   DELETE FROM bot_history_uncertain WHERE enrollment IN (SELECT enrollment FROM bot_history WHERE upgrade_baseline=1)`,
  ...GITHUB_LOGIN_MIGRATIONS,
  ...RUN_REPLY_MIGRATIONS,
  ...START_MOVED_MIGRATIONS,
  ...TEAM_FEED_MIGRATIONS,
  ...EVIDENCE_MIGRATIONS,
  ...TEAM_FEED_EVIDENCE_MIGRATIONS,
  ...SENDER_MIGRATIONS,
  ...OUTSIDE_MIGRATIONS,
  ...HARNESS_MIGRATIONS,
];

export function openDatabase(bb: Pick<BbPluginApi, 'storage'>): Db {
  const db = bb.storage.database();
  bb.storage.migrate(db, MIGRATIONS);
  return db;
}

/** For the standalone script: the same migrations on a local SQLite file, tracked the same way. */
export function migrateLocal(db: Db) {
  db.exec('CREATE TABLE IF NOT EXISTS _local_migrations (id INTEGER PRIMARY KEY)');
  const done = new Set((db.prepare('SELECT id FROM _local_migrations').all() as { id: number }[]).map(r => r.id));
  db.transaction(() => {
    MIGRATIONS.forEach((sql, id) => {
      if (done.has(id)) return;
      db.exec(sql);
      db.prepare('INSERT INTO _local_migrations(id) VALUES(?)').run(id);
    });
  })();
}
