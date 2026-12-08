import { setTimeout as sleep } from 'node:timers/promises';
import type { Db } from '../db.ts';
import type { DiscordMessage } from './discord.ts';
import { botHistory, type BotRequestOptions } from '../discord/webhook.ts';
import { bounded } from '../lifecycle.ts';

/** Register inside the membership transaction, then run the returned clock probe after commit. */
export type RegisterEnrollment = (places: string[]) => () => Promise<void>;
export interface HistoryPlace { id: string; parent: string }
type Row = { enrollment: number; window_start: string | null; enrolled_from: string | null; pending: number; lower_bound: string | null };
const key = (id: string) => id.padStart(20, '0');

const NO_PROOF = 'no older message to confirm';

// Without a usable token, the saved directory identifies the last bot. The directory
// retains only one token's rows, including when its socket stops or settings are cleared.
export function historyProblems(db: Db, hash: string | null, places?: HistoryPlace[]) {
  const rows = db.prepare(`SELECT h.place,h.pending,h.window_start,h.problem,count(u.message_id) AS uncertain
    FROM bot_history h LEFT JOIN bot_history_uncertain u ON h.enrollment=u.enrollment
    WHERE h.token_hash=coalesce(?, (SELECT token_hash FROM bot_directory LIMIT 1))
    GROUP BY h.enrollment
    ORDER BY h.place`).all(hash) as { place: string; pending: number; window_start: string | null; problem: string | null; uncertain: number }[];
  const reasons = new Map(rows.map(r => [r.place, [
    r.problem, r.pending && NO_PROOF, r.window_start === null && 'enrollment start unknown',
    r.uncertain && `${r.uncertain} message${r.uncertain === 1 ? '' : 's'} in the enrollment window`,
  ].filter(Boolean).join('; ')]));
  return (places?.map(p => p.id) ?? [...reasons.keys()]).flatMap(place => {
    const problem = reasons.get(place) ?? NO_PROOF;
    return problem ? [{ place, problem }] : [];
  });
}

/** The frozen lower bound survives newer live writes, partial scans and process restarts. */
export function createHistory(db: Db, hash: string) {
  const row = (id: string) => db.prepare('SELECT enrollment,window_start,enrolled_from,pending,lower_bound FROM bot_history WHERE token_hash=? AND place=?').get(hash, id) as Row | undefined;
  function unanchored(place: string, preCommitId?: string) {
    // Reserve the first scan down to the start of membership, even if live intake advances
    // latest before the first reconnect. A missing sample leaves the lower edge unknown.
    const known = row(place);
    if (known) return known.enrolled_from === null ? known.enrollment : null;
    const start = preCommitId === undefined ? null : key(preCommitId);
    const inserted = db.prepare(`INSERT INTO bot_history(token_hash,place,window_start,lower_bound)
      VALUES(?,?,?,?)`).run(hash, place, start, start);
    return Number(inserted.lastInsertRowid);
  }
  function anchor(enrollment: number, upperId: string) {
    const upper = key(upperId);
    const anchored = db.prepare(`UPDATE bot_history SET enrolled_from=?, latest=? WHERE token_hash=? AND enrollment=?
      AND enrolled_from IS NULL AND (window_start IS NULL OR window_start<=?)`).run(upper, upper, hash, enrollment, upper);
    if (anchored.changes) {
      // While the upper sample was outstanding the window was open-ended.
      db.prepare('DELETE FROM bot_history_uncertain WHERE enrollment=? AND message_id>=?').run(enrollment, upper);
    }
  }
  // Count each uncertain ID once across Gateway replay, REST, page limits and restarts.
  // The return value tells replay whether this ID can go through the normal gate.
  function recordRecoveryId(window: Row, id: string) {
    const value = key(id);
    if (window.window_start !== null && value < window.window_start) return false;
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
      // Include the whole checkpoint millisecond. Only an older ID returned by Discord
      // proves coverage. The first frozen checkpoint is the lower edge, never the admission cutoff.
      const floor = frozen.lower_bound === null ? null : (BigInt(frozen.lower_bound) >> 22n) << 22n;
      let before: string | null = null;
      const batch: DiscordMessage[] = [];
      let foundOlder = false;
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
          const window = row(id)!;
          db.transaction(() => {
            for (const m of page.messages) {
              if (before && BigInt(m.id) >= BigInt(before)) throw new Error('Unordered history');
              if (m.guild_id && m.guild_id !== access.guild) throw new Error('History guild mismatch');
              before = m.id;
              recordRecoveryId(window, m.id);
              if (floor !== null && BigInt(m.id) < floor) foundOlder = true;
              else batch.push(m);
            }
          })();
          if (foundOlder || page.messages.length === 0) {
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
      if (signal.aborted || performance.now() >= end) problem = 'Time limit';
      const complete = foundOlder && problem === null;
      db.prepare('UPDATE bot_history SET pending=?,problem=? WHERE token_hash=? AND enrollment=? AND pending=1')
        .run(complete ? 0 : 1, problem, hash, frozen.enrollment);
    }
  }
  return { unanchored, anchor, canReplay, skipped, skip, observe, freeze, scan, problems: () => historyProblems(db, hash) };
}

/** A new channel mapping invalidates any earlier enrollment, including its bound threads, for every token. */
export function forgetChannelHistory(db: Db, id: string) {
  db.prepare(`DELETE FROM bot_history WHERE place=? OR place IN
    (SELECT discord_thread_id FROM bot_threads WHERE parent_channel_id=?)`).run(id, id);
}
