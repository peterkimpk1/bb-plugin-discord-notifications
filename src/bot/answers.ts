/**
 * The answers to the words typed at the bot (`words.ts`). Each reads now and says what it read; none
 * starts, steers or stops anything, and none sends a word of it to a run.
 *
 * Whose runs: the owner's `status` lists every run from Discord that is still going; anyone else's
 * lists only their own. `mine` is always the sender's own. A run is named by its request's title only
 * when it was started in the channel the word was typed in; runs from other channels are counted.
 * `workload` asks Factory (`workload_get`) about every People record and the owner for the owner, and
 * about the sender alone for anyone else.
 */
import { z } from 'zod';
import type { Person } from '../intake/people.ts';
import type { BoundThread } from './store.ts';
import type { StartRecord } from './starts.ts';
import * as say from './replies.ts';
import { GOING, type CountLine, type RunLine, type Stand, type Word, type WorkloadLine } from './words.ts';

/** How many of the newest start records `status` reads: a start record is kept 30 days. */
const STATUS_READS = 50;
/** How many start records, of everyone's, a word reads to find the sender's. */
const RECORDS_READ = 500;
/** How many runs `status` names, and how many `mine` lists. */
const STATUS_LINES = 10;
const MINE_LINES = 5;
/** How many people `workload` lists for the owner. */
const WORKLOAD_LINES = 20;

export interface AnswerDeps {
  /** The start records, newest first. Null when this plugin cannot start runs: then no run is from Discord. */
  starts: { recent(limit: number): StartRecord[] } | null;
  store: { thread(id: string): BoundThread | null; childThread(originMessageId: string): BoundThread | null };
  /** Where a run stands, read from BB now (`Steering.runStand`); null when BB could not be read. */
  stand(runId: string, signal: AbortSignal): Promise<Exclude<Stand, 'unconfirmed' | 'cleared' | 'unknown'> | null>;
  /** The Discord server a channel is in, as the gateway last said; null when not known. */
  guildOf(channelId: string): string | null;
  people: { get(id: string): Person | null; list(): Person[] };
  /** Factory's `workload_get`. Rejects when Factory is not installed, not running or did not answer. */
  workload?(input: { people: { id: string; name: string; githubLogin: string | null; owner: boolean }[] }, signal: AbortSignal): Promise<unknown>;
}

export interface Asker { authorId: string; owner: string | null; channel: string }

const countSchema = z.number().int().nonnegative().nullable();
/** What Factory's `workload_get` answers, read leniently: a person Factory shaped otherwise is left out. */
const workloadSchema = z.object({
  now: z.number(),
  unavailable: z.array(z.string()).catch([]),
  people: z.array(z.unknown()),
});
const personSchema = z.object({
  id: z.string(),
  name: z.string(),
  runs: z.object({ seen: z.enum(['all', 'here', 'not-visible', 'unknown']).catch('unknown'), open: countSchema.catch(null), waiting: countSchema.catch(null) }),
  prs: z.object({ draft: countSchema.catch(null), ready: countSchema.catch(null), why: z.enum(['no-login', 'unavailable']).nullable().catch('unavailable') }),
  lastMovedAt: z.number().nullable().catch(null),
});

export function createAnswers(d: AnswerDeps) {
  const isOwner = (a: Asker) => a.owner !== null && a.authorId === a.owner;

  /** The Discord thread a start's card is in, with its server when the gateway named it. */
  function cardOf(record: StartRecord): RunLine['link'] {
    const thread = d.store.childThread(record.requestId) ?? d.store.thread(record.requestId);
    if (!thread) return null;
    const guildId = d.guildOf(thread.parentChannelId);
    return guildId ? { guildId, threadId: thread.discordThreadId } : null;
  }

  async function standOf(record: StartRecord, signal: AbortSignal): Promise<Stand> {
    if (record.state === 'cleared') return 'cleared';
    if (record.state !== 'confirmed' || !record.runThreadId) return 'unconfirmed';
    return (await d.stand(record.runThreadId, signal)) ?? 'unknown';
  }

  /** The sender's start records, or everyone's for the owner's `status`, newest first. */
  function recordsFor(a: Asker, everyone: boolean, limit: number): StartRecord[] {
    if (!d.starts) return [];
    return d.starts.recent(RECORDS_READ).filter(r => everyone || r.authorId === a.authorId).slice(0, limit);
  }

  /** Lines for runs: named when started in this channel, counted otherwise. */
  function runLines(found: { record: StartRecord; stand: Stand }[], a: Asker, max: number): say.SummaryLine[] {
    const here = found.filter(f => f.record.channel === a.channel);
    const lines: say.SummaryLine[] = here.slice(0, max).map(f => ({ runLine: { title: f.record.title, stand: f.stand, link: cardOf(f.record) } }));
    const counts: CountLine[] = [
      { n: here.length - Math.min(here.length, max), what: 'more-runs' },
      { n: found.length - here.length, what: 'elsewhere' },
    ];
    return [...lines, ...counts.filter(c => c.n > 0).map(c => ({ countLine: c }))];
  }

  async function status(a: Asker, signal: AbortSignal): Promise<say.Reply> {
    const everyone = isOwner(a);
    const records = recordsFor(a, everyone, STATUS_READS).filter(r => r.state !== 'cleared');
    const found = await Promise.all(records.map(async record => ({ record, stand: await standOf(record, signal) })));
    const going = found.filter(f => GOING.has(f.stand));
    const unread = found.filter(f => f.stand === 'unknown').length;
    const tail: say.SummaryLine[] = unread > 0 ? [{ countLine: { n: unread, what: 'unread' } }] : [];
    if (!going.length) return say.wordReply([{ say: everyone ? 'status-none-all' : 'status-none-own' }, ...tail]);
    return say.wordReply([{ say: everyone ? 'status-all' : 'status-own' }, ...runLines(going, a, STATUS_LINES), ...tail]);
  }

  async function mine(a: Asker, signal: AbortSignal): Promise<say.Reply> {
    const records = recordsFor(a, false, MINE_LINES);
    if (!records.length) return say.wordReply([{ say: 'mine-none' }]);
    const found = await Promise.all(records.map(async record => ({ record, stand: await standOf(record, signal) })));
    return say.wordReply([{ say: 'mine-head' }, ...runLines(found, a, MINE_LINES)]);
  }

  async function workload(a: Asker, signal: AbortSignal): Promise<say.Reply> {
    const everyone = isOwner(a);
    const own = d.people.get(a.authorId);
    const asked = everyone
      ? [
          { id: a.authorId, name: own?.name ?? 'Owner', githubLogin: own?.githubLogin ?? null, owner: true },
          ...d.people.list().filter(p => p.discordUserId !== a.authorId).map(p => ({ id: p.discordUserId, name: p.name, githubLogin: p.githubLogin, owner: false })),
        ]
      : [{ id: a.authorId, name: own?.name ?? 'You', githubLogin: own?.githubLogin ?? null, owner: false }];
    let read: z.infer<typeof workloadSchema>;
    try {
      if (!d.workload) throw new Error('no Factory');
      read = workloadSchema.parse(await d.workload({ people: asked.slice(0, 200) }, signal));
    } catch (error) {
      if (signal.aborted) throw error;
      return say.wordReply([{ say: 'workload-off' }]);
    }
    const people = read.people.flatMap(p => { const x = personSchema.safeParse(p); return x.success ? [x.data] : []; });
    // A collaborator's answer is their own line and nothing else, whatever Factory sent back.
    const shown = everyone ? people : people.filter(p => p.id === a.authorId);
    const lines: say.SummaryLine[] = shown.slice(0, WORKLOAD_LINES).map(p => ({ workloadLine: {
      you: p.id === a.authorId, name: p.name, runs: p.runs, prs: p.prs, movedAt: p.lastMovedAt, now: read.now,
    } satisfies WorkloadLine }));
    if (shown.length > WORKLOAD_LINES) lines.push({ countLine: { n: shown.length - WORKLOAD_LINES, what: 'more-people' } });
    if (shown.some(p => p.runs.seen === 'not-visible')) lines.push({ say: 'workload-hidden' });
    if (read.unavailable.length) lines.push({ say: 'workload-partial' });
    return say.wordReply([{ say: everyone ? 'workload-all' : 'workload-own' }, ...lines], read.unavailable);
  }

  return {
    /** The reply to a word from `a`. Rejects only when `signal` aborts. */
    async answer(word: Word, a: Asker, signal: AbortSignal): Promise<say.Reply> {
      switch (word) {
        case 'help': return say.wordReply([{ say: 'help-ask' }, { say: 'help-steer' }, { say: 'help-stop' }]);
        case 'status': return status(a, signal);
        case 'mine': return mine(a, signal);
        case 'workload': return workload(a, signal);
      }
    },
  };
}
export type Answers = ReturnType<typeof createAnswers>;
