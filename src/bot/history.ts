import type { Db } from '../db.ts';
import type { DiscordMessage } from './discord.ts';
import { botHistory, type BotRequestOptions } from '../discord/webhook.ts';
import { bounded } from '../lifecycle.ts';

export interface HistoryPlace { id: string; parent: string }
type Row = { pending: number; lower_bound: string | null };
const key = (id: string) => id.padStart(20, '0');

/** The frozen lower bound survives newer live writes, partial scans and process restarts. */
export function createHistory(db: Db, hash: string) {
  const row = (id: string) => db.prepare('SELECT pending,lower_bound FROM bot_history WHERE token_hash=? AND place=?').get(hash, id) as Row | undefined;
  function enroll(place: string, floor: string | null) {
    db.prepare('INSERT OR IGNORE INTO bot_history(token_hash,place,latest) VALUES(?,?,?)').run(hash, place, floor && key(floor));
  }
  function resetEnrollment(place: string, floor: string | null) {
    db.prepare('DELETE FROM bot_history WHERE token_hash=? AND place=?').run(hash, place);
    enroll(place, floor);
  }
  function observe(place: string, id: string) {
    db.prepare(`INSERT INTO bot_history(token_hash,place,latest) VALUES(?,?,?) ON CONFLICT(token_hash,place)
      DO UPDATE SET latest=max(coalesce(latest,''),excluded.latest)`).run(hash, place, key(id));
  }
  function freeze(places: HistoryPlace[]) {
    db.transaction(() => {
      for (const { id, parent } of places) {
        if (!row(id)) {
          const last = db.prepare('SELECT id FROM bot_messages WHERE discord_channel_id=? ORDER BY length(id) DESC,id DESC LIMIT 1').get(id) as { id: string } | undefined;
          enroll(id, last?.id ?? (id === parent ? null : id));
        }
        db.prepare('UPDATE bot_history SET pending=1,lower_bound=latest WHERE token_hash=? AND place=? AND pending=0').run(hash, id);
      }
    })();
  }
  function problems() {
    return db.prepare('SELECT place,problem FROM bot_history WHERE token_hash=? AND problem IS NOT NULL ORDER BY place').all(hash) as { place: string; problem: string }[];
  }
  async function scan(places: HistoryPlace[], http: BotRequestOptions, socket: AbortSignal,
    permissions: (parent: string) => { readable: boolean; guild: string } | undefined,
    admit: (message: DiscordMessage) => void) {
    const signal = AbortSignal.any([socket, AbortSignal.timeout(120_000)]);
    const end = performance.now() + 120_000;
    let pages = 0;
    for (const { id, parent } of places) {
      if (socket.aborted) return;
      const frozen = row(id);
      if (!frozen?.pending) continue;
      const boundary = frozen.lower_bound;
      // Snowflakes from different workers within one millisecond need not be in arrival order.
      const floor = boundary ? (BigInt(boundary) >> 22n) << 22n : null;
      let before: string | null = null;
      const batch: DiscordMessage[] = [];
      let problem: string | null = 'Five-page limit';
      try {
        for (let n = 0; n < 5; n++) {
          if (pages >= 50) { problem = 'Fifty-page total limit'; break; }
          if (performance.now() >= end || signal.aborted) { problem = 'Time limit'; break; }
          pages++;
          const page: Awaited<ReturnType<typeof botHistory>> = await bounded(botHistory(http, id, before, signal), signal, end - performance.now());
          if (signal.aborted || performance.now() >= end) { problem = 'Time limit'; break; }
          if (!page.ok) { problem = page.reason; break; }
          let crossed = false;
          for (const m of page.messages) {
            if (before && BigInt(m.id) >= BigInt(before)) throw new Error('Unordered history');
            before = m.id;
            if (floor !== null && BigInt(m.id) < floor) { crossed = true; break; }
            batch.push(m);
          }
          if (crossed || page.messages.length < 100) {
            problem = !page.messages.length && !permissions(parent)?.readable ? 'Read Message History unverified'
              : floor === null ? 'Prior coverage unknown' : null;
            break;
          }
        }
        if (socket.aborted) return;
        // A new enrollment while HTTP was outstanding replaced the frozen checkpoint.
        if (!row(id)?.pending) continue;
        const guild = batch.length ? permissions(parent)?.guild : undefined;
        for (const m of batch.reverse()) {
          if (socket.aborted) return;
          if (performance.now() >= end) { problem = 'Time limit'; break; }
          admit(guild && !m.guild_id ? { ...m, guild_id: guild } : m);
          observe(id, m.id);
        }
      } catch { problem = signal.aborted ? 'Time limit' : 'History read or intake write failed'; }
      if (socket.aborted) return;
      db.prepare('UPDATE bot_history SET pending=?,problem=? WHERE token_hash=? AND place=? AND pending=1')
        .run(problem === null ? 0 : 1, problem, hash, id);
    }
  }
  return { enroll, enrolled: (place: string) => !!row(place), resetEnrollment, observe, freeze, scan, problems };
}
