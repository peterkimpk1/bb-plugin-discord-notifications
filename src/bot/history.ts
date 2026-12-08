import { setTimeout as sleep } from 'node:timers/promises';
import type { Db } from '../db.ts';
import { firstIdAt, type DiscordMessage } from './discord.ts';
import { botHistory, type BotRequestOptions } from '../discord/webhook.ts';
import { bounded } from '../lifecycle.ts';

/** Register inside the membership transaction, then run the returned clock probe after commit. */
export type RegisterEnrollment = (places: string[]) => () => Promise<void>;
export interface HistoryPlace { id: string; parent: string }
type Row = { enrollment: number; window_start: string; enrolled_from: string | null; pending: number; lower_bound: string | null };
const key = (id: string) => id.padStart(20, '0');

// Without a usable token, the saved directory identifies the last bot. The directory
// retains only one token's rows, including when its socket stops or settings are cleared.
export function historyProblems(db: Db, hash: string | null) {
  const rows = db.prepare(`SELECT h.place,h.prior_unknown,h.problem,count(u.message_id) AS uncertain
    FROM bot_history h LEFT JOIN bot_history_uncertain u ON h.enrollment=u.enrollment
    WHERE h.token_hash=coalesce(?, (SELECT token_hash FROM bot_directory LIMIT 1))
    GROUP BY h.enrollment HAVING prior_unknown=1 OR problem IS NOT NULL OR uncertain>0
    ORDER BY h.place`).all(hash) as { place: string; prior_unknown: number; problem: string | null; uncertain: number }[];
  return rows.map(r => ({
    place: r.place,
    problem: [r.prior_unknown && 'Prior coverage unknown', r.problem,
      r.uncertain && `${r.uncertain} message${r.uncertain === 1 ? '' : 's'} in the enrollment window`].filter(Boolean).join('; '),
  }));
}

/** The frozen lower bound survives newer live writes, partial scans and process restarts. */
export function createHistory(db: Db, hash: string) {
  const row = (id: string) => db.prepare('SELECT enrollment,window_start,enrolled_from,pending,lower_bound FROM bot_history WHERE token_hash=? AND place=?').get(hash, id) as Row | undefined;
  function unanchored(place: string, preCommitId?: string) {
    // Reserve the first scan down to the start of membership, even if live intake advances
    // latest before the first reconnect. Legacy places without a commit time start at channel creation.
    const known = row(place);
    if (known) return known.enrolled_from === null ? known.enrollment : null;
    const membership = db.prepare('SELECT local_floor FROM bot_history_memberships WHERE place=?').get(place) as { local_floor: string } | undefined;
    const start = preCommitId === undefined ? membership?.local_floor ?? key('0') : key(preCommitId);
    const inserted = db.prepare(`INSERT INTO bot_history(token_hash,place,window_start,lower_bound,pending,prior_unknown)
      VALUES(?,?,?,?,1,?)`).run(hash, place, start, start, Number(!membership && preCommitId === undefined));
    return Number(inserted.lastInsertRowid);
  }
  function anchor(enrollment: number, upperId: string) {
    const upper = key(upperId);
    const anchored = db.prepare(`UPDATE bot_history SET enrolled_from=?, latest=? WHERE token_hash=? AND enrollment=?
      AND enrolled_from IS NULL AND window_start<=?`).run(upper, upper, hash, enrollment, upper);
    if (anchored.changes) {
      // While the upper sample was outstanding the window was open-ended.
      db.prepare('DELETE FROM bot_history_uncertain WHERE enrollment=? AND message_id>=?').run(enrollment, upper);
    }
  }
  // Count each uncertain ID once across Gateway replay, REST, page limits and restarts.
  // The return value tells replay whether this ID can go through the normal gate.
  function recordRecoveryId(window: Row, id: string) {
    const value = key(id);
    if (value < window.window_start) return false;
    if (window.enrolled_from !== null && value >= window.enrolled_from) return true;
    db.prepare('INSERT OR IGNORE INTO bot_history_uncertain(enrollment,message_id) VALUES(?,?)').run(window.enrollment, value);
    return false;
  }
  function canReplay(place: string, id: string) {
    const window = row(place);
    return !!window && recordRecoveryId(window, id);
  }
  function observe(place: string, id: string) {
    // An old replay or a live message arriving during the clock request cannot establish membership.
    db.prepare('UPDATE bot_history SET latest=max(latest,?) WHERE token_hash=? AND place=? AND latest IS NOT NULL').run(key(id), hash, place);
  }
  // Only the ID is needed to preserve a skip. It never enters the intake ledger or outbox.
  const skipped = (id: string) => !!db.prepare('SELECT 1 FROM bot_history_skips WHERE token_hash=? AND message_id=?').get(hash, id);
  const skip = (id: string) => db.prepare('INSERT OR IGNORE INTO bot_history_skips VALUES(?,?)').run(hash, id);

  function freeze(places: HistoryPlace[]) {
    db.transaction(() => {
      for (const { id } of places) {
        unanchored(id);
        db.prepare('UPDATE bot_history SET pending=1,lower_bound=coalesce(latest,window_start) WHERE token_hash=? AND place=? AND pending=0').run(hash, id);
      }
    })();
  }
  async function scan(places: HistoryPlace[], http: BotRequestOptions, socket: AbortSignal,
    permissions: (parent: string) => { readable: boolean; guild: string } | undefined,
    admit: (message: DiscordMessage) => void,
    connection?: { current(place: HistoryPlace): boolean; waitDirectory(parent: string, signal: AbortSignal): Promise<void> }) {
    const signal = AbortSignal.any([socket, AbortSignal.timeout(120_000)]);
    const end = performance.now() + 120_000;
    let pages = 0;
    for (const place of places) {
      const { id, parent } = place;
      if (socket.aborted) return;
      if (connection && !connection.current(place)) continue;
      const frozen = row(id);
      if (!frozen?.pending) continue;
      const current = () => (!connection || connection.current(place)) && row(id)?.enrollment === frozen.enrollment;
      // Include the whole checkpoint millisecond. Only an older ID or the end of history
      // proves coverage. The first frozen checkpoint is the lower edge, never the admission cutoff.
      const floor = (BigInt(frozen.lower_bound ?? frozen.window_start) >> 22n) << 22n;
      let before: string | null = null;
      const batch: DiscordMessage[] = [];
      let pageGuild: string | null = null;
      let problem: string | null = 'Five-page limit';
      try {
        let requests = 0;
        while (requests < 5) {
          if (!current() || !row(id)?.pending) break;
          if (pages >= 50) { problem = 'Fifty-page total limit'; break; }
          if (performance.now() >= end || signal.aborted) { problem = 'Time limit'; break; }
          let access = permissions(parent);
          if (!access && connection) {
            await connection.waitDirectory(parent, signal);
            if (signal.aborted || performance.now() >= end) { problem = 'Time limit'; break; }
            if (!current()) break;
            access = permissions(parent);
          }
          if (!access?.readable || (pageGuild !== null && access.guild !== pageGuild)) {
            problem = 'Current guild or Read Message History unverified';
            break;
          }
          const page: Awaited<ReturnType<typeof botHistory>> = await bounded(botHistory(http, id, before, signal), signal, end - performance.now());
          if (signal.aborted || performance.now() >= end) { problem = 'Time limit'; break; }
          // Local limiter holds issue no request. HTTP 429 responses consume a request slot.
          if (page.ok || !page.held) { requests++; pages++; }
          if (!page.ok) {
            problem = page.reason;
            if (page.retryMs === null || requests >= 5 || pages >= 50) break;
            if (page.retryMs >= end - performance.now()) { problem = 'Rate limit exceeds the remaining catch-up time'; break; }
            await sleep(Math.max(1, page.retryMs), undefined, { signal });
            continue;
          }
          problem = 'Five-page limit';
          if (!current()) break;
          pageGuild = access.guild;
          let crossed = false;
          const window = row(id)!;
          db.transaction(() => {
            for (const m of page.messages) {
              if (before && BigInt(m.id) >= BigInt(before)) throw new Error('Unordered history');
              before = m.id;
              recordRecoveryId(window, m.id);
              if (BigInt(m.id) < floor) crossed = true;
              else batch.push(m);
            }
          })();
          if (crossed || page.messages.length === 0) {
            problem = null;
            break;
          }
        }
        if (socket.aborted) return;
        if (!current() || !row(id)?.pending) continue;
        const context = pageGuild !== null ? permissions(parent) : undefined;
        if (signal.aborted || performance.now() >= end) {
          problem = 'Time limit';
        } else if (pageGuild !== null && (!context?.readable || context.guild !== pageGuild)) {
          problem = 'Current guild or Read Message History unverified';
        } else if (batch.some(m => m.guild_id && m.guild_id !== context?.guild)) {
          problem = 'History guild does not match the channel';
        } else if (context) {
          const window = row(id)!;
          if (!window.enrolled_from && problem === null) problem = 'Enrollment end unverified';
          for (const m of batch.reverse()) {
            if (signal.aborted || performance.now() >= end) { problem = 'Time limit'; break; }
            if (window.enrolled_from === null || key(m.id) < window.enrolled_from) continue;
            admit({ ...m, guild_id: context.guild });
            observe(id, m.id);
          }
        }
      } catch { problem = signal.aborted ? 'Time limit' : 'History read or intake write failed'; }
      if (socket.aborted) return;
      db.prepare('UPDATE bot_history SET pending=?,problem=? WHERE token_hash=? AND enrollment=? AND pending=1')
        .run(problem === null ? 0 : 1, problem, hash, frozen.enrollment);
    }
  }
  return { unanchored, anchor, canReplay, skipped, skip, observe, freeze, scan, problems: () => historyProblems(db, hash) };
}

export const ENROLLMENT_CLOCK_MARGIN_MS = 120_000;

/** Keep the commit-time fallback even while the bot is off or its socket is retiring. */
export function recordMembership(db: Db, place: string, committedAt: number) {
  db.prepare('INSERT OR REPLACE INTO bot_history_memberships(place,local_floor) VALUES(?,?)')
    .run(place, key(firstIdAt(committedAt - ENROLLMENT_CLOCK_MARGIN_MS)));
}

/** A new channel mapping invalidates any earlier enrollment, including its bound threads, for every token. */
export function forgetChannelHistory(db: Db, id: string) {
  db.prepare(`DELETE FROM bot_history WHERE place=? OR place IN
    (SELECT discord_thread_id FROM bot_threads WHERE parent_channel_id=?)`).run(id, id);
}
