/**
 * The Discord servers and text channels the bot is in, kept from its own gateway connection: READY,
 * GUILD_CREATE and its updates, channel and role events, and the bot's own member record. All of
 * these come with the GUILDS intent the bot already has. They are kept in the plugin database, because
 * a resumed session does not send GUILD_CREATE again. Only the Channels page reads them, to list the
 * channels and say what the bot is missing in each. Nothing here holds or returns the token: rows
 * are keyed by its hash, so another bot's servers are never shown.
 *
 * What is kept for a server is current only from the GUILD_CREATE the present session sent for it.
 * A new session (READY) starts with none current: Discord sends each server again, and until it does
 * the server's channels, roles and overwrites may have changed unseen. The same holds from the moment
 * Discord reports a server unavailable. A server that is not current is shown as waiting, never with
 * what was kept for it. A resumed session sends no READY, so what it had stays current.
 *
 * Permissions are computed as Discord's Permissions page describes ("Permission Overwrites"): the
 * owner and an administrator have every permission; otherwise @everyone's and the bot's roles at the
 * server, then the channel's @everyone, role and member overwrites, each denied before allowed.
 *
 * A server's row carries the format it was written in (`DIRECTORY_FORMAT`). A row of any other format
 * is never read: at start it is dropped, with the stored gateway session in the same transaction
 * (`dropOlder`), so the bot identifies again and Discord sends every server whole. A stored session is
 * resumed only while a current row is kept for its token, or READY was recorded listing no server (`resumable`).
 */
import { z } from 'zod';
import { own } from '../own.ts';
import type { Db } from '../db.ts';
import { open, type Sealer } from '../egress.ts';
import { workId, workNamed, workOfId } from './role-names.ts';

/** Appended to the plugin's one migration list. Never edit a shipped statement. */
export const DIRECTORY_MIGRATIONS = [
  `CREATE TABLE bot_directory (token_hash TEXT NOT NULL, key TEXT NOT NULL, body TEXT NOT NULL, updated_at INTEGER NOT NULL, PRIMARY KEY(token_hash, key))`,
];

const bit = (n: number) => 1n << BigInt(n);
const ADMINISTRATOR = bit(3);
const VIEW_CHANNEL = bit(10);
/** Bitwise Permission Flags, in the order the page lists what is missing. */
export const NEEDED: readonly { name: string; bit: bigint }[] = [
  { name: 'View Channel', bit: VIEW_CHANNEL },
  { name: 'Read Message History', bit: bit(16) },
  { name: 'Create Public Threads', bit: bit(35) },
  { name: 'Send Messages in Threads', bit: bit(38) },
  { name: 'Add Reactions', bit: bit(6) },
];
/** Server-wide: Claudia creates one role per work type (`roles.ts`). Not a channel permission, so not in `NEEDED`. */
export const MANAGE_ROLES = bit(28);
/** What the invite link asks for: exactly the permissions the bot needs. */
export const INVITE_PERMISSIONS = NEEDED.reduce((all, p) => all | p.bit, MANAGE_ROLES);
/** Channel Object > Obfuscated Channels: a channel the bot cannot view, listed with its details hidden. */
const OBFUSCATED = 1 << 17;
/** GUILD_TEXT and GUILD_ANNOUNCEMENT: channels with messages a thread can be started on. */
const TEXT_TYPES = new Set([0, 5]);
const CATEGORY = 4;

const snowflake = z.string().regex(/^\d{1,20}$/);
const overwriteSchema = z.object({ id: snowflake, type: z.number().int(), allow: z.string().regex(/^\d+$/), deny: z.string().regex(/^\d+$/) });
const channelSchema = z.object({
  id: snowflake, type: z.number().int(), name: z.string().nullish(), position: z.number().nullish(), parent_id: snowflake.nullish(),
  permission_overwrites: z.array(overwriteSchema).nullish(), flags: z.number().int().nullish(), guild_id: snowflake.nullish(),
});
const roleSchema = z.object({ id: snowflake, name: z.string().optional(), permissions: z.string().regex(/^\d+$/), tags: z.object({ bot_id: snowflake.optional() }).nullish() });
/** Role id to the bot user Discord made it for (`tags.bot_id`), for each such role. */
const botRolesOf = (roles: z.infer<typeof roleSchema>[]) => Object.fromEntries(roles.flatMap(r => (r.tags?.bot_id ? [[r.id, r.tags.bot_id]] : [])));

const memberSchema = z.object({ user: z.object({ id: snowflake }).optional(), roles: z.array(snowflake) });
const guildSchema = z.object({
  id: snowflake, name: z.string(), owner_id: snowflake, roles: z.array(roleSchema),
  channels: z.array(channelSchema).optional(), members: z.array(memberSchema).optional(),
});

/**
 * The format a server's row is written in. Rows before 2 kept role names, raw or sealed; 2 keeps only
 * the work key a role's name equals (`roleWork`, `role-names.ts`); 3 adds the bot's own role (`botRoles`). Raise it whenever what a row holds
 * changes, so no row of an older format is ever used.
 */
export const DIRECTORY_FORMAT = 3;

interface StoredChannel { id: string; name: string; type: number; position: number; parentId: string | null; overwrites: z.infer<typeof overwriteSchema>[]; obfuscated: boolean }
const storedSchema = z.object({
  format: z.literal(DIRECTORY_FORMAT),
  id: z.string(), name: z.string(), ownerId: z.string(), roles: z.record(z.string(), z.string()), myRoles: z.array(z.string()).nullable(),
  /**
   * Role id to the work key its current name equals, as `workId` numbers (`role-names.ts`), for the
   * roles whose name equals one. Never the name.
   */
  roleWork: z.record(z.string(), z.number().int()),
  /**
   * Role id to the bot user Discord made the role for when the bot joined (a managed role, named like
   * the bot). Typing `@Claudia` can pick that role instead of the bot's user. Since format 3.
   */
  botRoles: z.record(z.string(), z.string()),
  /** The session whose GUILD_CREATE this is from; null once Discord reported the server unavailable. Absent in a row kept before sessions were. */
  session: z.string().nullable().optional(),
  channels: z.record(z.string(), z.object({
    id: z.string(), name: z.string(), type: z.number(), position: z.number(), parentId: z.string().nullable(),
    overwrites: z.array(overwriteSchema), obfuscated: z.boolean(),
  })),
});
type Guild = z.infer<typeof storedSchema>;

const toChannel = (c: z.infer<typeof channelSchema>): StoredChannel => ({
  id: c.id, name: c.name ?? '', type: c.type, position: c.position ?? 0, parentId: c.parent_id ?? null,
  overwrites: c.permission_overwrites ?? [], obfuscated: ((c.flags ?? 0) & OBFUSCATED) !== 0,
});

/** The bot's permissions across a server, before any channel's overwrites, or null while its own member record is not known. */
export function serverPermissions(g: Guild, self: string): bigint | null {
  if (g.ownerId === self) return ~0n;
  if (!g.myRoles) return null;
  const perms = (id: string) => BigInt(g.roles[id] ?? '0');
  const p = g.myRoles.reduce((all, id) => all | perms(id), perms(g.id));
  return (p & ADMINISTRATOR) === ADMINISTRATOR ? ~0n : p;
}

/** The bot's permissions in a channel, or null while its own member record is not known. */
export function permissionsIn(g: Guild, c: StoredChannel, self: string): bigint | null {
  if (g.ownerId === self) return ~0n;
  if (!g.myRoles) return null;
  const perms = (id: string) => BigInt(g.roles[id] ?? '0');
  // The @everyone role has the server's id.
  let p = g.myRoles.reduce((all, id) => all | perms(id), perms(g.id));
  if ((p & ADMINISTRATOR) === ADMINISTRATOR) return ~0n;
  const everyone = c.overwrites.find(o => o.id === g.id);
  if (everyone) p = (p & ~BigInt(everyone.deny)) | BigInt(everyone.allow);
  let allow = 0n;
  let deny = 0n;
  for (const o of c.overwrites) if (o.type === 0 && o.id !== g.id && g.myRoles.includes(o.id)) { allow |= BigInt(o.allow); deny |= BigInt(o.deny); }
  p = (p & ~deny) | allow;
  const mine = c.overwrites.find(o => o.type === 1 && o.id === self);
  if (mine) p = (p & ~BigInt(mine.deny)) | BigInt(mine.allow);
  return p;
}

/** What the bot lacks in a channel, by name. Without View Channel it can use none of the others. */
export function missingIn(g: Guild, c: StoredChannel, self: string): string[] {
  if (c.obfuscated) return NEEDED.map(p => p.name);
  const p = permissionsIn(g, c, self);
  if (p === null) return NEEDED.map(p => p.name);
  const lacks = NEEDED.filter(n => (p & n.bit) !== n.bit).map(n => n.name);
  return lacks.includes('View Channel') ? NEEDED.map(n => n.name) : lacks;
}

export interface DirectoryView {
  /** The link that adds this bot to a server with the permissions it needs; null before the gateway said which application it is. */
  inviteUrl: string | null;
  /**
   * Every server the bot is in that Discord has sent, each with its text channels: none when it has
   * no text channel. `label` is what the page shows: `#name`, or for a channel whose name Discord
   * hides from the bot, `Hidden channel` and its ID, so two of them never look the same.
   */
  guilds: { id: string; name: string; channels: DirectoryChannel[] }[];
  /**
   * Servers the bot is in that Discord has not sent in this session. READY names each server and
   * sends it later in its own GUILD_CREATE, or not during an outage; until then the bot is in it but
   * its channels are unknown, whatever an earlier session kept for it.
   */
  waiting: number;
}

/**
 * One text channel as the page shows it: `kind` is Discord's type (a text or an announcement channel),
 * and `category` the name of the category it sits under, null when it is under none.
 */
export interface DirectoryChannel { id: string; name: string; label: string; missing: string[]; kind: 'text' | 'announcement'; category: string | null }

/** What the page shows for a channel. */
export const channelLabel = (c: { id: string; name: string }) => (c.name ? `#${c.name}` : `Hidden channel ${c.id}`);

/**
 * `workKeys` are the work keys a role's name is compared with as it arrives (`knownWork`): the name
 * itself is never kept.
 */
export function createDirectory(db: Db, seal: Sealer, workKeys: () => Iterable<string> = () => []) {
  /** The one fact kept of a role's name: the work key it equals, as a number, or none. */
  const workOfName = (name: string | undefined, keys: Iterable<string>) => {
    const work = name === undefined ? null : workNamed(name, keys);
    return work === null ? null : workId(db, work);
  };
  const roleWorkOf = (roles: z.infer<typeof roleSchema>[]) => {
    const keys = [...workKeys()];
    return Object.fromEntries(roles.flatMap(r => { const id = workOfName(r.name, keys); return id === null ? [] : [[r.id, id]]; }));
  };
  const read = (hash: string, key: string): unknown => {
    const row = db.prepare('SELECT body FROM bot_directory WHERE token_hash=? AND key=?').get(hash, key) as { body: string } | undefined;
    try { return row ? JSON.parse(row.body) : null; } catch { return null; }
  };
  const write = (hash: string, key: string, body: unknown, now: number) => {
    db.prepare('INSERT INTO bot_directory(token_hash,key,body,updated_at) VALUES(?,?,?,?) ON CONFLICT(token_hash,key) DO UPDATE SET body=excluded.body, updated_at=excluded.updated_at')
      .run(hash, key, JSON.stringify(open(seal.data(body))), now);
  };
  const guild = (hash: string, id: string): Guild | null => {
    const parsed = storedSchema.safeParse(read(hash, `guild:${id}`));
    return parsed.success ? parsed.data : null;
  };
  const drop = (hash: string, id: string) => db.prepare('DELETE FROM bot_directory WHERE token_hash=? AND key=?').run(hash, `guild:${id}`);
  /** The servers the last READY listed, with any the bot left since taken out; null before a READY was kept. */
  const memberOf = (hash: string): string[] | null => {
    const parsed = z.object({ guildIds: z.array(snowflake) }).safeParse(read(hash, 'member'));
    return parsed.success ? parsed.data.guildIds : null;
  };
  /** The session the last READY started, or null before one was kept. */
  const sessionOf = (hash: string): string | null => {
    const parsed = z.object({ id: z.string().min(1) }).safeParse(read(hash, 'session'));
    return parsed.success ? parsed.data.id : null;
  };
  const change = (hash: string, id: string | null | undefined, now: number, edit: (g: Guild) => void) => {
    const g = id ? guild(hash, id) : null;
    if (!g) return;
    edit(g);
    write(hash, `guild:${g.id}`, g, now);
  };

  return {
    /**
     * Applies one gateway event for the bot whose token hashes to `hash`, whose own user id is `self`.
     * Other events, and payloads that do not parse, change nothing.
     */
    apply(hash: string, type: string, data: unknown, self: string | null, now = Date.now()) {
      const d = (data ?? {}) as Record<string, unknown>;
      switch (type) {
        case 'READY': {
          const ready = z.object({ session_id: z.string().min(1), application: z.object({ id: snowflake }).optional(), guilds: z.array(z.object({ id: snowflake })).optional() }).safeParse(data);
          if (!ready.success) return;
          // A new session: nothing kept for a server is current until this session sends it.
          write(hash, 'session', { id: ready.data.session_id }, now);
          if (ready.data.application) write(hash, 'app', { applicationId: ready.data.application.id }, now);
          // A new session lists every server the bot is in. One no longer listed removed the bot while it was away.
          if (ready.data.guilds) {
            write(hash, 'member', { guildIds: ready.data.guilds.map(g => g.id) }, now);
            const keep = new Set(ready.data.guilds.map(g => `guild:${g.id}`));
            for (const row of db.prepare("SELECT key FROM bot_directory WHERE token_hash=? AND key LIKE 'guild:%'").all(hash) as { key: string }[]) {
              if (!keep.has(row.key)) db.prepare('DELETE FROM bot_directory WHERE token_hash=? AND key=?').run(hash, row.key);
            }
          }
          return;
        }
        case 'GUILD_CREATE': {
          const g = guildSchema.safeParse(data);
          if (!g.success) return;
          const me = g.data.members?.find(m => m.user?.id === self);
          const before = guild(hash, g.data.id);
          const session = sessionOf(hash);
          write(hash, `guild:${g.data.id}`, {
            format: DIRECTORY_FORMAT, id: g.data.id, name: g.data.name, ownerId: g.data.owner_id,
            roles: Object.fromEntries(g.data.roles.map(r => [r.id, r.permissions])),
            roleWork: roleWorkOf(g.data.roles),
            botRoles: botRolesOf(g.data.roles),
            myRoles: me ? me.roles : session && before?.session === session ? before.myRoles : null,
            channels: Object.fromEntries((g.data.channels ?? []).map(c => [c.id, toChannel(c)])),
            session,
          } satisfies Guild, now);
          // A server the bot joined after READY is one it is in from now on.
          const member = memberOf(hash);
          if (member && !member.includes(g.data.id)) write(hash, 'member', { guildIds: [...member, g.data.id] }, now);
          return;
        }
        case 'GUILD_UPDATE': {
          const g = guildSchema.safeParse(data);
          if (!g.success) return;
          change(hash, g.data.id, now, x => { x.name = g.data.name; x.ownerId = g.data.owner_id; x.roles = Object.fromEntries(g.data.roles.map(r => [r.id, r.permissions])); x.roleWork = roleWorkOf(g.data.roles); x.botRoles = botRolesOf(g.data.roles); });
          return;
        }
        case 'GUILD_DELETE': {
          // `unavailable` is an outage: the bot is still in the server, and hears nothing of it until
          // Discord sends it again. What is kept stops being current.
          const g = z.object({ id: snowflake, unavailable: z.boolean().optional() }).safeParse(data);
          if (!g.success) return;
          if (g.data.unavailable) { change(hash, g.data.id, now, x => { x.session = null; }); return; }
          drop(hash, g.data.id);
          const member = memberOf(hash);
          if (member) write(hash, 'member', { guildIds: member.filter(id => id !== g.data.id) }, now);
          return;
        }
        case 'GUILD_ROLE_CREATE':
        case 'GUILD_ROLE_UPDATE': {
          const r = z.object({ guild_id: snowflake, role: roleSchema }).safeParse(data);
          if (r.success) change(hash, r.data.guild_id, now, x => {
            const { id, name, permissions, tags } = r.data.role;
            x.roles[id] = permissions;
            const bots = { ...x.botRoles };
            if (tags?.bot_id) bots[id] = tags.bot_id; else delete bots[id];
            x.botRoles = bots;
            const work = { ...x.roleWork };
            const named = workOfName(name, workKeys());
            if (named === null) delete work[id]; else work[id] = named;
            x.roleWork = work;
          });
          return;
        }
        case 'GUILD_ROLE_DELETE': {
          const r = z.object({ guild_id: snowflake, role_id: snowflake }).safeParse(data);
          if (r.success) change(hash, r.data.guild_id, now, x => { delete x.roles[r.data.role_id]; delete x.roleWork[r.data.role_id]; delete x.botRoles[r.data.role_id]; if (x.myRoles) x.myRoles = x.myRoles.filter(id => id !== r.data.role_id); });
          return;
        }
        case 'CHANNEL_CREATE':
        case 'CHANNEL_UPDATE': {
          const c = channelSchema.safeParse(data);
          if (c.success) change(hash, c.data.guild_id, now, x => { x.channels[c.data.id] = toChannel(c.data); });
          return;
        }
        case 'CHANNEL_DELETE': {
          const c = channelSchema.safeParse(data);
          if (c.success) change(hash, c.data.guild_id, now, x => { delete x.channels[c.data.id]; });
          return;
        }
        case 'GUILD_MEMBER_UPDATE': {
          // Sent for the bot's own member record without the privileged members intent.
          const m = z.object({ guild_id: snowflake, user: z.object({ id: snowflake }), roles: z.array(snowflake) }).safeParse(d);
          if (m.success && m.data.user.id === self) change(hash, m.data.guild_id, now, x => { x.myRoles = m.data.roles; });
          return;
        }
      }
    },

    /** Every text channel in every server the bot is in, by server, in Discord's order, with what it lacks in each. */
    view(hash: string, self: string | null): DirectoryView {
      const app = z.object({ applicationId: snowflake }).safeParse(read(hash, 'app'));
      const rows = db.prepare("SELECT body FROM bot_directory WHERE token_hash=? AND key LIKE 'guild:%'").all(hash) as { body: string }[];
      const session = sessionOf(hash);
      const kept = rows.flatMap(r => {
        let parsed;
        try { parsed = storedSchema.safeParse(JSON.parse(r.body)); } catch { return []; }
        return parsed.success ? [parsed.data] : [];
      });
      // Only what this session sent is shown. Anything else kept for a server counts as waiting.
      const guilds = kept.filter(g => session !== null && g.session === session).sort((a, b) => a.name.localeCompare(b.name));
      const have = new Set(guilds.map(g => g.id));
      return {
        inviteUrl: app.success ? `https://discord.com/oauth2/authorize?client_id=${app.data.applicationId}&scope=bot&permissions=${INVITE_PERMISSIONS}` : null,
        waiting: new Set([...(memberOf(hash) ?? []), ...kept.map(g => g.id)].filter(id => !have.has(id))).size,
        guilds: guilds.map(g => {
          const all = Object.values(g.channels);
          const category = (c: StoredChannel) => (c.parentId ? all.find(x => x.id === c.parentId && x.type === CATEGORY)?.position ?? -1 : -1);
          return {
            id: g.id, name: g.name,
            channels: all.filter(c => TEXT_TYPES.has(c.type))
              .sort((a, b) => category(a) - category(b) || a.position - b.position || a.name.localeCompare(b.name))
              .map((c): DirectoryChannel => ({
                id: c.id, name: c.name, label: channelLabel(c), missing: self ? missingIn(g, c, self) : NEEDED.map(n => n.name),
                kind: c.type === 5 ? 'announcement' : 'text',
                category: (c.parentId ? all.find(x => x.id === c.parentId && x.type === CATEGORY)?.name : null) || null,
              })),
          };
        }),
      };
    },

    /**
     * The server each of `discordChannelIds` is in, from every server row kept for this token, for
     * those a row lists. A channel never moves to another server, so a row kept by an earlier session
     * still answers this.
     */
    guildsOf(hash: string, discordChannelIds: readonly string[]): Map<string, string> {
      const want = new Set(discordChannelIds);
      const found = new Map<string, string>();
      if (want.size === 0) return found;
      for (const r of db.prepare("SELECT body FROM bot_directory WHERE token_hash=? AND key LIKE 'guild:%'").all(hash) as { body: string }[]) {
        let parsed;
        try { parsed = storedSchema.safeParse(JSON.parse(r.body)); } catch { continue; }
        if (!parsed.success) continue;
        for (const id of Object.keys(parsed.data.channels)) if (want.has(id)) found.set(id, parsed.data.id);
      }
      return found;
    },

    /**
     * The servers this session sent that hold one of `discordChannelIds`, with the bot's permissions
     * across each: where the role keeper works (`roles.ts`). A server not current in this session is
     * left out: what was kept for it may be out of date.
     */
    servers(hash: string, self: string | null, discordChannelIds: readonly string[]): { id: string; name: string; permissions: bigint | null }[] {
      const session = sessionOf(hash);
      if (!self || session === null) return [];
      const want = new Set(discordChannelIds.filter(Boolean));
      const rows = db.prepare("SELECT body FROM bot_directory WHERE token_hash=? AND key LIKE 'guild:%'").all(hash) as { body: string }[];
      return rows.flatMap(r => {
        let parsed;
        try { parsed = storedSchema.safeParse(JSON.parse(r.body)); } catch { return []; }
        if (!parsed.success || parsed.data.session !== session) return [];
        const g = parsed.data;
        return Object.keys(g.channels).some(id => want.has(id)) ? [{ id: g.id, name: g.name, permissions: serverPermissions(g, self) }] : [];
      });
    },

    /**
     * A role as a server this session sent has it now: the work key its name equals, or null
     * (`role-names.ts`), and its permissions as Discord's decimal bit set (`'0'` is none). Null for a
     * role that is not there, one in another server, and any role while the server is not current.
     */
    role(hash: string, guildId: string, roleId: string): { id: string; work: string | null; permissions: string } | null {
      const g = guild(hash, guildId);
      if (!g || g.session === null || g.session !== sessionOf(hash)) return null;
      const p = g.roles[roleId];
      return p === undefined ? null : { id: roleId, work: workOfId(db, g.roleWork[roleId]), permissions: BigInt(p).toString() };
    },

    /**
     * A text channel's name as a server this session sent has it now, or null: for a channel that is
     * not there, one in another server, one with no name, and any channel while the server is not
     * current. What a typed `#<name>` that Discord made a channel mention is read back as (`gate.ts`).
     */
    channelName(hash: string, guildId: string, channelId: string): string | null {
      const g = guild(hash, guildId);
      if (!g || g.session === null || g.session !== sessionOf(hash)) return null;
      const c = own(g.channels, channelId);
      return c && TEXT_TYPES.has(c.type) && c.name ? c.name : null;
    },

    /** Whether a role in a server is the one Discord made for this bot user, as this session last sent it. */
    isBotRole(hash: string, guildId: string, roleId: string, self: string): boolean {
      const g = guild(hash, guildId);
      if (!g || g.session === null || g.session !== sessionOf(hash)) return false;
      return own(g.botRoles, roleId) === self;
    },

    /**
     * Drops every server row, for any token, written in a format other than `DIRECTORY_FORMAT`. True
     * when one was dropped: the caller then drops the stored gateway session too, so the next
     * connection identifies and Discord sends each server whole, instead of resuming a session whose
     * servers are not kept.
     */
    dropOlder(): boolean {
      let dropped = false;
      for (const row of db.prepare("SELECT token_hash, key, body FROM bot_directory WHERE key LIKE 'guild:%'").all() as { token_hash: string; key: string; body: string }[]) {
        let format: unknown;
        try { format = (JSON.parse(row.body) as { format?: unknown }).format; } catch { format = undefined; }
        if (format === DIRECTORY_FORMAT) continue;
        db.prepare('DELETE FROM bot_directory WHERE token_hash=? AND key=?').run(row.token_hash, row.key);
        dropped = true;
      }
      return dropped;
    },

    /**
     * Whether a stored session may be resumed for this token. A resume sends no server again, so it
     * needs what was kept: a server row of the current format. A bot whose last READY was recorded
     * listing no server has none to keep, and may resume. No recorded list is unknown, never none.
     * Otherwise the session must be dropped, so the bot identifies and Discord sends every server whole.
     */
    resumable(hash: string): boolean {
      // No recorded server list is unknown, whatever server rows are kept.
      const member = memberOf(hash);
      if (member === null) return false;
      if (member.length === 0) return true;
      for (const row of db.prepare("SELECT body FROM bot_directory WHERE token_hash=? AND key LIKE 'guild:%'").all(hash) as { body: string }[]) {
        try { if ((JSON.parse(row.body) as { format?: unknown }).format === DIRECTORY_FORMAT) return true; } catch { /* not a current row */ }
      }
      return false;
    },

    /** Drops everything kept for any other bot token. */
    forgetOthers(hash: string) {
      db.prepare('DELETE FROM bot_directory WHERE token_hash<>?').run(hash);
    },
  };
}
export type Directory = ReturnType<typeof createDirectory>;
