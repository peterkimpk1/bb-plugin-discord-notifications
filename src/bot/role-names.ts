/**
 * The one place a Discord role's name is read (NM-3661, review read 8). A role's name is anyone's text
 * and can hold a secret, so Claudia never stores, logs or shows one. Wherever a name arrives, a REST
 * role list (`botRoles`, `botCreateRole`) or a gateway event (`directory.ts`), it is reduced at once to
 * one fact: the work key it equals exactly, or none (`workNamed`). Intake and status both read that
 * fact, so they cannot disagree.
 *
 * The keys a name is compared with are the registry's work types and every work type a role was ever
 * recorded for (`knownWork`), so a recorded role is always compared with its own work type.
 *
 * The gateway directory keeps its rows through the sealer, which rewrites any string that looks like a
 * credential. A work key is the owner's configuration, not message text, and may look like one; so the
 * directory stores the fact as a number (`workId`), never as a string the sealer could change, and reads
 * it back with `workOfId`.
 */
import type { Db } from '../db.ts';

/** The work key `name` equals exactly, or null. The only comparison of a role's name. */
export function workNamed(name: string, keys: Iterable<string>): string | null {
  for (const key of keys) if (key === name) return key;
  return null;
}

/** The registry's work types and every work type a role was recorded for, in any server. */
export function knownWork(db: Db, registry: readonly string[]): Set<string> {
  const out = new Set(registry);
  for (const r of db.prepare('SELECT DISTINCT work FROM bot_work_roles').all() as { work: string }[]) out.add(r.work);
  return out;
}

/** A work key as a number that stays the same for that key: what the directory stores. */
export function workId(db: Db, work: string): number {
  db.prepare('INSERT INTO bot_role_work_keys(work) VALUES(?) ON CONFLICT(work) DO NOTHING').run(work);
  return (db.prepare('SELECT id FROM bot_role_work_keys WHERE work=?').get(work) as { id: number }).id;
}

/** The work key a stored number stands for, or null. */
export function workOfId(db: Db, id: number | undefined): string | null {
  if (id === undefined) return null;
  const row = db.prepare('SELECT work FROM bot_role_work_keys WHERE id=?').get(id) as { work: string } | undefined;
  return row?.work ?? null;
}
