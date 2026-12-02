import type { Sealer } from '../egress.ts';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import type { Db } from '../db.ts';
import type { BbPluginApi } from '@get-bb/plugin-sdk';
import { z } from 'zod';

/**
 * Seeds the ledger from BB history: the first user message of each root thread and the brief of each
 * dispatched child, labelled with the model and effort the thread actually ran on (the latest
 * `client/turn/requested` execution). The index is incremental: a thread is read again only after it
 * changes, and then only from the last event read.
 */
export interface SeedThread { id: string; parentThreadId: string | null; providerId: string; title: string | null; visibility: string; createdAt: number; updatedAt: number }
export interface TurnRequest { seq: number; text: string; initiator: string | null; execution: { model: string; reasoningLevel: string } | null }
export interface ThreadSource {
  threads(): Promise<SeedThread[]>;
  /** The first turn request, which carries the opening message or brief. */
  first(threadId: string): Promise<TurnRequest | null>;
  /** The latest turn request after `afterSeq`, and the last sequence read. */
  latest(threadId: string, afterSeq: number): Promise<{ request: TurnRequest | null; lastSeq: number }>;
}

const execution = z.object({ model: z.string(), reasoningLevel: z.string() }).passthrough();
const requestEvent = z.object({
  seq: z.number(), type: z.string(),
  data: z.object({ initiator: z.string().nullish(), input: z.array(z.object({ type: z.string(), text: z.string().optional() }).passthrough()).optional(), execution: execution.nullish() }).passthrough(),
}).passthrough();

export function toRequest(raw: unknown): TurnRequest | null {
  const e = requestEvent.safeParse(raw);
  if (!e.success || e.data.type !== 'client/turn/requested') return null;
  const text = (e.data.data.input ?? []).filter(i => i.type === 'text' && i.text).map(i => i.text!).join('\n').trim();
  const ex = e.data.data.execution;
  return { seq: e.data.seq, text, initiator: e.data.data.initiator ?? null, execution: ex ? { model: ex.model, reasoningLevel: ex.reasoningLevel } : null };
}

const threadRow = z.object({
  id: z.string(), parentThreadId: z.string().nullable(), providerId: z.string(), title: z.string().nullable(),
  visibility: z.string(), createdAt: z.number(), updatedAt: z.number(),
}).passthrough();

/** Reads through the `bb` CLI, as the standalone script does. The CLI cannot filter by type, so it pages. */
export function cliSource(options: { bin?: string; pageSize?: number } = {}): ThreadSource {
  const run = promisify(execFile);
  const bin = options.bin ?? 'bb';
  const pageSize = options.pageSize ?? 5000;
  const json = async (args: string[]) => JSON.parse((await run(bin, args, { maxBuffer: 512 * 1024 * 1024 })).stdout) as unknown;
  /** A page of events. A thread with large events can exceed the server's response cap, so the page shrinks until it fits. */
  const page = async (threadId: string, afterSeq: number) => {
    for (let limit = pageSize; ; limit = Math.floor(limit / 4)) {
      try {
        const out = await json(['thread', 'log', threadId, '--json', '--limit', String(limit), ...(afterSeq > 0 ? ['--after-seq', String(afterSeq)] : [])]);
        return { events: z.array(z.object({ seq: z.number() }).passthrough()).parse(out), full: limit };
      } catch (e) {
        const stdout = (e as { stdout?: string }).stdout ?? '';
        if (!stdout.includes('event_data_too_large') || limit <= 1) throw e;
      }
    }
  };
  return {
    async threads() {
      return z.array(threadRow).parse(await json(['thread', 'list', '--json', '--include-archived', '--include-hidden']));
    },
    async first(threadId) {
      let after = 0;
      for (;;) {
        const { events, full } = await page(threadId, after);
        for (const e of events) { const r = toRequest(e); if (r?.text) return r; }
        if (events.length < full) return null;
        after = events[events.length - 1]!.seq;
      }
    },
    async latest(threadId, afterSeq) {
      let after = afterSeq;
      let request: TurnRequest | null = null;
      for (;;) {
        const { events, full } = await page(threadId, after);
        for (const e of events) { const r = toRequest(e); if (r?.execution) request = r; }
        if (events.length) after = events[events.length - 1]!.seq;
        if (events.length < full) return { request, lastSeq: after };
      }
    },
  };
}

/** Reads through the plugin SDK, which filters by event type, so each thread costs two calls. */
export function sdkSource(sdk: BbPluginApi['sdk']): ThreadSource {
  return {
    async threads() {
      const rows: SeedThread[] = [];
      for (const archived of [false, true]) {
        for (let offset = 0; ; offset += 200) {
          const result = await sdk.threads.list({ archived, includeHidden: true, limit: 200, offset });
          const list = z.array(threadRow).parse(Array.isArray(result) ? result : (result as { threads?: unknown }).threads ?? []);
          rows.push(...list);
          if (list.length < 200) break;
        }
      }
      return rows;
    },
    async first(threadId) {
      const events = await sdk.threads.events.list({ threadId, types: ['client/turn/requested'], order: 'asc', limit: '5' });
      for (const e of events) { const r = toRequest(e); if (r?.text) return r; }
      return null;
    },
    async latest(threadId, afterSeq) {
      const events = await sdk.threads.events.list({ threadId, types: ['client/turn/requested'], order: 'desc', limit: '1', ...(afterSeq > 0 ? { afterSeq: String(afterSeq) } : {}) });
      const request = events[0] ? toRequest(events[0]) : null;
      return { request: request?.execution ? request : null, lastSeq: request?.seq ?? afterSeq };
    },
  };
}

export interface SeedRow { threadId: string; kind: 'root' | 'child'; text: string; title: string | null; provider: string; model: string; effort: string; createdAt: number }

export async function indexThreads(db: Db, source: ThreadSource, seal: Sealer, options: { now?: number; limit?: number; concurrency?: number; onProgress?: (done: number, total: number) => void; onError?: (threadId: string, error: unknown) => void } = {}) {
  const now = options.now ?? Date.now();
  const threads = (await source.threads()).filter(t => t.visibility !== 'hidden').sort((a, b) => a.createdAt - b.createdAt);
  const cursorOf = db.prepare('SELECT last_seq, first_text, updated_at, model, effort, first_seq FROM seed_cursor WHERE thread_id=?');
  const upsert = db.prepare(`INSERT INTO seed_cursor(thread_id,last_seq,kind,first_seq,first_text,provider,model,effort,title,created_at,updated_at)
    VALUES(@id,@lastSeq,@kind,@firstSeq,@firstText,@provider,@model,@effort,@title,@createdAt,@updatedAt)
    ON CONFLICT(thread_id) DO UPDATE SET last_seq=excluded.last_seq, first_seq=COALESCE(seed_cursor.first_seq, excluded.first_seq),
      first_text=COALESCE(seed_cursor.first_text, excluded.first_text), provider=excluded.provider,
      model=COALESCE(excluded.model, seed_cursor.model), effort=COALESCE(excluded.effort, seed_cursor.effort), title=excluded.title, updated_at=excluded.updated_at`);
  let read = 0; let skipped = 0; let failed = 0;
  const todo = threads.filter(t => {
    const c = cursorOf.get(t.id) as { updated_at: number } | undefined;
    if (c && c.updated_at >= t.updatedAt) { skipped++; return false; }
    return true;
  }).slice(0, options.limit ?? Infinity);
  let next = 0;
  const worker = async () => {
    while (next < todo.length) {
      const t = todo[next++]!;
      const c = cursorOf.get(t.id) as { last_seq: number; first_text: string | null } | undefined;
      let first: TurnRequest | null; let latest: Awaited<ReturnType<ThreadSource['latest']>>;
      try {
        first = c?.first_text ? null : await source.first(t.id);
        latest = await source.latest(t.id, c?.last_seq ?? 0);
      } catch (e) {
        // Left unindexed, so the next run tries this thread again.
        failed++; options.onError?.(t.id, e); continue;
      }
      const { request, lastSeq } = latest;
      upsert.run({
        id: t.id, lastSeq, kind: t.parentThreadId ? 'child' : 'root', firstSeq: first?.seq ?? null, firstText: first?.text == null ? null : seal.text(first.text),
        provider: t.providerId, model: request?.execution?.model ?? null, effort: request?.execution?.reasoningLevel ?? null,
        title: t.title == null ? null : seal.text(t.title), createdAt: t.createdAt, updatedAt: Math.max(t.updatedAt, 0) || now,
      });
      read++;
      options.onProgress?.(read, todo.length);
    }
  };
  await Promise.all(Array.from({ length: Math.max(1, Math.min(options.concurrency ?? 1, todo.length)) }, worker));
  return { threads: threads.length, read, skipped, failed };
}

export function seedRows(db: Db): SeedRow[] {
  const rows = db.prepare(`SELECT thread_id, kind, first_text, title, provider, model, effort, created_at FROM seed_cursor
    WHERE first_text IS NOT NULL AND model IS NOT NULL ORDER BY created_at`).all() as { thread_id: string; kind: 'root' | 'child'; first_text: string; title: string | null; provider: string; model: string; effort: string; created_at: number }[];
  return rows.map(r => ({ threadId: r.thread_id, kind: r.kind, text: r.first_text, title: r.title, provider: r.provider, model: r.model, effort: r.effort, createdAt: r.created_at }));
}
