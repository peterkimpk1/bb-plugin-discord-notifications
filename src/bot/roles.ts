/**
 * Work-type roles as tags (NM-3661, Peter 2026-12-07). In each server that holds a configured
 * channel, Claudia creates one mentionable role with no permissions for each registry work type, once,
 * and records its id for that server. Typing `@chore` in Discord then autocompletes, and a mention of
 * such a role in the run of tags at the end of a message names the work as `#chore` does
 * (`parseMessage`). It never addresses the bot: that takes a mention of the bot itself.
 *
 * After creating a role Claudia never edits, renames, assigns or deletes any role. What she does not
 * do again on her own:
 * - a recorded role that is gone from the server is named in status, and made again only on a later
 *   pass whose list confirms it is still gone;
 * - a create whose outcome is not known (a timeout, a 5xx, an abort) is recorded as unconfirmed and
 *   named in status, and nothing more is created for that work type in that server until the owner
 *   clears it with Create again on the Intake page (`retry`);
 * - a role someone else made with a work type's name is named in status, never taken, and no role is
 *   made for that work type while it is there.
 * Without Manage Roles nothing is asked of Discord in that server, and status says so. An unreadable
 * registry creates nothing. One pass per server at a time across every process and bot account
 * (`bot_role_claims`, by server): before each create a pass renews its claim and checks that its
 * token is still the bot's.
 */
import { randomUUID } from 'node:crypto';
import type { Db } from '../db.ts';
import { botCreateRole, botRoles, type BotHttp, type RoleCall } from '../discord/webhook.ts';
import { MANAGE_ROLES } from './directory.ts';
import { safeReason } from './rest.ts';

/**
 * The work-type roles' whole schema, one step appended to the plugin's one migration list.
 * `bot_work_roles` has one row per server and work type: `made` with the role's id, or `unconfirmed`
 * from the moment a create is sent until Discord answers it. `missing_since` is when a list first
 * lacked a made role. `bot_role_claims` holds the one pass working in a server until `expires_at`.
 */
export const ROLE_MIGRATIONS = [
  `CREATE TABLE bot_work_roles (guild_id TEXT NOT NULL, work TEXT NOT NULL, state TEXT NOT NULL, role_id TEXT, missing_since INTEGER, updated_at INTEGER NOT NULL, PRIMARY KEY(guild_id, work))`,
  `CREATE TABLE bot_role_claims (guild_id TEXT PRIMARY KEY, owner TEXT NOT NULL, expires_at INTEGER NOT NULL)`,
];

/** Discord: Missing Permissions. */
const MISSING_PERMISSIONS = 50013;
/** How long a claim on a server holds without being renewed. Each create renews it. */
export const CLAIM_MS = 120_000;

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
  /** Work types whose create has no known outcome: nothing more is made for them until Create again (`retry`). */
  unconfirmed: string[];
  /** Roles made for a work type the registry no longer has. They are left in place. */
  orphaned: { work: string; roleId: string }[];
}
export interface RoleStatus {
  /** `off`: no usable token or no session. `ok`: every server in step. `problem`: see each server. */
  state: 'off' | 'ok' | 'problem';
  checkedAt: number | null;
  servers: RoleServerStatus[];
}

interface Row { work: string; state: 'made' | 'unconfirmed'; role_id: string | null; missing_since: number | null }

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

const empty = (s: RoleServer): RoleServerStatus => ({ id: s.id, name: s.name, roles: [], missing: [], problems: [], unconfirmed: [], orphaned: [] });

export function createRoleKeeper(d: { db: Db; now?: () => number }) {
  const now = d.now ?? (() => Date.now());
  let last: RoleStatus = { state: 'off', checkedAt: null, servers: [] };

  const rows = (guild: string) => d.db.prepare('SELECT work, state, role_id, missing_since FROM bot_work_roles WHERE guild_id=?').all(guild) as Row[];
  const forget = (guild: string, work: string) => d.db.prepare('DELETE FROM bot_work_roles WHERE guild_id=? AND work=?').run(guild, work);
  const set = (guild: string, work: string, state: Row['state'], roleId: string | null) => d.db.prepare(
    'INSERT INTO bot_work_roles(guild_id,work,state,role_id,missing_since,updated_at) VALUES(?,?,?,?,NULL,?) ON CONFLICT(guild_id,work) DO UPDATE SET state=excluded.state, role_id=excluded.role_id, missing_since=NULL, updated_at=excluded.updated_at',
  ).run(guild, work, state, roleId, now());
  const missingSince = (guild: string, work: string, at: number | null) => d.db.prepare('UPDATE bot_work_roles SET missing_since=? WHERE guild_id=? AND work=?').run(at, guild, work);

  const claim = (guild: string, owner: string) => d.db.prepare(
    'INSERT INTO bot_role_claims(guild_id,owner,expires_at) VALUES(?,?,?) ON CONFLICT(guild_id) DO UPDATE SET owner=excluded.owner, expires_at=excluded.expires_at WHERE bot_role_claims.expires_at <= ?',
  ).run(guild, owner, now() + CLAIM_MS, now()).changes === 1;
  const renew = (guild: string, owner: string) => d.db.prepare('UPDATE bot_role_claims SET expires_at=? WHERE guild_id=? AND owner=?').run(now() + CLAIM_MS, guild, owner).changes === 1;
  const release = (guild: string, owner: string) => d.db.prepare('DELETE FROM bot_role_claims WHERE guild_id=? AND owner=?').run(guild, owner);

  const unconfirmedProblem = (work: string, why?: string) =>
    `the role for ${work} may or may not have been made${why ? ` (${why})` : ''}; nothing more is made for it until you choose Create again`;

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
      if (row.state === 'unconfirmed') {
        out.unconfirmed.push(row.work);
        out.problems.push(unconfirmedProblem(row.work));
        known.add(row.work);
        continue;
      }
      const role = byId.get(row.role_id!);
      if (!role) {
        // Gone from the server. A later pass whose list still lacks it lets it be made again.
        if (row.missing_since === null) {
          missingSince(s.id, row.work, now());
          out.problems.push(`role ${row.role_id} for ${row.work} is not in the server; it is made again on the next pass if it is still gone`);
          known.add(row.work);
        } else forget(s.id, row.work);
        continue;
      }
      if (row.missing_since !== null) missingSince(s.id, row.work, null);
      known.add(row.work);
      if (wanted && !wanted.has(row.work)) { out.orphaned.push({ work: row.work, roleId: role.id }); continue; }
      if (role.permissions !== '0') out.problems.push(`role ${role.id} for ${row.work} has permissions, so it is not a tag`);
      else out.roles.push(row.work);
    }

    if (input.work === null) { out.problems.push('the routing registry could not be read, so no role was made'); return out; }
    for (const work of input.work) {
      if (known.has(work)) continue;
      const same = listed.value.filter(r => r.name === work);
      if (same.length) { out.problems.push(`a role named ${work} (${same.map(r => r.id).join(', ')}) that Claudia did not make is in the server, so none is made for ${work}`); continue; }
      if (signal.aborted || !input.current() || !renew(s.id, owner)) throw new Halt();
      // Unconfirmed from before the request goes out: a lost answer, an abort or a crash leaves it so.
      set(s.id, work, 'unconfirmed', null);
      const made = await botCreateRole(input.http, s.id, work, signal);
      if (made.ok) { set(s.id, work, 'made', made.value.id); out.roles.push(work); continue; }
      if (made.ambiguous) { out.unconfirmed.push(work); out.problems.push(unconfirmedProblem(work, made.error)); continue; }
      forget(s.id, work);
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
    /** Create again: clears an unconfirmed create, so a later pass may make the role. True when there was one. */
    retry(guildId: string, work: string): boolean {
      const cleared = d.db.prepare("DELETE FROM bot_work_roles WHERE guild_id=? AND work=? AND state='unconfirmed'").run(guildId, work).changes === 1;
      if (cleared) last = { ...last, servers: last.servers.map(s => s.id !== guildId ? s : { ...s, unconfirmed: s.unconfirmed.filter(w => w !== work), problems: s.problems.filter(p => p !== unconfirmedProblem(work) && !p.startsWith(`the role for ${work} may or may not`)) }) };
      return cleared;
    },
    /** The bot has no usable token or session: nothing is kept, and status says so. */
    off() { last = { state: 'off', checkedAt: last.checkedAt, servers: [] }; },
    status(): RoleStatus { return last; },
  };
}
export type RoleKeeper = ReturnType<typeof createRoleKeeper>;
