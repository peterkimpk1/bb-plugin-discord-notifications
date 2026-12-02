/**
 * Image attachments on a Discord request (NM-3460): downloaded at intake from Discord's own hosts
 * only, kept in the plugin's database, named in the reply when skipped, and read back from the
 * stored copy by everything that looks at a past message. On a fake host, a fake gateway and a fake
 * Discord HTTP side: no test talks to Discord.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createFakePluginHost } from '@get-bb/plugin-sdk/testing';
import { encodePng } from '../src/discord/png.ts';
import type { DiscordCall } from './fakes/discord.ts';
import { AK, CH, hostSetup, JEV_KEY, PETER, STRANGER, until, type Host } from './fakes/host.ts';

const setup = hostSetup(createFakePluginHost as never);

const png = encodePng(4, 3, new Uint8Array(36).fill(90));
const jpeg = Uint8Array.from([0xff, 0xd8, 0xff, 0xe0, 0, 16, 0x4a, 0x46, 0x49, 0x46, 0, 1, 1, 0, 0, 1]);
const gif = new TextEncoder().encode('GIF89a\x01\x00\x01\x00\x80\x00\x00\xff\xff\xff\x00\x00\x00;');
const webp = new TextEncoder().encode('RIFF\x1a\x00\x00\x00WEBPVP8L\x0d\x00\x00\x00\x2f\x00\x00\x00');
const MIB = 1024 * 1024;
/** The signature half of every link: it must never be seen again once the download is over. */
const HM = 'c0ffee'.repeat(10) + 'beef';
const sha = (b: Uint8Array) => createHash('sha256').update(b).digest('hex');

let ids = 0;
/** One attachment as Discord sends it, signed, and what the fake CDN serves for it (`null`: nothing, so 404). */
function attach(t: Host, filename: string, serve: Uint8Array | ((call: DiscordCall) => Response) | null, over: Record<string, unknown> = {}) {
  const id = String(1400000000000000000n + BigInt(++ids));
  const path = `/attachments/${CH}/${id}/file`;
  if (serve) t.http.cdn.set(path, serve);
  const size = serve instanceof Uint8Array ? serve.length : 1000;
  return {
    id, filename, size, content_type: 'image/png', width: 4, height: 3,
    url: `https://cdn.discordapp.com${path}?ex=6750a1b2&is=674f5032&hm=${HM}&`,
    proxy_url: `https://media.discordapp.net${path}?ex=6750a1b2&is=674f5032&hm=${HM}&`,
    ...over,
  };
}
/** The path the fake CDN saw for an attachment. */
const pathOf = (a: { url: string }) => new URL(a.url).pathname;

interface ImageRow { message_id: string; position: number; name: string; state: string; reason: string | null; source: string | null; file: string | null; type: string | null; bytes: number | null; sha256: string | null }
const imagesOf = (t: Host, id: string) => t.rows<ImageRow>('SELECT * FROM intake_images WHERE message_id=? ORDER BY position', id);
const messageRow = (t: Host, id: string) => t.rows<{ state: string; detail: string | null; claim: string | null }>('SELECT state, detail, claim FROM bot_messages WHERE id=?', id)[0];
/** Every row of every table, except the image bytes themselves: what a secret must never be found in. */
function everything(t: Host): string {
  const tables = t.rows<{ name: string }>("SELECT name FROM sqlite_master WHERE type='table' AND name NOT IN ('intake_image_data')").map(r => r.name);
  return JSON.stringify(tables.map(name => t.rows(`SELECT * FROM "${name}"`)));
}
/** A response the test finishes when it chooses, whatever happens to the request's signal. */
function later() {
  let finish!: (r: Response) => void;
  const response = new Promise<Response>(resolve => { finish = resolve; });
  return { response, finish };
}
/** A body that keeps sending 64 KiB chunks and reports how much was pulled and whether it was cut. */
function endless(declared: number | null) {
  const seen = { pulled: 0, cancelled: false };
  const chunk = new Uint8Array(64 * 1024);
  chunk.set(png.subarray(0, 8));
  const body = new ReadableStream<Uint8Array>({
    pull(controller) { seen.pulled += chunk.length; controller.enqueue(chunk.slice()); },
    cancel() { seen.cancelled = true; },
  }, { highWaterMark: 0 });
  return { seen, response: () => new Response(body, { status: 200, headers: declared === null ? {} : { 'content-length': String(declared) } }) };
}
const jevAnswer = () => Response.json({ model: 'jev-1.14.0', answers: {
  work: { type: 'choice', choice: 'chore', confidence: 0.9, probabilities: { chore: 0.9, 'ui-small': 0.1 } },
  intent: { type: 'choice', choice: 'request', confidence: 0.95, probabilities: { request: 0.95, question: 0.03, chatter: 0.02 } },
  needs_decision: { type: 'noul', noul: 0.05 }, production: { type: 'noul', noul: 0.01 },
}, usage: { input_tokens: 40, output_tokens: 0 } });

test('a PNG, JPEG, WebP and GIF are downloaded at intake and kept under generated names; the classifier is told how many', async () => {
  const t = await setup({ typesafeApiKey: JEV_KEY });
  try {
    t.http.control.respond = call => (call.path === '/v1/systemone' ? jevAnswer() : undefined);
    const files = [attach(t, 'one.png', png), attach(t, 'two.jpg', jpeg, { content_type: 'image/jpeg' }), attach(t, 'three.webp', webp, { content_type: 'image/webp' }), attach(t, 'four.gif', gif, { content_type: 'image/gif' })];
    const m = t.send({ content: 'Tidy up the old promo code paths', attachments: files });
    await until(() => t.repliesIn(m).length === 1);
    assert.deepEqual(imagesOf(t, m).map(r => [r.position, r.name, r.state, r.file, r.type, r.bytes, r.sha256]), [
      [0, 'one.png', 'stored', `${m}-1.png`, 'image/png', png.length, sha(png)],
      [1, 'two.jpg', 'stored', `${m}-2.jpg`, 'image/jpeg', jpeg.length, sha(jpeg)],
      [2, 'three.webp', 'stored', `${m}-3.webp`, 'image/webp', webp.length, sha(webp)],
      [3, 'four.gif', 'stored', `${m}-4.gif`, 'image/gif', gif.length, sha(gif)],
    ]);
    const data = t.rows<{ file: string; data: Uint8Array }>('SELECT file, data FROM intake_image_data ORDER BY file');
    assert.deepEqual(data.map(d => [d.file, sha(d.data)]), [[`${m}-1.png`, sha(png)], [`${m}-2.jpg`, sha(jpeg)], [`${m}-3.webp`, sha(webp)], [`${m}-4.gif`, sha(gif)]]);

    const downloads = t.http.downloads();
    assert.deepEqual(downloads.map(c => [c.host, c.path, c.redirect, c.auth]), files.map(f => ['cdn.discordapp.com', pathOf(f), 'manual', null]), 'one request each, to the link Discord gave, with no bot token');
    const jev = t.http.calls.filter(c => c.path === '/v1/systemone');
    assert.equal(jev.length, 1);
    assert.equal((jev[0]!.body as { state: { attached_images?: number } }).state.attached_images, 4, 'Jev is told how many images came; it is sent none');
    assert.ok(!JSON.stringify(jev[0]!.body).includes('cdn.discordapp.com'));
    const [reply] = t.repliesIn(m);
    assert.match(reply!, /Route: chore → chores-reviews/);
    assert.doesNotMatch(reply!, /Skipped/);
    assert.match(messageRow(t, m)!.detail!, /images: 4 kept$/);
    const status = await t.status() as unknown as { intake: { images: { stored: number; bytes: number; budget: number } } };
    assert.deepEqual(status.intake.images, { stored: 4, bytes: png.length + jpeg.length + webp.length + gif.length, budget: 512 * MIB });
  } finally { await t.stop(); }
});

test('a skipped file is named in the thread with the reason in plain words; its name can neither ping nor move the reply', async () => {
  const t = await setup({ intakeImageMaxMiB: 1 });
  try {
    const stream = endless(null);
    const files = [
      attach(t, 'kept.png', png),
      attach(t, 'declared-big.png', null, { size: 2 * MIB }),
      attach(t, 'streamed-big.png', stream.response, { size: 1000 }),
      attach(t, 'says-big.png', () => new Response(png.slice(), { headers: { 'content-length': String(3 * MIB) } })),
      attach(t, 'not-really.png', new TextEncoder().encode('<!doctype html><script>alert(1)</script>')),
      attach(t, 'gone.png', null),
      attach(t, 'notes.txt', png, { content_type: 'text/plain' }),
      attach(t, '@everyone <@222222222222222222> <#123456789012345678> `x` [click](https://evil.example)\n<@&1>.png', null),
      attach(t, `${'../'.repeat(30)}etc/passwd.png`, null),
    ];
    const m = t.send({ content: 'Fix the dated marketing test #chore', attachments: files });
    await until(() => t.repliesIn(m).length === 1);
    const reply = t.repliesIn(m)[0]!;
    assert.match(reply, /^\*\*Dry run\.\*\*[\s\S]*Route: chore → chores-reviews/, 'the route is still the reply');
    const listed = reply.slice(reply.indexOf('**Skipped 8 files:**'));
    assert.ok(listed.startsWith('**Skipped 8 files:**'), reply);
    const lines = listed.split('\n').slice(1).filter(Boolean);
    assert.equal(lines.length, 8);
    assert.deepEqual(lines.slice(0, 6), [
      '- `declared-big.png`: too large (the limit is 1 MiB)',
      '- `streamed-big.png`: too large (the limit is 1 MiB)',
      '- `says-big.png`: too large (the limit is 1 MiB)',
      '- `not-really.png`: not an image type (PNG, JPEG, WebP or GIF)',
      '- `gone.png`: download failed',
      '- `notes.txt`: not an image type (PNG, JPEG, WebP or GIF)',
    ]);
    // The hostile name: shown as code, every mention made inert, the link only text.
    assert.match(lines[6]!, /^- `.*`: download failed$/);
    assert.ok(!/<@&?\d+>|<#\d+>|@everyone/.test(lines[6]!), lines[6]);
    assert.match(lines[7]!, /^- `[./]{79}…`: download failed$/, 'a long name is cut to one short line');
    const body = t.http.replies()[0]!.body;
    assert.deepEqual(body.allowed_mentions, { parse: [], users: [] }, 'no reply can ping');
    assert.deepEqual(t.http.replies().map(r => r.thread), [m], 'the reply goes to the thread under the message, as any reply does');
    assert.deepEqual(t.http.threads().map(c => c.path), [`/channels/${CH}/messages/${m}/threads`]);

    // The size limit is on the bytes received: the endless body was cut as it passed 1 MiB.
    assert.equal(stream.seen.cancelled, true, 'the transfer was cut');
    assert.ok(stream.seen.pulled <= MIB + 2 * 64 * 1024, `pulled ${stream.seen.pulled} bytes`);
    const fetched = t.http.downloads().map(c => c.path);
    for (const unread of [files[1]!, files[6]!]) assert.ok(!fetched.includes(pathOf(unread)), 'a file declared too large or not an image is never requested');
    assert.deepEqual(imagesOf(t, m).map(r => [r.state, r.reason]), [
      ['stored', null], ['skipped', 'too-large'], ['skipped', 'too-large'], ['skipped', 'too-large'], ['skipped', 'not-image'],
      ['skipped', 'failed'], ['skipped', 'not-image'], ['skipped', 'failed'], ['skipped', 'failed'],
    ]);
    assert.equal(t.rows('SELECT file FROM intake_image_data').length, 1, 'only the image kept has bytes');
  } finally { await t.stop(); }
});

test('an eleventh image is not downloaded and is named; ten are kept', async () => {
  const t = await setup();
  try {
    const files = Array.from({ length: 12 }, (_, i) => attach(t, `shot-${i + 1}.png`, png));
    const m = t.send({ content: 'Fix the dated marketing test #chore', attachments: files });
    await until(() => t.repliesIn(m).length === 1);
    assert.equal(t.http.downloads().length, 10);
    assert.deepEqual(imagesOf(t, m).map(r => r.state), [...Array(10).fill('stored'), 'skipped', 'skipped']);
    assert.match(t.repliesIn(m)[0]!, /\*\*Skipped 2 files:\*\*\n+- `shot-11\.png`: more than 10 images in one message\n- `shot-12\.png`: more than 10 images in one message$/);
  } finally { await t.stop(); }
});

test('a download goes only to Discord\'s attachment hosts over https: a redirect anywhere else is refused', async () => {
  const t = await setup();
  try {
    const to = (location: string) => () => new Response(null, { status: 302, headers: { location } });
    const real = attach(t, 'real.png', png);
    const loopPath = `/attachments/${CH}/loop/file`;
    t.http.cdn.set(loopPath, to(`https://cdn.discordapp.com${loopPath}`));
    const files = [
      attach(t, 'plain-http.png', png, { url: `http://cdn.discordapp.com/attachments/${CH}/1/file?hm=${HM}` }),
      attach(t, 'other-host.png', png, { url: `https://images.example/attachments/${CH}/1/file?hm=${HM}` }),
      attach(t, 'lookalike.png', png, { url: `https://cdn.discordapp.com.example.net/attachments/${CH}/1/file?hm=${HM}` }),
      attach(t, 'port.png', png, { url: `https://cdn.discordapp.com:444/attachments/${CH}/1/file?hm=${HM}` }),
      attach(t, 'off-host.png', to('https://images.example/steal.png')),
      attach(t, 'to-http.png', to(`http://media.discordapp.net${pathOf(real)}`)),
      attach(t, 'to-local.png', to('https://127.0.0.1/x.png')),
      attach(t, 'loop.png', to(`https://cdn.discordapp.com${loopPath}`)),
      attach(t, 'to-media.png', to(`https://media.discordapp.net${pathOf(real)}?ex=1&is=2&hm=${HM}`)),
    ];
    const m = t.send({ content: 'Fix the dated marketing test #chore', attachments: files });
    await until(() => t.repliesIn(m).length === 1);
    assert.deepEqual(imagesOf(t, m).map(r => [r.name, r.state, r.reason]), [
      ['plain-http.png', 'skipped', 'failed'], ['other-host.png', 'skipped', 'failed'], ['lookalike.png', 'skipped', 'failed'], ['port.png', 'skipped', 'failed'],
      ['off-host.png', 'skipped', 'failed'], ['to-http.png', 'skipped', 'failed'], ['to-local.png', 'skipped', 'failed'], ['loop.png', 'skipped', 'failed'],
      ['to-media.png', 'stored', null],
    ]);
    const downloads = t.http.downloads();
    assert.deepEqual([...new Set(downloads.map(c => c.host))].sort(), ['cdn.discordapp.com', 'media.discordapp.net'], 'no request left Discord\'s hosts');
    assert.ok(downloads.every(c => c.url.startsWith('https://') && c.redirect === 'manual'));
    assert.equal(downloads.filter(c => c.path === loopPath).length, 3, 'a redirect chain stops after three hops');
    assert.deepEqual(downloads.filter(c => c.host === 'media.discordapp.net').map(c => c.path), [pathOf(real)], 'the redirect to the media host was followed once');
  } finally { await t.stop(); }
});

test('no image is fetched for a message the gate refuses: an unlisted sender, a paused intake, a reply, a forward or a quote', async () => {
  const t = await setup();
  try {
    const image = () => [attach(t, 'shot.png', png)];
    const ids: string[] = [];
    ids.push(t.send({ content: 'Fix it #chore', author: { id: STRANGER }, attachments: image() }));
    ids.push(t.send({ content: 'Fix it #chore', type: 19, message_reference: { message_id: '1' }, referenced_message: { id: '1', author: { id: AK }, content: 'x', attachments: image() }, attachments: image() }));
    ids.push(t.send({ content: '', message_reference: { type: 1, message_id: '1' }, message_snapshots: [{ message: { content: 'Fix it #chore', attachments: image() } }] }));
    ids.push(t.send({ content: '> Fix it\n#chore', attachments: image() }));
    await t.harness.behavior.setSettings({ intakePaused: true });
    ids.push(t.send({ content: 'Fix it #chore', attachments: image() }));
    await until(() => ids.every(id => messageRow(t, id)?.state));
    await t.harness.behavior.setSettings({ intakePaused: false });
    await t.drain();
    assert.deepEqual(t.http.downloads(), [], 'no attachment host was asked for anything');
    assert.deepEqual(ids.flatMap(id => imagesOf(t, id)), [], 'nothing of their attachments was recorded');
  } finally { await t.stop(); }
});

test('a pause while images download stops the rest: they are never fetched, and nothing is said', async () => {
  const t = await setup();
  try {
    const first = later();
    const files = [attach(t, 'one.png', null), attach(t, 'two.png', png), attach(t, 'three.png', png)];
    t.http.control.respond = call => (call.path === pathOf(files[0]!) ? first.response : undefined);
    const m = t.send({ content: 'Fix the dated marketing test #chore', attachments: files });
    await until(() => t.http.downloads().length === 1);
    await t.harness.behavior.setSettings({ intakePaused: true });
    first.finish(new Response(png.slice()));
    await until(() => messageRow(t, m)!.state === 'paused');
    assert.deepEqual(t.http.downloads().map(c => c.path), [pathOf(files[0]!)]);
    assert.deepEqual(imagesOf(t, m).map(r => [r.state, r.reason, r.source]), [['stored', null, null], ['skipped', 'unread', null], ['skipped', 'unread', null]]);
    await t.harness.behavior.setSettings({ intakePaused: false });
    await t.drain();
    assert.deepEqual(t.repliesIn(m), []);
  } finally { await t.stop(); }
});

test('a duplicate delivery, a resume replay and a restart download nothing twice', async () => {
  const t = await setup();
  try {
    const m = t.send({ content: 'Fix the dated marketing test #chore', attachments: [attach(t, 'a.png', png), attach(t, 'b.png', png)] });
    await until(() => t.repliesIn(m).length === 1);
    const event = t.gw.log.find(e => (e.d as { id?: string }).id === m)!;
    t.gw.dispatch('MESSAGE_CREATE', event.d);
    await t.drain();
    t.gw.replayFrom = 0;
    t.gw.current.serverClose(1006);
    await until(() => t.gw.sent(6).length === 1 && t.gw.log.at(-1)!.t === 'RESUMED');
    await t.drain();
    await t.restart();
    await until(() => t.gw.sent(6).length === 2 && t.gw.log.at(-1)!.t === 'RESUMED');
    await t.drain();
    assert.equal(t.http.downloads().length, 2, 'each image was downloaded once');
    assert.equal(t.repliesIn(m).length, 1);
    assert.equal(t.rows('SELECT file FROM intake_image_data').length, 2);
  } finally { await t.stop(); }
});

test('a crash mid-download resumes where it stopped: a kept image is not fetched again, and nothing is stored twice or half', async () => {
  const t = await setup();
  try {
    const stalled = later();
    const files = [attach(t, 'one.png', png), attach(t, 'two.png', png), attach(t, 'three.png', jpeg, { content_type: 'image/jpeg' })];
    let asked = 0;
    t.http.control.respond = call => {
      if (call.path !== pathOf(files[1]!)) return undefined;
      // The first load's request stalls; the next load's is answered.
      return asked++ === 0 ? stalled.response : new Response(png.slice());
    };
    const m = t.send({ content: 'Fix the dated marketing test #chore', attachments: files });
    await until(() => asked === 1 && imagesOf(t, m)[0]!.state === 'stored');
    assert.deepEqual(imagesOf(t, m).map(r => r.state), ['stored', 'pending', 'pending']);
    assert.deepEqual(t.http.replies(), [], 'nothing was said before the images were done');
    const buryOldLoad = await t.crash();
    await t.online();
    await until(() => t.repliesIn(m).length === 1);
    // The first load's download finally answers, with other bytes. Its pass no longer holds the message.
    stalled.finish(new Response(gif.slice()));
    await buryOldLoad();
    await t.drain();
    const paths = t.http.downloads().map(c => c.path);
    assert.deepEqual([paths.filter(p => p === pathOf(files[0]!)).length, paths.filter(p => p === pathOf(files[1]!)).length, paths.filter(p => p === pathOf(files[2]!)).length], [1, 2, 1]);
    assert.deepEqual(imagesOf(t, m).map(r => [r.state, r.sha256]), [['stored', sha(png)], ['stored', sha(png)], ['stored', sha(jpeg)]]);
    assert.deepEqual(t.rows<{ file: string }>('SELECT file FROM intake_image_data ORDER BY file').map(r => r.file), [`${m}-1.png`, `${m}-2.png`, `${m}-3.jpg`]);
    assert.equal(t.repliesIn(m).length, 1, 'answered once');
  } finally { await t.stop(); }
});

test('an attachment link is never logged, never kept once its download is over, and never shown', async () => {
  const t = await setup();
  try {
    const files = [
      attach(t, 'kept.png', png),
      attach(t, 'gone.png', null),
      // A runtime error that quotes the link it failed on.
      attach(t, 'broken.png', call => { throw new TypeError(`fetch failed for ${call.url}`); }),
      attach(t, 'notes.txt', png, { content_type: 'text/plain' }),
    ];
    const m = t.send({ content: 'Fix the dated marketing test #chore', attachments: files });
    await until(() => t.repliesIn(m).length === 1);
    const learning = await t.rpc('learning.get');
    const shown = JSON.stringify([everything(t), t.logs, t.http.replies(), t.http.threads(), await t.status(), await t.rpc('overview'), learning]);
    for (const secret of [HM, 'ex=6750a1b2', `/attachments/${CH}/`]) assert.ok(!shown.includes(secret), `${secret.slice(0, 16)}… was kept, logged or shown`);
    assert.match(t.repliesIn(m)[0]!, /`broken\.png`: download failed/);
  } finally { await t.stop(); }
});

test('a message of only images gets the choice question, not a guess; the pick and the Learning page read the stored copy, never Discord', async () => {
  const t = await setup({ typesafeApiKey: JEV_KEY });
  try {
    t.http.control.respond = call => (call.path === '/v1/systemone' ? jevAnswer() : undefined);
    const shot = attach(t, 'dashboard.png', png);
    const q = t.send({ content: '', attachments: [shot] });
    await until(() => t.repliesIn(q).length === 1);
    assert.match(t.repliesIn(q)[0]!, /^\*\*Which is it\?\*\*[\s\S]*1\. ui-small → ui-author[\s\S]*2\. chore → chores-reviews/);
    assert.equal(t.jevCalls(), 0, 'with no words there is nothing to ask Jev');
    assert.equal(messageRow(t, q)!.detail, 'ui-small or chore; images: 1 kept');

    // Only a file that is not an image, and no words: nothing to read, so nothing is said.
    const txt = t.send({ content: '', attachments: [attach(t, 'notes.txt', png, { content_type: 'text/plain' })] });
    // An image that could not be kept, and no words: the sender is told why.
    const lost = t.send({ content: '', attachments: [attach(t, 'lost.png', null)] });
    await until(() => t.repliesIn(lost).length === 1);
    assert.match(t.repliesIn(lost)[0]!, /^\*\*No route\.\*\*[\s\S]*no text, and no image the bot could keep[\s\S]*`lost\.png`: download failed/);
    assert.equal(messageRow(t, txt)!.state, 'ignored');
    assert.deepEqual(t.repliesIn(txt), []);

    const before = t.http.downloads().length;
    t.send({ content: '2', channel_id: q });
    await until(() => t.repliesIn(q).length === 2);
    assert.match(t.repliesIn(q)[1]!, /Dry run[\s\S]*Route: chore → chores-reviews/);

    // The Learning page shows the past message with its stored image, read from the plugin's database.
    const view = await t.rpc<{ signals: { messageId: string; kind: string }[]; images: Record<string, { name: string; state: string; file: string | null; type: string | null }[]> }>('learning.get');
    assert.deepEqual(view.signals.map(s => [s.kind, s.messageId]), [['choice', `discord:${q}`]]);
    assert.deepEqual(view.images[`discord:${q}`], [{ position: 0, name: 'dashboard.png', state: 'stored', file: `${q}-1.png`, type: 'image/png', bytes: png.length }]);
    const copy = await t.rpc<{ ok: boolean; type?: string; base64?: string }>('learning.image', { file: `${q}-1.png` });
    assert.deepEqual(copy, { ok: true, type: 'image/png', base64: Buffer.from(png).toString('base64') });
    assert.deepEqual(await t.rpc('learning.image', { file: `${q}-9.png` }), { ok: false, problems: ['That image is no longer kept.'] });
    await assert.rejects(t.rpc('learning.image', { file: '../data.db' }), 'only a generated name is accepted');
    // A learning pass replays past messages from the ledger and the stored copies.
    await t.rpc('learning.run');
    assert.equal(t.http.downloads().length, before, 'the pick, the page and the replay made no request to Discord');
    assert.deepEqual(t.http.downloads().map(c => c.path).filter(p => p === pathOf(shot)).length, 1);
  } finally { await t.stop(); }
});

test('the image size limit is one setting, from 1 to 33 MiB, 20 by default', async () => {
  const t = await setup();
  try {
    const big = attach(t, 'big.png', null, { size: 20 * MIB + 1 });
    const fits = attach(t, 'fits.png', png, { size: 20 * MIB });
    const m = t.send({ content: 'Fix the dated marketing test #chore', attachments: [big, fits] });
    await until(() => t.repliesIn(m).length === 1);
    assert.match(t.repliesIn(m)[0]!, /`big\.png`: too large \(the limit is 20 MiB\)/);
    assert.deepEqual(imagesOf(t, m).map(r => r.state), ['skipped', 'stored']);
    await assert.rejects(t.harness.behavior.setSettings({ intakeImageMaxMiB: 34 }));
    await assert.rejects(t.harness.behavior.setSettings({ intakeImageMaxMiB: 0 }));
    await t.harness.behavior.setSettings({ intakeImageMaxMiB: 33 });
  } finally { await t.stop(); }
});

test('in a thread the bot opened, only the owner\'s reply has its images downloaded', async () => {
  const t = await setup();
  try {
    const r = t.send({ content: 'Fix the dated marketing test #chore' });
    await until(() => t.repliesIn(r).length === 1);
    const other = t.send({ content: 'Actually #ui-small', channel_id: r, author: { id: AK }, attachments: [attach(t, 'theirs.png', png)] });
    const own = t.send({ content: 'Actually #ui-small', channel_id: r, author: { id: PETER }, attachments: [attach(t, 'mine.png', png)] });
    await until(() => t.repliesIn(r).length === 2);
    await t.drain();
    assert.deepEqual(imagesOf(t, other), []);
    assert.deepEqual(imagesOf(t, own).map(i => [i.name, i.state]), [['mine.png', 'stored']]);
    assert.equal(t.http.downloads().length, 1);
  } finally { await t.stop(); }
});
