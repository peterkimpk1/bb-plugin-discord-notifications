/**
 * What Factory's Contributors view reads from this plugin (NM-3730, the shared contract with its
 * Amendment 1): the threads the bot opened under other people's requests, and who started each run
 * the bot started. Read-only. Everything comes from the plugin's own database and the bot's own
 * guild directory; nothing is asked of Discord or BB, and intake keeps exactly what it kept before.
 */
import type { Db } from '../db.ts';
import type { Sealer } from '../egress.ts';
import { GITHUB_LOGIN, type Person } from '../intake/people.ts';
import { TASK_KEY } from '../intake/tasks.ts';
import { toChoice } from './store.ts';

export const CONTRIBUTOR_STATES = ['started', 'asked', 'replied', 'refused', 'failed', 'open'] as const;
export type ContributorState = typeof CONTRIBUTOR_STATES[number];

export const THREADS_DEFAULT_LIMIT = 200;
export const THREADS_MAX_LIMIT = 500;
export const THREADS_DEFAULT_DAYS = 30;
export const AUTHORS_MAX_IDS = 500;
export const REQUEST_MAX_CHARS = 280;
const DAY = 24 * 60 * 60 * 1000;
/** The shapes a stored id must have to be shown. A value of any other shape is not shown. */
const SNOWFLAKE = /^\d{1,20}$/;
export const RUN_THREAD_ID = /^thr_[a-z0-9_-]{1,64}$/;
const shaped = (value: string | null | undefined, shape: RegExp) => (value && shape.test(value) ? value : null);

export interface ContributorThread {
  threadId: string; guildId: string | null; channelId: string; authorId: string; authorName: string | null; githubLogin: string | null;
  request: string; state: ContributorState; openQuestion: string | null; runThreadId: string | null; taskKey: string | null; createdAt: number;
}
export interface RunAuthor { authorId: string; authorName: string | null; githubLogin: string | null }

export interface ContributorSources {
  db: Db;
  seal: Sealer;
  person(discordUserId: string): Person | null;
  /** The server each Discord channel is in, from the bot's directory, for those it knows. */
  guildsOf(discordChannelIds: readonly string[]): Map<string, string>;
}

/** The origin message's settled state, as the contract names it. */
const STATE_OF: Record<string, ContributorState> = {
  replied: 'replied', asked: 'asked', refused: 'refused', started: 'started', failed: 'failed', unconfirmed: 'started',
};

/** At most `max` characters, never cutting one in half. */
const clip = (text: string, max: number) => {
  const chars = [...text];
  return chars.length <= max ? text : chars.slice(0, max).join('');
};

/**
 * The author as it leaves: their People record's name, sealed like any text that leaves, and their
 * GitHub login only when sealing leaves it as it is: a login the seal would change is a secret's
 * shape, and is not shown at all rather than partly masked. The bot's directory keeps no member names
 * (`directory.ts` keeps ids and roles only), so without a record there is no name.
 */
const author = (s: ContributorSources, id: string): RunAuthor => {
  const p = s.person(id);
  const login = p?.githubLogin ?? null;
  return {
    authorId: id,
    authorName: p ? s.seal.text(p.name) : null,
    githubLogin: login !== null && GITHUB_LOGIN.test(login) && s.seal.text(login) === login ? login : null,
  };
};

interface ThreadRow {
  thread: string; parent: string; author: string; request: string; choice: string | null; created: number;
  state: string | null; run: string | null; task: string | null;
}

/**
 * The bot's threads under other people's requests since `sinceMs`, newest first. The owner's own are
 * left out, so the owner must be known: the caller answers unavailable without one. A thread's state
 * is its origin message's; `runThreadId` and `taskKey` come from that message's start record. A row
 * whose stored ids are not Discord ids is left out.
 */
export function contributorThreads(s: ContributorSources, owner: string, input: { sinceMs?: number; limit?: number }, now = Date.now()): ContributorThread[] {
  const since = input.sinceMs ?? now - THREADS_DEFAULT_DAYS * DAY;
  const limit = Math.min(input.limit ?? THREADS_DEFAULT_LIMIT, THREADS_MAX_LIMIT);
  const stored = s.db.prepare(`SELECT t.discord_thread_id AS thread, t.parent_channel_id AS parent, t.author_id AS author, t.request, t.choice, t.created_at AS created,
      m.state, st.run_thread_id AS run, st.task
    FROM bot_threads t
    LEFT JOIN bot_messages m ON m.id = t.origin_message_id
    LEFT JOIN bot_starts st ON st.request_id = t.origin_message_id
    WHERE t.created_at >= ? AND t.author_id <> ?
    ORDER BY t.created_at DESC, t.discord_thread_id DESC LIMIT ?`).all(since, owner, limit) as ThreadRow[];
  const rows = stored.filter(r => SNOWFLAKE.test(r.thread) && SNOWFLAKE.test(r.parent) && SNOWFLAKE.test(r.author));
  const guilds = s.guildsOf([...new Set(rows.map(r => r.parent))]);
  return rows.map(r => {
    const who = author(s, r.author);
    const choice = toChoice(r.choice);
    return {
      threadId: r.thread, guildId: shaped(guilds.get(r.parent), SNOWFLAKE), channelId: r.parent, ...who,
      request: clip(s.seal.text(r.request).trim(), REQUEST_MAX_CHARS),
      state: (r.state && STATE_OF[r.state]) || 'open',
      openQuestion: choice ? s.seal.text(`Pick one: ${choice.options.join(', ')}`) : null,
      runThreadId: shaped(r.run, RUN_THREAD_ID), taskKey: shaped(r.task, TASK_KEY), createdAt: r.created,
    };
  });
}

/** Who started each listed run, for the runs this plugin started and still has a start record of. */
export function startAuthors(s: ContributorSources, runThreadIds: readonly string[]): Record<string, RunAuthor> {
  const ids = [...new Set(runThreadIds)];
  if (ids.length === 0) return {};
  const rows = s.db.prepare(`SELECT run_thread_id AS run, author_id AS author FROM bot_starts WHERE run_thread_id IN (${ids.map(() => '?').join(',')})`)
    .all(...ids) as { run: string; author: string }[];
  return Object.fromEntries(rows.filter(r => RUN_THREAD_ID.test(r.run) && SNOWFLAKE.test(r.author)).map(r => [r.run, author(s, r.author)]));
}
