/**
 * The image store on its own (`src/intake/images.ts`): what is kept of each attachment, what is
 * never kept, and the bound on what is kept.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import Database from 'better-sqlite3';
import { admitFiles, attachmentUrl, carriesFile, hasPathCharacters } from '../src/bot/attachments.ts';
import { migrateLocal, type Db } from '../src/db.ts';
import { createImageStore, GENERATED_NAME, imageInfo, MAX_IMAGES, sniff, type ImageInfo } from '../src/intake/images.ts';
import { createQueue } from '../src/ui/loads.ts';
import { gif, gifWith, jpeg, png, pngOf, webpLossless, webpLossy, webpExtended } from './fakes/images.ts';
import { sealer } from './fakes/seal.ts';

const link = (n: number) => `https://cdn.discordapp.com/attachments/1/${n}/f.png?ex=1&is=2&hm=${'ab'.repeat(32)}&`;
const info = (b: Uint8Array): ImageInfo => imageInfo(b)!;

function fresh(budget?: number) {
  const db = new Database(':memory:') as unknown as Db;
  migrateLocal(db);
  return { db, images: createImageStore(db, sealer([], ['configured-secret-value']), budget === undefined ? {} : { budget }) };
}
const pendingFile = (position: number, name = `shot-${position}.png`) => ({ position, name, state: 'pending' as const, reason: null });
/** A message as the bot records it on arrival, waiting to be handled. */
const arrive = (db: Db, id: string, at = 1) =>
  db.prepare("INSERT INTO bot_messages(id,discord_channel_id,author_id,state,created_at,updated_at) VALUES(?,?,?,?,?,?)").run(id, '1', '2', 'queued', at, at);
const settle = (db: Db, id: string, state = 'replied', at = 2) => db.prepare('UPDATE bot_messages SET state=?, updated_at=? WHERE id=?').run(state, at, id);
/** The learning ledger records it: the Learning page, a replay or a run may read its images. */
const ledger = (db: Db, id: string) => db.prepare(`INSERT INTO intake_messages(id,source,channel,text,created_at,parse,outcome,version) VALUES(?, 'discord', 'factory', 't', 1, '{}', '{}', 1)`).run(`discord:${id}`);
/** Every value in every table, as text: what a secret must never be found in. */
const everything = (db: Db) => JSON.stringify((db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all() as { name: string }[])
  .map(t => db.prepare(`SELECT * FROM "${t.name}"`).all()), (_k, v: unknown) => (v instanceof Uint8Array ? Buffer.from(v).toString('latin1') : v));

test('an image type is decided from its first bytes, and its size in pixels from its header, whatever the file is called', () => {
  assert.deepEqual([png, jpeg, gif, webpLossy, webpLossless, webpExtended].map(sniff), ['png', 'jpeg', 'gif', 'webp', 'webp', 'webp']);
  assert.deepEqual([png, jpeg, gif, webpLossy, webpLossless, webpExtended].map(b => { const i = imageInfo(b)!; return [i.kind, i.width, i.height]; }), [
    ['png', 4, 3], ['jpeg', 640, 480], ['gif', 2, 1], ['webp', 300, 200], ['webp', 300, 200], ['webp', 3000, 2000],
  ]);
  const notImages = ['<!doctype html><html>', '#!/bin/sh\nrm -rf /', 'MZ\x90\x00', '\x7fELF\x02\x01', '%PDF-1.7', 'RIFF\x00\x00\x00\x00WAVEfmt ', '']
    .map(t => new TextEncoder().encode(t));
  for (const bytes of notImages) assert.equal(sniff(bytes), null);
  assert.equal(sniff(png.subarray(0, 7)), null, 'a cut-off signature is not an image');
  assert.equal(imageInfo(png.subarray(0, 20)), null, 'a signature with no header is not an image');
  assert.equal(imageInfo(Uint8Array.from([0xff, 0xd8, 0xff, 0xe0, 0, 4, 0, 0, 0xff, 0xd9])), null, 'a JPEG with no frame header is not an image');
  assert.equal(imageInfo(pngOf(0, 10)), null, 'a header that says zero pixels is not an image');
});

test('a GIF measures as the canvas a decoder allocates: a frame bigger than its screen, or placed outside it, grows it', () => {
  // Read 2, finding 1: the logical screen alone let a 10×10 GIF carry a 529-megapixel first frame.
  const measure = (b: Uint8Array) => { const i = imageInfo(b); return i && [i.width, i.height]; };
  const frame = (left: number, top: number, width: number, height: number) => ({ left, top, width, height });
  assert.deepEqual(measure(gifWith([10, 10], [frame(0, 0, 23000, 23000)])), [23000, 23000], 'a first frame bigger than the screen');
  assert.deepEqual(measure(gifWith([10, 10], [frame(30000, 30000, 1, 1)])), [30001, 30001], 'a frame placed outside the screen');
  assert.deepEqual(measure(gifWith([10, 10], [frame(20000, 0, 0, 0)])), [20010, 10], 'a frame of no size takes the screen\'s, at its place');
  assert.deepEqual(measure(gifWith([0, 0], [frame(0, 0, 5, 4)])), [5, 4], 'a screen of no size takes its frame\'s');
  assert.deepEqual(measure(gifWith([100, 50], [frame(0, 0, 100, 50), frame(10, 10, 20, 20), frame(0, 0, 9000, 9000)], { extensions: true })), [9000, 9000], 'every frame counts, past extensions');
  assert.deepEqual(measure(gifWith([100, 50], [{ ...frame(0, 0, 100, 50), table: true }, { ...frame(0, 0, 8000, 8000), table: true }])), [8000, 8000], 'past local colour tables');
  // A frame inside the screen leaves it as it is: an ordinary animation measures as its screen.
  assert.deepEqual(measure(gifWith([640, 480], [frame(0, 0, 640, 480), frame(100, 100, 50, 50)], { extensions: true })), [640, 480]);
  // Only the bytes received are read: a descriptor cut off is not counted; one whose image data is cut off is.
  const two = gifWith([10, 10], [frame(0, 0, 10, 10), frame(0, 0, 9000, 9000)]);
  assert.deepEqual(measure(two.subarray(0, two.length - 1 - 5 - 1 - 4)), [10, 10], 'the second descriptor is cut off');
  assert.deepEqual(measure(two.subarray(0, two.length - 3)), [9000, 9000], 'the second frame\'s data is cut off');
  assert.equal(imageInfo(gifWith([10, 10], [])), null, 'a GIF with no frame has nothing to decode');
  assert.equal(imageInfo(gifWith([10, 10], [frame(0, 0, 10, 10)]).subarray(0, 12)), null, 'nor one cut off in its screen descriptor');
});

test('on arrival every attachment is recorded in order, its declared type and size deciding nothing; the eleventh and later are settled and named', () => {
  const files = Array.from({ length: 12 }, (_, i) => ({ filename: `shot-${i}.png`, size: 10, url: link(i), content_type: 'image/png' }));
  files[1] = { filename: 'notes.txt', size: 10, url: link(1), content_type: 'text/plain' };
  files[2] = { filename: 'huge.png', size: 900 * 1024 * 1024, url: link(2), content_type: 'application/octet-stream' };
  files[3] = { ...files[3]!, url: 'http://cdn.discordapp.com/attachments/1/2/odd.png' };
  files[4] = { ...files[4]!, url: 'https://evil.example/attachments/1/2/x.png' };
  const { files: recorded, links } = admitFiles([...files.slice(0, 5), { url: link(92) }, ...files.slice(5, 11)]);
  assert.deepEqual(recorded.map(f => [f.position, f.state, f.reason]), [
    [0, 'pending', null], [1, 'pending', null], [2, 'pending', null], [3, 'skipped', 'failed'], [4, 'skipped', 'failed'],
    [5, 'skipped', 'failed'], [6, 'pending', null], [7, 'pending', null], [8, 'pending', null], [9, 'pending', null],
    [10, 'skipped', 'too-many'], [11, 'skipped', 'too-many'],
  ]);
  assert.equal(recorded.length - MAX_IMAGES, 2);
  assert.deepEqual([...links.keys()], [0, 1, 2, 6, 7, 8, 9], 'a link is handed over only for an attachment that waits');
  assert.ok(recorded.every(f => !Object.values(f).some(v => typeof v === 'string' && v.includes('hm='))), 'what is recorded carries no link');
  assert.equal(carriesFile([{ filename: 'a.txt', size: 1, url: link(1), content_type: 'text/plain' }]), true, 'any file is read: its bytes decide');
  assert.equal(carriesFile([]), false);
});

test('an attachment whose name has path characters is refused unfetched, whatever its bytes', () => {
  for (const name of ['../fixture.png', 'a/b.png', 'C:\\Users\\x.png', 'shot\u0000.png', 'line\nbreak.png', '..', '.', ' .. ']) assert.ok(hasPathCharacters(name), JSON.stringify(name));
  for (const name of ['Screenshot 2026-12-02 at 10.30.00.png', 'my..png', '-rf.png', 'naïve 截图.png', '.hidden.png']) assert.equal(hasPathCharacters(name), false, name);
  const { files, links } = admitFiles([{ filename: '../fixture.png', size: png.length, url: link(1), content_type: 'image/png' }]);
  assert.deepEqual(files, [{ position: 0, name: '../fixture.png', state: 'skipped', reason: 'bad-name' }]);
  assert.equal(links.size, 0);
});

test('only https links on Discord\'s two attachment hosts are fetched', () => {
  const ok = ['https://cdn.discordapp.com/attachments/1/2/a.png?ex=1', 'https://media.discordapp.net/attachments/1/2/a.png', 'https://CDN.discordapp.com/a.png', 'https://cdn.discordapp.com:443/a.png'];
  const refused = [
    'http://cdn.discordapp.com/a.png', 'https://cdn.discordapp.com:8443/a.png', 'https://user:pw@cdn.discordapp.com/a.png',
    'https://cdn.discordapp.com.evil.example/a.png', 'https://evil.example/cdn.discordapp.com/a.png', 'https://discord.com/api/v10/a.png',
    'https://127.0.0.1/a.png', 'file:///etc/passwd', 'not a url', 'https://images-ext-1.discordapp.net/external/x/a.png', 'https://cdn.discordapp.com./a.png',
  ];
  for (const url of ok) assert.ok(attachmentUrl(url), url);
  for (const url of refused) assert.equal(attachmentUrl(url), null, url);
});

test('a kept image is stored under a generated name with its type, length, size and hash', () => {
  const { db, images } = fresh();
  arrive(db, '1300000000000000001');
  images.record('1300000000000000001', [
    pendingFile(0, 'one.png'), pendingFile(1, '--output=x.jpg'), pendingFile(2, 'a\u202egnp.exe'), pendingFile(3, 'gif.gif'),
    { position: 4, name: 'later.png', state: 'skipped', reason: 'too-many' },
  ], 1);
  assert.deepEqual(images.pending('1300000000000000001'), [0, 1, 2, 3]);
  assert.equal(images.waiting(), 4);
  assert.equal(images.keep('1300000000000000001', 0, png, info(png), 2), 'stored');
  assert.equal(images.keep('1300000000000000001', 1, jpeg, info(jpeg), 2), 'stored');
  assert.equal(images.keep('1300000000000000001', 2, webpLossy, info(webpLossy), 2), 'stored');
  assert.ok(images.skip('1300000000000000001', 3, 'not-image', 2));
  assert.equal(images.keep('1300000000000000001', 0, jpeg, info(jpeg), 3), null, 'a settled image is never written again');
  const of = images.of('discord:1300000000000000001');
  assert.deepEqual(images.of('1300000000000000001'), of, 'the ledger id and the Discord id read the same images');
  assert.deepEqual(of.map(i => [i.position, i.name, i.state, i.reason, i.file, i.type, i.bytes, i.width, i.height]), [
    [0, 'one.png', 'stored', null, '1300000000000000001-1.png', 'image/png', png.length, 4, 3],
    [1, '--output=x.jpg', 'stored', null, '1300000000000000001-2.jpg', 'image/jpeg', jpeg.length, 640, 480],
    [2, 'agnp.exe', 'stored', null, '1300000000000000001-3.webp', 'image/webp', webpLossy.length, 300, 200],
    [3, 'gif.gif', 'skipped', 'not-image', null, null, null, null, null],
    [4, 'later.png', 'skipped', 'too-many', null, null, null, null, null],
  ]);
  for (const i of of.filter(x => x.file)) assert.match(i.file!, GENERATED_NAME, 'a stored name is generated: the sender\'s name is display text only');
  assert.equal(of[0]!.sha256, createHash('sha256').update(png).digest('hex'));
  assert.deepEqual(images.read('1300000000000000001-1.png'), { type: 'image/png', data: Buffer.from(png) });
  for (const name of ['../1300000000000000001-1.png', '1300000000000000001-1.png/..', 'x.png', '']) assert.equal(images.read(name), null);

  // The handoff for slice 2: the stored copies of a routed message, in order, with their bytes.
  const run = images.forRun('discord:1300000000000000001');
  assert.deepEqual(run.map(r => [r.position, r.file, r.type, r.width, r.height]), [
    [0, '1300000000000000001-1.png', 'image/png', 4, 3], [1, '1300000000000000001-2.jpg', 'image/jpeg', 640, 480], [2, '1300000000000000001-3.webp', 'image/webp', 300, 200],
  ]);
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

test('the database has nowhere to keep an attachment link, and refuses a copy without its type, length, size and hash', () => {
  const { db, images } = fresh();
  arrive(db, '1300000000000000003');
  const columns = (db.prepare('PRAGMA table_info(intake_images)').all() as { name: string }[]).map(c => c.name);
  assert.deepEqual(columns, ['message_id', 'position', 'name', 'state', 'reason', 'file', 'type', 'bytes', 'width', 'height', 'sha256', 'created_at', 'updated_at']);
  assert.throws(() => db.prepare("INSERT INTO intake_images(message_id,position,name,state,source,created_at,updated_at) VALUES('1',0,'a','pending','https://cdn.discordapp.com/x?hm=1',1,1)").run(), /source/);
  images.record('1300000000000000003', [pendingFile(0), pendingFile(1)], 1);
  images.keep('1300000000000000003', 0, png, info(png), 2);
  assert.throws(() => db.prepare("UPDATE intake_images SET state='stored' WHERE position=1").run(), /CHECK/, 'stored without its file, type, length, size and hash');
  assert.throws(() => db.prepare("UPDATE intake_images SET width=NULL WHERE position=0").run(), /CHECK/);
  assert.throws(() => db.prepare("UPDATE intake_images SET state='lost' WHERE position=1").run(), /CHECK/);
});

test('whatever settles a message settles its waiting images unread', () => {
  for (const state of ['replied', 'asked', 'refused', 'ignored', 'failed', 'paused']) {
    const { db, images } = fresh();
    arrive(db, '1300000000000000004');
    images.record('1300000000000000004', [pendingFile(0), pendingFile(1)], 1);
    images.keep('1300000000000000004', 0, png, info(png), 2);
    db.prepare("UPDATE bot_messages SET state='handling' WHERE id=?").run('1300000000000000004');
    assert.deepEqual(images.pending('1300000000000000004'), [1], 'handling settles nothing');
    settle(db, '1300000000000000004', state, 5);
    assert.deepEqual(images.of('1300000000000000004').map(i => [i.state, i.reason]), [['stored', null], ['skipped', 'unread']], state);
  }
});

test('the bound holds after every write: a new copy makes its own room, oldest settled copies first, and a waiting message keeps its own', () => {
  const size = png.length;
  const { db, images } = fresh(size * 3);
  const put = (id: string, at: number, count = 1) => {
    arrive(db, id, at);
    images.record(id, Array.from({ length: count }, (_, i) => pendingFile(i)), at);
    return Array.from({ length: count }, (_, i) => images.keep(id, i, png, info(png), at));
  };
  put('1300000000000000010', 10); settle(db, '1300000000000000010'); ledger(db, '1300000000000000010');
  put('1300000000000000011', 20); settle(db, '1300000000000000011'); ledger(db, '1300000000000000011');
  put('1300000000000000012', 30); settle(db, '1300000000000000012'); ledger(db, '1300000000000000012');
  assert.deepEqual(images.usage(), { stored: 3, bytes: size * 3, budget: size * 3 }, 'at the bound nothing went');
  // Nothing calls a prune: the write itself made room, so a crash right after it leaves the store under its bound.
  assert.deepEqual(put('1300000000000000013', 40, 2), ['stored', 'stored']);
  assert.ok(images.usage().bytes <= size * 3, `${images.usage().bytes} bytes stored`);
  const state = (id: string) => images.of(id).map(i => [i.state, i.reason]);
  assert.deepEqual([state('1300000000000000010'), state('1300000000000000011'), state('1300000000000000012')], [[['removed', 'retention']], [['removed', 'retention']], [['stored', null]]]);
  assert.equal(images.read('1300000000000000010-1.png'), null, 'a removed copy has no bytes');
  // Only copies of a message still waiting are left, and they are not removed to make room: the next one is skipped.
  settle(db, '1300000000000000012'); // already settled; its copy is the one removable
  assert.equal(put('1300000000000000014', 50)[0], 'stored', 'the last settled copy made room');
  assert.equal(put('1300000000000000015', 60)[0], 'no-room', 'no copy may go for it');
  assert.deepEqual(state('1300000000000000015'), [['skipped', 'no-room']]);
  assert.deepEqual(state('1300000000000000013'), [['stored', null], ['stored', null]], 'a waiting message keeps its own');
  assert.ok(images.usage().bytes <= size * 3);
});

test('the file itself stays near the bound, with no incremental vacuum, over many messages', () => {
  const chunk = new Uint8Array(64 * 1024);
  chunk.set(png);
  const budget = 4 * chunk.length;
  const { db, images } = fresh(budget);
  assert.equal((db.pragma('auto_vacuum', { simple: true }) as number), 0, 'this file has no auto-vacuum, like an older plugin database');
  for (let n = 0; n < 40; n++) {
    const id = String(1300000000000001000n + BigInt(n));
    arrive(db, id, n);
    images.record(id, [pendingFile(0)], n);
    assert.equal(images.keep(id, 0, chunk, info(png), n), 'stored');
    settle(db, id, 'replied', n);
    ledger(db, id);
  }
  const pageSize = db.pragma('page_size', { simple: true }) as number;
  const pages = db.pragma('page_count', { simple: true }) as number;
  assert.ok(images.usage().bytes <= budget);
  assert.ok(pages * pageSize <= budget + 512 * 1024, `the file is ${pages * pageSize} bytes for a ${budget}-byte bound`);
});

test('the rows and copies of a message nothing can read again go: settled and not in the learning ledger', () => {
  const { db, images } = fresh();
  const put = (id: string) => { arrive(db, id); images.record(id, [pendingFile(0), pendingFile(1)], 1); images.keep(id, 0, png, info(png), 1); };
  put('1300000000000000020'); settle(db, '1300000000000000020', 'replied'); ledger(db, '1300000000000000020'); // read by the Learning page
  put('1300000000000000021'); settle(db, '1300000000000000021', 'paused'); // settled quietly: nothing reads it again
  put('1300000000000000022'); settle(db, '1300000000000000022', 'failed');
  put('1300000000000000023'); // still waiting
  assert.equal(images.tidy(), 2);
  assert.deepEqual(['20', '21', '22', '23'].map(n => images.of(`13000000000000000${n}`).length), [2, 0, 0, 2]);
  assert.deepEqual((db.prepare('SELECT file FROM intake_image_data ORDER BY file').all() as { file: string }[]).map(r => r.file), ['1300000000000000020-1.png', '1300000000000000023-1.png']);
  assert.equal(images.tidy(), 0);
});

test('no table ever holds a link: what the store keeps is what the bot recorded, never the link it fetched', () => {
  const { db, images } = fresh();
  arrive(db, '1300000000000000030');
  const { files } = admitFiles([{ filename: 'a.png', size: 1, url: link(7), content_type: 'image/png' }]);
  images.record('1300000000000000030', files, 1);
  assert.ok(!everything(db).includes('hm='), 'a waiting image keeps no link');
  images.keep('1300000000000000030', 0, png, info(png), 2);
  assert.ok(!everything(db).includes('hm='));
});

test('the Learning page reads stored images one at a time, and drops a read nobody waits for', async () => {
  const q = createQueue(1);
  let active = 0;
  let most = 0;
  const order: number[] = [];
  const task = (n: number) => async () => { active++; most = Math.max(most, active); await new Promise(r => setTimeout(r, 3)); order.push(n); active--; return n; };
  const gone = new AbortController();
  const runs = [q.run(task(1)), q.run(task(2), gone.signal), q.run(task(3))];
  gone.abort();
  const results = await Promise.allSettled(runs);
  assert.equal(most, 1, 'never two at once');
  assert.deepEqual(order, [1, 3]);
  assert.deepEqual(results.map(r => r.status), ['fulfilled', 'rejected', 'fulfilled']);
});
