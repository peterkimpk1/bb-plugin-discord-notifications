/**
 * The image store on its own (`src/intake/images.ts`): what is kept of each attachment, the link's
 * custody, and the bound on what is kept.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import Database from 'better-sqlite3';
import { admitFiles, attachmentUrl, carriesImage } from '../src/bot/attachments.ts';
import { migrateLocal, type Db } from '../src/db.ts';
import { encodePng } from '../src/discord/png.ts';
import { createImageStore, GENERATED_NAME, MAX_IMAGES, sniff } from '../src/intake/images.ts';
import { sealer } from './fakes/seal.ts';

const png = encodePng(2, 2, new Uint8Array(12).fill(200));
const jpeg = Uint8Array.from([0xff, 0xd8, 0xff, 0xe0, 0, 16, 0x4a, 0x46, 0x49, 0x46, 0, 1]);
const gif = new TextEncoder().encode('GIF89a\x01\x00\x01\x00\x00\x00\x00;');
const webp = new TextEncoder().encode('RIFF\x1a\x00\x00\x00WEBPVP8L\x0d\x00\x00\x00');
const link = (n: number) => `https://cdn.discordapp.com/attachments/1/${n}/f.png?ex=1&is=2&hm=${'ab'.repeat(32)}&`;

function fresh(budget?: number) {
  const db = new Database(':memory:') as unknown as Db;
  migrateLocal(db);
  return { db, images: createImageStore(db, sealer([], ['configured-secret-value']), budget === undefined ? {} : { budget }) };
}
const pendingFile = (position: number, name = `shot-${position}.png`) => ({ position, name, state: 'pending' as const, reason: null, source: link(position), declaredBytes: 100 });
/** A message as the bot records it on arrival, waiting to be handled. */
const arrive = (db: Db, id: string, at = 1) =>
  db.prepare("INSERT INTO bot_messages(id,discord_channel_id,author_id,state,created_at,updated_at) VALUES(?,?,?,?,?,?)").run(id, '1', '2', 'queued', at, at);
const settle = (db: Db, id: string, state = 'replied', at = 2) => db.prepare('UPDATE bot_messages SET state=?, updated_at=? WHERE id=?').run(state, at, id);
const sources = (db: Db) => (db.prepare('SELECT source FROM intake_images WHERE source IS NOT NULL').all() as { source: string }[]).map(r => r.source);

test('an image type is decided from its first bytes, whatever the file is called', () => {
  assert.deepEqual([png, jpeg, gif, webp].map(sniff), ['png', 'jpeg', 'gif', 'webp']);
  const notImages = ['<!doctype html><html>', '#!/bin/sh\nrm -rf /', 'MZ\x90\x00', '\x7fELF\x02\x01', '%PDF-1.7', 'RIFF\x00\x00\x00\x00WAVEfmt ', '']
    .map(t => new TextEncoder().encode(t));
  for (const bytes of notImages) assert.equal(sniff(bytes), null);
  assert.equal(sniff(png.subarray(0, 7)), null, 'a cut-off signature is not an image');
});

test('on arrival each attachment is recorded in order: the first ten images wait, every other one is settled and named', () => {
  const images = Array.from({ length: 11 }, (_, i) => ({ filename: `shot-${i}.png`, size: 10, url: link(i), content_type: 'image/png' }));
  const files = admitFiles([
    ...images.slice(0, 3),
    { filename: 'notes.txt', size: 10, url: link(90), content_type: 'text/plain' },
    { filename: 'photo.JPG', size: 10, url: link(91) },
    { filename: 'odd.png', size: 10, url: 'http://cdn.discordapp.com/attachments/1/2/odd.png' },
    { filename: 'elsewhere.png', size: 10, url: 'https://evil.example/attachments/1/2/x.png' },
    { url: link(92) },
    ...images.slice(3),
  ]);
  assert.deepEqual(files.map(f => [f.position, f.state, f.reason]), [
    [0, 'pending', null], [1, 'pending', null], [2, 'pending', null],
    [3, 'skipped', 'not-image'], [4, 'pending', null], [5, 'skipped', 'failed'], [6, 'skipped', 'failed'], [7, 'skipped', 'failed'],
    [8, 'pending', null], [9, 'pending', null], [10, 'pending', null], [11, 'pending', null],
    [12, 'skipped', 'too-many'], [13, 'skipped', 'too-many'], [14, 'skipped', 'too-many'], [15, 'skipped', 'too-many'],
  ]);
  // An image whose link is refused is still one of the ten: 0-2, 4-6 and 8-11 are the ten read.
  assert.equal(files.filter(f => f.state === 'pending' || f.reason === 'failed').length - 1, MAX_IMAGES);
  assert.equal(files.filter(f => f.state === 'skipped').every(f => f.source === null), true, 'a settled attachment keeps no link');
  assert.equal(carriesImage([{ filename: 'a.txt', size: 1, url: link(1), content_type: 'text/plain' }]), false);
  assert.equal(carriesImage([{ filename: 'a.webp', size: 1, url: link(1) }]), true);
});

test('only https links on Discord\'s two attachment hosts are fetched', () => {
  const ok = ['https://cdn.discordapp.com/attachments/1/2/a.png?ex=1', 'https://media.discordapp.net/attachments/1/2/a.png', 'https://CDN.discordapp.com/a.png'];
  const refused = [
    'http://cdn.discordapp.com/a.png', 'https://cdn.discordapp.com:8443/a.png', 'https://user:pw@cdn.discordapp.com/a.png',
    'https://cdn.discordapp.com.evil.example/a.png', 'https://evil.example/cdn.discordapp.com/a.png', 'https://discord.com/api/v10/a.png',
    'https://127.0.0.1/a.png', 'file:///etc/passwd', 'not a url', 'https://images-ext-1.discordapp.net/external/x/a.png',
  ];
  for (const url of ok) assert.ok(attachmentUrl(url), url);
  for (const url of refused) assert.equal(attachmentUrl(url), null, url);
});

test('a kept image is stored under a generated name with its type, length and hash, and its link is gone', () => {
  const { db, images } = fresh();
  arrive(db, '1300000000000000001');
  images.record('1300000000000000001', [
    pendingFile(0, '../../etc/passwd.png'), pendingFile(1, '--output=/tmp/x.jpg'), pendingFile(2, 'a‮gnp.exe'), pendingFile(3, 'gif.gif'),
    { position: 4, name: 'notes.txt', state: 'skipped', reason: 'not-image', source: null, declaredBytes: null },
  ], 1);
  assert.equal(images.pending('1300000000000000001').length, 4);
  assert.ok(images.keep('1300000000000000001', 0, png, 'png', 2));
  assert.ok(images.keep('1300000000000000001', 1, jpeg, 'jpeg', 2));
  assert.ok(images.keep('1300000000000000001', 2, webp, 'webp', 2));
  assert.ok(images.skip('1300000000000000001', 3, 'not-image', 2));
  assert.equal(images.keep('1300000000000000001', 0, jpeg, 'jpeg', 3), false, 'a settled image is never written again');
  const of = images.of('discord:1300000000000000001');
  assert.deepEqual(images.of('1300000000000000001'), of, 'the ledger id and the Discord id read the same images');
  assert.deepEqual(of.map(i => [i.position, i.name, i.state, i.reason, i.file, i.type, i.bytes]), [
    [0, '../../etc/passwd.png', 'stored', null, '1300000000000000001-1.png', 'image/png', png.length],
    [1, '--output=/tmp/x.jpg', 'stored', null, '1300000000000000001-2.jpg', 'image/jpeg', jpeg.length],
    [2, 'agnp.exe', 'stored', null, '1300000000000000001-3.webp', 'image/webp', webp.length],
    [3, 'gif.gif', 'skipped', 'not-image', null, null, null],
    [4, 'notes.txt', 'skipped', 'not-image', null, null, null],
  ]);
  for (const i of of.filter(x => x.file)) assert.match(i.file!, GENERATED_NAME, 'a stored name is generated: the sender\'s name is display text only');
  assert.equal(of[0]!.sha256, createHash('sha256').update(png).digest('hex'));
  assert.deepEqual(sources(db), [], 'no link is kept once its image is settled');
  assert.deepEqual(images.read('1300000000000000001-1.png'), { type: 'image/png', data: Buffer.from(png) });
  for (const name of ['../1300000000000000001-1.png', '1300000000000000001-1.png/..', 'x.png', '']) assert.equal(images.read(name), null);

  // The handoff for slice 2: the stored copies of a routed message, in order, with their bytes.
  const run = images.forRun('discord:1300000000000000001');
  assert.deepEqual(run.map(r => [r.position, r.file, r.type]), [[0, '1300000000000000001-1.png', 'image/png'], [1, '1300000000000000001-2.jpg', 'image/jpeg'], [2, '1300000000000000001-3.webp', 'image/webp']]);
  assert.deepEqual(Buffer.from(run[1]!.data), Buffer.from(jpeg));
  assert.deepEqual([images.of('seed:1'), images.forRun('cli:x'), images.of('1300000000000000001; DROP TABLE x')], [[], [], []], 'seeded and CLI records carry no images');
});

test('the name a sender gave is display text: sealed, one line, and recorded once', () => {
  const { db, images } = fresh();
  arrive(db, '1300000000000000002');
  images.record('1300000000000000002', [pendingFile(0, 'key configured-secret-value\nghp_' + 'a'.repeat(36) + '.png')], 1);
  images.record('1300000000000000002', [pendingFile(0, 'second delivery.png')], 1);
  const of = images.of('1300000000000000002');
  assert.equal(of.length, 1, 'a second record of the same attachment changes nothing');
  assert.equal(of[0]!.name, 'key [redacted] [redacted].png');
});

test('a link is kept only while its image waits: the database refuses any other state with one', () => {
  const { db, images } = fresh();
  arrive(db, '1300000000000000003');
  images.record('1300000000000000003', [pendingFile(0), pendingFile(1)], 1);
  images.keep('1300000000000000003', 0, png, 'png', 2);
  assert.throws(() => db.prepare("UPDATE intake_images SET source='https://cdn.discordapp.com/x?hm=1' WHERE position=0").run(), /CHECK/);
  assert.throws(() => db.prepare("UPDATE intake_images SET state='skipped' WHERE position=1").run(), /CHECK/, 'settled without dropping its link');
  assert.throws(() => db.prepare("UPDATE intake_images SET state='stored', source=NULL WHERE position=1").run(), /CHECK/, 'stored without its file, type, length and hash');
  assert.throws(() => db.prepare("UPDATE intake_images SET state='lost' WHERE position=1").run(), /CHECK/);
});

test('whatever settles a message settles its waiting images unread and drops their links', () => {
  for (const state of ['replied', 'asked', 'refused', 'ignored', 'failed', 'gave-up', 'paused']) {
    const { db, images } = fresh();
    arrive(db, '1300000000000000004');
    images.record('1300000000000000004', [pendingFile(0), pendingFile(1)], 1);
    images.keep('1300000000000000004', 0, png, 'png', 2);
    db.prepare("UPDATE bot_messages SET state='handling' WHERE id=?").run('1300000000000000004');
    assert.equal(sources(db).length, 1, 'handling keeps the link of the image still to fetch');
    settle(db, '1300000000000000004', state, 5);
    assert.deepEqual(images.of('1300000000000000004').map(i => [i.state, i.reason]), [['stored', null], ['skipped', 'unread']], state);
    assert.deepEqual(sources(db), [], state);
  }
});

test('the store stays under its bound: copies no kept message names go first, then the oldest; a waiting message keeps its own', () => {
  const size = png.length;
  const { db, images } = fresh(size * 3);
  const put = (id: string, at: number, count = 1) => {
    arrive(db, id, at);
    images.record(id, Array.from({ length: count }, (_, i) => pendingFile(i)), at);
    for (let i = 0; i < count; i++) images.keep(id, i, png, 'png', at);
  };
  const ledger = (id: string) => db.prepare(`INSERT INTO intake_messages(id,source,channel,text,created_at,parse,outcome,version) VALUES(?, 'discord', 'factory', 't', 1, '{}', '{}', 1)`).run(`discord:${id}`);
  put('1300000000000000010', 10); settle(db, '1300000000000000010'); ledger('1300000000000000010'); // oldest, kept by the ledger
  put('1300000000000000011', 20); settle(db, '1300000000000000011'); // newer, named by nothing kept
  put('1300000000000000012', 30); settle(db, '1300000000000000012'); ledger('1300000000000000012');
  assert.equal(images.prune(40), 0, 'at the bound nothing goes');
  put('1300000000000000013', 40, 2); // still waiting to be handled: never removed
  assert.equal(images.usage().bytes, size * 5);
  assert.equal(images.prune(50), 2);
  const state = (id: string) => images.of(id).map(i => [i.state, i.reason, i.file !== null]);
  assert.deepEqual(state('1300000000000000011'), [['removed', 'retention', true]], 'unreferenced goes first, though newer');
  assert.deepEqual(state('1300000000000000010'), [['removed', 'retention', true]], 'then the oldest kept one');
  assert.deepEqual(state('1300000000000000012'), [['stored', null, true]]);
  assert.deepEqual(state('1300000000000000013'), [['stored', null, true], ['stored', null, true]]);
  assert.equal(images.read('1300000000000000011-1.png'), null, 'a removed copy has no bytes');
  assert.equal((db.prepare('SELECT count(*) AS n FROM intake_image_data').get() as { n: number }).n, 3);
  assert.deepEqual(images.usage(), { stored: 3, bytes: size * 3, budget: size * 3 });
  assert.deepEqual(images.forRun('1300000000000000010'), [], 'a run gets no removed copy');
  // A removed copy is still counted as an image the message carried, and is named as removed.
  assert.equal(images.of('1300000000000000010')[0]!.sha256, createHash('sha256').update(png).digest('hex'));
});
