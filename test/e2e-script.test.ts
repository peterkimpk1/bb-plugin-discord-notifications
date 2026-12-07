/**
 * The end-to-end script (`scripts/e2e-live-start.ts`) against a fake `bb` on PATH: nothing live runs
 * and nothing reaches Discord. The fake records every call, so a test can show the script only read.
 * Review read 2 of PR #5, findings 11, 12 and 13, and read 3, finding 8: the check is the start and
 * the one reply that names it, and nothing of the run.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const SCRIPT = resolve(dirname(fileURLToPath(import.meta.url)), '../scripts/e2e-live-start.ts');
const TEST_CHANNEL = '1577815718064427038';
const PROJECT = 'proj_cfjgcdt9xc';
const MESSAGE = '1600000000000000042';
const LINK = `https://discord.com/channels/1500000000000000000/${TEST_CHANNEL}/${MESSAGE}`;

/** A `bb` that answers from a JSON state file, records every call, and performs the writes the old script made. */
const FAKE_BB = `#!/usr/bin/env node
const fs = require('node:fs');
const file = process.env.FAKE_BB_STATE;
const s = JSON.parse(fs.readFileSync(file, 'utf8'));
const argv = process.argv.slice(2);
s.calls.push(argv);
const save = () => fs.writeFileSync(file, JSON.stringify(s));
const out = v => { save(); process.stdout.write(typeof v === 'string' ? v : JSON.stringify(v)); process.exit(0); };
const fail = m => { save(); process.stderr.write(m); process.exit(1); };
if (argv[0] === 'plugin' && argv[1] === 'config') {
  const op = argv[3];
  if (op === '--json') out({ schema: s.schema, values: s.values });
  if (op === 'set' || op === 'unset') {
    if (op === 'set') s.values[argv[4]] = argv[5]; else delete s.values[argv[4]];
    out({ ok: true, key: argv[4] });
  }
}
if (argv[0] === 'plugin' && argv[1] === 'rpc' && argv[2] === 'call') {
  const method = argv[4];
  const at = argv.indexOf('--input-file');
  const input = at < 0 ? null : JSON.parse(fs.readFileSync(argv[at + 1], 'utf8'));
  if (method === 'channels.list') out({ channels: s.channels });
  if (method === 'channels.save') {
    const i = s.channels.findIndex(c => c.id === input.channel.id);
    s.channels[i] = { ...s.channels[i], ...input.channel, updatedAt: s.channels[i].updatedAt + 1 };
    out({ ok: true, channel: s.channels[i] });
  }
  if (method === 'overview') out({ registry: { ok: true, work: [{ key: 'chore' }] }, bot: { state: 'ready' } });
  if (method === 'people.list') out({ people: [{ discordUserId: 'owner1', hostId: 'host1', projectIds: ['${PROJECT}'] }] });
  if (method === 'starts.recent') out({ starts: s.starts.map(x => ({ sentAt: Date.now(), ...x })) });
}
fail('fake bb has no answer for: ' + argv.join(' '));
`;

const testChannel = (patch: Record<string, unknown> = {}) => ({
  id: 'factory-test', name: 'factory-test', discordChannelId: TEST_CHANNEL, projectId: PROJECT, allowedUserIds: ['owner1'],
  runsAtOnce: 1, updatedAt: 5, ...patch,
});
const otherChannel = { ...testChannel(), id: 'factory', name: 'factory', discordChannelId: '1500000000000000001' };

function harness(state: Record<string, unknown>) {
  const dir = mkdtempSync(join(tmpdir(), 'e2e-script-'));
  mkdirSync(join(dir, 'bin'));
  mkdirSync(join(dir, 'cwd'));
  writeFileSync(join(dir, 'bin/bb'), FAKE_BB);
  chmodSync(join(dir, 'bin/bb'), 0o755);
  const stateFile = join(dir, 'state.json');
  writeFileSync(stateFile, JSON.stringify({ calls: [], starts: [], ...state }));
  const read = () => JSON.parse(readFileSync(stateFile, 'utf8')) as { calls: string[][]; values: Record<string, unknown>; channels: ReturnType<typeof testChannel>[] };
  return {
    run: (...args: string[]) => spawnSync(process.execPath, [SCRIPT, ...args], {
      encoding: 'utf8', timeout: 60_000, cwd: join(dir, 'cwd'),
      env: { ...process.env, PATH: `${join(dir, 'bin')}:${process.env.PATH}`, FAKE_BB_STATE: stateFile, E2E_POLL_MS: '10' },
    }),
    state: read,
    /** Every call that was not one of the script's four reads or the settings read. */
    writes: () => read().calls.filter(c => !(c[1] === 'config' && c[3] === '--json') && !(c[1] === 'rpc' && ['channels.list', 'overview', 'people.list', 'starts.recent'].includes(c[4]!))),
    left: () => readdirSync(join(dir, 'cwd')),
  };
}

const installed = (patch: Record<string, unknown> = {}) => ({
  schema: { discordStarts: { default: false }, startsPerDay: { default: 1 }, startsAtOnce: { default: 1 }, projectEnvironments: { default: '' } },
  values: { discordBotToken: { set: true }, ownerDiscordUserId: 'owner1', intakePaused: false, discordStarts: false, startsPerDay: 3, projectEnvironments: '' },
  channels: [testChannel()],
  ...patch,
});
const start = (patch: Record<string, unknown> = {}) => ({
  requestId: MESSAGE, channel: 'factory-test', state: 'confirmed', title: 'Discord chore', seat: 'chores-reviews', hostId: 'host_mini', task: 'NM-1', runThreadId: 'thr_1', detail: null,
  confirmedAt: 1, message: 'started', reply: { delivery: 'sent', error: null }, ...patch,
});

test('the check changes no setting and no channel: it says what the owner sets by hand, and the old --go and --restore are refused (PR 5 read 2, findings 11 and 12)', () => {
  // An installation ready for the old script's --go, with a finished start to follow: it turned starts on and saved the channel.
  const old = harness(installed({ starts: [start()] }));
  const go = old.run('--task', 'NM-1', '--go');
  assert.deepEqual(old.writes(), [], 'every call was a read');
  assert.equal(go.status, 1, go.stdout + go.stderr);
  assert.match(go.stderr, /this check changes nothing/);

  const before = installed({ channels: [testChannel({ runsAtOnce: 0 }), otherChannel, { ...otherChannel, id: 'unbound', name: 'unbound', discordChannelId: '' }, { ...otherChannel, id: 'closed', name: 'closed', discordChannelId: '1500000000000000002', runsAtOnce: 0 }] });
  const h = harness(before);
  const said = h.run('--task', 'NM-1');
  assert.equal(said.status, 0, said.stdout + said.stderr);
  assert.match(said.stdout, /Peter sets by hand, in this order:/);
  // Every channel starts every work type: only one that reads a Discord channel and allows a run is asked to close.
  assert.match(said.stdout, /set "Runs going at once" to 0 on factory\. /);
  assert.match(said.stdout, /factory-test: set "Runs going at once" to 1\./);
  assert.match(said.stdout, /last of all: turn on "Start runs from Discord"/);
  assert.match(said.stdout, /#chore task:NM-1 Reply with the single word pong/);

  for (const old of [['--task', 'NM-1', '--go'], ['--restore']]) {
    const r = h.run(...old);
    assert.equal(r.status, 1, r.stdout + r.stderr);
    assert.match(r.stderr, /this check changes nothing/);
  }
  h.run('--message', LINK, '--wait', '0.001');

  assert.deepEqual(h.writes(), [], 'every call was a read');
  const after = h.state();
  assert.deepEqual(after.values, before.values, 'no setting changed, so starts were never turned on by the check');
  assert.deepEqual(after.channels, before.channels, 'no channel changed, so no channel revision moved and nothing has to be put back');
  assert.deepEqual(h.left(), [], 'it keeps no file of what to put back');
});

test('the check follows one Discord message: another request in the channel does not pass it (PR 5 read 2, finding 13)', () => {
  const h = harness(installed({ starts: [start({ requestId: '1600000000000000099' })] }));
  const r = h.run('--message', LINK, '--wait', '0.005');
  assert.equal(r.status, 1, r.stdout + r.stderr);
  assert.match(r.stdout, /FAIL: that message started nothing/);
  assert.doesNotMatch(r.stdout, /PASS/);

  for (const [link, why] of [
    [`https://discord.com/channels/1500000000000000000/1500000000000000001/${MESSAGE}`, /not in factory-test/],
    [MESSAGE, /Copy Message Link/],
    [`https://discord.com.evil.example/channels/1/${TEST_CHANNEL}/${MESSAGE}`, /Copy Message Link/],
  ] as const) {
    const bad = h.run('--message', link);
    assert.equal(bad.status, 1, bad.stdout + bad.stderr);
    assert.match(bad.stderr, why);
  }
});

test('the check passes only when BB named the thread and Discord took the reply that says so; a reply that said "Not confirmed" never passes, whatever BB showed later (PR 5 read 2, finding 13; read 3, finding 8)', () => {
  const cases = [
    [start(), 0, /PASS: this message started one run, BB thread thr_1, and Discord took the reply that names it/],
    [start({ reply: { delivery: 'failed', error: 'Discord HTTP 403' } }), 1, /FAIL: Discord did not take the reply \(failed\): Discord HTTP 403/],
    [start({ reply: { delivery: 'unknown', error: null } }), 1, /FAIL: Discord did not take the reply \(unknown\)/],
    [start({ state: 'unknown', runThreadId: null, message: 'unconfirmed', detail: 'no answer from BB' }), 1, /FAIL: BB did not confirm the start in time for the reply \(no answer from BB\)/],
    // BB showed the thread after the reply was written: the reply Discord took says "Not confirmed".
    [start({ message: 'unconfirmed' }), 1, /FAIL: BB did not confirm the start in time for the reply/],
    [start({ state: 'cleared', runThreadId: null, message: 'unconfirmed' }), 1, /FAIL: BB did not confirm the start in time for the reply/],
  ] as const;
  for (const [s, status, said] of cases) {
    const h = harness(installed({ starts: [s] }));
    const r = h.run('--message', LINK);
    assert.equal(r.status, status, r.stdout + r.stderr);
    assert.match(r.stdout, said);
    if (status) assert.doesNotMatch(r.stdout, /PASS/);
    assert.deepEqual(h.writes(), []);
  }
  // A reply still on its way is waited for, and not for ever.
  const waiting = harness(installed({ starts: [start({ sentAt: Date.now() - 3 * 60_000, reply: { delivery: 'pending', error: null } })] }));
  const r = waiting.run('--message', LINK);
  assert.equal(r.status, 1, r.stdout + r.stderr);
  assert.match(r.stdout, /FAIL: Discord had not taken the started reply within 2 minutes of the start/);
});
