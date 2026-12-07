/**
 * One mentionable Discord role per registry work type, held by the bot (NM-3645, Peter 2026-12-07).
 * Typing `@chore` in Discord autocompletes the role; a mention of a role the bot holds, named after a
 * registry work type, addresses the bot, and at the end of a message names the work (`gate.ts`,
 * `parseMessage`). Typed `#tags` keep working.
 *
 * The keeper works in each server that holds a configured channel, with Manage Roles. It makes the
 * roles it lacks, gives each to the bot, and keeps each one's name and mentionable flag. It records
 * every role it made by id, and it never edits, gives or deletes a role it did not make. It deletes
 * none at all: a role whose work type left the registry stays where it is, and status lists it as
 * orphaned. It never takes a role as its own by its name or the time it was made:
 * - a role of someone else's with a work type's name is left alone, named in status, and no role is
 *   made for that work type while it is there;
 * - a create whose answer was lost is recorded as unknown and named in status. No create for that
 *   work type is sent again until `SETTLE_MS` has passed since the lost one ended, claim or no
 *   claim; after that it is made again only while the server has no role of that name at all. A
 *   role the lost create did make is never made twice, and never claimed.
 * Whether a role counts is one rule (`countedWork`), read by the keeper for its status and by the
 * bot for every message: a role counts, as addressing the bot or as a tag, only when the plugin
 * recorded it by id for that work type, the bot holds it now, it is named after the work type, has
 * no permissions, is not managed by an integration, and sits below the bot's own highest role. Without Manage Roles nothing is asked of Discord in that
 * server, and status says so. Discord refusing one role (the hierarchy, a permission on that role)
 * is that role's problem: the server's other roles are still kept.
 *
 * One pass per server at a time across every process on the database: a pass claims the server in
 * one statement (`bot_role_claims`) and checks the claim, and that the token it began with is still
 * the bot's, before every write.
 *
 * An unreadable registry changes nothing: no work type is taken to have left it.
 */
import { randomUUID } from 'node:crypto';
import type { Db } from '../db.ts';
import { botCreateRole, botEditRole, botGiveRole, botRoles, type BotHttp, type GuildRole, type RoleCall } from '../discord/webhook.ts';
import { MANAGE_ROLES } from './directory.ts';
import { safeReason } from './rest.ts';

/**
 * Appended to the plugin's one migration list. `role_id` is null while a create's outcome is
 * unknown. `bot_role_claims` holds the one pass working in each server, until `expires_at`.
 */
export const ROLE_MIGRATIONS = [
  `CREATE TABLE bot_work_roles (token_hash TEXT NOT NULL, guild_id TEXT NOT NULL, work TEXT NOT NULL, role_id TEXT, asked_at INTEGER NOT NULL, PRIMARY KEY(token_hash, guild_id, work))`,
  `CREATE TABLE bot_role_claims (guild_id TEXT PRIMARY KEY, owner TEXT NOT NULL, expires_at INTEGER NOT NULL)`,
];

/**
 * Appended after `ROLE_MENTION_MIGRATIONS` (`src/db.ts`). The plugin's roles, and the one pass
 * working in each server, belong to the bot's Discord user, not to its token: a new token for the
 * same bot keeps its roles and any create still settling, and another bot starts clean. A row kept
 * under a token hash matches no user id and is never read.
 */
export const ROLE_KEY_MIGRATIONS = [
  `ALTER TABLE bot_work_roles RENAME COLUMN token_hash TO bot_id`,
  `DROP TABLE bot_role_claims`,
  `CREATE TABLE bot_role_claims (bot_id TEXT NOT NULL, guild_id TEXT NOT NULL, owner TEXT NOT NULL, expires_at INTEGER NOT NULL, PRIMARY KEY(bot_id, guild_id))`,
];

/** Discord: Missing Permissions. */
const MISSING_PERMISSIONS = 50013;
/**
 * How long a work type whose create was lost waits before any create for it is sent again: ten
 * minutes from the moment the lost call ended. A create is in flight for at most the request's
 * 15-second deadline (`discordRequest`; the limiter never waits, it refuses), and is gone when its
 * call ends or its process stops, so once this has passed Discord has either made the role, and it
 * is listed, or never will. The keeper's own regular look is every ten minutes too.
 */
export const SETTLE_MS = 600_000;

/** What the rule reads of a role: Discord's description of it, by the keeper's list or the gateway's. */
export interface RoleFacts { role: Pick<GuildRole, 'id' | 'name' | 'position' | 'permissions' | 'managed'>; held: boolean; top: number }

/**
 * Why a role the plugin recorded for `work` may not count, leaving aside whether the bot holds it,
 * or null when nothing stands against it. `top` is the position of the bot's highest role.
 */
export function roleProblem(role: RoleFacts['role'], work: string | null, top: number): string | null {
  if (work === null) return 'is not one the plugin made';
  if (role.permissions !== '0') return 'has permissions';
  if (role.managed) return 'is managed by an integration';
  if (role.position >= top) return 'is not below the bot\'s highest role';
  if (role.name !== work) return `is not named ${work}`;
  return null;
}

/**
 * The one rule: the work type a role names, or null when it does not count. `work` is the work type
 * the plugin recorded this role id for (`RoleKeeper.recorded`), or null. Nothing decides from a
 * role's name or the bot's membership alone.
 */
export function countedWork(f: RoleFacts, work: string | null): string | null {
  return f.held && roleProblem(f.role, work, f.top) === null ? work : null;
}
/** How long a claim on a server holds without being renewed. Every write renews it. */
export const CLAIM_MS = 120_000;

/** A server as the keeper reads it from the gateway (`directory.servers`). */
export interface RoleServer { id: string; name: string; permissions: bigint | null; held: Map<string, string> }

export interface RoleServerStatus {
  id: string; name: string;
  /** Work types whose role the plugin made, the bot holds, and that is healthy. */
  roles: string[];
  /** Permissions the bot lacks here, by name. */
  missing: string[];
  /** What the keeper could not do or left alone, in fixed words over ids and registry keys. */
  problems: string[];
  /** Roles the plugin made for a work type the registry no longer has. They are left in place. */
  orphaned: { work: string; roleId: string }[];
}
export interface RoleStatus {
  /** `off`: no usable token or no session. `ok`: every server in step. `problem`: see each server. */
  state: 'off' | 'ok' | 'problem';
  checkedAt: number | null;
  servers: RoleServerStatus[];
}

interface Row { work: string; role_id: string | null; asked_at: number }

export interface RoleKeeperDeps {
  db: Db;
  now?: () => number;
}

export interface RoleSyncInput {
  http: BotHttp;
  /** The bot's Discord user id: what its roles are kept under, whatever its token. */
  self: string;
  servers: RoleServer[];
  /** The registry's work types now; null when it cannot be read. */
  work: string[] | null;
  /** Whether the token the pass began with is still the bot's. Asked before every write. */
  current: () => boolean;
}

/** The pass may not write any more: its token was replaced or removed, its claim lapsed, or it was stopped. */
class Halt extends Error {}

export function createRoleKeeper(d: RoleKeeperDeps) {
  const now = d.now ?? (() => Date.now());
  let last: RoleStatus = { state: 'off', checkedAt: null, servers: [] };

  // Every record and claim is the bot user's (`bot`), in one server (`guild`).
  const rows = (bot: string, guild: string) => d.db.prepare('SELECT work, role_id, asked_at FROM bot_work_roles WHERE bot_id=? AND guild_id=?').all(bot, guild) as Row[];
  const record = (bot: string, guild: string, work: string, roleId: string | null) => d.db.prepare(
    'INSERT INTO bot_work_roles(bot_id,guild_id,work,role_id,asked_at) VALUES(?,?,?,?,?) ON CONFLICT(bot_id,guild_id,work) DO UPDATE SET role_id=excluded.role_id, asked_at=excluded.asked_at',
  ).run(bot, guild, work, roleId, now());
  const forget = (bot: string, guild: string, work: string) => d.db.prepare('DELETE FROM bot_work_roles WHERE bot_id=? AND guild_id=? AND work=?').run(bot, guild, work);

  /** Claims the server for `owner` in one statement: a new claim, or one whose time ran out. */
  const claim = (bot: string, guild: string, owner: string) => d.db.prepare(
    'INSERT INTO bot_role_claims(bot_id,guild_id,owner,expires_at) VALUES(?,?,?,?) ON CONFLICT(bot_id,guild_id) DO UPDATE SET owner=excluded.owner, expires_at=excluded.expires_at WHERE bot_role_claims.expires_at <= ?',
  ).run(bot, guild, owner, now() + CLAIM_MS, now()).changes === 1;
  /** Renews `owner`'s claim; false when it is no longer `owner`'s. */
  const renew = (bot: string, guild: string, owner: string) => d.db.prepare('UPDATE bot_role_claims SET expires_at=? WHERE bot_id=? AND guild_id=? AND owner=?').run(now() + CLAIM_MS, bot, guild, owner).changes === 1;
  const release = (bot: string, guild: string, owner: string) => d.db.prepare('DELETE FROM bot_role_claims WHERE bot_id=? AND guild_id=? AND owner=?').run(bot, guild, owner);

  async function server(input: RoleSyncInput, s: RoleServer, owner: string, signal: AbortSignal): Promise<RoleServerStatus> {
    const out: RoleServerStatus = { id: s.id, name: s.name, roles: [], missing: [], problems: [], orphaned: [] };
    if (s.permissions === null) { out.problems.push('Discord has not sent the bot\'s own roles in this server yet'); return out; }
    if ((s.permissions & MANAGE_ROLES) !== MANAGE_ROLES) { out.missing.push('Manage Roles'); return out; }
    /** Before every write: the pass is not stopped, its token is still the bot's, and the server is still its own. */
    const mayWrite = () => { if (signal.aborted || !input.current() || !renew(input.self, s.id, owner)) throw new Halt(); };
    /** A refusal of the server's own: Discord says the bot cannot manage roles here at all. */
    const refused = (call: RoleCall<unknown>) => !call.ok && (call.code === MISSING_PERMISSIONS || call.status === 403);

    const listed = await botRoles(input.http, s.id, signal);
    if (!listed.ok) {
      if (refused(listed)) out.missing.push('Manage Roles');
      else out.problems.push(`Discord did not list the server's roles: ${listed.error}`);
      return out;
    }
    const byId = new Map(listed.value.map(r => [r.id, r]));
    const named = (work: string) => listed.value.filter(r => r.name === work);
    // The bot can change only a role below its own highest one.
    const top = Math.max(0, ...[...s.held.keys()].map(id => byId.get(id)?.position ?? 0));
    const counts = (r: GuildRole, work: string, held: boolean) => countedWork({ role: r, held, top }, work) !== null;

    const kept = new Map<string, string | null>();
    const askedAt = new Map<string, number>();
    for (const row of rows(input.self, s.id)) {
      // Someone deleted it: it is made again below, if no role has its name.
      if (row.role_id !== null && !byId.has(row.role_id)) { forget(input.self, s.id, row.work); continue; }
      kept.set(row.work, row.role_id);
      askedAt.set(row.work, row.asked_at);
    }

    if (input.work === null) {
      out.problems.push('the routing registry could not be read, so no role was changed');
      for (const [work, id] of kept) if (id !== null && counts(byId.get(id)!, work, s.held.has(id))) out.roles.push(work);
      return out;
    }
    const wanted = new Set(input.work);
    // A work type the registry no longer has: its role stays, and is listed.
    for (const [work, id] of kept) if (!wanted.has(work) && id !== null) out.orphaned.push({ work, roleId: id });

    for (const work of input.work) {
      let id = kept.get(work) ?? null;
      if (id === null) {
        const same = named(work);
        if (kept.has(work)) {
          // A create whose outcome is unknown. Nothing more is sent for it until it has settled.
          const waited = now() - askedAt.get(work)!;
          if (waited < SETTLE_MS) { out.problems.push(`the role for ${work} may have been made; no create is sent for it until ${Math.ceil((SETTLE_MS - waited) / 60_000)} more minutes have passed`); continue; }
          // Settled. A role of that name may be the one it made, or may not: it is never taken.
          if (same.length) { out.problems.push(`the role for ${work} may have been made, and a role of that name exists (${same.map(r => r.id).join(', ')}); the plugin does not take it as its own, so it was left alone`); continue; }
        } else if (same.length) {
          out.problems.push(`a role named ${work} (${same.map(r => r.id).join(', ')}) exists that the plugin did not make; it was left alone`);
          continue;
        }
        mayWrite();
        // Recorded before the call, as unknown: an answer lost on the way back leaves it so.
        record(input.self, s.id, work, null);
        const made = await botCreateRole(input.http, s.id, work, signal);
        if (!made.ok) {
          if (refused(made)) { if (!made.ambiguous) forget(input.self, s.id, work); out.missing.push('Manage Roles'); return out; }
          // Unknown from the moment the call ended: the settle period counts from there.
          if (made.ambiguous) record(input.self, s.id, work, null);
          else forget(input.self, s.id, work);
          out.problems.push(made.ambiguous ? `the role for ${work} may or may not have been made: ${made.error}` : `the role for ${work} was not made: ${made.error}`);
          continue;
        }
        record(input.self, s.id, work, made.value.id);
        id = made.value.id;
        byId.set(id, made.value);
      }
      let role = byId.get(id)!;
      // Its name is set back below; anything else the rule asks of it the plugin does not change.
      const why = roleProblem({ ...role, name: work }, work, top);
      if (why !== null) { out.problems.push(`role ${role.id} for ${work} ${why}, so it was left alone`); continue; }
      if (role.name !== work || !role.mentionable) {
        mayWrite();
        const fixed = await botEditRole(input.http, s.id, role.id, { name: work, mentionable: true }, signal);
        if (!fixed.ok) { out.problems.push(`role ${role.id} for ${work} was not renamed: ${fixed.error}`); continue; }
        role = fixed.value;
        const still = roleProblem(role, work, top);
        if (still !== null) { out.problems.push(`role ${role.id} for ${work} ${still}, so it was left alone`); continue; }
      }
      if (!s.held.has(id)) {
        mayWrite();
        const given = await botGiveRole(input.http, s.id, input.self, id, signal);
        if (!given.ok) { out.problems.push(`role ${id} for ${work} was not given to the bot: ${given.error}`); continue; }
      }
      if (counts(role, work, true)) out.roles.push(work);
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
        if (!claim(input.self, s.id, owner)) { servers.push({ id: s.id, name: s.name, roles: [], missing: [], problems: ['another pass is keeping this server\'s roles'], orphaned: [] }); continue; }
        try { servers.push(await server(input, s, owner, signal)); }
        catch (error) {
          if (error instanceof Halt || signal.aborted || !input.current()) break;
          servers.push({ id: s.id, name: s.name, roles: [], missing: [], problems: [`the roles were not kept: ${safeReason(error)}`], orphaned: [] });
        } finally { release(input.self, s.id, owner); }
      }
      // A pass cut off leaves the status as the last whole one had it.
      if (signal.aborted || !input.current()) return last;
      last = { state: servers.some(s => s.missing.length || s.problems.length) ? 'problem' : 'ok', checkedAt: now(), servers };
      return last;
    },
    /** The work type the plugin recorded role `roleId` for, for bot user `botId` in that server, or null: one input of `countedWork`. */
    recorded(botId: string, guildId: string, roleId: string): string | null {
      const row = d.db.prepare('SELECT work FROM bot_work_roles WHERE bot_id=? AND guild_id=? AND role_id=?').get(botId, guildId, roleId) as { work: string } | undefined;
      return row?.work ?? null;
    },
    /** The bot has no usable token or session: nothing is kept, and status says so. */
    off() { last = { state: 'off', checkedAt: last.checkedAt, servers: [] }; },
    status(): RoleStatus { return last; },
  };
}
export type RoleKeeper = ReturnType<typeof createRoleKeeper>;
