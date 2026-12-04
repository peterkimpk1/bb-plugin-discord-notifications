/**
 * The one end-to-end check of starting runs from Discord (NM-3472), against the installed plugin.
 * It may run only after the build is reviewed and Peter approves the rollout, and only in the
 * `factory-test` channel (Discord channel 1577815718064427038).
 *
 *   node scripts/e2e-live-start.ts --task NM-123          print what it would change, and change nothing
 *   node scripts/e2e-live-start.ts --task NM-123 --go     turn starts on for factory-test, wait for Peter's
 *                                                         message, follow the run to its result, put everything back
 *   node scripts/e2e-live-start.ts --restore              put back what an interrupted run saved
 *
 * It never posts to Discord. Peter types the message it prints; every reply is the bot's own. The
 * run's worktree comes from the project's environment command, so the task must belong to
 * npi-manager and have no run going. The worktree stays on the machine afterwards.
 *
 * Starting runs is one switch for every channel, so the check refuses while any channel other than
 * factory-test has work types it may start, and stops if one gains any while it runs. Putting things
 * back tries every setting and the channel, each on its own: one that fails is named, the rest are
 * still put back, and `.e2e/restore.json` stays for another `--restore`.
 */
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';

const PLUGIN = 'discord-notifications';
const DISCORD_CHANNEL = '1577815718064427038';
const PROJECT = 'proj_cfjgcdt9xc';
const WORK = 'chore';
const RUN_MINUTES = 15;
const NPI_ENVIRONMENT = {
  command: 'git fetch -q origin main && npm run -s worktree:create:external -- --head "$(git rev-parse origin/main)" --name "nm-$BB_TASK_NUMBER-$BB_THREAD_ID" --deps',
  needsTask: true,
  timeoutMinutes: 30,
};
/** The settings this check changes, and what it sets them to. `projectEnvironments` is merged below. */
const SETTINGS: Record<string, string | number | boolean> = { discordStarts: true, startsPerDay: 1, startsAtOnce: 1, maxRunMinutes: RUN_MINUTES };

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const saved = resolve(root, '.e2e/restore.json');
const args = process.argv.slice(2);
const flag = (name: string) => { const i = args.indexOf(`--${name}`); return i >= 0 ? args[i + 1] : undefined; };

type Json = Record<string, unknown>;
interface Channel { id: string; discordChannelId: string; allowedUserIds: string[]; updatedAt: number; stats: { messages: number; routed: number; asked: number; refused: number }; [k: string]: unknown }
interface Start {
  requestId: string; channel: string; state: string; title: string; seat: string; hostName: string; runThreadId: string | null; detail: string | null;
  sentAt: number; confirmedAt: number | null; endedAt: number | null; resultAt: number | null;
  result: { turn: string; end: string; state: string; delivery: string | null; error: string | null } | null;
}
interface Saved { settings: Record<string, { value: unknown; isDefault: boolean }>; channel: Json; channelUpdatedAt: number | null }

function run(argv: string[]): string {
  try {
    return execFileSync('bb', argv, { encoding: 'utf8', timeout: 60_000, stdio: ['ignore', 'pipe', 'pipe'] });
  } catch (error) {
    const e = error as { stdout?: string; stderr?: string; message: string };
    throw new Error(`bb ${argv.slice(0, 5).join(' ')} failed: ${e.stderr?.trim() || e.stdout?.trim() || e.message}`);
  }
}
/** A read: its JSON answer. */
function bb(argv: string[]): unknown {
  const out = run(argv).trim();
  return out ? JSON.parse(out) : null;
}
const config = () => bb(['plugin', 'config', PLUGIN, '--json']) as { schema: Record<string, { default?: unknown }>; values: Record<string, unknown> };
function rpc<T>(method: string, input: unknown = null): T {
  mkdirSync(dirname(saved), { recursive: true });
  const file = resolve(dirname(saved), 'input.json');
  writeFileSync(file, JSON.stringify(input));
  return bb(['plugin', 'rpc', 'call', PLUGIN, method, '--input-file', file, '--json']) as T;
}
/** A settings write. Its exit status is the answer; its output is not read. */
const setting = (key: string, value: unknown, isDefault: boolean) => {
  run(isDefault ? ['plugin', 'config', PLUGIN, 'unset', key, '--json'] : ['plugin', 'config', PLUGIN, 'set', key, typeof value === 'string' ? value : JSON.stringify(value), '--json']);
};
const channelInput = ({ isDefault: _d, updatedAt: _u, webhookSet: _w, stats: _s, ...input }: Channel) => input;
const testChannel = () => {
  const found = rpc<{ channels: Channel[] }>('channels.list').channels.filter(c => c.discordChannelId === DISCORD_CHANNEL);
  if (found.length !== 1) throw new Error(`expected one channel for Discord channel ${DISCORD_CHANNEL}, found ${found.length}`);
  return found[0]!;
};
/** Channels other than factory-test that would start work once starts are on. */
const otherStarters = () => rpc<{ channels: Channel[] }>('channels.list').channels
  .filter(c => c.discordChannelId !== DISCORD_CHANNEL && Array.isArray(c.startWork) && c.startWork.length > 0).map(c => c.id);

/** Everything the check needs, read before anything changes. */
function preflight(task: string | undefined) {
  const c = config();
  const problems: string[] = [];
  if (!('discordStarts' in c.schema)) problems.push('the installed plugin has no "Start runs from Discord" setting: install this build first');
  if (!(c.values.discordBotToken as { set?: boolean } | undefined)?.set) problems.push('no bot token is set');
  if (c.values.intakePaused === true) problems.push('Discord intake is paused');
  const owner = String(c.values.ownerDiscordUserId ?? '');
  if (!owner) problems.push('no owner Discord id is set');
  const overview = rpc<{ registry: { ok: boolean; work: { key: string }[] }; bot: { state: string; startsOn?: boolean; user: string | null } }>('overview');
  if (overview.bot.state !== 'ready') problems.push(`the bot is ${overview.bot.state}, not ready`);
  if (!overview.registry.ok || !overview.registry.work.some(w => w.key === WORK)) problems.push(`the routing registry has no "${WORK}" work type`);
  const person = rpc<{ people: { discordUserId: string; hostId: string | null; projectIds: string[] }[] }>('people.list').people.find(p => p.discordUserId === owner);
  if (!person?.hostId) problems.push('the owner has no People record with a machine');
  else if (!person.projectIds.includes(PROJECT)) problems.push('the owner\'s People record does not allow npi-manager');
  const channel = testChannel();
  if (!channel.allowedUserIds.includes(owner)) problems.push(`${channel.id} does not allow the owner`);
  if (channel.projectId !== PROJECT) problems.push(`${channel.id} is not npi-manager's channel`);
  if (!task || !/^[A-Z][A-Z0-9]*-\d+$/.test(task)) problems.push('--task <KEY> is required: npi-manager names each worktree after its task');
  const others = otherStarters();
  if (others.length) problems.push(`starting runs is one switch for every channel, and ${others.join(', ')} would start work too; clear their work types on the Channels page first`);
  if (problems.length) throw new Error(`not ready:\n- ${problems.join('\n- ')}`);
  return { config: c, channel, owner, bot: overview.bot.user };
}

/** The changes, as settings and a channel record, from what is there now. */
function plan(c: ReturnType<typeof config>, channel: Channel) {
  let environments: Json = {};
  try { environments = JSON.parse(String(c.values.projectEnvironments ?? '') || '{}') as Json; } catch { throw new Error('projectEnvironments is not valid JSON; fix it on the settings page first'); }
  const settings: Record<string, unknown> = { ...SETTINGS };
  if (!environments[PROJECT]) settings.projectEnvironments = JSON.stringify({ ...environments, [PROJECT]: NPI_ENVIRONMENT });
  return { settings, channel: { ...channelInput(channel), startWork: [WORK], runsAtOnce: 1, maxRunMinutes: RUN_MINUTES } };
}

/** Puts back every setting and the channel, each on its own. Returns true when all of it was put back. */
function restore(): boolean {
  if (!existsSync(saved)) { console.log('nothing to restore'); return true; }
  const s = JSON.parse(readFileSync(saved, 'utf8')) as Saved;
  const failed: string[] = [];
  const attempt = (what: string, step: () => void) => {
    try { step(); } catch (error) { failed.push(`${what}: ${error instanceof Error ? error.message : String(error)}`); }
  };
  // Starts go off first, so nothing new starts while the rest is put back.
  for (const key of ['discordStarts', ...Object.keys(s.settings).filter(k => k !== 'discordStarts')]) {
    const was = s.settings[key];
    if (was) attempt(`setting ${key}`, () => setting(key, was.value, was.isDefault));
  }
  if (s.channelUpdatedAt !== null) {
    attempt('the factory-test channel', () => {
      const now = testChannel();
      if (now.updatedAt !== s.channelUpdatedAt) throw new Error(`${now.id} was changed by someone else during the check, so it was left as is`);
      const r = rpc<{ ok: boolean; problems?: string[] }>('channels.save', { channel: s.channel, expectedUpdatedAt: now.updatedAt });
      if (!r.ok) throw new Error(`${now.id} could not be saved: ${r.problems?.join('; ')}`);
    });
  }
  if (failed.length) {
    console.error(`not everything was put back:\n- ${failed.join('\n- ')}\nWhat it was is still in ${saved}; fix the cause and run --restore again.`);
    process.exitCode = 1;
    return false;
  }
  rmSync(saved);
  console.log('restored: starts are off and factory-test is as it was');
  return true;
}

const at = (ms: number | null) => ms ? new Date(ms).toLocaleTimeString() : '-';

async function follow(channelId: string, since: number, waitMinutes: number): Promise<boolean> {
  const base = testChannel().stats;
  const seen = new Map<string, string>();
  let lastStats = JSON.stringify(base);
  const messageBy = Date.now() + waitMinutes * 60_000;
  let runBy: number | null = null;
  for (;;) {
    await delay(Number(process.env.E2E_POLL_MS ?? 5000));
    const others = otherStarters();
    if (others.length) { console.log(`FAIL: ${others.join(', ')} gained work types while starts were on; stopping.`); return false; }
    const stats = testChannel().stats;
    if (JSON.stringify(stats) !== lastStats) {
      lastStats = JSON.stringify(stats);
      console.log(`${at(Date.now())}  factory-test: ${stats.messages - base.messages} message(s), ${stats.routed - base.routed} routed, ${stats.asked - base.asked} asked, ${stats.refused - base.refused} refused`);
    }
    const starts = rpc<{ starts: Start[] }>('starts.recent', { limit: 10 }).starts.filter(s => s.channel === channelId && s.sentAt >= since);
    for (const s of starts) {
      const result = s.result ? `${s.result.end}, ${s.result.state}, Discord ${s.result.delivery ?? '-'}` : '-';
      const line = `${s.state} thread=${s.runThreadId ?? '-'} sent=${at(s.sentAt)} confirmed=${at(s.confirmedAt)} ended=${at(s.endedAt)} result=${result}${s.detail ? ` (${s.detail})` : ''}`;
      if (seen.get(s.requestId) !== line) { seen.set(s.requestId, line); console.log(`${at(Date.now())}  ${s.title} → ${s.seat} on ${s.hostName}: ${line}`); }
      runBy ??= s.sentAt + (RUN_MINUTES + 5) * 60_000;
      // Posted means Discord took every part of the result, not that it was written or queued.
      if (s.result?.delivery === 'sent') { console.log(`PASS: the run started, ended and Discord took its result. Check it in the thread: the closing reply, how it ended, the status card and the pull request if any.`); return true; }
      if (s.result?.delivery === 'failed' || s.result?.delivery === 'unknown') { console.log(`FAIL: the result was not posted (${s.result.delivery}): ${s.result.error ?? 'no reason recorded'}`); return false; }
    }
    if (!starts.length && stats.refused > base.refused) { console.log('FAIL: the bot refused the message; its reply in Discord says why.'); return false; }
    if (!starts.length && Date.now() > messageBy) { console.log(`FAIL: no start within ${waitMinutes} minutes.`); return false; }
    if (runBy && Date.now() > runBy) { console.log(`FAIL: no result within ${RUN_MINUTES + 5} minutes of the start.`); return false; }
  }
}

async function main() {
  if (args.includes('--restore')) { restore(); return; }
  const task = flag('task')?.toUpperCase();
  const go = args.includes('--go');
  if (go && existsSync(saved)) throw new Error(`an earlier check did not finish; run --restore first (${saved})`);
  const ready = preflight(task);
  const changes = plan(ready.config, ready.channel);
  const message = `#${WORK} task:${task} Reply with the single word pong. Change no files and open no pull request.`;
  console.log(`settings: ${JSON.stringify(changes.settings)}`);
  console.log(`channel ${ready.channel.id}: startWork=${JSON.stringify(changes.channel.startWork)} runsAtOnce=1 maxRunMinutes=${RUN_MINUTES}`);
  // A channel that answers only when mentioned reads only a message that mentions the bot's user, not one of its roles.
  const mention = ready.channel.trigger === 'every' ? '' : `@${ready.bot ?? 'the bot'} `;
  console.log(`Peter types in #factory-test${mention ? ', starting with a mention of the bot\'s user (type @ and pick it from the list)' : ''}:\n\n  ${mention}${message}\n`);
  if (!go) { console.log('Nothing was changed. Add --go, after the review and Peter\'s approval, to run it.'); return; }

  const before: Saved = { settings: {}, channel: channelInput(ready.channel), channelUpdatedAt: null };
  for (const key of Object.keys(changes.settings)) {
    const value = ready.config.values[key] ?? ready.config.schema[key]?.default;
    before.settings[key] = { value, isDefault: value === ready.config.schema[key]?.default };
  }
  writeFileSync(saved, JSON.stringify(before, null, 2));
  let stopping = false;
  const stop = () => { if (stopping) return; stopping = true; restore(); process.exit(1); };
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
  let passed = false;
  try {
    // The channel first, then the settings, so starts come on last.
    const savedChannel = rpc<{ ok: boolean; channel?: Channel; problems?: string[] }>('channels.save', { channel: changes.channel, expectedUpdatedAt: ready.channel.updatedAt });
    if (!savedChannel.ok || !savedChannel.channel) throw new Error(`the channel was not saved: ${savedChannel.problems?.join('; ')}`);
    before.channelUpdatedAt = savedChannel.channel.updatedAt;
    writeFileSync(saved, JSON.stringify(before, null, 2));
    for (const key of Object.keys(changes.settings).filter(k => k !== 'discordStarts')) setting(key, changes.settings[key], false);
    setting('discordStarts', true, false);
    const since = Date.now();
    console.log(`${at(since)}  starts are on for ${ready.channel.id}. Waiting for Peter's message (${flag('wait') ?? 15} minutes)...`);
    passed = await follow(ready.channel.id, since, Number(flag('wait') ?? 15));
  } finally {
    if (!stopping && !restore()) passed = false;
  }
  process.exitCode = passed ? 0 : 1;
}

main().catch(error => { console.error(error instanceof Error ? error.message : String(error)); process.exitCode = 1; });
