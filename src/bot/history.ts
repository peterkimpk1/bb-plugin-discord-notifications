import { setTimeout as sleep } from 'node:timers/promises';
import type { Db } from '../db.ts';
import type { DiscordMessage } from './discord.ts';
import { botHistory, type BotRequestOptions } from '../discord/webhook.ts';
import { bounded } from '../lifecycle.ts';

export interface HistoryPlace { id: string; parent: string }
type Row = { enrollment: number; latest: string | null; pending: number; lower_bound: string | null };
const key = (id: string) => id.padStart(20, '0');

/** The frozen lower bound survives newer live writes, partial scans and process restarts. */
export function createHistory(db: Db, hash: string) {
  const row = (id: string) => db.prepare('SELECT enrollment,latest,pending,lower_bound FROM bot_history WHERE token_hash=? AND place=?').get(hash, id) as Row | undefined;
  function ensureRow(place: string) {
    db.prepare('INSERT OR IGNORE INTO bot_history(token_hash,place) VALUES(?,?)').run(hash, place);
  }
  function unanchored(place: string) {
    ensureRow(place);
    const current = row(place)!;
    return current.latest === null ? current.enrollment : null;
  }
  function anchor(enrollment: number, floor: string) {
    db.prepare(`UPDATE bot_history SET enrolled_from=?, latest=?
      WHERE token_hash=? AND enrollment=? AND latest IS NULL`).run(key(floor), key(floor), hash, enrollment);
  }
  function canReplay(place: string, id: string) {
    return !!db.prepare('SELECT 1 FROM bot_history WHERE token_hash=? AND place=? AND enrolled_from<=?').get(hash, place, key(id));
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
        ensureRow(id);
        db.prepare('UPDATE bot_history SET pending=1,lower_bound=latest WHERE token_hash=? AND place=? AND pending=0').run(hash, id);
      }
    })();
  }
  function problems() {
    return db.prepare(`SELECT place, CASE WHEN prior_unknown=1 THEN 'Prior coverage unknown' || coalesce('; ' || problem,'')
      ELSE problem END AS problem FROM bot_history WHERE token_hash=? AND (prior_unknown=1 OR problem IS NOT NULL) ORDER BY place`).all(hash) as { place: string; problem: string }[];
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
      const boundary = frozen.lower_bound;
      if (boundary === null) {
        // There is no way to identify which messages predate enrollment. A verified enrollment
        // checkpoint can cover the next gap, but cannot resolve this earlier uncertainty.
        db.prepare('UPDATE bot_history SET prior_unknown=1,pending=0,problem=NULL WHERE token_hash=? AND place=?').run(hash, id);
        continue;
      }
      // Snowflakes from different workers within one millisecond need not be in arrival order.
      const floor = (BigInt(boundary) >> 22n) << 22n;
      let before: string | null = null;
      const batch: DiscordMessage[] = [];
      let empty = false;
      let problem: string | null = 'Five-page limit';
      try {
        let requests = 0;
        while (requests < 5) {
          if (!current() || !row(id)?.pending) break;
          if (pages >= 50) { problem = 'Fifty-page total limit'; break; }
          if (performance.now() >= end || signal.aborted) { problem = 'Time limit'; break; }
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
          let crossed = false;
          for (const m of page.messages) {
            if (before && BigInt(m.id) >= BigInt(before)) throw new Error('Unordered history');
            before = m.id;
            if (BigInt(m.id) < floor) { crossed = true; break; }
            batch.push(m);
          }
          if (crossed || page.messages.length < 100) {
            empty = page.messages.length === 0;
            problem = null;
            break;
          }
        }
        if (socket.aborted) return;
        // A new enrollment while HTTP was outstanding replaced the frozen checkpoint.
        if (connection && (batch.length || empty) && !signal.aborted && current()) {
          await connection.waitDirectory(parent, signal);
        }
        if (socket.aborted) return;
        if (!current() || !row(id)?.pending) continue;
        const context = empty || batch.length ? permissions(parent) : undefined;
        if (signal.aborted || performance.now() >= end) {
          problem = 'Time limit';
        } else if ((empty || batch.length) && !context?.readable) {
          problem = 'Current guild or Read Message History unverified';
        } else if (batch.some(m => m.guild_id && m.guild_id !== context?.guild)) {
          problem = 'History guild does not match the channel';
        } else if (context) {
          for (const m of batch.reverse()) {
            if (signal.aborted || performance.now() >= end) { problem = 'Time limit'; break; }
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
  return { unanchored, anchor, canReplay, skipped, skip, observe, freeze, scan, problems };
}

/** A new channel mapping invalidates any earlier enrollment, including its bound threads, for every token. */
export function forgetChannelHistory(db: Db, id: string) {
  db.prepare(`DELETE FROM bot_history WHERE place=? OR place IN
    (SELECT discord_thread_id FROM bot_threads WHERE parent_channel_id=?)`).run(id, id);
}
