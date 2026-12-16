/**
 * A finished run's final reply in its Discord thread (FV-40, NM-3737). When a run this plugin
 * started from Discord finishes, the run's last assistant reply is posted once in the Discord thread
 * the plugin created for it.
 *
 * Which runs: each run whose Discord thread Discord confirmed the bot created (`bot_run_archives`,
 * written by `archive.ts` when the started reply opened the thread), and that has no row here yet.
 * The thread must still sit under the channel its channel record points at now. A row here is
 * written in the same transaction that queues the reply's outbox rows, so a run is posted at most
 * once, across a restart or a crash: before the commit nothing was queued, and after it the outbox
 * sends each row at most once. Every request and thread the plugin knew when the table was made is
 * marked then, so an upgrade posts nothing old, even a start BB confirms only afterwards.
 *
 * When: BB shows the run at rest (`AT_REST`, the test the archive sweep uses) with nothing queued
 * behind it. An idle run waits until it has a final reply (`threads.output`, the text BB's
 * `thread.idle` event carries); a run in error posts a fixed failure line, never its text. A run that
 * comes to rest while the setting is off is marked and never posted later. A deleted BB thread is
 * marked and never read again. While intake is paused nothing is read or queued: a run that finished
 * meanwhile posts once the pause ends.
 *
 * What: the reply goes through the plugin's redaction before it is cut, so a cut never splits a
 * secret out of the sealer's sight. `redactRunText` runs next. Every link loses its query and
 * fragment, wherever a link pattern would have stopped. Tokens carried in links go, and so does
 * the value of any key that names a secret (`APP_KEY=…`, `DB_PASS: …`). So does a long
 * random-looking run that no rule names. Main kept these out of Discord only by never posting
 * what a run wrote (read 3, finding 1); the sealer knows none of these shapes. It is then capped
 * to one Discord message with a plain note that it continues in BB, and gets the run's pull
 * request link when its environment has one on GitHub. The formatter seals it again, neutralizes
 * mentions and sends it with `allowed_mentions` empty, so it can ping no one. The sealer turns any
 * BB link into a label. A summary-only channel gets a fixed line.
 *
 * Every write is an ordinary bot row in the outbox: the delivery service sends it through the
 * shared limiter with the token the bot has when it goes, and `sendable` checks it like any reply
 * (the channel record, the pause, the request's own thread).
 *
 * Evidence (FV-18, `src/evidence/`): when "Post verified run evidence" is on and the run's start
 * named a task, the task's verified screenshots, clips and demo file follow the reply, as more full
 * parts of the same reply. A channel that shows summaries gets none of them. Reading the task never
 * holds the reply: when BB Tasks cannot be read in time the reply goes without evidence.
 */
import { z } from 'zod';
import type { Db } from '../db.ts';
import type { Sealer } from '../egress.ts';
import type { DiscordDelivery } from '../discord/delivery.ts';
import { LIMITS } from '../discord/limits.ts';
import { gitHubPullUrl, redactRunText } from '../discord/safety.ts';
import type { DiscordPayload } from '../discord/types.ts';
import type { EvidenceMessage, RunEvidence } from '../evidence/collect.ts';
import type { Intake } from '../intake/service.ts';
import { TASK_KEY } from '../intake/tasks.ts';
import { bounded } from '../lifecycle.ts';
import { runFailed, runFinished, type Reply } from './replies.ts';
import { BOT, BOT_CAPABILITIES, replyLane, replyPayloads, runReplyEventId } from './seam.ts';
import { AT_REST, isGone } from './starts.ts';

/**
 * Appended after every other list in `db.ts`. Each statement can run again and change nothing.
 * `bot_run_replies` holds one row per run looked at (`outcome`: `reply`, `failure`, `off` or `gone`).
 * `bot_run_replies_before` holds every Discord request and thread the plugin knew when the table was
 * made: every start (confirmed or not, its started reply sent or still queued), every thread bound
 * and every thread created. A run of one of them is never posted, whenever BB shows it, so an upgrade
 * posts nothing old. The marker is filled once (`bot_run_replies_marked`), so a replay adds nothing.
 */
export const RUN_REPLY_MIGRATIONS: string[] = [
  `CREATE TABLE IF NOT EXISTS bot_run_replies (run_id TEXT PRIMARY KEY, discord_id TEXT NOT NULL, outcome TEXT NOT NULL, at INTEGER)`,
  `CREATE TABLE IF NOT EXISTS bot_run_replies_before (discord_id TEXT PRIMARY KEY)`,
  `CREATE TABLE IF NOT EXISTS bot_run_replies_marked (id INTEGER PRIMARY KEY CHECK(id=1))`,
  `INSERT OR IGNORE INTO bot_run_replies_before(discord_id)
    SELECT id FROM (SELECT request_id AS id FROM bot_starts UNION SELECT discord_thread_id FROM bot_threads UNION SELECT discord_id FROM bot_run_archives)
    WHERE NOT EXISTS (SELECT 1 FROM bot_run_replies_marked)`,
  `INSERT OR IGNORE INTO bot_run_replies_marked(id) VALUES(1)`,
];

type Outcome = 'reply' | 'failure' | 'off' | 'gone';

/** What the plugin reads of BB for a run's reply, each read only when called. */
export interface RunSource {
  /** One BB thread as BB has it now (`threads.get`). */
  get(input: { threadId: string }): Promise<unknown>;
  /** The thread's last assistant text (`threads.output`), assembled as `thread.idle` assembles it. */
  output(input: { threadId: string }): Promise<{ output: string | null }>;
  /** The pull request on an environment's branch: its row from the GitHub PR Status plugin's `pullRequests`. */
  pullRequest(input: { environmentId: string }): Promise<unknown>;
}

/** The longest one read of BB may take. */
const HOST_MS = 10_000;
/** The longest reading a run's evidence may hold its reply: its task, its files, and a clip's re-encoding. */
const EVIDENCE_MS = 120_000;
const HEAD = '**Finished.**';
const CONTINUES = '…the reply continues in BB.';

const threadSchema = z.object({
  id: z.string(), status: z.string(), deletedAt: z.number().nullish(),
  queuedMessageCount: z.number().optional(), environmentId: z.string().nullish(),
}).passthrough();
const pullSchema = z.object({ outcome: z.literal('available'), pullRequest: z.object({ url: z.string() }).passthrough() }).passthrough();

/**
 * Text cut to at most `room` characters, at a paragraph, line or word break when one is near the end,
 * never inside a surrogate pair. A code fence the cut left open is closed, so the note after it is
 * not read as code.
 */
function cut(text: string, room: number): string {
  let kept = text.slice(0, Math.max(0, room));
  if (/[\uD800-\uDBFF]$/.test(kept)) kept = kept.slice(0, -1);
  const at = [kept.lastIndexOf('\n\n'), kept.lastIndexOf('\n'), kept.lastIndexOf(' ')].find(i => i >= room * 0.6);
  if (at !== undefined) kept = kept.slice(0, at);
  kept = kept.trimEnd();
  let open: string | null = null;
  for (const line of kept.split('\n')) {
    const fence = /^ {0,3}(`{3,}|~{3,})/.exec(line)?.[1];
    if (!fence) continue;
    if (open === null) open = fence;
    else if (fence[0] === open[0] && fence.length >= open.length) open = null;
  }
  return open ? `${kept}\n${open}` : kept;
}

/**
 * A reply of text a BB thread wrote, both forms, with the full form in exactly one message and no
 * attached file: the text is redacted, then cut shorter until the formatter fits it in one. `head`
 * goes before it and `tail` after it, whole; both are text the plugin wrote or already redacted.
 */
export function cappedPayloads(o: { head: string; text: string; tail: string; threadId: string; at: number; seal: Sealer; reply: (markdown: string) => Reply }): DiscordPayload[] {
  const text = redactRunText(o.seal.redact(o.text)).trim();
  const build = (body: string, more: boolean) => replyPayloads(o.reply(`${o.head}\n${body}${more ? `\n\n${CONTINUES}` : ''}${o.tail}`), o.at, { threadId: o.threadId, under: null }, o.seal);
  const one = (payloads: DiscordPayload[]) => {
    const full = payloads.filter(p => p.shows === 'full');
    return full.length === 1 && full[0]!.files.length === 0;
  };
  let room = LIMITS.content - o.head.length - CONTINUES.length - o.tail.length - 32;
  if (text.length <= room) {
    const whole = build(text, false);
    if (one(whole)) return whole;
  }
  for (; room >= 50; room = Math.floor(room * 0.8)) {
    const payloads = build(cut(text, room), true);
    if (one(payloads)) return payloads;
  }
  return build('', true);
}

/** A finished run's reply (`cappedPayloads`), with its pull request link after it. */
const runReplyPayloads = (output: string, pullRequest: string | null, threadId: string, at: number, seal: Sealer) =>
  cappedPayloads({ head: HEAD, text: output, tail: pullRequest ? `\n\nPull request: ${pullRequest}` : '', threadId, at, seal, reply: runFinished });

const failurePayloads = (threadId: string, at: number, seal: Sealer) => replyPayloads(runFailed(), at, { threadId, under: null }, seal);

/** The reply's full parts, then the evidence as more full parts, then its summary: one reply, in one form or the other. */
function withEvidence(reply: DiscordPayload[], evidence: DiscordPayload[]): DiscordPayload[] {
  const full = reply.filter(p => p.shows === 'full');
  const summary = reply.filter(p => p.shows !== 'full');
  return [...full, ...evidence.map(p => ({ ...p, shows: 'full' as const })), ...summary].map((p, part) => ({ ...p, part }));
}

export function createRunReplies(d: {
  db: Db; seal: Sealer; runs: RunSource; channels: Pick<Intake['channels'], 'get'>;
  delivery: Pick<DiscordDelivery, 'postPayloads'>;
  /** The setting, read when a run is found at rest. */
  on(): boolean;
  /** Intake is paused: nothing is read, recorded or queued, so a run that finished meanwhile posts when the pause ends. */
  paused(): boolean;
  /** Called after reply rows were committed, so the delivery service sends them now. */
  queued(): void;
  /** Run evidence (FV-18). Without it, or while it is off, no task is read. */
  evidence?: Pick<RunEvidence, 'on' | 'gather' | 'record'>;
  now?: () => number;
}) {
  const now = d.now ?? (() => Date.now());
  /**
   * A run's Discord thread, the request its start is under (the thread's own id, or a spawn command's),
   * and its run; the task its start named and when Discord says it was sent, when there is a start.
   */
  type Row = {
    discord_id: string; origin: string; run_id: string; archive: string | null; channel: string; parent_channel_id: string;
    task: string | null; sent_at: number | null;
  };
  type Decided = { outcome: Outcome; payloads: DiscordPayload[] | null; evidence?: EvidenceMessage | null };

  /** What to do with a run now, or null to look again later: it works, or BB could not be read. */
  async function decide(row: Row, signal: AbortSignal): Promise<Decided | null> {
    let read: unknown;
    try { read = await bounded(d.runs.get({ threadId: row.run_id }), signal, HOST_MS); }
    catch (error) { return isGone(error) ? { outcome: 'gone', payloads: null } : null; }
    const thread = threadSchema.safeParse(read);
    if (!thread.success || thread.data.id !== row.run_id) return null;
    if (thread.data.deletedAt) return { outcome: 'gone', payloads: null };
    if (!AT_REST.has(thread.data.status) || (thread.data.queuedMessageCount ?? 0) > 0) return null;
    if (!d.on()) return { outcome: 'off', payloads: null };
    if (thread.data.status === 'error') return { outcome: 'failure', payloads: failurePayloads(row.discord_id, now(), d.seal) };
    const output = (await bounded(d.runs.output({ threadId: row.run_id }), signal, HOST_MS)).output;
    if (typeof output !== 'string' || !output.trim()) return null;
    const pr = thread.data.environmentId ? await pullRequestOf(thread.data.environmentId, signal) : null;
    return { outcome: 'reply', payloads: runReplyPayloads(output, pr, row.discord_id, now(), d.seal), evidence: await evidenceOf(row, signal) };
  }

  /** The verified evidence on the run's task that its thread has not shown, or null. A failed or slow read never holds the reply. */
  async function evidenceOf(row: Row, signal: AbortSignal): Promise<EvidenceMessage | null> {
    if (!d.evidence?.on() || !row.task || !TASK_KEY.test(row.task) || row.sent_at === null) return null;
    try {
      return await bounded(d.evidence.gather({
        taskKey: row.task, since: row.sent_at, place: replyLane(row.discord_id),
        write: { kind: 'thread', threadId: row.discord_id, under: null }, capabilities: BOT_CAPABILITIES,
      }, signal), signal, EVIDENCE_MS);
    } catch { return null; }
  }

  /** The environment's pull request link on GitHub, or null. A failed read never holds up the reply. */
  async function pullRequestOf(environmentId: string, signal: AbortSignal): Promise<string | null> {
    try {
      const pr = pullSchema.safeParse(await bounded(d.runs.pullRequest({ environmentId }), signal, HOST_MS));
      return pr.success ? gitHubPullUrl(pr.data.pullRequest.url) : null;
    } catch { return null; }
  }

  /** Records the outcome and queues its rows in one transaction; a run already recorded queues nothing. */
  function commit(row: Row, decided: Decided) {
    const added = d.db.transaction(() => {
      const fresh = d.db.prepare('INSERT INTO bot_run_replies(run_id, discord_id, outcome, at) VALUES(?,?,?,?) ON CONFLICT(run_id) DO NOTHING')
        .run(row.run_id, row.discord_id, decided.outcome, now()).changes === 1;
      // One reply per request, in the run's own thread: a spawned run's is the thread opened for it (`spawn.ts`).
      if (fresh && decided.payloads) {
        const evidence = decided.evidence ?? null;
        d.delivery.postPayloads(runReplyEventId(row.origin), replyLane(row.discord_id), BOT,
          evidence ? withEvidence(decided.payloads, evidence.payloads) : decided.payloads, evidence?.blobs ?? new Map());
        if (evidence) d.evidence?.record(replyLane(row.discord_id), evidence);
      }
      return fresh;
    })();
    if (added && decided.payloads) d.queued();
  }

  async function pass(current: () => boolean, signal: AbortSignal) {
    // Only a thread the bot opened for this run is posted to: under its request, or for a spawned run (`spawn.ts`).
    const rows = d.db.prepare(`SELECT a.discord_id, t.origin_message_id AS origin, a.run_id, a.outcome AS archive, t.channel, t.parent_channel_id,
        s.task, s.sent_at
      FROM bot_run_archives a JOIN bot_threads t ON t.discord_thread_id=a.discord_id
      LEFT JOIN bot_starts s ON s.request_id=t.origin_message_id
      WHERE a.run_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM bot_run_replies r WHERE r.run_id=a.run_id)
        AND NOT EXISTS (SELECT 1 FROM bot_run_replies_before b WHERE b.discord_id=a.discord_id)
      ORDER BY a.rowid`).all() as Row[];
    for (const row of rows) {
      if (signal.aborted || !current() || d.paused()) return;
      const inScope = () => d.channels.get(row.channel)?.discordChannelId === row.parent_channel_id;
      if (!inScope()) continue;
      const decided = row.archive === 'gone' ? { outcome: 'gone' as const, payloads: null } : await decide(row, signal).catch(() => null);
      // Everything read again after the last wait: the bot's token, the stop, a pause, the channel record.
      if (!decided || signal.aborted || !current() || d.paused() || !inScope()) continue;
      commit(row, decided);
    }
  }

  let busy = false;
  let again = false;
  /**
   * One pass over the runs with no reply recorded. Single-flight: a call while one runs makes that
   * one look once more when it ends, so an idle event never waits for the next tick. `current` says
   * the bot still runs with the token the pass started on.
   */
  return async function sweep(current: () => boolean, signal: AbortSignal) {
    if (busy) { again = true; return; }
    busy = true;
    try {
      do { again = false; await pass(current, signal); } while (again && !signal.aborted && current());
    } finally { busy = false; }
  };
}
export type RunReplies = ReturnType<typeof createRunReplies>;
