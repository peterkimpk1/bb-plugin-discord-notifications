/**
 * One mentionable Discord role per registry work type, held by the bot (NM-3645, Peter 2026-12-07).
 * Typing `@chore` in Discord autocompletes the role; a mention of a role the bot holds, named after a
 * registry work type, addresses the bot and names the work (`gate.ts`). Typed `#tags` keep working.
 *
 * The keeper works in each server that holds a configured channel, with Manage Roles. It makes the
 * roles it lacks, gives each to the bot, keeps each one's name and mentionable flag, and deletes one
 * whose work type left the registry. It records every role it made by id, and it never edits, gives
 * or deletes a role it did not make: a role of someone else's with a work type's name is left alone
 * and named in status. A new role sits at the bottom of the list, below the bot's own top role, and
 * a role of the plugin's that someone moved to or above it is left alone too. Without Manage Roles
 * nothing is asked of Discord in that server, and status says so.
 *
 * An unreadable registry changes nothing: no work type is taken to have left it.
 */
import type { Db } from '../db.ts';
import { botCreateRole, botDeleteRole, botEditRole, botGiveRole, botRoles, type BotHttp, type GuildRole, type RoleCall } from '../discord/webhook.ts';
import { MANAGE_ROLES } from './directory.ts';
import { safeReason } from './rest.ts';

/** Appended to the plugin's one migration list. `role_id` is null while a create's answer was lost. */
export const ROLE_MIGRATIONS = [
  `CREATE TABLE bot_work_roles (token_hash TEXT NOT NULL, guild_id TEXT NOT NULL, work TEXT NOT NULL, role_id TEXT, asked_at INTEGER NOT NULL, PRIMARY KEY(token_hash, guild_id, work))`,
];

/** Discord: Missing Permissions, and a role that no longer exists. */
const MISSING_PERMISSIONS = 50013;
const UNKNOWN_ROLE = 10011;
/** Discord's epoch, for the time a role id was made. */
const DISCORD_EPOCH = 1_420_070_400_000;
const madeAt = (id: string) => Number(BigInt(id) >> 22n) + DISCORD_EPOCH;
/** How far around a lost create a role of that name counts as the one it made. */
const LOST_CREATE_MS = { before: 5_000, after: 60_000 };

/** A server as the keeper reads it from the gateway (`directory.servers`). */
export interface RoleServer { id: string; name: string; permissions: bigint | null; held: Map<string, string> }

export interface RoleServerStatus {
  id: string; name: string;
  /** Work types whose role the plugin made and the bot holds, or was just given. */
  roles: string[];
  /** Permissions the bot lacks here, by name. */
  missing: string[];
  /** What the keeper could not do or left alone, in fixed words over ids and registry keys. */
  problems: string[];
}
export interface RoleStatus {
  /** `off`: no usable token or no session. `ok`: every server in step. `problem`: see each server. */
  state: 'off' | 'ok' | 'problem';
  checkedAt: number | null;
  servers: RoleServerStatus[];
}

interface Row { guild_id: string; work: string; role_id: string | null; asked_at: number }

export interface RoleKeeperDeps {
  db: Db;
  now?: () => number;
}

export interface RoleSyncInput {
  http: BotHttp;
  tokenHash: string;
  self: string;
  servers: RoleServer[];
  /** The registry's work types now; null when it cannot be read. */
  work: string[] | null;
}

export function createRoleKeeper(d: RoleKeeperDeps) {
  const now = d.now ?? (() => Date.now());
  let last: RoleStatus = { state: 'off', checkedAt: null, servers: [] };
  let busy: Promise<RoleStatus> | null = null;

  const rows = (hash: string, guild: string) => d.db.prepare('SELECT guild_id, work, role_id, asked_at FROM bot_work_roles WHERE token_hash=? AND guild_id=?').all(hash, guild) as Row[];
  const record = (hash: string, guild: string, work: string, roleId: string | null) => d.db.prepare(
    'INSERT INTO bot_work_roles(token_hash,guild_id,work,role_id,asked_at) VALUES(?,?,?,?,?) ON CONFLICT(token_hash,guild_id,work) DO UPDATE SET role_id=excluded.role_id, asked_at=excluded.asked_at',
  ).run(hash, guild, work, roleId, now());
  const forget = (hash: string, guild: string, work: string) => d.db.prepare('DELETE FROM bot_work_roles WHERE token_hash=? AND guild_id=? AND work=?').run(hash, guild, work);

  async function server(input: RoleSyncInput, s: RoleServer, signal: AbortSignal): Promise<RoleServerStatus> {
    const out: RoleServerStatus = { id: s.id, name: s.name, roles: [], missing: [], problems: [] };
    const lacks = () => { if (!out.missing.includes('Manage Roles')) out.missing.push('Manage Roles'); };
    if (s.permissions === null) { out.problems.push('Discord has not sent the bot\'s own roles in this server yet'); return out; }
    if ((s.permissions & MANAGE_ROLES) !== MANAGE_ROLES) { lacks(); return out; }
    /** A failed call: a missing permission stops the server's work, anything else is named and the rest goes on. */
    const failed = (call: RoleCall<unknown>, what: string): 'stop' | 'next' => {
      if (!call.ok && (call.code === MISSING_PERMISSIONS || call.status === 403)) { lacks(); return 'stop'; }
      if (!call.ok) out.problems.push(`${what}: ${call.error}`);
      return 'next';
    };

    const listed = await botRoles(input.http, s.id, signal);
    if (!listed.ok) { failed(listed, 'Discord did not list the server\'s roles'); return out; }
    const byId = new Map(listed.value.map(r => [r.id, r]));
    // The bot can change only a role below its own highest one.
    const top = Math.max(0, ...[...s.held.keys()].map(id => byId.get(id)?.position ?? 0));
    const below = (r: GuildRole) => r.position < top && !r.managed;

    const kept = new Map<string, Row>();
    const ours = new Set<string>();
    for (const row of rows(input.tokenHash, s.id)) {
      if (row.role_id === null) {
        // A create whose answer was lost: the role of that name made around then, and no other, is the one it made.
        const made = listed.value.filter(r => r.name === row.work && !r.managed && madeAt(r.id) >= row.asked_at - LOST_CREATE_MS.before && madeAt(r.id) <= row.asked_at + LOST_CREATE_MS.after);
        if (made.length === 1) { record(input.tokenHash, s.id, row.work, made[0]!.id); kept.set(row.work, { ...row, role_id: made[0]!.id }); ours.add(made[0]!.id); }
        else forget(input.tokenHash, s.id, row.work);
        continue;
      }
      // Someone deleted it: it is made again below.
      if (!byId.has(row.role_id)) { forget(input.tokenHash, s.id, row.work); continue; }
      kept.set(row.work, row);
      ours.add(row.role_id);
    }

    if (input.work === null) {
      out.problems.push('the routing registry could not be read, so no role was changed');
      for (const [work, row] of kept) if (s.held.has(row.role_id!)) out.roles.push(work);
      return out;
    }
    const wanted = new Set(input.work);

    // A work type the registry no longer has: its role goes, if the plugin made it.
    for (const [work, row] of kept) {
      if (wanted.has(work)) continue;
      const role = byId.get(row.role_id!)!;
      if (!below(role)) { out.problems.push(`role ${role.id} for ${work}, which left the registry, is not below the bot's highest role, so it was left`); continue; }
      const gone = await botDeleteRole(input.http, s.id, role.id, signal);
      if (gone.ok || gone.code === UNKNOWN_ROLE) { forget(input.tokenHash, s.id, work); kept.delete(work); continue; }
      if (failed(gone, `role ${role.id} for ${work} was not deleted`) === 'stop') return out;
    }

    for (const work of input.work) {
      const row = kept.get(work);
      let roleId = row?.role_id ?? null;
      if (roleId === null) {
        // Someone else's role with this name is never taken over. The bot holding it makes it the tag all the same.
        const other = listed.value.find(r => r.name === work && !ours.has(r.id));
        if (other) {
          out.problems.push(`a role named ${work} (${other.id}) exists that the plugin did not make; it was left alone${s.held.has(other.id) ? ', and works as the tag because the bot holds it' : ''}`);
          if (s.held.has(other.id)) out.roles.push(work);
          continue;
        }
        // Recorded before the call: an answer lost on the way back is matched to its role on the next pass.
        record(input.tokenHash, s.id, work, null);
        const made = await botCreateRole(input.http, s.id, work, signal);
        if (!made.ok) {
          if (!made.ambiguous) forget(input.tokenHash, s.id, work);
          if (failed(made, `the role for ${work} was not made`) === 'stop') return out;
          continue;
        }
        record(input.tokenHash, s.id, work, made.value.id);
        roleId = made.value.id;
        byId.set(roleId, made.value);
      } else {
        const role = byId.get(roleId)!;
        if (role.name !== work || !role.mentionable) {
          if (!below(role)) out.problems.push(`role ${role.id} for ${work} is not below the bot's highest role, so its name and mention setting were left`);
          else {
            const fixed = await botEditRole(input.http, s.id, role.id, { name: work, mentionable: true }, signal);
            if (!fixed.ok && failed(fixed, `role ${role.id} for ${work} was not renamed`) === 'stop') return out;
          }
        }
      }
      if (!s.held.has(roleId)) {
        const given = await botGiveRole(input.http, s.id, input.self, roleId, signal);
        if (!given.ok) { if (failed(given, `role ${roleId} for ${work} was not given to the bot`) === 'stop') return out; continue; }
      }
      out.roles.push(work);
    }
    return out;
  }

  async function run(input: RoleSyncInput, signal: AbortSignal): Promise<RoleStatus> {
    const servers: RoleServerStatus[] = [];
    for (const s of input.servers) {
      if (signal.aborted) break;
      try { servers.push(await server(input, s, signal)); }
      catch (error) {
        if (signal.aborted) break;
        servers.push({ id: s.id, name: s.name, roles: [], missing: [], problems: [`the roles were not kept: ${safeReason(error)}`] });
      }
    }
    last = { state: servers.some(s => s.missing.length || s.problems.length) ? 'problem' : 'ok', checkedAt: now(), servers };
    return last;
  }

  return {
    /** Brings every server in step once. A pass already running is joined, never run twice at once. */
    sync(input: RoleSyncInput, signal: AbortSignal): Promise<RoleStatus> {
      busy ??= run(input, signal).finally(() => { busy = null; });
      return busy;
    },
    /** The bot has no usable token or session: nothing is kept, and status says so. */
    off() { last = { state: 'off', checkedAt: last.checkedAt, servers: [] }; },
    status(): RoleStatus { return last; },
  };
}
export type RoleKeeper = ReturnType<typeof createRoleKeeper>;
