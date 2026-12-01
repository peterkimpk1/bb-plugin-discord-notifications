import type { Db } from '../db.ts';
import { z } from 'zod';

export const PERMISSION_MODES = ['accept-edits', 'auto', 'full'] as const;
export const PULL_REQUEST_LIMITS = ['none', 'draft', 'ready'] as const;
export type PermissionMode = typeof PERMISSION_MODES[number];
export type PullRequestLimit = typeof PULL_REQUEST_LIMITS[number];

export const DEFAULT_CHANNEL_ID = 'default';
const discordId = z.string().regex(/^\d{17,20}$/, 'Discord ids are 17 to 20 digits');
const slug = z.string().regex(/^[a-z0-9][a-z0-9-]{0,39}$/, 'Use lowercase letters, digits and dashes');

export const keywordSchema = z.object({
  word: z.string().trim().min(2).max(40).regex(/^[\p{L}\p{N}][\p{L}\p{N} .+_-]*$/u, 'Letters, digits, spaces and . + _ -'),
  work: z.string().min(1).max(40),
}).strict();

export const ceilingSchema = z.object({
  seats: z.array(z.string().min(1)).max(20),
  permissionMode: z.enum(PERMISSION_MODES),
  pullRequest: z.enum(PULL_REQUEST_LIMITS),
}).strict();

/**
 * Where a collaborator's run executes. It must be a machine or environment provider with no
 * merge-capable GitHub token and no production keys: a brief cannot stop shell commands that
 * an injected message talks an agent into, so the environment has to.
 */
export const RUNNER_KINDS = ['machine', 'environment-provider'] as const;
export const runnerSchema = z.object({ kind: z.enum(RUNNER_KINDS), id: z.string().regex(/^[A-Za-z0-9_.:-]{1,80}$/, 'Use the id bb lists') }).strict();
export type Runner = z.infer<typeof runnerSchema>;

export const channelInputSchema = z.object({
  id: slug,
  name: z.string().trim().min(1).max(60),
  area: z.string().trim().max(200),
  projectId: z.string().regex(/^proj_[a-z0-9]+$/, 'Pick a BB project').or(z.literal('')),
  otherProjectIds: z.array(z.string().regex(/^proj_[a-z0-9]+$/)).max(10),
  discordChannelId: discordId.or(z.literal('')),
  keywords: z.array(keywordSchema).max(100),
  allowedUserIds: z.array(discordId).max(50),
  ceiling: ceilingSchema,
  /** `null` means collaborators cannot start runs in this channel; only the owner can. */
  collaboratorRunner: runnerSchema.nullable(),
  perUserDailyCap: z.number().int().min(0).max(100),
  channelDailyCap: z.number().int().min(0).max(500),
}).strict();
export type ChannelInput = z.infer<typeof channelInputSchema>;
export type Channel = ChannelInput & { isDefault: boolean; updatedAt: number };

/** A new channel starts closed: no allowed users, the narrowest ceiling, and no runs. */
export function blankChannel(id: string, name: string): ChannelInput {
  return {
    id, name, area: '', projectId: '', otherProjectIds: [], discordChannelId: '', keywords: [], allowedUserIds: [],
    ceiling: { seats: [], permissionMode: 'accept-edits', pullRequest: 'draft' },
    collaboratorRunner: null,
    perUserDailyCap: 3, channelDailyCap: 10,
  };
}

export const CHANNEL_MIGRATIONS = [
  `CREATE TABLE intake_channels (id TEXT PRIMARY KEY, body TEXT NOT NULL, updated_at INTEGER NOT NULL)`,
];

/** Cross-field checks that need the registry: seats and keyword work types must exist. */
export function channelProblems(input: ChannelInput, known: { seats: string[]; work: string[] } | null): string[] {
  const out: string[] = [];
  const words = new Set<string>();
  for (const k of input.keywords) {
    const w = k.word.toLowerCase();
    if (words.has(w)) out.push(`Keyword "${k.word}" is listed twice`);
    words.add(w);
    if (known && !known.work.includes(k.work)) out.push(`Keyword "${k.word}" points at ${k.work}, which the registry does not list`);
  }
  if (known) for (const s of input.ceiling.seats) if (!known.seats.includes(s)) out.push(`Seat ${s} is not in the registry`);
  if (new Set(input.allowedUserIds).size !== input.allowedUserIds.length) out.push('A Discord user is listed twice');
  if (input.otherProjectIds.includes(input.projectId)) out.push('The main project is also listed as another project');
  if (input.perUserDailyCap > input.channelDailyCap) out.push('A person cannot have a larger daily cap than the channel');
  return out;
}

export function createChannelStore(db: Db) {
  const read = (row: unknown): Channel => {
    const r = z.object({ id: z.string(), body: z.string(), updated_at: z.number() }).parse(row);
    const body = channelInputSchema.parse(JSON.parse(r.body));
    return { ...body, isDefault: r.id === DEFAULT_CHANNEL_ID, updatedAt: r.updated_at };
  };
  const store = {
    list(): Channel[] {
      const rows = db.prepare('SELECT id,body,updated_at FROM intake_channels ORDER BY id=? DESC, id').all(DEFAULT_CHANNEL_ID);
      return rows.map(read);
    },
    get(id: string): Channel | null {
      const row = db.prepare('SELECT id,body,updated_at FROM intake_channels WHERE id=?').get(id);
      return row ? read(row) : null;
    },
    byName(name: string): Channel | null {
      const want = name.replace(/^#/, '').toLowerCase();
      return store.list().find(c => c.id === want || c.name.toLowerCase() === want) ?? null;
    },
    /** Insert or replace. `expectedUpdatedAt` guards against overwriting a newer edit. */
    save(input: ChannelInput, options: { expectedUpdatedAt?: number | null; now?: number } = {}): Channel {
      const body = channelInputSchema.parse(input);
      const now = options.now ?? Date.now();
      const tx = db.transaction(() => {
        const current = db.prepare('SELECT updated_at FROM intake_channels WHERE id=?').get(body.id) as { updated_at: number } | undefined;
        if (options.expectedUpdatedAt !== undefined && (current?.updated_at ?? null) !== options.expectedUpdatedAt) {
          throw Object.assign(new Error('This channel changed since you opened it. Reload and try again.'), { code: 'conflict' });
        }
        const at = Math.max(now, (current?.updated_at ?? 0) + 1);
        db.prepare('INSERT INTO intake_channels(id,body,updated_at) VALUES(?,?,?) ON CONFLICT(id) DO UPDATE SET body=excluded.body, updated_at=excluded.updated_at')
          .run(body.id, JSON.stringify(body), at);
      });
      tx();
      return store.get(body.id)!;
    },
    remove(id: string): boolean {
      if (id === DEFAULT_CHANNEL_ID) throw Object.assign(new Error('The default channel carries today\'s notifications and cannot be removed.'), { code: 'invalid' });
      return db.prepare('DELETE FROM intake_channels WHERE id=?').run(id).changes > 0;
    },
    /** The existing single webhook setting is the default channel; make sure its row exists. */
    ensureDefault(now = Date.now()): Channel {
      const existing = store.get(DEFAULT_CHANNEL_ID);
      if (existing) return existing;
      db.prepare('INSERT OR IGNORE INTO intake_channels(id,body,updated_at) VALUES(?,?,?)')
        .run(DEFAULT_CHANNEL_ID, JSON.stringify(blankChannel(DEFAULT_CHANNEL_ID, 'Default')), now);
      return store.get(DEFAULT_CHANNEL_ID)!;
    },
  };
  return store;
}
export type ChannelStore = ReturnType<typeof createChannelStore>;

/** Channel webhooks are secrets. They live in one secret setting as a JSON map, never in SQLite or the frontend. */
export const webhookMapSchema = z.record(slug, z.string());
export function parseWebhookMap(raw: string | undefined): Record<string, string> {
  if (!raw) return {};
  try {
    const parsed = webhookMapSchema.safeParse(JSON.parse(raw));
    return parsed.success ? parsed.data : {};
  } catch { return {}; }
}
