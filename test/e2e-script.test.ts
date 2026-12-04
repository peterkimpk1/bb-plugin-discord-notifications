/**
 * The end-to-end script (`scripts/e2e-live-start.ts`) against a fake `bb` on PATH: nothing live runs
 * and nothing reaches Discord. Each run uses a copy of the script in a temporary directory, so its
 * `.e2e/restore.json` is never this checkout's. Review read 1 of PR #5, finding 12.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const SCRIPT = resolve(dirname(fileURLToPath(import.meta.url)), '../scripts/e2e-live-start.ts');
const TEST_CHANNEL = '1577815718064427038';
const PROJECT = 'proj_cfjgcdt9xc';

/** A `bb` that answers from a JSON state file and records every call. Settings writes print human text unless `--json` is given. */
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
    const key = argv[4];
    if (s.failKeys.includes(key)) fail('could not write ' + key);
    if (op === 'set') s.values[key] = argv[5]; else delete s.values[key];
    out(argv.includes('--json') ? { ok: true, key } : 'Updated ' + key + ' for discord-notifications.\\n');
  }
}
if (argv[0] === 'plugin' && argv[1] === 'rpc' && argv[2] === 'call') {
  const method = argv[4];
  const input = JSON.parse(fs.readFileSync(argv[argv.indexOf('--input-file') + 1], 'utf8'));
  if (method === 'channels.list') out({ channels: s.channels });
  if (method === 'channels.save') {
    const i = s.channels.findIndex(c => c.id === input.channel.id);
    s.channels[i] = { ...s.channels[i], ...input.channel, updatedAt: s.channels[i].updatedAt + 1 };
    out({ ok: true, channel: s.channels[i] });
  }
  if (method === 'overview') out({ registry: { ok: true, work: [{ key: 'chore' }] }, bot: { state: 'ready' } });
  if (method === 'people.list') out({ people: [{ discordUserId: 'owner1', hostId: 'host1', projectIds: ['${PROJECT}'] }] });
  if (method === 'starts.recent') out({ starts: s.starts.map(x => ({ ...x, sentAt: Date.now() })) });
}
fail('fake bb has no answer for: ' + argv.join(' '));
`;

const stats = { messages: 0, routed: 0, asked: 0, refused: 0 };
const testChannel = (patch: Record<string, unknown> = {}) => ({
  id: 'factory-test', name: 'factory-test', discordChannelId: TEST_CHANNEL, projectId: PROJECT, allowedUserIds: ['owner1'],
  startWork: [], runsAtOnce: 1, maxRunMinutes: 60, updatedAt: 5, stats, ...patch,
});

function harness(state: Record<string, unknown>, saved?: unknown) {
  const dir = mkdtempSync(join(tmpdir(), 'e2e-script-'));
  mkdirSync(join(dir, 'scripts'));
  copyFileSync(SCRIPT, join(dir, 'scripts/e2e-live-start.ts'));
  mkdirSync(join(dir, 'bin'));
  writeFileSync(join(dir, 'bin/bb'), FAKE_BB);
  chmodSync(join(dir, 'bin/bb'), 0o755);
  const stateFile = join(dir, 'state.json');
  writeFileSync(stateFile, JSON.stringify({ calls: [], failKeys: [], starts: [], ...state }));
  if (saved !== undefined) { mkdirSync(join(dir, '.e2e')); writeFileSync(join(dir, '.e2e/restore.json'), JSON.stringify(saved)); }
  return {
    run: (...args: string[]) => spawnSync(process.execPath, [join(dir, 'scripts/e2e-live-start.ts'), ...args], {
      encoding: 'utf8', timeout: 60_000,
      env: { ...process.env, PATH: `${join(dir, 'bin')}:${process.env.PATH}`, FAKE_BB_STATE: stateFile, E2E_POLL_MS: '10' },
    }),
    state: () => JSON.parse(readFileSync(stateFile, 'utf8')) as { calls: string[][]; values: Record<string, unknown>; channels: ReturnType<typeof testChannel>[] },
    savedLeft: () => existsSync(join(dir, '.e2e/restore.json')),
  };
}

const ready = (patch: Record<string, unknown> = {}) => ({
  schema: { discordStarts: { default: false }, startsPerDay: { default: 1 }, startsAtOnce: { default: 1 }, maxRunMinutes: { default: 60 }, projectEnvironments: { default: '' } },
  values: { discordBotToken: { set: true }, ownerDiscordUserId: 'owner1', intakePaused: false, discordStarts: false, startsPerDay: 3, maxRunMinutes: 60, projectEnvironments: '' },
  channels: [testChannel()],
  ...patch,
});

test('putting things back tries every setting and the channel, even when one write fails, and keeps what it could not restore (PR 5 read 1, finding 12)', () => {
  const h = harness({
    values: { discordStarts: 'true', startsPerDay: '1', startsAtOnce: '1', maxRunMinutes: '15' },
    failKeys: ['startsAtOnce'],
    channels: [testChannel({ startWork: ['chore'], maxRunMinutes: 15, updatedAt: 6 })],
  }, {
    settings: {
      discordStarts: { value: false, isDefault: true }, startsPerDay: { value: 3, isDefault: false },
      startsAtOnce: { value: 2, isDefault: false }, maxRunMinutes: { value: 60, isDefault: false },
    },
    channel: { ...testChannel(), updatedAt: undefined, stats: undefined },
    channelUpdatedAt: 6,
  });
  const r = h.run('--restore');
  const s = h.state();
  assert.equal(r.status, 1, r.stdout + r.stderr);
  assert.equal('discordStarts' in s.values, false, 'starts are put back off first');
  assert.equal(s.values.startsPerDay, '3');
  assert.equal(s.values.maxRunMinutes, '60', 'a later setting is put back after one failed');
  assert.deepEqual(s.channels[0]!.startWork, [], 'the channel is put back too');
  assert.match(r.stderr, /setting startsAtOnce: [\s\S]*could not write startsAtOnce/);
  assert.equal(h.savedLeft(), true, 'what could not be put back is kept for another --restore');
  assert.ok(s.calls.filter(c => c[3] === 'set' || c[3] === 'unset').every(c => c.includes('--json')));
});

test('the check refuses while another channel would start work, before it changes anything (PR 5 read 1, finding 12)', () => {
  const h = harness(ready({ channels: [testChannel(), { ...testChannel(), id: 'factory', name: 'factory', discordChannelId: '1500000000000000001', startWork: ['chore'] }] }));
  const r = h.run('--task', 'NM-1', '--go');
  assert.equal(r.status, 1, r.stdout + r.stderr);
  assert.match(r.stderr, /factory would start work too/);
  assert.deepEqual(h.state().calls.filter(c => c[3] === 'set' || c[3] === 'unset' || c[4] === 'channels.save'), [], 'nothing was changed');
});

test('the check passes only when Discord took the run\'s result, and puts everything back either way (PR 5 read 1, finding 12)', () => {
  const start = { requestId: '1', channel: 'factory-test', state: 'confirmed', title: 'Discord chore', seat: 'chores-reviews', hostName: 'mini', runThreadId: 'thr_1', detail: null, confirmedAt: 1, endedAt: 2, resultAt: 3 };
  for (const [delivery, status, said] of [['failed', 1, /FAIL: the result was not posted \(failed\): Discord HTTP 403/], ['sent', 0, /PASS: the run started, ended and Discord took its result/]] as const) {
    const h = harness(ready({ starts: [{ ...start, result: { turn: 'turn-1', end: 'done', state: 'queued', delivery, error: delivery === 'failed' ? 'Discord HTTP 403' : null } }] }));
    const r = h.run('--task', 'NM-1', '--go');
    assert.equal(r.status, status, r.stdout + r.stderr);
    assert.match(r.stdout, said);
    const s = h.state();
    assert.equal(s.values.discordStarts, undefined, `${delivery}: starts are back at their default, off`);
    assert.equal(s.values.startsPerDay, '3', `${delivery}: the daily cap is as it was`);
    assert.deepEqual(s.channels[0]!.startWork, [], `${delivery}: the channel is as it was`);
    assert.equal(h.savedLeft(), false);
  }
});
