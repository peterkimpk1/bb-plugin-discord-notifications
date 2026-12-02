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
const key = process.env.TYPESAFE_API_KEY;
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
  appendFileSync(process.env.FETCH_LOG, JSON.stringify({ url: String(url), body: String(init?.body ?? '') }) + '\\n');
  return new Response('{}', { status: 404, headers: { 'content-type': 'application/json' } });
};
`;

test('the standalone script gives its own classifier key to its sealer: a history message that quotes the key is stored and sent without it (read 3, finding 13)', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'intake-script-'));
  try {
    writeFileSync(join(dir, 'bb'), FAKE_BB);
    chmodSync(join(dir, 'bb'), 0o755);
    writeFileSync(join(dir, 'record-fetch.cjs'), RECORD_FETCH);
    const log = join(dir, 'fetch.log');
    writeFileSync(log, '');
    const ledger = join(dir, 'ledger.db');
    const run = (command: string) => promisify(execFile)(process.execPath, ['--require', join(dir, 'record-fetch.cjs'), 'scripts/intake.ts', command, '--db', ledger], {
      cwd: root, env: { ...process.env, PATH: `${dir}:${process.env.PATH}`, TYPESAFE_API_KEY: KEY, FETCH_LOG: log },
    });

    // index: what the script stores.
    assert.equal(JSON.parse((await run('index')).stdout).seeds, 1);
    const db = new Database(ledger, { readonly: true });
    const stored = () => JSON.stringify(['seed_cursor', 'intake_messages', 'jev_cache'].map(table => db.prepare(`SELECT * FROM ${table}`).all()));
    assert.match(stored(), /The key is \[redacted\]\./);
    assert.match(stored(), /Rotate \[redacted\]/);
    assert.doesNotMatch(stored(), new RegExp(KEY));

    // seed: what the script sends to the classifier, and what it records about the answer.
    assert.equal(JSON.parse((await run('seed')).stdout).classified, 1);
    const sent = readFileSync(log, 'utf8').trim().split('\n').filter(Boolean).map(l => JSON.parse(l) as { url: string; body: string });
    assert.equal(sent.length, 1, 'one classifier call');
    assert.match(sent[0]!.body, /The key is \[redacted\]\./);
    assert.doesNotMatch(sent[0]!.body, new RegExp(KEY));
    assert.doesNotMatch(stored(), new RegExp(KEY));
    db.close();
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
