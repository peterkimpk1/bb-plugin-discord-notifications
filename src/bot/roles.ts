/**
 * Work-type roles as tags (NM-3661, Peter 2026-12-07). In each server that holds a configured
 * channel, Claudia creates one mentionable role with no permissions for each registry work type, once,
 * and records its id for that server. Typing `@chore` in Discord then autocompletes, and a mention of
 * such a role in the run of tags at the end of a message is read exactly as `#chore` is
 * (`parseMessage`). It is not a mention of the bot: a channel that answers only a mention still
 * needs one.
 *
 * After creating a role Claudia never edits, renames, assigns or deletes any role. What she does not
 * do again on her own:
 * - a recorded role that is gone from the server is named in status, and made again only on a later
 *   pass whose list confirms it is still gone;
 * - a create is recorded as `sending` before it goes out. One whose outcome is not known (a timeout,
 *   a 5xx, an abort, or a process that ended with it outstanding) becomes `unconfirmed` and is named
 *   in status with its attempt number, and nothing more is created for that work type in that
 *   server until the owner chooses Create again on the Intake page for that very attempt (`retry`).
 *   Create again never touches a create still `sending`, nor an attempt the page did not show;
 * - right before every create the server's roles are listed again. A role with the work type's name
 *   that Claudia did not record (found-unowned: someone else's, or an earlier attempt's that landed
 *   late) is named in status, never taken, and no role is made for that work type while it is there.
 * No elapsed wall-clock time decides a row's state: the wall clock is written for people to read,
 * and it times out a claim, which only decides which pass works next (`sendingProblem`).
 * Without Manage Roles nothing is asked of Discord in that server, and status says so. An unreadable
 * registry creates nothing. One pass per server at a time across every process and bot account
 * (`bot_role_claims`, by server): before each create a pass renews its claim and checks that its
 * token is still the bot's.
 */
import { randomUUID } from 'node:crypto';
import type { Db } from '../db.ts';
import { botCreateRole, botRoles, REQUEST_MS, type BotHttp, type RoleCall } from '../discord/webhook.ts';
import { MANAGE_ROLES } from './directory.ts';
import { safeReason } from './rest.ts';

/**
 * The work-type roles' whole schema, one step appended to the plugin's one migration list.
 * `bot_work_roles` has one row per server and work type, never deleted, in one of four states:
 * - `open`: no role, and one may be created;
 * - `sending`: a create went out as attempt `attempt`, sent by the keeper `sent_by` (one per process);
 * - `unconfirmed`: the create ended with no confirmed result. Only Create again opens it;
 * - `made`: Claudia created the role `role_id`.
 * `attempt` counts the creates sent for that work type in that server and only goes up, so Create
 * again names the one attempt it was shown, and a create's answer is recorded for its own attempt
 * while no later one exists. No elapsed wall-clock time ever changes a row's state (`sendingProblem`).
 * `missing_since` is set while a made role is missing from the server's list; only whether it is set
 * is read. `bot_role_claims` holds the one pass working in a server until `expires_at`.
 */
export const ROLE_MIGRATIONS = [
  `CREATE TABLE bot_work_roles (guild_id TEXT NOT NULL, work TEXT NOT NULL, state TEXT NOT NULL, attempt INTEGER NOT NULL, role_id TEXT, sent_by TEXT, missing_since INTEGER, updated_at INTEGER NOT NULL, PRIMARY KEY(guild_id, work))`,
  `CREATE TABLE bot_role_claims (guild_id TEXT PRIMARY KEY, owner TEXT NOT NULL, expires_at INTEGER NOT NULL)`,
];

/** Discord: Missing Permissions. */
const MISSING_PERMISSIONS = 50013;
/** How long a claim on a server holds without being renewed. Each create renews it. */
export const CLAIM_MS = 120_000;
/** Keepers alive in this process, by id: a `sending` row of one of them is that keeper's to settle. */
const LIVE = new Set<string>();

/** A server as the keeper reads it from the gateway (`directory.servers`). */
export interface RoleServer { id: string; name: string; permissions: bigint | null }

export interface RoleServerStatus {
  id: string; name: string;
  /** Work types whose role is made, in the server and has no permissions: they work as tags. */
  roles: string[];
  /** Permissions the bot lacks here, by name. */
  missing: string[];
  /** What Claudia could not do or left alone, in fixed words over ids and registry keys. */
  problems: string[];
  /** Creates with no known outcome, by work type and attempt: nothing more is made for them until Create again names that attempt (`retry`). */
  unconfirmed: { work: string; attempt: number }[];
  /** Roles made for a work type the registry no longer has. They are left in place. */
  orphaned: { work: string; roleId: string }[];
  /** Work types with a role of their name Claudia did not record (found-unowned): none is made for them, and that role is left alone. */
  unowned: { work: string; roleIds: string[] }[];
}
export interface RoleStatus {
  /** `off`: no usable token or no session. `ok`: every server in step. `problem`: see each server. */
  state: 'off' | 'ok' | 'problem';
  checkedAt: number | null;
  servers: RoleServerStatus[];
}

interface Row { work: string; state: 'open' | 'sending' | 'unconfirmed' | 'made'; attempt: number; role_id: string | null; sent_by: string | null; missing_since: number | null }

export interface RoleSyncInput {
  http: BotHttp;
  servers: RoleServer[];
  /** The registry's work types now; null when it cannot be read. */
  work: string[] | null;
  /** Whether the token the pass began with is still the bot's. Asked before every create. */
  current: () => boolean;
}

/** The pass may not write any more: its token was replaced or removed, its claim lapsed, or it was stopped. */
class Halt extends Error {}

const empty = (s: RoleServer): RoleServerStatus => ({ id: s.id, name: s.name, roles: [], missing: [], problems: [], unconfirmed: [], orphaned: [], unowned: [] });

/**
 * `now` is the wall clock, written to rows and status for people to read and used for the claim's
 * expiry, never to decide a row's state. `mono` only goes forward: how long this keeper has run.
 */
export function createRoleKeeper(d: { db: Db; now?: () => number; mono?: () => number }) {
  const now = d.now ?? (() => Date.now());
  const mono = d.mono ?? (() => performance.now());
  /** This keeper, as `sent_by` names it. Its own `sending` rows are settled by it alone, when each request ends. */
  const self = randomUUID();
  LIVE.add(self);
  const started = mono();
  let last: RoleStatus = { state: 'off', checkedAt: null, servers: [] };
  /** Attempts this keeper is waiting on Discord for right now. */
  const inFlight = new Set<string>();
  const flightKey = (guild: string, work: string, attempt: number) => `${guild}\u0000${work}\u0000${attempt}`;
  /**
   * Why a `sending` row must be left as it is, or null when it may be read as `unconfirmed`. A row a
   * keeper of this process sent is that keeper's: it settles the row when its own request ends, on
   * its own request's deadline, whatever the clocks say. A row sent by no keeper of this process was
   * left by an earlier one (the plugin runs one process at a time): it is read as unconfirmed only
   * once this keeper has run for a request's whole deadline on its own monotonic clock, by when a
   * request that process sent has ended.
   */
  const sendingProblem = (row: Pick<Row, 'work' | 'attempt' | 'sent_by'>): string | null => {
    if (row.sent_by !== null && LIVE.has(row.sent_by)) return `the create for ${row.work} (attempt ${row.attempt}) is still waiting on Discord`;
    if (mono() - started < REQUEST_MS) return `the create for ${row.work} (attempt ${row.attempt}) was sent before Claudia started; it is read as unconfirmed ${Math.ceil(REQUEST_MS / 1000)} seconds after she started`;
    return null;
  };

  const rows = (guild: string) => d.db.prepare('SELECT work, state, attempt, role_id, sent_by, missing_since FROM bot_work_roles WHERE guild_id=?').all(guild) as Row[];
  /** A made role is gone: the work type is open again, its attempts still counted. */
  const reopen = (guild: string, work: string) => d.db.prepare("UPDATE bot_work_roles SET state='open', role_id=NULL, missing_since=NULL, updated_at=? WHERE guild_id=? AND work=? AND state='made'").run(now(), guild, work);
  /** A create about to go out, as the next attempt, only from `open` or no row. The attempt, or null when the row was not open. */
  const sending = (guild: string, work: string): number | null => {
    const changed = d.db.prepare(
      "INSERT INTO bot_work_roles(guild_id,work,state,attempt,role_id,sent_by,missing_since,updated_at) VALUES(?,?,'sending',1,NULL,?,NULL,?) ON CONFLICT(guild_id,work) DO UPDATE SET state='sending', attempt=bot_work_roles.attempt+1, sent_by=excluded.sent_by, updated_at=excluded.updated_at WHERE bot_work_roles.state='open'",
    ).run(guild, work, self, now()).changes === 1;
    return changed ? (d.db.prepare('SELECT attempt FROM bot_work_roles WHERE guild_id=? AND work=?').get(guild, work) as { attempt: number }).attempt : null;
  };
  /**
   * How that attempt ended, recorded while it is still the work type's latest attempt (attempts only
   * go up), whether another pass marked it `unconfirmed` meanwhile. A role it made is recorded even
   * after Create again opened it, before any later attempt went out: that role is the work type's.
   */
  const ended = (guild: string, work: string, attempt: number, state: 'open' | 'unconfirmed' | 'made', roleId: string | null = null) => d.db.prepare(
    `UPDATE bot_work_roles SET state=?, role_id=?, sent_by=NULL, updated_at=? WHERE guild_id=? AND work=? AND attempt=? AND state IN ('sending','unconfirmed'${state === 'made' ? ",'open'" : ''})`,
  ).run(state, roleId, now(), guild, work, attempt);
  /** Marks or clears when a list first lacked a made role, only while that role is still the work type's. */
  const missingSince = (guild: string, work: string, roleId: string, at: number | null) => d.db.prepare("UPDATE bot_work_roles SET missing_since=? WHERE guild_id=? AND work=? AND state='made' AND role_id=?").run(at, guild, work, roleId);

  const claim = (guild: string, owner: string) => d.db.prepare(
    'INSERT INTO bot_role_claims(guild_id,owner,expires_at) VALUES(?,?,?) ON CONFLICT(guild_id) DO UPDATE SET owner=excluded.owner, expires_at=excluded.expires_at WHERE bot_role_claims.expires_at <= ?',
  ).run(guild, owner, now() + CLAIM_MS, now()).changes === 1;
  const renew = (guild: string, owner: string) => d.db.prepare('UPDATE bot_role_claims SET expires_at=? WHERE guild_id=? AND owner=?').run(now() + CLAIM_MS, guild, owner).changes === 1;
  const release = (guild: string, owner: string) => d.db.prepare('DELETE FROM bot_role_claims WHERE guild_id=? AND owner=?').run(guild, owner);

  const unownedProblem = (work: string, ids: string[]) => `a role named ${work} (${ids.join(', ')}) that Claudia did not make is in the server, so none is made for ${work}`;
  const unconfirmedProblem = (work: string, attempt: number, why?: string) =>
    `the role for ${work} (attempt ${attempt}) may or may not have been made${why ? ` (${why})` : ''}; nothing more is made for it until you choose Create again`;

  async function server(input: RoleSyncInput, s: RoleServer, owner: string, signal: AbortSignal): Promise<RoleServerStatus> {
    const out = empty(s);
    if (s.permissions === null) { out.problems.push('Discord has not sent the bot\'s own roles in this server yet'); return out; }
    if ((s.permissions & MANAGE_ROLES) !== MANAGE_ROLES) { out.missing.push('Manage Roles'); return out; }
    const refused = (call: RoleCall<unknown>) => !call.ok && (call.code === MISSING_PERMISSIONS || call.status === 403);

    const listed = await botRoles(input.http, s.id, signal);
    if (!listed.ok) {
      if (refused(listed)) out.missing.push('Manage Roles');
      else out.problems.push(`Discord did not list the server's roles: ${listed.error}`);
      return out;
    }
    const byId = new Map(listed.value.map(r => [r.id, r]));
    const wanted = input.work === null ? null : new Set(input.work);

    // Work types with a row that stands: nothing is created for them on this pass.
    const known = new Set<string>();
    for (const row of rows(s.id)) {
      if (row.state === 'open') continue;
      if (row.state === 'sending') {
        // Holding the claim says nothing about it: the create is left to the keeper that sent it.
        const wait = sendingProblem(row);
        if (wait) { out.problems.push(wait); known.add(row.work); continue; }
        // Sent by an earlier process, whose request has ended without an answer here.
        d.db.prepare("UPDATE bot_work_roles SET state='unconfirmed', sent_by=NULL, updated_at=? WHERE guild_id=? AND work=? AND attempt=? AND state='sending'").run(now(), s.id, row.work, row.attempt);
      }
      if (row.state !== 'made') {
        out.unconfirmed.push({ work: row.work, attempt: row.attempt });
        out.problems.push(unconfirmedProblem(row.work, row.attempt));
        known.add(row.work);
        continue;
      }
      const role = byId.get(row.role_id!);
      if (!role) {
        // Gone from the server. A later pass whose list still lacks it lets it be made again.
        if (row.missing_since === null) {
          missingSince(s.id, row.work, row.role_id!, now());
          out.problems.push(`role ${row.role_id} for ${row.work} is not in the server; it is made again on the next pass if it is still gone`);
          known.add(row.work);
        } else reopen(s.id, row.work);
        continue;
      }
      if (row.missing_since !== null) missingSince(s.id, row.work, role.id, null);
      known.add(row.work);
      if (wanted && !wanted.has(row.work)) { out.orphaned.push({ work: row.work, roleId: role.id }); continue; }
      if (role.permissions !== '0') out.problems.push(`role ${role.id} for ${row.work} has permissions, so it is not a tag`);
      else out.roles.push(row.work);
    }

    if (input.work === null) { out.problems.push('the routing registry could not be read, so no role was made'); return out; }
    for (const work of input.work) {
      if (known.has(work)) continue;
      const same = listed.value.filter(r => r.name === work);
      if (same.length) { out.unowned.push({ work, roleIds: same.map(r => r.id) }); out.problems.push(unownedProblem(work, same.map(r => r.id))); continue; }
      // The server's roles again, right before the create: a role an earlier attempt made that landed
      // since the pass began, or one someone made, is found here, and nothing is sent.
      const now_ = await botRoles(input.http, s.id, signal);
      if (!now_.ok) { out.problems.push(`Discord did not list the server's roles before the role for ${work} was made: ${now_.error}`); continue; }
      const found = now_.value.filter(r => r.name === work);
      if (found.length) { out.unowned.push({ work, roleIds: found.map(r => r.id) }); out.problems.push(unownedProblem(work, found.map(r => r.id))); continue; }
      if (signal.aborted || !input.current() || !renew(s.id, owner)) throw new Halt();
      // `sending` before the request goes out: settled by this keeper when the request ends, or by a
      // later process after a crash (`sendingProblem`).
      const attempt = sending(s.id, work);
      if (attempt === null) continue;
      const flight = flightKey(s.id, work, attempt);
      inFlight.add(flight);
      let made: Awaited<ReturnType<typeof botCreateRole>>;
      try { made = await botCreateRole(input.http, s.id, work, signal); }
      catch (error) { ended(s.id, work, attempt, 'unconfirmed'); throw error; }
      finally { inFlight.delete(flight); }
      if (made.ok) { ended(s.id, work, attempt, 'made', made.value.id); out.roles.push(work); continue; }
      if (made.ambiguous) {
        ended(s.id, work, attempt, 'unconfirmed');
        out.unconfirmed.push({ work, attempt });
        out.problems.push(unconfirmedProblem(work, attempt, made.error));
        continue;
      }
      // Discord said no, or it was never sent: nothing was made, and it may be created again.
      ended(s.id, work, attempt, 'open');
      if (refused(made)) { out.missing.push('Manage Roles'); return out; }
      out.problems.push(`the role for ${work} was not made: ${made.error}`);
    }
    return out;
  }

  return {
    /** Brings every server in step once. A server another pass holds is left to it, and said so. */
    async sync(input: RoleSyncInput, signal: AbortSignal): Promise<RoleStatus> {
      const owner = randomUUID();
      const servers: RoleServerStatus[] = [];
      for (const s of input.servers) {
        if (signal.aborted || !input.current()) break;
        if (!claim(s.id, owner)) { servers.push({ ...empty(s), problems: ['another pass is keeping this server\'s roles'] }); continue; }
        try { servers.push(await server(input, s, owner, signal)); }
        catch (error) {
          if (error instanceof Halt || signal.aborted || !input.current()) break;
          servers.push({ ...empty(s), problems: [`the roles were not kept: ${safeReason(error)}`] });
        } finally { release(s.id, owner); }
      }
      // A pass cut off leaves the status as the last whole one had it.
      if (signal.aborted || !input.current()) return last;
      last = { state: servers.some(s => s.missing.length || s.problems.length) ? 'problem' : 'ok', checkedAt: now(), servers };
      return last;
    },
    /** The work type a role Claudia made was recorded for in that server, or null. */
    recorded(guildId: string, roleId: string): string | null {
      const row = d.db.prepare("SELECT work FROM bot_work_roles WHERE guild_id=? AND role_id=? AND state='made'").get(guildId, roleId) as { work: string } | undefined;
      return row?.work ?? null;
    },
    /**
     * Create again for the one attempt the owner was shown: opens it, so a later pass may make the
     * role, only while that attempt is still the work type's latest and `unconfirmed`: only the keeper
     * that sent it, once its request ended, or a later process (`sendingProblem`) makes it so. A
     * create still `sending`, a made role, and an older attempt (a stale page) are left as they are.
     * True when opened.
     */
    retry(guildId: string, work: string, attempt: number): boolean {
      if (inFlight.has(flightKey(guildId, work, attempt))) return false;
      const opened = d.db.prepare("UPDATE bot_work_roles SET state='open', updated_at=? WHERE guild_id=? AND work=? AND attempt=? AND state='unconfirmed'").run(now(), guildId, work, attempt).changes === 1;
      if (opened) last = { ...last, servers: last.servers.map(s => s.id !== guildId ? s : { ...s, unconfirmed: s.unconfirmed.filter(u => u.work !== work), problems: s.problems.filter(p => !p.startsWith(`the role for ${work} (attempt ${attempt})`)) }) };
      return opened;
    },
    /** The bot has no usable token or session: nothing is kept, and status says so. */
    off() { last = { state: 'off', checkedAt: last.checkedAt, servers: [] }; },
    status(): RoleStatus { return last; },
  };
}
export type RoleKeeper = ReturnType<typeof createRoleKeeper>;
