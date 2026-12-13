/**
 * A person who may send requests from Discord, and where their work runs. Each record maps one
 * Discord user id to one BB machine, the projects that person may use and a ceiling. A run always
 * goes to the sender's own machine and never falls back to anyone else's.
 *
 * The owner's record can start a run. Every other record stays dry run, the reply naming the machine
 * their run would use, unless `discordCollaboratorStarts` is on (FV-14, NM-3455): then a
 * collaborator's own message starts a run on their record's machine, in its projects, within its
 * ceiling and the channel's together.
 */
import { z } from 'zod';
import type { Db } from '../db.ts';
import { ceilingSchema, discordId, narrowCeiling, type Channel } from './channels.ts';

export const PEOPLE_MIGRATIONS: string[] = [
  `CREATE TABLE intake_people (id TEXT PRIMARY KEY, body TEXT NOT NULL, updated_at INTEGER NOT NULL)`,
];

/**
 * Appended after every other statement (`src/db.ts`). The person's GitHub login, which only the owner
 * enters on the People page and Factory's Contributors view reads (NM-3730). It is kept in a table of
 * its own, never in the body, so a record saved before it is unchanged and reads with none. The step
 * holds when it runs again: SQLite has no "add column if missing", and a table can say "if not exists".
 */
export const GITHUB_LOGIN_MIGRATIONS: string[] = [
  `CREATE TABLE IF NOT EXISTS intake_people_github (discord_user_id TEXT PRIMARY KEY, login TEXT NOT NULL)`,
];

/** GitHub's login syntax: 1 to 39 letters, digits or single hyphens, with no hyphen first or last. */
export const GITHUB_LOGIN = /^[a-z0-9](?:[a-z0-9]|-(?=[a-z0-9])){0,38}$/;
export const GITHUB_LOGIN_RULE = 'Enter a GitHub login: up to 39 letters, digits and single hyphens, with no hyphen first or last';

export const personInputSchema = z.object({
  discordUserId: discordId,
  name: z.string().trim().min(1).max(60),
  /** The BB machine (host id) this person's runs use. `null` means none: their messages never start a run. */
  hostId: z.string().regex(/^[A-Za-z0-9_.:-]{1,80}$/, 'Pick a BB machine').nullable(),
  projectIds: z.array(z.string().regex(/^proj_[a-z0-9]+$/)).max(20),
  ceiling: ceilingSchema,
  /**
   * The person's GitHub login, as the owner typed it, kept in lowercase. Never inferred from a name.
   * `null` clears it; left out, a save keeps the one stored.
   */
  githubLogin: z.string().trim().toLowerCase().regex(GITHUB_LOGIN, GITHUB_LOGIN_RULE).nullable().optional(),
}).strict();
export type PersonInput = z.infer<typeof personInputSchema>;
export type Person = Omit<PersonInput, 'githubLogin'> & { githubLogin: string | null; updatedAt: number };

export function blankPerson(discordUserId: string, name: string): PersonInput {
  return { discordUserId, name, hostId: null, projectIds: [], ceiling: { seats: [], permissionMode: 'accept-edits', pullRequest: 'draft' } };
}

/** A channel as one person sees it: both ceilings apply, and only projects both allow. */
export function channelFor(channel: Channel, person: Person | null): Channel {
  if (!person) return channel;
  return { ...channel, ceiling: narrowCeiling(channel.ceiling, person.ceiling) };
}

export function createPeopleStore(db: Db) {
  /**
   * Whether the login table is there. Looked up on each use, so a database the step has not reached
   * (a main-schema one) reads every person with no login instead of failing.
   */
  const hasLogins = () => !!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='intake_people_github'").get();
  const select = (where: string) => `SELECT p.body, p.updated_at,
    ${hasLogins() ? '(SELECT g.login FROM intake_people_github g WHERE g.discord_user_id=p.id)' : 'NULL'} AS github_login
    FROM intake_people p ${where}`;
  const read = (row: unknown): Person => {
    const r = z.object({ body: z.string(), updated_at: z.number(), github_login: z.string().nullable() }).parse(row);
    const { githubLogin: _unused, ...body } = personInputSchema.parse(JSON.parse(r.body));
    return { ...body, githubLogin: r.github_login, updatedAt: r.updated_at };
  };
  const store = {
    list(): Person[] {
      return db.prepare(select('ORDER BY p.id')).all().map(read)
        .sort((a, b) => a.name.localeCompare(b.name));
    },
    get(discordUserId: string): Person | null {
      const row = db.prepare(select('WHERE p.id=?')).get(discordUserId);
      return row ? read(row) : null;
    },
    save(input: PersonInput, options: { expectedUpdatedAt?: number | null; now?: number } = {}): Person {
      const { githubLogin, ...body } = personInputSchema.parse(input);
      const now = options.now ?? Date.now();
      db.transaction(() => {
        const current = db.prepare('SELECT updated_at FROM intake_people WHERE id=?').get(body.discordUserId) as { updated_at: number } | undefined;
        if (options.expectedUpdatedAt !== undefined && (current?.updated_at ?? null) !== options.expectedUpdatedAt) {
          throw Object.assign(new Error('This person changed since you opened it. Reload and try again.'), { code: 'conflict' });
        }
        const at = Math.max(now, (current?.updated_at ?? 0) + 1);
        db.prepare('INSERT INTO intake_people(id,body,updated_at) VALUES(?,?,?) ON CONFLICT(id) DO UPDATE SET body=excluded.body, updated_at=excluded.updated_at')
          .run(body.discordUserId, JSON.stringify(body), at);
        if (githubLogin === null && hasLogins()) db.prepare('DELETE FROM intake_people_github WHERE discord_user_id=?').run(body.discordUserId);
        if (githubLogin) {
          if (!hasLogins()) throw new Error('GitHub logins cannot be saved until the plugin\'s storage is upgraded. Reload the plugin.');
          db.prepare('INSERT INTO intake_people_github(discord_user_id,login) VALUES(?,?) ON CONFLICT(discord_user_id) DO UPDATE SET login=excluded.login')
            .run(body.discordUserId, githubLogin);
        }
      })();
      return store.get(body.discordUserId)!;
    },
    /** Removes the record and its login together. */
    remove(discordUserId: string): boolean {
      return db.transaction(() => {
        if (hasLogins()) db.prepare('DELETE FROM intake_people_github WHERE discord_user_id=?').run(discordUserId);
        return db.prepare('DELETE FROM intake_people WHERE id=?').run(discordUserId).changes > 0;
      })();
    },
  };
  return store;
}
export type PeopleStore = ReturnType<typeof createPeopleStore>;
