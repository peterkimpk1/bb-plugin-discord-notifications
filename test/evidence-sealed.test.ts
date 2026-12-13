/**
 * NM-3461 review read 1: run evidence leaves as its bytes, and the sealer never reads bytes
 * (`seal.data` passes a `Uint8Array` as it is). `passesSealer` decides whether a verified file's bytes
 * hold text the sealer would change, or hide text from it. A file that fails is withheld, never sent
 * changed (`run-evidence.test.ts` shows the withholding). Review read 2: what a run's own text must
 * pass (`redactRunText`) applies too.
 */
import assert from 'node:assert/strict';
import { deflateSync } from 'node:zlib';
import { test } from 'node:test';
import { syntheticScreenshot } from '../src/discord/png.ts';
import { passesSealer } from '../src/evidence/sealed.ts';
import { RUN_TEXT_LEAKS, SHOPIFY_TOKEN, designDemo, mp4, page, pngChunk, seededBytes, withPngText } from './fakes/evidence.ts';
import { sealer } from './fakes/seal.ts';

const SECRET = 'configured-secret-value-0123456789';
const seal = sealer([], [SECRET]);
/** A backslash, to write JavaScript escapes out in a test's HTML. */
const BS = String.fromCharCode(92);
const HOME = '/Users/peterkim/Projects/npi-manager';
const BEARER = `Bearer ${'Zm9vYmFyYmF6'.repeat(2)}`;
const html = (body: string) => new TextEncoder().encode(`<!doctype html><title>Demo</title><main>${body}</main>`);
const bytes = (...parts: (Uint8Array | number[] | string)[]) =>
  new Uint8Array(Buffer.concat(parts.map(p => (typeof p === 'string' ? Buffer.from(p, 'latin1') : Buffer.from(p)))));
const utf16le = (text: string) => Buffer.from(text, 'utf16le');
const shot = () => syntheticScreenshot('after', 320, 200);
/** A JPEG's start, a comment segment holding `text`, and its end. */
const jpegWithComment = (text: string) => bytes([0xff, 0xd8, 0xff, 0xfe, 0, text.length + 2], text, [0xff, 0xd9]);
/** Bytes that look like compressed pictures: the same every run, so no run can differ by chance. */
function noise(size: number): Uint8Array {
  const out = new Uint8Array(size);
  let x = 0x9e3779b9;
  for (let i = 0; i < size; i++) { x ^= x << 13; x ^= x >>> 17; x ^= x << 5; out[i] = x & 0xff; }
  return out;
}

test('a demo of ordinary HTML passes as it is: entities, percent signs, public links, non-ASCII text and harmless escapes', () => {
  const ok = [
    page('Save'),
    html('<p>Fish &amp; chips&nbsp;café 😀 &#169; &lt;done&gt;</p>'),
    html('<div style="width: 100%"><a href="https://example.com/docs/a%20b">Docs</a></div>'),
    html(`<script>const tag = "${BS}u003cb${BS}u003e"; const url = "https:${BS}/${BS}/example.com${BS}/"; const nl = "a${BS}nb";</script>`),
  ];
  for (const [i, demo] of ok.entries()) assert.ok(passesSealer(demo, 'text/html', seal), `ordinary demo ${i}`);
});

test('a demo holding text the sealer would change does not pass, however the text is written', () => {
  const cases: Record<string, Uint8Array> = {
    'a configured secret': html(`<p>${SECRET}</p>`),
    'a home path': html(`<code>${HOME}</code>`),
    'a Bearer token': html(`<pre>Authorization: ${BEARER}</pre>`),
    'a link to the local preview': html('<a href="http://127.0.0.1:33123/inventory">preview</a>'),
    'decimal HTML entities': html('<code>&#47;Users&#47;peterkim&#47;Projects</code>'),
    'hex HTML entities': html('<code>&#x2F;Users&#x2F;peterkim&#x2F;Projects</code>'),
    'percent escapes': html('<a href="https://example.com/?from=%2FUsers%2Fpeterkim%2FProjects">notes</a>'),
    'JavaScript u escapes': html(`<script>"${BS}u002FUsers${BS}u002Fpeterkim${BS}u002FProjects"</script>`),
    'JavaScript u-brace escapes': html(`<script>"${BS}u{2F}Users${BS}u{2F}peterkim${BS}u{2F}Projects"</script>`),
    'JavaScript x escapes': html(`<script>"${BS}x2FUsers${BS}x2Fpeterkim${BS}x2FProjects"</script>`),
    'JSON-escaped slashes': html(`<script>"${BS}/Users${BS}/peterkim${BS}/Projects"</script>`),
    'doubly escaped slashes': html(`<script>"${BS}${BS}/Users${BS}${BS}/peterkim${BS}${BS}/Projects"</script>`),
    'an escaped secret': html(`<script>"${[...SECRET].map(c => `${BS}x${c.charCodeAt(0).toString(16)}`).join('')}"</script>`),
    // What a reader sees: markup and invisible characters split nothing on the screen.
    'a home path split by markup': html('<code>/Us<b></b>ers/peterkim/Projects</code>'),
    'a home path split by a comment': html('<code>/Us<!-- x -->ers/peterkim/Projects</code>'),
    'a Bearer token split by markup': html(`<pre>Bearer <span>${BEARER.slice(7)}</span></pre>`),
    'a home path split by a zero-width space': html(`<code>/Us${String.fromCharCode(0x200b)}ers/peterkim/Projects</code>`),
    'a home path split by a soft hyphen': html(`<code>/Us${String.fromCharCode(0xad)}ers/peterkim/Projects</code>`),
    'a secret split by a zero-width joiner': html(`<p>${SECRET.slice(0, 10)}${String.fromCharCode(0x200d)}${SECRET.slice(10)}</p>`),
  };
  for (const [what, demo] of Object.entries(cases)) assert.equal(passesSealer(demo, 'text/html', seal), false, what);
});

test('a demo whose bytes are not plain UTF-8 text does not pass, whatever its text says', () => {
  const clean = '<!doctype html><main>Save</main>';
  const cases: Record<string, Uint8Array> = {
    'a UTF-8 byte order mark': bytes([0xef, 0xbb, 0xbf], clean),
    'UTF-16LE and its byte order mark': bytes([0xff, 0xfe], utf16le(clean)),
    'UTF-16BE and its byte order mark': bytes([0xfe, 0xff], utf16le(clean).swap16()),
    'UTF-16 without a byte order mark': bytes(utf16le(clean)),
    'UTF-16 hiding a home path': bytes(utf16le(`<!doctype html><main>${HOME}</main>`)),
    'a NUL byte inside a home path': html('<code>/Us\0ers/peterkim/Projects</code>'),
    'a NUL byte at the end': bytes(clean, [0]),
    'an overlong slash': bytes('<!doctype html><code>', [0xc0, 0xaf], 'Users', [0xc0, 0xaf], 'peterkim</code>'),
    'a cut-off sequence': bytes(clean, [0xe2, 0x82]),
    'an encoded surrogate': bytes('<!doctype html><p>', [0xed, 0xa0, 0x80], '</p>'),
    'a Latin-1 byte': bytes('<!doctype html><p>caf', [0xe9], '</p>'),
  };
  for (const [what, demo] of Object.entries(cases)) assert.equal(passesSealer(demo, 'text/html', seal), false, what);
});

test('a screenshot or a clip passes when its bytes carry no text the sealer would change', () => {
  const ok: [string, Uint8Array, string][] = [
    ['a plain PNG', shot(), 'image/png'],
    ['a PNG naming its software', withPngText(shot(), 'tEXt', 'Software', 'Chromium 131 headless'), 'image/png'],
    ['a PNG naming its software, compressed', withPngText(shot(), 'zTXt', 'Software', 'Chromium 131 headless'), 'image/png'],
    ['a PNG with an international caption', withPngText(shot(), 'iTXt', 'Title', 'Café inventory 😀'), 'image/png'],
    ['a JPEG with a plain comment', jpegWithComment('Saved state'), 'image/jpeg'],
    ['a clip', mp4(4000), 'video/mp4'],
    ['8 MiB of compressed-looking bytes', bytes(mp4(32), noise(8 * 1024 * 1024)), 'video/mp4'],
  ];
  for (const [what, file, type] of ok) assert.ok(passesSealer(file, type, seal), what);
});

test('text beside the pictures does not pass: a PNG text chunk compressed or not, a JPEG comment, a clip\'s metadata in UTF-8 or UTF-16', () => {
  const cases: [string, Uint8Array, string][] = [
    ['a PNG text chunk holding a home path', withPngText(shot(), 'tEXt', 'Comment', `Captured in ${HOME}`), 'image/png'],
    ['a compressed PNG text chunk holding a home path', withPngText(shot(), 'zTXt', 'Comment', `Captured in ${HOME}`), 'image/png'],
    ['a compressed PNG text chunk holding a configured secret', withPngText(shot(), 'zTXt', 'Comment', SECRET), 'image/png'],
    ['a compressed international PNG text chunk holding a Bearer token', withPngText(shot(), 'iTXt', 'Comment', BEARER), 'image/png'],
    ['a compressed PNG text chunk that cannot be read', withPngText(shot(), 'zTXt', 'Comment', '', bytes('not deflate data')), 'image/png'],
    ['a compressed PNG text chunk too large to check', withPngText(shot(), 'zTXt', 'Comment', '', deflateSync(Buffer.alloc(4 * 1024 * 1024, 0x61))), 'image/png'],
    ['a JPEG comment holding a home path', jpegWithComment(`Captured in ${HOME}`), 'image/jpeg'],
    ['a clip whose metadata holds a configured secret', bytes(mp4(4000), `cmt ${SECRET}`), 'video/mp4'],
    ['a clip whose metadata holds a Bearer token as UTF-16LE', bytes(mp4(4000), utf16le(`Authorization: ${BEARER}`)), 'video/mp4'],
    ['a clip whose metadata holds a home path as UTF-16BE', bytes(mp4(4000), utf16le(HOME).swap16()), 'video/mp4'],
  ];
  for (const [what, file, type] of cases) assert.equal(passesSealer(file, type, seal), false, what);
});

const SLACK = `https://hooks.slack.com/services/T0123ABCD/B0123ABCD/${'aBcDeFgHiJkLmNoPqRsTuVwX'}`;
const TELEGRAM = `https://api.telegram.org/bot123456789:${'AAHdqTcvCH1vGWJxfSeofSAs0K5PALDsaw'}/sendMessage`;
const SENTRY = `https://${'0123456789abcdef'.repeat(2)}@o1.ingest.sentry.io/4504`;
const HF = ['hf', 'AbCdEfGhIjKlMnOpQrStUvWxYz0123456789'].join('_');
const dataUri = (type: string, payload: Uint8Array) => `data:${type};base64,${Buffer.from(payload).toString('base64')}`;
/** A PNG with a chunk after its end, or bytes after it. */
const afterEnd = (png: Uint8Array, tail: Uint8Array) => bytes(png, tail);

test('a demo holding what a run\'s text never shows does not pass: webhooks, DSNs, secret assignments, signed links, prefixed tokens', () => {
  for (const [what, snippet] of RUN_TEXT_LEAKS) assert.equal(passesSealer(html(snippet), 'text/html', seal), false, what);
});

test('a design demo with inline CSS and JavaScript, a PNG and a WOFF2 font as data URIs, passes as it is', () => {
  assert.ok(passesSealer(designDemo(shot()), 'text/html', seal));
});

test('a link with a query, even to a public stylesheet, does not pass: the run\'s text rules drop every query, where signed links carry theirs', () => {
  const fonts = html('<link rel="stylesheet" href="https://fonts.googleapis.com/css2?family=Inter:wght@400;600&display=swap">');
  assert.equal(passesSealer(fonts, 'text/html', seal), false);
});

test('a data URI is set aside only when it is the media it says it is, and its bytes pass too', () => {
  const cases: Record<string, Uint8Array> = {
    'a PNG whose text chunk holds a Slack webhook': html(`<img src="${dataUri('image/png', withPngText(shot(), 'tEXt', 'Comment', SLACK))}">`),
    'a PNG data URI that is not a PNG': html(`<img src="${dataUri('image/png', seededBytes('not a png', 600))}">`),
    'a font data URI that is not a font': html(`<style>@font-face { src: url(${dataUri('font/woff2', seededBytes('not a font', 600))}); }</style>`),
    'an SVG data URI, which is text': html(`<img src="${dataUri('image/svg+xml', new TextEncoder().encode('<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"><rect width="10" height="10"/></svg>'))}">`),
    'a text data URI': html(`<iframe src="${dataUri('text/html', page('Inner'))}"></iframe>`),
  };
  for (const [what, demo] of Object.entries(cases)) assert.equal(passesSealer(demo, 'text/html', seal), false, what);
  assert.ok(passesSealer(html(`<img src="${dataUri('image/png', shot())}">`), 'text/html', seal), 'a real PNG data URI passes');
});

test('metadata holding what a run\'s text never shows does not pass: PNG text chunks, a JPEG comment, a clip\'s metadata', () => {
  const cases: [string, Uint8Array, string][] = [
    ['a PNG text chunk holding a Slack webhook', withPngText(shot(), 'tEXt', 'Source', SLACK), 'image/png'],
    ['a compressed international PNG text chunk holding a Shopify token', withPngText(shot(), 'iTXt', 'Comment', SHOPIFY_TOKEN), 'image/png'],
    ['a compressed PNG text chunk keyed by a secret name', withPngText(shot(), 'zTXt', 'DB_PASS', 'hunter2-value'), 'image/png'],
    ['an international PNG text chunk holding a Sentry DSN, uncompressed', bytes(shot().subarray(0, 33), pngChunk('iTXt', bytes('Comment', [0, 0, 0, 0, 0], SENTRY)), shot().subarray(33)), 'image/png'],
    ['a chunk after the PNG ends', afterEnd(shot(), pngChunk('tEXt', bytes('Comment', [0], 'Saved'))), 'image/png'],
    ['bytes after the PNG ends', afterEnd(shot(), bytes('trailing')), 'image/png'],
    ['a JPEG comment holding a Hugging Face token', jpegWithComment(`token ${HF}`), 'image/jpeg'],
    ['a clip whose metadata holds a Telegram bot link as UTF-16', bytes(mp4(4000), utf16le(TELEGRAM)), 'video/mp4'],
    ['a clip whose metadata holds a Sentry DSN', bytes(mp4(4000), SENTRY), 'video/mp4'],
    ['a clip whose metadata holds a secret assignment', bytes(mp4(4000), [0, 0, 0, 30], 'SERVICE_ROLE_KEY=service-role-1'), 'video/mp4'],
  ];
  for (const [what, file, type] of cases) assert.equal(passesSealer(file, type, seal), false, what);
});

test('ordinary encoder text in a clip passes: x264\'s settings line and an encoder tag', () => {
  const x264 = 'x264 - core 164 r3108 31e19f9 - H.264/MPEG-4 AVC codec - Copyleft 2003-2023 - http://www.videolan.org/x264.html - options: cabac=1 ref=3 deblock=1:0:0 analyse=0x3:0x113 me=hex subme=7 psy=1 psy_rd=1.00:0.00 mixed_ref=1 me_range=16 chroma_me=1 trellis=1 8x8dct=1 cqm=0 deadzone=21,11 fast_pskip=1 chroma_qp_offset=-2 threads=12 lookahead_threads=2 keyint=250 keyint_min=15 scenecut=40 rc=crf mbtree=1 crf=36.0 qcomp=0.60 qpmin=0 qpmax=69 qpstep=4 ip_ratio=1.40 aq=1:1.00';
  assert.ok(passesSealer(bytes(mp4(4000), [0, 0, 1, 6, 5], x264, [0], seededBytes('frames', 20000), [0, 0, 0, 33], 'ilst', 'Lavf61.7.100'), 'video/mp4', seal));
});
