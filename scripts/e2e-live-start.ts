/**
 * The one end-to-end check of starting runs from Discord (NM-3472), against the installed plugin.
 * It may run only after the build is reviewed and Peter approves the rollout, and only in the
 * `factory-test` channel (Discord channel 1577815718064427038).
 *
 * It only reads. It changes no setting and no channel, and it never posts to Discord, so there is
 * nothing for it to put back and no moment at which it has turned starts on. Peter makes each
 * change by hand, on the plugin's settings page and its Channels page, and undoes it by hand.
 *
 *   node scripts/e2e-live-start.ts --task NM-123
 *       says what is ready, what Peter still has to set, and the message to type
 *   node scripts/e2e-live-start.ts --message <link to that Discord message>
 *       follows the start of that one message until Discord has its reply
 *
 * The check is bound to one Discord message: a start is this check's only when its request is
 * that message. It passes only when BB named the run's thread and Discord took the one reply that
 * says so. It does not follow the run: the bot posts nothing of it (NM-3459).
 *
 * The run's worktree comes from the project's environment command, so the task must belong to
 * npi-manager and have no run going. The worktree stays on the machine afterwards.
 */
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { TASK_KEY } from '../src/intake/tasks.ts';

const PLUGIN = 'discord-notifications';
const DISCORD_CHANNEL = '1577815718064427038';
const PROJECT = 'proj_cfjgcdt9xc';
const WORK = 'chore';
const NPI_ENVIRONMENT = {
  command: 'git fetch -q origin main && npm run -s worktree:create:external -- --head "$(git rev-parse origin/main)" --name "nm-$BB_TASK_NUMBER-$BB_THREAD_ID" --deps',
  needsTask: true,
  timeoutMinutes: 30,
};
/** The only `bb` calls this script makes. Each one is a read. */
const READS = ['channels.list', 'overview', 'people.list', 'starts.recent'] as const;

const args = process.argv.slice(2);
const flag = (name: string) => { const i = args.indexOf(`--${name}`); return i >= 0 ? args[i + 1] : undefined; };

interface Channel { id: string; discordChannelId: string; projectId?: string; allowedUserIds: string[]; runsAtOnce?: number; trigger?: 'mention' | 'every' }
type Delivery = 'failed' | 'unknown' | 'pending' | 'sending' | 'sent' | 'skipped' | null;
interface Start {
  requestId: string; channel: string; state: string; title: string; seat: string; hostId: string; task: string | null; runThreadId: string | null; detail: string | null;
  sentAt: number; confirmedAt: number | null;
  /** What the reply said: `started`, or `unconfirmed` when BB had not named the thread by then. */
  message: string | null;
  reply: { delivery: Delivery; error: string | null };
}

function bb(argv: string[]): unknown {
  try {
    const out = execFileSync('bb', argv, { encoding: 'utf8', timeout: 60_000, stdio: ['ignore', 'pipe', 'pipe'] }).trim();
    return out ? JSON.parse(out) : null;
  } catch (error) {
    const e = error as { stdout?: string; stderr?: string; message: string };
    throw new Error(`bb ${argv.slice(0, 5).join(' ')} failed: ${e.stderr?.trim() || e.stdout?.trim() || e.message}`);
  }
}
const config = () => bb(['plugin', 'config', PLUGIN, '--json']) as { schema: Record<string, unknown>; values: Record<string, unknown> };
function rpc<T>(method: typeof READS[number], input?: unknown): T {
  if (input === undefined) return bb(['plugin', 'rpc', 'call', PLUGIN, method, '--json']) as T;
  const dir = mkdtempSync(join(tmpdir(), 'e2e-live-start-'));
  try {
    writeFileSync(join(dir, 'input.json'), JSON.stringify(input));
    return bb(['plugin', 'rpc', 'call', PLUGIN, method, '--input-file', join(dir, 'input.json'), '--json']) as T;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
const channels = () => rpc<{ channels: Channel[] }>('channels.list').channels;
function testChannel(all: Channel[]): Channel {
  const found = all.filter(c => c.discordChannelId === DISCORD_CHANNEL);
  if (found.length !== 1) throw new Error(`expected one channel for Discord channel ${DISCORD_CHANNEL}, found ${found.length}`);
  return found[0]!;
}

/** What is wrong with the installation, and what Peter still has to set by hand. Reads only. */
function readiness(task: string | undefined) {
  const c = config();
  const problems: string[] = [];
  const toSet: string[] = [];
  if (!('discordStarts' in c.schema)) problems.push('the installed plugin has no "Start runs from Discord" setting: install this build first');
  if (!(c.values.discordBotToken as { set?: boolean } | undefined)?.set) problems.push('no bot token is set');
  if (c.values.intakePaused === true) problems.push('Discord intake is paused');
  const owner = String(c.values.ownerDiscordUserId ?? '');
  if (!owner) problems.push('no owner Discord id is set');
  const overview = rpc<{ registry: { ok: boolean; work: { key: string }[] }; bot: { state: string; user: string | null } }>('overview');
  if (overview.bot.state !== 'ready') problems.push(`the bot is ${overview.bot.state}, not ready`);
  if (!overview.registry.ok || !overview.registry.work.some(w => w.key === WORK)) problems.push(`the routing registry has no "${WORK}" work type`);
  const person = rpc<{ people: { discordUserId: string; hostId: string | null; projectIds: string[] }[] }>('people.list').people.find(p => p.discordUserId === owner);
  if (!person?.hostId) problems.push('the owner has no People record with a machine');
  else if (!person.projectIds.includes(PROJECT)) problems.push('the owner\'s People record does not allow npi-manager');
  const all = channels();
  const channel = testChannel(all);
  if (!channel.allowedUserIds.includes(owner)) problems.push(`${channel.id} does not allow the owner`);
  if (channel.projectId !== PROJECT) problems.push(`${channel.id} is not npi-manager's channel`);
  if (!task || !TASK_KEY.test(task)) problems.push('--task <KEY> is required: npi-manager names each worktree after its task');

  // Every channel starts every work type, so a channel that reads a Discord channel and allows a run
  // at once would start work too. Runs going at once is the one per-channel switch.
  const others = all.filter(c => c.discordChannelId && c.discordChannelId !== DISCORD_CHANNEL && (c.runsAtOnce ?? 1) > 0).map(c => c.id);
  if (others.length) toSet.push(`Channels page: set "Runs going at once" to 0 on ${others.join(', ')}. Starting runs is one switch for every channel, and every channel starts every work type, so they would start work too.`);
  if ((channel.runsAtOnce ?? 1) < 1) toSet.push(`Channels page, ${channel.id}: set "Runs going at once" to 1.`);
  let environments: Record<string, unknown> = {};
  try { environments = JSON.parse(String(c.values.projectEnvironments ?? '') || '{}') as Record<string, unknown>; } catch { problems.push('projectEnvironments is not valid JSON; fix it on the settings page'); }
  if (!environments[PROJECT]) toSet.push(`Settings, projectEnvironments: add npi-manager's entry, ${JSON.stringify({ [PROJECT]: NPI_ENVIRONMENT })}`);
  if (c.values.discordStarts !== true) toSet.push('Settings, last of all: turn on "Start runs from Discord". A message sent in its first minute is not started, so wait a minute before typing.');
  return { problems, toSet, channel, bot: overview.bot.user };
}

/** The message a Discord message link names, when it is one in factory-test. */
function messageIn(link: string): string {
  let url: URL;
  try { url = new URL(link); } catch { throw new Error('--message takes the link Discord copies with "Copy Message Link"'); }
  const [, guild, channel, message, ...rest] = url.pathname.split('/').filter(Boolean);
  const discord = /^(?:(?:ptb|canary)\.)?discord(?:app)?\.com$/.test(url.hostname) && url.pathname.startsWith('/channels/');
  if (url.protocol !== 'https:' || !discord || !guild || rest.length || !/^\d{17,20}$/.test(message ?? '')) throw new Error('--message takes the link Discord copies with "Copy Message Link"');
  if (channel !== DISCORD_CHANNEL) throw new Error(`that message is not in factory-test (Discord channel ${DISCORD_CHANNEL}); this check runs nowhere else`);
  return message!;
}

const at = (ms: number | null) => ms ? new Date(ms).toLocaleTimeString() : '-';

/** How long Discord gets to take the reply once the start is recorded. */
const REPLY_MINUTES = 2;

/** Follows the start whose request is `message`, and nothing else, until Discord has its reply. */
async function follow(message: string, channelId: string, waitMinutes: number): Promise<boolean> {
  const startBy = Date.now() + waitMinutes * 60_000;
  let last = '';
  for (;;) {
    const s = rpc<{ starts: Start[] }>('starts.recent', { limit: 50 }).starts.find(x => x.requestId === message);
    if (s) {
      if (s.channel !== channelId) { console.log(`FAIL: that message's start is in ${s.channel}, not ${channelId}.`); return false; }
      const line = `${s.state} thread=${s.runThreadId ?? '-'} sent=${at(s.sentAt)} confirmed=${at(s.confirmedAt)} reply=${s.message ?? '-'}, Discord ${s.reply.delivery ?? 'not queued yet'}${s.detail ? ` (${s.detail})` : ''}`;
      if (line !== last) { last = line; console.log(`${at(Date.now())}  ${s.title} → ${s.seat} on ${s.hostId}${s.task ? `, ${s.task}` : ''}: ${line}`); }
      // Sent means Discord took every part of the reply. Not written, and not queued.
      if (s.reply.delivery === 'failed' || s.reply.delivery === 'unknown') { console.log(`FAIL: Discord did not take the reply (${s.reply.delivery}): ${s.reply.error ?? 'no reason recorded'}`); return false; }
      // The reply is written once. One that said "Not confirmed" is not a started reply, even if BB showed the thread later.
      if (s.state === 'unknown' || s.state === 'cleared' || s.message === 'unconfirmed') { console.log(`FAIL: BB did not confirm the start in time for the reply (${s.detail ?? s.state}). The bot's reply says how to clear it.`); return false; }
      if (s.state === 'confirmed' && s.runThreadId && s.message === 'started' && s.reply.delivery === 'sent') {
        console.log(`PASS: this message started one run, BB thread ${s.runThreadId}, and Discord took the reply that names it. Check the reply in the thread under your message, and the run in BB. The bot posts nothing more about it.`);
        return true;
      }
      if (Date.now() > s.sentAt + REPLY_MINUTES * 60_000) { console.log(`FAIL: Discord had not taken the started reply within ${REPLY_MINUTES} minutes of the start.`); return false; }
    } else if (Date.now() > startBy) {
      console.log(`FAIL: that message started nothing within ${waitMinutes} minutes. The bot's reply to it in Discord says why.`);
      return false;
    }
    await delay(Number(process.env.E2E_POLL_MS ?? 5000));
  }
}

async function main() {
  for (const gone of ['go', 'restore']) if (args.includes(`--${gone}`)) throw new Error(`--${gone} is gone: this check changes nothing, so it has nothing to turn on or put back. See the top of this file.`);
  const link = flag('message');
  if (link) {
    const message = messageIn(link);
    const channel = testChannel(channels());
    const passed = await follow(message, channel.id, Number(flag('wait') ?? 3));
    process.exitCode = passed ? 0 : 1;
    return;
  }
  const task = flag('task')?.toUpperCase();
  const ready = readiness(task);
  if (ready.problems.length) throw new Error(`not ready:\n- ${ready.problems.join('\n- ')}`);
  if (ready.toSet.length) console.log(`Peter sets by hand, in this order:\n- ${ready.toSet.join('\n- ')}\n`);
  else console.log(`Ready: starts are on and only ${ready.channel.id} may start work.\n`);
  // A channel that answers only when mentioned reads only a message that mentions the bot's user, not one of its roles.
  const mention = ready.channel.trigger === 'every' ? '' : `@${ready.bot ?? 'the bot'} `;
  console.log(`Then Peter types in #factory-test${mention ? ', starting with a mention of the bot\'s user (type @ and pick it from the list)' : ''}:\n\n  ${mention}#${WORK} task:${task} Reply with the single word pong. Change no files and open no pull request.\n`);
  console.log('Copy that message\'s link in Discord and run this again with --message <link>.');
  console.log('The run is an ordinary BB thread: Peter follows it, and stops it if need be, in BB.');
  console.log('Afterwards Peter turns "Start runs from Discord" off again, and puts back "Runs going at once" on any channel set to 0 for this check. This script changed nothing.');
}

main().catch(error => { console.error(error instanceof Error ? error.message : String(error)); process.exitCode = 1; });
