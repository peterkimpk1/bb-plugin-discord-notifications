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
 * - right before every create the server's roles are listed again, and no role is made for a work type
 *   while a role of its name is in the server.
 * Discord has no idempotency key, so whether a create ended cannot be proven across processes. A
 * second role is made impossible to miss instead, from Discord rather than from memory: each pass
 * reports, from its own latest role list, every role named for a work type whose id is not recorded for
 * any work type in that server (`others`). A recorded role is a tag only while it is named for its work
 * type with no permissions (`notATag`); one renamed is reported as renamed, and not replaced while it
 * exists. Claudia never adopts a role by name, and never deletes one.
 * Without Manage Roles nothing is asked of Discord in that server, and status says so. An unreadable
 * registry creates nothing. One pass per server at a time across every process and bot account
 * (`bot_role_claims`, by server): before each create a pass renews its claim and checks that its
 * token is still the bot's. The claim decides nothing else.
 */
import { randomUUID } from 'node:crypto';
import type { Db } from '../db.ts';
import { botCreateRole, botRoles, type BotHttp, type GuildRole, type RoleCall } from '../discord/webhook.ts';
import { MANAGE_ROLES } from './directory.ts';
import { knownWork } from './role-names.ts';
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
 * the server's list; only whether it is set is read. `bot_role_claims` holds the one pass working in a
 * server until `expires_at`. `bot_role_work_keys` numbers work keys for the gateway directory, which
 * keeps of a role's name only the work key it equals (`role-names.ts`); it only grows.
 */
export const ROLE_MIGRATIONS = [
  `CREATE TABLE bot_work_roles (guild_id TEXT NOT NULL, work TEXT NOT NULL, state TEXT NOT NULL, attempt INTEGER NOT NULL, role_id TEXT, missing_since INTEGER, updated_at INTEGER NOT NULL, PRIMARY KEY(guild_id, work))`,
  `CREATE TABLE bot_role_claims (guild_id TEXT PRIMARY KEY, owner TEXT NOT NULL, expires_at INTEGER NOT NULL)`,
  `CREATE TABLE bot_role_work_keys (id INTEGER PRIMARY KEY, work TEXT NOT NULL UNIQUE)`,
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
  /**
   * From the pass's latest role list: every role named for a work type whose id is not recorded for
   * any work type in this server. Claudia does not use it, and none is made for that
   * work type while it is there; if Claudia made it (a create whose answer was lost), it is safe to delete.
   */
  others: { work: string; roleId: string }[];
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
/** What writing it did: recorded, nothing (another role is recorded, or a later attempt owns the row), or not written yet. */
type Settled = 'made' | 'unconfirmed' | 'open' | 'stale' | 'unwritten';
interface Unsettled { guild: string; work: string; attempt: number; ending: Ending }

/** What a pass itself could not do, added to the status its list gives; `why` is an unconfirmed create's reason, by work type and attempt. */
interface Notes { missing: string[]; problems: string[]; why: Map<string, string> }

/** The pass may not write any more: its token was replaced or removed, its claim lapsed, or it was stopped. */
class Halt extends Error {}

/**
 * Whether a role Claudia recorded for `work` works as its tag now: its name must still equal `work`
 * (`role.work`, the one fact kept of its name, `role-names.ts`) and it must have no permissions. Null
 * when it does, else why not, in the words status uses: work types and ids only, never the name. The
 * keeper's status and intake (`GateView.workRole`) both ask this, so a role is a tag in one exactly
 * when it is in the other.
 */
export function notATag(work: string, role: { id: string; work: string | null; permissions: string }): string | null {
  if (role.work !== work) return `Claudia's ${work} role (${role.id}) no longer has the name ${work}; rename it back`;
  if (BigInt(role.permissions) !== 0n) return `role ${role.id} for ${work} has permissions, so it is not a tag`;
  return null;
}

const empty = (s: RoleServer): RoleServerStatus => ({ id: s.id, name: s.name, roles: [], missing: [], problems: [], unconfirmed: [], orphaned: [], others: [] });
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
   * recorded for it yet, whatever attempt the row is at now; otherwise nothing is written, and the
   * role is reported from the server's list (`others`). An ending with no role changes the row only
   * while it is still at that attempt and not settled.
   */
  const write = (u: Unsettled): Settled => d.db.transaction((): Settled => {
    const row = d.db.prepare('SELECT state, attempt, role_id FROM bot_work_roles WHERE guild_id=? AND work=?').get(u.guild, u.work) as Pick<Row, 'state' | 'attempt' | 'role_id'> | undefined;
    if (u.ending.kind === 'made') {
      if (row?.state === 'made') return row.role_id === u.ending.roleId ? 'made' : 'stale';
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

  const otherProblem = (work: string, roleId: string) => `a role (${roleId}) is named for ${work}; Claudia does not use it; if Claudia made it, it is safe to delete`;
  const unconfirmedProblem = (work: string, attempt: number, why?: string) =>
    `the role for ${work} (attempt ${attempt}) may or may not have been made${why ? ` (${why})` : ''}; nothing more is made for it until you choose Create again`;

  /**
   * The server's status from one role list, the pass's latest, and the rows as they are now: what is
   * reported never mixes lists of different ages. `notes` are what this pass itself could not do.
   */
  function report(s: RoleServer, list: GuildRole[], work: string[] | null, notes: Notes): RoleServerStatus {
    const out = empty(s);
    out.missing.push(...notes.missing);
    const byId = new Map(list.map(r => [r.id, r]));
    const wanted = work === null ? null : new Set(work);
    // Every role recorded for any work type here: none of them is ever reported as another role.
    const recorded = new Set(rows(s.id).flatMap(r => r.state === 'made' ? [r.role_id!] : []));
    for (const row of rows(s.id)) {
      if (row.state === 'sending') out.problems.push(`the create for ${row.work} (attempt ${row.attempt}) is still waiting on Discord`);
      if (row.state === 'unconfirmed') { out.unconfirmed.push({ work: row.work, attempt: row.attempt }); out.problems.push(unconfirmedProblem(row.work, row.attempt, notes.why.get(`${row.work}\u0000${row.attempt}`))); }
      if (row.state !== 'made') continue;
      const role = byId.get(row.role_id!);
      if (!role) { out.problems.push(`role ${row.role_id} for ${row.work} is not in the server; it is made again on the next pass if it is still gone`); continue; }
      if (wanted && !wanted.has(row.work)) { out.orphaned.push({ work: row.work, roleId: role.id }); continue; }
      const why = notATag(row.work, role);
      if (why) out.problems.push(why);
      else out.roles.push(row.work);
    }
    for (const role of list) {
      if (role.work === null || recorded.has(role.id)) continue;
      out.others.push({ work: role.work, roleId: role.id });
      out.problems.push(otherProblem(role.work, role.id));
    }
    out.problems.push(...notes.problems);
    return out;
  }

  async function server(input: RoleSyncInput, s: RoleServer, owner: string, signal: AbortSignal): Promise<RoleServerStatus> {
    if (s.permissions === null) return { ...empty(s), problems: ['Discord has not sent the bot\'s own roles in this server yet'] };
    if ((s.permissions & MANAGE_ROLES) !== MANAGE_ROLES) return { ...empty(s), missing: ['Manage Roles'] };
    const refused = (call: RoleCall<unknown>) => !call.ok && (call.code === MISSING_PERMISSIONS || call.status === 403);
    const notes: Notes = { missing: [], problems: [], why: new Map() };
    // What a role's name is compared with as each list is read: the name itself is never kept.
    const keys = knownWork(d.db, input.work ?? []);

    const first = await botRoles(input.http, s.id, keys, signal);
    if (!first.ok) {
      if (refused(first)) return { ...empty(s), missing: ['Manage Roles'] };
      return { ...empty(s), problems: [`Discord did not list the server's roles: ${first.error}`] };
    }
    /** The pass's latest role list, and whether a create went out after it was taken. */
    let list = first.value;
    let behind = false;

    // A made role gone from the list: marked, and reopened once a later pass's list still lacks it.
    for (const row of rows(s.id)) {
      if (row.state !== 'made') continue;
      const there = list.some(r => r.id === row.role_id);
      if (there && row.missing_since !== null) missingSince(s.id, row.work, row.role_id!, null);
      else if (!there && row.missing_since === null) missingSince(s.id, row.work, row.role_id!, now());
      else if (!there) reopen(s.id, row.work);
    }

    if (input.work === null) notes.problems.push('the routing registry could not be read, so no role was made');
    const standing = new Set(rows(s.id).filter(r => r.state !== 'open').map(r => r.work));
    for (const work of input.work ?? []) {
      if (standing.has(work)) continue;
      if (list.some(r => r.work === work)) continue;
      // The server's roles again, right before the create: a role of that name that landed since,
      // an earlier attempt's or anyone's, stops it.
      const fresh = await botRoles(input.http, s.id, keys, signal);
      if (!fresh.ok) { notes.problems.push(`Discord did not list the server's roles before the role for ${work} was made: ${fresh.error}`); continue; }
      list = fresh.value;
      behind = false;
      if (list.some(r => r.work === work)) continue;
      if (signal.aborted || !input.current() || !renew(s.id, owner)) throw new Halt();
      const attempt = sending(s.id, work);
      if (attempt === null) continue;
      let made: RoleCall<GuildRole> | null = null;
      let settled: Settled;
      // The row is this process's until the end is written, however the request ends.
      try { made = await botCreateRole(input.http, s.id, work, signal); }
      finally { behind = true; settled = await settle({ guild: s.id, work, attempt, ending: endingOf(made) }); }
      if (settled === 'unwritten') notes.problems.push(`how the create for ${work} (attempt ${attempt}) ended could not be written yet; it is written again before the next pass`);
      if (settled === 'unconfirmed' && made && !made.ok) notes.why.set(`${work}\u0000${attempt}`, made.error);
      if (settled !== 'open') continue;
      // Discord said no, or it was never sent: nothing was made, and it may be created again.
      if (made && refused(made)) { notes.missing.push('Manage Roles'); break; }
      notes.problems.push(`the role for ${work} was not made: ${made && !made.ok ? made.error : 'no answer'}`);
    }
    if (behind) {
      // A create went out after the latest list: the status is read from a list taken after it.
      const after = await botRoles(input.http, s.id, keys, signal);
      if (after.ok) list = after.value;
      else notes.problems.push(`Discord did not list the server's roles after the creates, so this status is from the list before them: ${after.error}`);
    }
    return report(s, list, input.work, notes);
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
