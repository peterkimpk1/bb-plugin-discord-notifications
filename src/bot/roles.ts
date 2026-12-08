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
 * - a create is recorded as `sending` before it goes out, and only the process that sent it changes
 *   that row again, when the request ends (`settle`). One whose outcome is not known (a timeout, a
 *   5xx, an abort, or a process that exited with it outstanding) is `unconfirmed`, named in status
 *   with its attempt number, and nothing more is created for that work type in that server until
 *   the owner chooses Create again on the Intake page for that attempt (`retry`);
 * - right before every create the server's roles are listed again. A role with the work type's name
 *   that Claudia did not record (found-unowned) is named in status, never taken, and no role is made
 *   for that work type while it is there.
 * Discord has no idempotency key, so whether a create ended cannot be proven across processes. A
 * second role is made impossible to miss instead: a create that succeeds after the work type already
 * has a recorded role is recorded as a duplicate (`bot_role_duplicates`) and named in status as
 * Claudia's and safe to delete, never adopted and never deleted.
 * Without Manage Roles nothing is asked of Discord in that server, and status says so. An unreadable
 * registry creates nothing. One pass per server at a time across every process and bot account
 * (`bot_role_claims`, by server): before each create a pass renews its claim and checks that its
 * token is still the bot's. The claim decides nothing else.
 */
import { randomUUID } from 'node:crypto';
import type { Db } from '../db.ts';
import { botCreateRole, botRoles, type BotHttp, type GuildRole, type RoleCall } from '../discord/webhook.ts';
import { MANAGE_ROLES } from './directory.ts';
import { safeReason } from './rest.ts';

/**
 * The work-type roles' whole schema, one step appended to the plugin's one migration list.
 * `bot_work_roles` has one row per server and work type, never deleted, in one of four states:
 * - `open`: no role, and one may be created;
 * - `sending`: a create went out as attempt `attempt`. Only the process that sent it changes it;
 * - `unconfirmed`: the create ended with no confirmed result. Only Create again opens it;
 * - `made`: Claudia created the role `role_id`.
 * `attempt` counts the creates sent for that work type in that server and only goes up, so Create
 * again names the one attempt it was shown. `missing_since` is set while a made role is missing from
 * the server's list; only whether it is set is read. `bot_role_duplicates` holds the roles Claudia
 * made beyond the recorded one, until they are gone from the server. `bot_role_claims` holds the one
 * pass working in a server until `expires_at`.
 */
export const ROLE_MIGRATIONS = [
  `CREATE TABLE bot_work_roles (guild_id TEXT NOT NULL, work TEXT NOT NULL, state TEXT NOT NULL, attempt INTEGER NOT NULL, role_id TEXT, missing_since INTEGER, updated_at INTEGER NOT NULL, PRIMARY KEY(guild_id, work))`,
  `CREATE TABLE bot_role_duplicates (guild_id TEXT NOT NULL, role_id TEXT NOT NULL, work TEXT NOT NULL, found_at INTEGER NOT NULL, PRIMARY KEY(guild_id, role_id))`,
  `CREATE TABLE bot_role_claims (guild_id TEXT PRIMARY KEY, owner TEXT NOT NULL, expires_at INTEGER NOT NULL)`,
];

/** Discord: Missing Permissions. */
const MISSING_PERMISSIONS = 50013;
/** How long a claim on a server holds without being renewed. Each create renews it. */
export const CLAIM_MS = 120_000;
/** How often, and how far apart, the end of a create is written before it waits for the next pass. */
export const SETTLE_TRIES = 6;
const SETTLE_FIRST_MS = 50;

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
  /** Roles Claudia made beyond the one recorded for their work type: hers, unused, and safe to delete. */
  duplicates: { work: string; roleId: string }[];
}
export interface RoleStatus {
  /** `off`: no usable token or no session. `ok`: every server in step. `problem`: see each server. */
  state: 'off' | 'ok' | 'problem';
  checkedAt: number | null;
  servers: RoleServerStatus[];
}

interface Row { work: string; state: 'open' | 'sending' | 'unconfirmed' | 'made'; attempt: number; role_id: string | null; missing_since: number | null }

export interface RoleSyncInput {
  http: BotHttp;
  servers: RoleServer[];
  /** The registry's work types now; null when it cannot be read. */
  work: string[] | null;
  /** Whether the token the pass began with is still the bot's. Asked before every create. */
  current: () => boolean;
}

/** How a create ended, as written to its row. */
type Ending = { kind: 'made'; roleId: string } | { kind: 'unconfirmed' } | { kind: 'open' };
/** What writing it did: recorded, a duplicate of the role already recorded, nothing (a later attempt owns the row), or not written yet. */
type Settled = 'made' | 'duplicate' | 'unconfirmed' | 'open' | 'stale' | 'unwritten';
interface Unsettled { guild: string; work: string; attempt: number; ending: Ending }

/** The pass may not write any more: its token was replaced or removed, its claim lapsed, or it was stopped. */
class Halt extends Error {}

const empty = (s: RoleServer): RoleServerStatus => ({ id: s.id, name: s.name, roles: [], missing: [], problems: [], unconfirmed: [], orphaned: [], unowned: [], duplicates: [] });
const endingOf = (call: RoleCall<GuildRole> | null): Ending =>
  call === null || (!call.ok && call.ambiguous) ? { kind: 'unconfirmed' } : call.ok ? { kind: 'made', roleId: call.value.id } : { kind: 'open' };

/**
 * `now` is the wall clock, written to rows and status for people to read and used for the claim's
 * expiry; it decides no row's state. `sleep` waits between tries of a write that failed.
 */
export function createRoleKeeper(d: { db: Db; now?: () => number; sleep?: (ms: number) => Promise<void> }) {
  const now = d.now ?? (() => Date.now());
  const sleep = d.sleep ?? (ms => new Promise<void>(resolve => setTimeout(resolve, ms)));
  let last: RoleStatus = { state: 'off', checkedAt: null, servers: [] };
  /** Whether rows a process that exited left `sending` were read as `unconfirmed` yet: once, before the first pass. */
  let recovered = false;
  /** Ends of creates this process could not write yet, written again before each pass. */
  const unsettled: Unsettled[] = [];

  const rows = (guild: string) => d.db.prepare('SELECT work, state, attempt, role_id, missing_since FROM bot_work_roles WHERE guild_id=?').all(guild) as Row[];
  /** A made role is gone: the work type is open again, its attempts still counted. */
  const reopen = (guild: string, work: string) => d.db.prepare("UPDATE bot_work_roles SET state='open', role_id=NULL, missing_since=NULL, updated_at=? WHERE guild_id=? AND work=? AND state='made'").run(now(), guild, work);
  /** A create about to go out, as the next attempt, only from `open` or no row. The attempt, or null when the row was not open. */
  const sending = (guild: string, work: string): number | null => {
    const changed = d.db.prepare(
      "INSERT INTO bot_work_roles(guild_id,work,state,attempt,role_id,missing_since,updated_at) VALUES(?,?,'sending',1,NULL,NULL,?) ON CONFLICT(guild_id,work) DO UPDATE SET state='sending', attempt=bot_work_roles.attempt+1, updated_at=excluded.updated_at WHERE bot_work_roles.state='open'",
    ).run(guild, work, now()).changes === 1;
    return changed ? (d.db.prepare('SELECT attempt FROM bot_work_roles WHERE guild_id=? AND work=?').get(guild, work) as { attempt: number }).attempt : null;
  };
  /**
   * Writes how a create ended, in one transaction. A role it made is the work type's when no role is
   * recorded for it yet, whatever attempt the row is at now; otherwise it is a duplicate. An ending
   * with no role changes the row only while it is still at that attempt and not settled.
   */
  const write = (u: Unsettled): Settled => d.db.transaction((): Settled => {
    const row = d.db.prepare('SELECT state, attempt, role_id FROM bot_work_roles WHERE guild_id=? AND work=?').get(u.guild, u.work) as Pick<Row, 'state' | 'attempt' | 'role_id'> | undefined;
    if (u.ending.kind === 'made') {
      if (row?.state === 'made') {
        if (row.role_id === u.ending.roleId) return 'made';
        d.db.prepare('INSERT INTO bot_role_duplicates(guild_id,role_id,work,found_at) VALUES(?,?,?,?) ON CONFLICT DO NOTHING').run(u.guild, u.ending.roleId, u.work, now());
        return 'duplicate';
      }
      d.db.prepare("UPDATE bot_work_roles SET state='made', role_id=?, missing_since=NULL, updated_at=? WHERE guild_id=? AND work=?").run(u.ending.roleId, now(), u.guild, u.work);
      return 'made';
    }
    if (!row || row.attempt !== u.attempt || (row.state !== 'sending' && row.state !== 'unconfirmed')) return 'stale';
    d.db.prepare('UPDATE bot_work_roles SET state=?, updated_at=? WHERE guild_id=? AND work=?').run(u.ending.kind, now(), u.guild, u.work);
    return u.ending.kind;
  })();
  /** Writes the end of a create until it lands, a bounded number of times with backoff; then it waits for the next pass. */
  async function settle(u: Unsettled): Promise<Settled> {
    for (let i = 0; i < SETTLE_TRIES; i++) {
      try { return write(u); } catch { if (i < SETTLE_TRIES - 1) await sleep(SETTLE_FIRST_MS * 2 ** i); }
    }
    unsettled.push(u);
    return 'unwritten';
  }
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
  const duplicateProblem = (work: string, roleId: string) => `a second ${work} role (${roleId}) was created by Claudia; it is not used, and it is safe to delete`;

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

    // Duplicates stay in status until someone deletes them in Discord.
    for (const dup of d.db.prepare('SELECT role_id, work FROM bot_role_duplicates WHERE guild_id=?').all(s.id) as { role_id: string; work: string }[]) {
      if (!byId.has(dup.role_id)) { d.db.prepare('DELETE FROM bot_role_duplicates WHERE guild_id=? AND role_id=?').run(s.id, dup.role_id); continue; }
      out.duplicates.push({ work: dup.work, roleId: dup.role_id });
      out.problems.push(duplicateProblem(dup.work, dup.role_id));
    }

    // Work types with a row that stands: nothing is created for them on this pass.
    const known = new Set<string>();
    for (const row of rows(s.id)) {
      if (row.state === 'open') continue;
      if (row.state === 'sending') {
        // Another process's create, still out: only that process changes the row.
        out.problems.push(`the create for ${row.work} (attempt ${row.attempt}) is still waiting on Discord`);
        known.add(row.work);
        continue;
      }
      if (row.state === 'unconfirmed') {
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
      const fresh = await botRoles(input.http, s.id, signal);
      if (!fresh.ok) { out.problems.push(`Discord did not list the server's roles before the role for ${work} was made: ${fresh.error}`); continue; }
      const found = fresh.value.filter(r => r.name === work);
      if (found.length) { out.unowned.push({ work, roleIds: found.map(r => r.id) }); out.problems.push(unownedProblem(work, found.map(r => r.id))); continue; }
      if (signal.aborted || !input.current() || !renew(s.id, owner)) throw new Halt();
      const attempt = sending(s.id, work);
      if (attempt === null) continue;
      let made: RoleCall<GuildRole> | null = null;
      let settled: Settled;
      // The row is this process's until the end is written, however the request ends.
      try { made = await botCreateRole(input.http, s.id, work, signal); }
      finally { settled = await settle({ guild: s.id, work, attempt, ending: endingOf(made) }); }
      if (settled === 'made') { out.roles.push(work); continue; }
      if (settled === 'duplicate') {
        const roleId = (made as Extract<RoleCall<GuildRole>, { ok: true }>).value.id;
        out.duplicates.push({ work, roleId });
        out.problems.push(duplicateProblem(work, roleId));
        continue;
      }
      if (settled === 'unwritten') { out.problems.push(`how the create for ${work} (attempt ${attempt}) ended could not be written yet; it is written again before the next pass`); continue; }
      if (settled === 'unconfirmed') { out.unconfirmed.push({ work, attempt }); out.problems.push(unconfirmedProblem(work, attempt, made && !made.ok ? made.error : undefined)); continue; }
      if (settled === 'stale') continue;
      // Discord said no, or it was never sent: nothing was made, and it may be created again.
      if (made && refused(made)) { out.missing.push('Manage Roles'); return out; }
      out.problems.push(`the role for ${work} was not made: ${made && !made.ok ? made.error : 'no answer'}`);
    }
    return out;
  }

  return {
    /** Brings every server in step once. A server another pass holds is left to it, and said so. */
    async sync(input: RoleSyncInput, signal: AbortSignal): Promise<RoleStatus> {
      if (!recovered) {
        // Before this process sent anything: a `sending` row is one a process that exited left.
        d.db.prepare("UPDATE bot_work_roles SET state='unconfirmed', updated_at=? WHERE state='sending'").run(now());
        recovered = true;
      }
      for (const u of unsettled.splice(0)) { try { write(u); } catch { unsettled.push(u); } }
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
     * Create again for the one attempt the owner was shown: opens it while it is still the work
     * type's latest attempt and `unconfirmed`, so a later pass makes the role if its list right
     * before the create shows no role of that name. A made role, a create still `sending` and an older
     * attempt (a stale page) are left as they are. True when opened.
     */
    retry(guildId: string, work: string, attempt: number): boolean {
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
