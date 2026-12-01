/**
 * A person who may send requests from Discord, and where their work runs. Each record maps one
 * Discord user id to one BB machine, the projects that person may use and a ceiling. A run always
 * goes to the sender's own machine and never falls back to anyone else's.
 *
 * In steps 1 and 2 only the owner's record can start a run. Every other record stays dry run: the
 * reply names the machine their run would use. Starting collaborators' runs is FV-13 (NM-3452).
 */
import { z } from 'zod';
import type { Db } from '../db.ts';
import { ceilingSchema, discordId, narrowCeiling, type Channel } from './channels.ts';

export const PEOPLE_MIGRATIONS: string[] = [
  `CREATE TABLE intake_people (id TEXT PRIMARY KEY, body TEXT NOT NULL, updated_at INTEGER NOT NULL)`,
];

export const personInputSchema = z.object({
  discordUserId: discordId,
  name: z.string().trim().min(1).max(60),
  /** The BB machine (host id) this person's runs use. `null` means none: their messages never start a run. */
  hostId: z.string().regex(/^[A-Za-z0-9_.:-]{1,80}$/, 'Pick a BB machine').nullable(),
  projectIds: z.array(z.string().regex(/^proj_[a-z0-9]+$/)).max(20),
  ceiling: ceilingSchema,
}).strict();
export type PersonInput = z.infer<typeof personInputSchema>;
export type Person = PersonInput & { updatedAt: number };

export function blankPerson(discordUserId: string, name: string): PersonInput {
  return { discordUserId, name, hostId: null, projectIds: [], ceiling: { seats: [], permissionMode: 'accept-edits', pullRequest: 'draft' } };
}

/** A channel as one person sees it: both ceilings apply, and only projects both allow. */
export function channelFor(channel: Channel, person: Person | null): Channel {
  if (!person) return channel;
  return { ...channel, ceiling: narrowCeiling(channel.ceiling, person.ceiling) };
}

export function createPeopleStore(db: Db) {
  const read = (row: unknown): Person => {
    const r = z.object({ body: z.string(), updated_at: z.number() }).parse(row);
    return { ...personInputSchema.parse(JSON.parse(r.body)), updatedAt: r.updated_at };
  };
  const store = {
    list(): Person[] {
      return db.prepare('SELECT body, updated_at FROM intake_people ORDER BY id').all().map(read)
        .sort((a, b) => a.name.localeCompare(b.name));
    },
    get(discordUserId: string): Person | null {
      const row = db.prepare('SELECT body, updated_at FROM intake_people WHERE id=?').get(discordUserId);
      return row ? read(row) : null;
    },
    save(input: PersonInput, options: { expectedUpdatedAt?: number | null; now?: number } = {}): Person {
      const body = personInputSchema.parse(input);
      const now = options.now ?? Date.now();
      db.transaction(() => {
        const current = db.prepare('SELECT updated_at FROM intake_people WHERE id=?').get(body.discordUserId) as { updated_at: number } | undefined;
        if (options.expectedUpdatedAt !== undefined && (current?.updated_at ?? null) !== options.expectedUpdatedAt) {
          throw Object.assign(new Error('This person changed since you opened it. Reload and try again.'), { code: 'conflict' });
        }
        const at = Math.max(now, (current?.updated_at ?? 0) + 1);
        db.prepare('INSERT INTO intake_people(id,body,updated_at) VALUES(?,?,?) ON CONFLICT(id) DO UPDATE SET body=excluded.body, updated_at=excluded.updated_at')
          .run(body.discordUserId, JSON.stringify(body), at);
      })();
      return store.get(body.discordUserId)!;
    },
    remove(discordUserId: string): boolean {
      return db.prepare('DELETE FROM intake_people WHERE id=?').run(discordUserId).changes > 0;
    },
  };
  return store;
}
export type PeopleStore = ReturnType<typeof createPeopleStore>;
