/**
 * The standalone Phase A script (`scripts/intake.ts`) is an entry point of its own: it reads the
 * classifier key itself and builds its own sealer. These tests run it as a process, against a fake
 * `bb` on PATH and a recorded `fetch`, so nothing real is read or called.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import Database from 'better-sqlite3';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
/** A bare value that matches no credential pattern: only a sealer that was told about it removes it. */
const KEY = 'qzvkplainclassifierkey';

/** A `bb` that answers the three calls the script makes, with one thread whose first message quotes the key. */
const FAKE_BB = `#!${process.execPath}
const a = process.argv.slice(2);
const key = process.env.TYPESAFE_API_KEY.trim();
const thread = { id: 'thr_1', parentThreadId: null, providerId: 'codex', title: 'Rotate ' + key, visibility: 'visible', createdAt: 1, updatedAt: 2 };
const first = { seq: 1, type: 'client/turn/requested', data: { initiator: 'user', input: [{ type: 'text', text: 'Fix the dated marketing test. The key is ' + key + '.' }], execution: { model: 'gpt-6.2-sol', reasoningLevel: 'high' } } };
if (a[0] === 'project') console.log('[]');
else if (a[0] === 'thread' && a[1] === 'list') console.log(JSON.stringify([thread]));
else if (a[0] === 'thread' && a[1] === 'log') console.log(JSON.stringify(a.includes('--after-seq') ? [] : [first]));
else process.exit(2);
`;

/** Loaded before the script: every request it would make is written down and answered 404. */
const RECORD_FETCH = `const { appendFileSync } = require('node:fs');
globalThis.fetch = async (url, init) => {
  appendFileSync(process.env.FETCH_LOG, JSON.stringify({ url: String(url), auth: init?.headers?.Authorization ?? null, body: String(init?.body ?? '') }) + '\\n');
  return new Response('{}', { status: 404, headers: { 'content-type': 'application/json' } });
};
`;

/** Runs `index` then `seed` with the key set as given, and returns what was stored and what was sent. */
async function runScript(configured: string) {
  const dir = mkdtempSync(join(tmpdir(), 'intake-script-'));
  try {
    writeFileSync(join(dir, 'bb'), FAKE_BB);
    chmodSync(join(dir, 'bb'), 0o755);
    writeFileSync(join(dir, 'record-fetch.cjs'), RECORD_FETCH);
    const log = join(dir, 'fetch.log');
    writeFileSync(log, '');
    const ledger = join(dir, 'ledger.db');
    const run = (command: string) => promisify(execFile)(process.execPath, ['--require', join(dir, 'record-fetch.cjs'), 'scripts/intake.ts', command, '--db', ledger], {
      cwd: root, env: { ...process.env, PATH: `${dir}:${process.env.PATH}`, TYPESAFE_API_KEY: configured, FETCH_LOG: log },
    });
    const db = new Database(ledger);
    const stored = () => JSON.stringify(['seed_cursor', 'intake_messages', 'jev_cache'].map(table => db.prepare(`SELECT * FROM ${table}`).all()));
    // index: what the script stores.
    const seeds = JSON.parse((await run('index')).stdout).seeds as number;
    const indexed = stored();
    // seed: what the script sends to the classifier, and what it records about the answer.
    const classified = JSON.parse((await run('seed')).stdout).classified as number;
    const sent = readFileSync(log, 'utf8').trim().split('\n').filter(Boolean).map(l => JSON.parse(l) as { url: string; auth: string | null; body: string });
    const after = stored();
    db.close();
    return { seeds, classified, indexed, after, sent };
  } finally { rmSync(dir, { recursive: true, force: true }); }
}

test('the standalone script gives its own classifier key to its sealer: a history message that quotes the key is stored and sent without it (read 3, finding 13)', async () => {
  const r = await runScript(KEY);
  assert.deepEqual([r.seeds, r.classified, r.sent.length], [1, 1, 1]);
  assert.match(r.indexed, /The key is \[redacted\]\./);
  assert.match(r.indexed, /Rotate \[redacted\]/);
  assert.doesNotMatch(r.indexed, new RegExp(KEY));
  assert.match(r.sent[0]!.body, /The key is \[redacted\]\./);
  assert.doesNotMatch(r.sent[0]!.body, new RegExp(KEY));
  assert.doesNotMatch(r.after, new RegExp(KEY));
});

test('a key set with whitespace around it is one value: the header carries the bare key and the sealer removes the bare key (read 4, finding 13)', async () => {
  // The history quotes the bare key, followed by punctuation. The setting has a trailing space, a leading tab or a newline.
  for (const configured of [`${KEY} `, `\t${KEY}`, `${KEY}\n`]) {
    const r = await runScript(configured);
    assert.deepEqual([r.seeds, r.classified, r.sent.length], [1, 1, 1]);
    assert.equal(r.sent[0]!.auth, `Bearer ${KEY}`, 'what is sent as the key');
    assert.match(r.indexed, /The key is \[redacted\]\./);
    assert.doesNotMatch(r.indexed, new RegExp(KEY), 'what index stored');
    assert.match(r.sent[0]!.body, /The key is \[redacted\]\./);
    assert.doesNotMatch(r.sent[0]!.body, new RegExp(KEY), 'what seed sent');
    assert.doesNotMatch(r.after, new RegExp(KEY));
  }
});
