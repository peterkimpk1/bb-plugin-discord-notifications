/**
 * Phase A runner. It reads BB history through the `bb` CLI into a local ledger
 * (.intake/ledger.db), classifies with Jev, and writes the accuracy report. It never posts to
 * Discord and never starts a thread.
 *
 *   node scripts/intake.ts index [--limit N]          read new history into the seed index
 *   node scripts/intake.ts seed [--limit N]           classify seeded messages not yet in the ledger
 *   node scripts/intake.ts label                      apply the AE-1 test set and hand labels
 *   node scripts/intake.ts classify "<text>" [--channel history] [--user <discord id>]
 *   node scripts/intake.ts report --out <file.html>
 *   node scripts/intake.ts fixtures                   record Jev answers for the AE-1 test set
 *   node scripts/intake.ts key                        check the TypeSafe key with the free models call
 *
 * The TypeSafe key is read from TYPESAFE_API_KEY or the worktree's .env, and never printed.
 */
import { createSealer } from '../src/egress.ts';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import Database from 'better-sqlite3';
import { migrateLocal } from '../src/db.ts';
import { createChannelStore } from '../src/intake/channels.ts';
import { classify, formatClassification, historyChannel, type IntakeContext } from '../src/intake/classify.ts';
import { createImageStore } from '../src/intake/images.ts';
import { BASE_CRITERIA, createJevClient, JEV_MODEL } from '../src/intake/jev.ts';
import { createLedger } from '../src/intake/ledger.ts';
import { loadRegistry } from '../src/intake/registry.ts';
import { accuracyReport, renderReportHtml } from '../src/intake/report.ts';
import { configuredSecrets, secretValue } from '../src/intake/secrets.ts';
import { cliSource, indexThreads, seedRows } from '../src/intake/seed.ts';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const args = process.argv.slice(2);
const flag = (name: string) => { const i = args.indexOf(`--${name}`); return i >= 0 ? args[i + 1] : undefined; };
const command = args[0];

function apiKey(): string {
  if (process.env.TYPESAFE_API_KEY) return process.env.TYPESAFE_API_KEY;
  const file = resolve(root, '.env');
  if (!existsSync(file)) return '';
  for (const line of readFileSync(file, 'utf8').split('\n')) {
    const m = /^\s*(?:export\s+)?TYPESAFE_API_KEY\s*=\s*(.*)\s*$/.exec(line);
    if (m) return m[1]!.replace(/^(['"])(.*)\1$/, '$2');
  }
  return '';
}

mkdirSync(resolve(root, '.intake'), { recursive: true });
const db = new Database(flag('db') ?? resolve(root, '.intake/ledger.db'));
db.pragma('journal_mode = WAL');
migrateLocal(db);
// The one secret this script holds is the classifier key it reads. Its sealer is given that value
// before anything is stored or sent, so a history message that quotes the key leaves without it.
// `key` is the one form of it: the header below and the sealer use this same value.
const key = secretValue(apiKey());
const seal = createSealer(() => ({ secrets: configuredSecrets([key]), bbHosts: [] }));
const ledger = createLedger(db, seal);
const channels = createChannelStore(db);
const registry = loadRegistry(flag('registry') ?? resolve(root, 'test/fixtures/registry.json'));
const projects = (() => {
  try {
    const out = JSON.parse(execFileSync('bb', ['project', 'list', '--json'], { encoding: 'utf8' })) as { projects?: { id: string; name: string }[] } | { id: string; name: string }[];
    return (Array.isArray(out) ? out : out.projects ?? []).map(p => ({ id: p.id, name: p.name }));
  } catch { return []; }
})();
const ctx: IntakeContext = {
  registry, criteria: BASE_CRITERIA, ledger, threshold: Number(flag('threshold') ?? 0.7), projects, owner: flag('owner') ?? null, personOf: () => null, seal,
  images: createImageStore(db, seal).of,
  jev: key ? createJevClient({ apiKey: key, seal, cache: ledger.cache() }) : null,
};
const history = { ...historyChannel(registry), projectId: projects[0]?.id ?? 'proj_history' };

async function pool<T>(items: T[], size: number, fn: (item: T, i: number) => Promise<void>) {
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(size, items.length) }, async () => {
    while (next < items.length) { const i = next++; await fn(items[i]!, i); }
  }));
}

const testSet = JSON.parse(readFileSync(resolve(root, 'test/fixtures/ae1-dry-read.json'), 'utf8')) as { rows: { thread: string; title: string; work: string }[] };
const handLabelsFile = resolve(root, 'routing/hand-labels.json');

switch (command) {
  case 'key': {
    if (!key) { console.log('no key'); process.exit(1); }
    const r = await fetch('https://api.typesafe.ai/v1/models', { headers: { Authorization: `Bearer ${key}` } });
    await r.body?.cancel();
    console.log(r.ok ? 'connected' : r.status === 401 || r.status === 403 ? 'rejected' : `HTTP ${r.status}`);
    break;
  }
  case 'index': {
    const started = Date.now();
    const result = await indexThreads(db, cliSource(), seal, {
      limit: flag('limit') ? Number(flag('limit')) : undefined, concurrency: Number(flag('concurrency') ?? 6),
      onProgress: (done, total) => { if (done % 25 === 0 || done === total) process.stderr.write(`indexed ${done}/${total}\n`); },
      onError: (id, e) => process.stderr.write(`skipped ${id}: ${(e as Error).message.split('\n')[1] ?? (e as Error).message}\n`),
    });
    console.log(JSON.stringify({ ...result, seconds: Math.round((Date.now() - started) / 1000), seeds: seedRows(db).length }));
    break;
  }
  case 'seed': {
    // `--again` re-routes every seed; recorded Jev answers come back from the cache at no cost.
    const known = new Set(args.includes('--again') ? [] : (db.prepare("SELECT id FROM intake_messages WHERE source='seed' AND jev IS NOT NULL").all() as { id: string }[]).map(r => r.id));
    const rows = seedRows(db).filter(r => !known.has(`seed:${r.threadId}`)).slice(0, flag('limit') ? Number(flag('limit')) : Infinity);
    let done = 0;
    await pool(rows, 6, async row => {
      await classify(ctx, {
        text: row.text, channel: history, author: null, source: 'seed', id: `seed:${row.threadId}`, record: true,
        createdAt: row.createdAt, ran: { provider: row.provider, model: row.model, effort: row.effort }, threadId: row.threadId, title: row.title,
      });
      if (++done % 25 === 0) process.stderr.write(`classified ${done}/${rows.length}\n`);
    });
    console.log(JSON.stringify({ classified: rows.length, model: JEV_MODEL, jev: !!ctx.jev }));
    break;
  }
  case 'label': {
    let applied = 0;
    for (const row of testSet.rows) applied += ledger.setLabel(`seed:${row.thread}`, row.work, 'test-set') ? 1 : 0;
    const hand = existsSync(handLabelsFile) ? JSON.parse(readFileSync(handLabelsFile, 'utf8')) as { labels: Record<string, string>; buckets?: Record<string, string> } : { labels: {} };
    let handApplied = 0;
    // A label the registry no longer has is applied as its bucket (FV-42), by the file's own table.
    const asWork = (work: string) => (Object.hasOwn(registry.work, work) ? work : (hand.buckets && Object.hasOwn(hand.buckets, work) ? hand.buckets[work]! : work));
    for (const [thread, work] of Object.entries(hand.labels)) handApplied += ledger.setLabel(`seed:${thread}`, asWork(work), 'hand') ? 1 : 0;
    console.log(JSON.stringify({ testSet: applied, hand: handApplied }));
    break;
  }
  case 'classify': {
    const text = args[1] ?? '';
    const name = flag('channel') ?? 'history';
    const channel = name === 'history' ? history : channels.byName(name);
    if (!channel) { console.error(`No channel ${name}`); process.exit(1); }
    const result = await classify(ctx, { text, channel, author: flag('user') ?? null, source: 'cli', record: false });
    process.stdout.write(args.includes('--json') ? JSON.stringify(result, null, 2) + '\n' : formatClassification(result, registry));
    break;
  }
  case 'report': {
    const report = await accuracyReport(ledger, registry, { threshold: ctx.threshold, testSet: testSet.rows.map(r => r.thread) });
    const out = flag('out');
    const notesFile = flag('notes');
    const notes = notesFile ? readFileSync(notesFile, 'utf8').split(/\n\s*\n/).map(x => x.replace(/\s+/g, ' ').trim()).filter(Boolean) : [];
    if (out) writeFileSync(out, renderReportHtml(report, notes));
    console.log(JSON.stringify(report.summary, null, 2));
    break;
  }
  case 'fixtures': {
    const rows = testSet.rows.map(r => {
      const m = ledger.get(`seed:${r.thread}`);
      if (!m?.jevAnswers) throw new Error(`No Jev answer recorded for ${r.thread}; run seed first`);
      // The brief itself stays out of the repository: routing reads only the spec, keyword hits and Jev's answers.
      const { text: _text, ...parsed } = m.parsed;
      return { thread: r.thread, title: r.title, chars: m.text.length, sha256: createHash('sha256').update(m.text).digest('hex'), parsed, jev: m.jevAnswers };
    });
    const note = 'Jev answers recorded from the live API for the six AE-1 dry-read dispatches. Brief text is omitted; sha256 identifies it.';
    writeFileSync(resolve(root, 'test/fixtures/ae1-jev.json'), JSON.stringify({ note, model: JEV_MODEL, recordedAt: new Date().toISOString(), rows }, null, 2) + '\n');
    console.log(`recorded ${rows.length}`);
    break;
  }
  default:
    console.error('Usage: node scripts/intake.ts <key|index|seed|label|classify|report|fixtures>');
    process.exit(1);
}
db.close();
