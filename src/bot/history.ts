import { setTimeout as sleep } from 'node:timers/promises';
import type { Db } from '../db.ts';
import type { DiscordMessage } from './discord.ts';
import { botHistory, type BotRequestOptions } from '../discord/webhook.ts';
import { bounded } from '../lifecycle.ts';

/** Register inside the membership transaction, then start the background clock probe after commit. */
export type RegisterEnrollment = (places: string[]) => () => void;
export interface HistoryPlace { id: string; parent: string }
// Two bounds per place. Main's columns (`window_start`, `enrolled_from`, `latest`,
// `live_checkpoint`, `lower_bound`, `pending`) are written only as main writes them, and alone
// decide how far a reconnect pages, so catch-up asks Discord for exactly main's pages.
// `proof_bound`, `unproven` and `upgrade_baseline` decide coverage and admission and nothing else:
// only a returned message strictly older than a verified boundary proves coverage, and a live
// checkpoint never stands in for an unknown one (NM-3700). A bound thread has one more verified
// boundary, its creation: its ID is that snowflake and nothing in it is older, so reaching its first
// message proves coverage to its start (FV-35). A channel has none.
type Row = { enrollment: number; window_start: string | null; enrolled_from: string | null; pending: number; lower_bound: string | null; proof_bound: string | null; upgrade_baseline: number };
const key = (id: string) => id.padStart(20, '0');

const NO_PROOF = 'no older message to confirm';

// Without a usable token, the saved directory identifies the last bot. The directory
// retains only one token's rows, including when its socket stops or settings are cleared.
export function historyProblems(db: Db, hash: string | null, places?: HistoryPlace[]) {
  const rows = db.prepare(`SELECT h.place,h.unproven,h.window_start IS NULL AND h.upgrade_baseline=0 AS unknown_start,h.problem,count(u.message_id) AS uncertain
    FROM bot_history h LEFT JOIN bot_history_uncertain u ON h.enrollment=u.enrollment
      AND NOT EXISTS (SELECT 1 FROM bot_messages WHERE id=ltrim(u.message_id,'0'))
      AND NOT EXISTS (SELECT 1 FROM bot_history_skips WHERE token_hash=h.token_hash AND message_id=ltrim(u.message_id,'0'))
    WHERE h.token_hash=coalesce(?, (SELECT token_hash FROM bot_directory LIMIT 1))
    GROUP BY h.enrollment
    ORDER BY h.place`).all(hash) as { place: string; unproven: number; unknown_start: number; problem: string | null; uncertain: number }[];
  const reasons = new Map(rows.map(r => [r.place, [
    r.unproven && r.problem, r.unproven && NO_PROOF, r.unproven && r.unknown_start && 'enrollment start unknown',
    r.uncertain && `${r.uncertain} message${r.uncertain === 1 ? '' : 's'} in the enrollment window`,
  ].filter(Boolean).join('; ')]));
  return (places?.map(p => p.id) ?? [...reasons.keys()]).flatMap(place => {
    const problem = reasons.get(place) ?? NO_PROOF;
    return problem ? [{ place, problem }] : [];
  });
}

/** The frozen lower bound survives newer live writes, partial scans and process restarts. */
export function createHistory(db: Db, hash: string) {
  const row = (id: string) => db.prepare('SELECT enrollment,window_start,enrolled_from,pending,lower_bound,proof_bound,upgrade_baseline FROM bot_history WHERE token_hash=? AND place=?').get(hash, id) as Row | undefined;
  function unanchored(place: string, preCommitId?: string) {
    // Reserve the first scan down to the start of membership, even if live intake advances
    // latest before the first reconnect. A missing sample leaves the lower edge unknown.
    const known = row(place);
    if (known) return known.enrolled_from === null ? known.enrollment : null;
    const start = preCommitId === undefined ? null : key(preCommitId);
    const inserted = db.prepare(`INSERT INTO bot_history(token_hash,place,window_start,lower_bound,proof_bound)
      VALUES(?,?,?,?,?)`).run(hash, place, start, start, start);
    return Number(inserted.lastInsertRowid);
  }
  function anchor(enrollment: number, upperId: string) {
    const upper = key(upperId);
    // An unknown start is proven against the verified end, never a live ID.
    const baseline = db.prepare(`UPDATE bot_history SET enrolled_from=?, latest=?, proof_bound=coalesce(proof_bound,?)
      WHERE token_hash=? AND enrollment=? AND enrolled_from IS NULL AND (window_start IS NULL OR window_start<=?)
      RETURNING upgrade_baseline`).pluck().get(upper, upper, upper, hash, enrollment, upper) as number | undefined;
    if (baseline !== undefined) {
      // While the upper sample was outstanding the window was open-ended. A baseline drops the old window.
      db.prepare('DELETE FROM bot_history_uncertain WHERE enrollment=? AND (?=1 OR message_id>=?)').run(enrollment, baseline, upper);
    }
  }
  const processed = db.prepare(`SELECT 1 FROM bot_messages WHERE id=?
    UNION ALL SELECT 1 FROM bot_history_skips WHERE token_hash=? AND message_id=? LIMIT 1`);
  // Count each uncertain ID once across Gateway replay, REST and restarts.
  // Only IDs beyond the uncertain window can go through intake.
  function canRecover(window: Row, id: string) {
    if (processed.get(id, hash, id)) return false;
    const value = key(id);
    // A place carried over from before PR #16 admits from its first verified end, once.
    const start = window.upgrade_baseline ? window.enrolled_from : window.window_start;
    if (start !== null && value < start) return false;
    if (window.enrolled_from !== null && value >= window.enrolled_from) return true;
    db.prepare('INSERT OR IGNORE INTO bot_history_uncertain(enrollment,message_id) VALUES(?,?)').run(window.enrollment, value);
    return false;
  }
  function canReplay(place: string, id: string) {
    const window = row(place);
    return !!window && canRecover(window, id);
  }
  function observe(place: string, id: string, source: 'live' | 'recovery') {
    const value = key(id);
    db.prepare(`UPDATE bot_history SET latest=max(latest,?),
      live_checkpoint=CASE WHEN ? THEN max(coalesce(live_checkpoint,''),?) ELSE live_checkpoint END
      WHERE token_hash=? AND place=? AND enrolled_from<=?`).run(value, Number(source === 'live'), value, hash, place, value);
  }
  // Only the ID is needed to preserve a skip. It never enters the intake ledger or outbox.
  const skip = (id: string) => db.prepare('INSERT OR IGNORE INTO bot_history_skips VALUES(?,?)').run(hash, id);

  function freeze(places: HistoryPlace[]) {
    db.transaction(() => {
      for (const { id } of places) {
        unanchored(id);
        db.prepare(`UPDATE bot_history SET pending=1,lower_bound=CASE WHEN pending=0 THEN coalesce(latest,window_start)
          ELSE coalesce(lower_bound,live_checkpoint) END,
          unproven=1,proof_bound=CASE WHEN unproven=0 THEN coalesce(latest,window_start) ELSE proof_bound END
          WHERE token_hash=? AND place=?`).run(hash, id);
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
    const byId = new Map(places.map(p => [p.id, p]));
    const order = db.prepare('SELECT place FROM bot_history WHERE token_hash=? AND pending=1 ORDER BY last_fetch,enrollment').all(hash) as { place: string }[];
    const markFetch = db.prepare(`UPDATE bot_history SET last_fetch=(SELECT max(last_fetch)+1 FROM bot_history WHERE token_hash=?)
      WHERE token_hash=? AND enrollment=?`);
    for (const [index, item] of order.entries()) {
      const place = byId.get(item.place);
      if (!place) continue;
      const { id, parent } = place;
      if (socket.aborted) return;
      if (connection && !connection.current(place)) continue;
      const frozen = row(id);
      if (!frozen?.pending) continue;
      // Record only requests that leave the shared limiter, including interrupted GETs.
      const transport: BotRequestOptions = { ...http, fetch: (url, init) => {
        markFetch.run(hash, hash, frozen.enrollment);
        return (http.fetch ?? fetch)(url, init);
      } };
      const current = () => (!connection || connection.current(place)) && row(id)?.enrollment === frozen.enrollment;
      // Main's bound ends the pages; the proof bound alone admits and proves. Compare the exact
      // snowflake for proof. Retain overlapping messages from the proof bound's millisecond on the
      // returned page for message-ID deduplication.
      const boundary = frozen.lower_bound === null ? null : BigInt(frozen.lower_bound);
      const proof = frozen.proof_bound === null ? null : BigInt(frozen.proof_bound);
      const floor = proof === null ? null : (proof >> 22n) << 22n;
      const created = id === parent ? null : BigInt(id);
      let before: string | null = null;
      const batch: DiscordMessage[] = [];
      let foundOlder = false, provedOlder = false, reachedStart = false, admittedAll = false;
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
            // An unavailable guild must leave time for the other places in this scan.
            const share = Math.max(1, Math.ceil((end - performance.now()) / (order.length - index)));
            const directoryWait = AbortSignal.any([signal, AbortSignal.timeout(share)]);
            try { await connection.waitDirectory(parent, directoryWait); }
            catch (error) { if (!directoryWait.aborted) throw error; }
            if (signal.aborted || performance.now() >= end) { problem = 'Time limit'; break; }
            if (!current()) break;
            access = permissions(parent);
          }
          if (!access?.readable || (pageGuild !== null && access.guild !== pageGuild)) {
            problem = 'Current guild or Read Message History unverified';
            break;
          }
          const page: Awaited<ReturnType<typeof botHistory>> = await bounded(botHistory(transport, id, before, signal), signal, end - performance.now());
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
              canRecover(window, m.id);
              const snowflake = BigInt(m.id);
              if (boundary !== null && snowflake < boundary) foundOlder = true;
              if (proof !== null && snowflake < proof) provedOlder = true;
              if (created !== null && snowflake <= created) reachedStart = true;
              if (floor === null || snowflake >= floor) batch.push(m);
            }
          })();
          if (foundOlder || page.messages.length === 0) {
            // Nothing older than the cursor: a thread's history ends at its first message.
            if (created !== null && page.messages.length === 0) reachedStart = true;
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
          admittedAll = !!window.enrolled_from;
          for (const m of batch.reverse()) {
            if (signal.aborted || performance.now() >= end) { problem = 'Time limit'; admittedAll = false; break; }
            if (!canRecover(window, m.id)) continue;
            admit({ ...m, guild_id: context.guild });
            observe(id, m.id, 'recovery');
          }
        }
      } catch { problem = signal.aborted ? 'Time limit' : 'History read or intake write failed'; admittedAll = false; }
      if (socket.aborted) return;
      if (signal.aborted || performance.now() >= end) { problem = 'Time limit'; admittedAll = false; }
      const complete = foundOlder && problem === null;
      // Pages main reads past the proving page cannot undo it; a failed admission can.
      const covered = (provedOlder || reachedStart) && admittedAll;
      db.prepare('UPDATE bot_history SET pending=?,problem=?,unproven=? WHERE token_hash=? AND enrollment=? AND pending=1')
        .run(complete ? 0 : 1, problem, covered ? 0 : 1, hash, frozen.enrollment);
    }
  }
  return { unanchored, anchor, canReplay, skip, observe, freeze, scan, problems: () => historyProblems(db, hash) };
}

/** A new channel mapping invalidates any earlier enrollment, including its bound threads, for every token. */
export function forgetChannelHistory(db: Db, id: string) {
  db.prepare(`DELETE FROM bot_history WHERE place=? OR place IN
    (SELECT discord_thread_id FROM bot_threads WHERE parent_channel_id=?)`).run(id, id);
}
