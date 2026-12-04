/**
 * The sealer's reading of URLs (`src/discord/safety.ts`): each one is parsed, not matched by shape.
 * A link whose query or fragment carries a credential keeps its path and loses the rest, whatever
 * service signed it; a Discord webhook URL goes whole in every spelling a URL parser accepts
 * (NM-3561). Review read 2 of PR #5, finding 2.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { redact } from '../src/discord/safety.ts';
import { seal } from './fakes/seal.ts';

const SIG = '9f8e7d6c5b4a39281706f5e4d3c2b1a09f8e7d6c5b4a39281706f5e4d3c2b1a0';
const OPAQUE = 'abc123def456ghi789jkl012';
const B64 = 'Zm9vYmFyYmF6cXV4MTIzNDU2Nzg5MGFiY2RlZmdoaWo';

test('a link signed in its query or fragment keeps its path and loses the credential, on any host and in any spelling (PR 5 read 2, finding 2)', () => {
  const cases: [string, string][] = [
    [`https://b.s3.amazonaws.com/a/report.zip?X-Amz-Algorithm=AWS4-HMAC-SHA256&X-Amz-Credential=FAKEKEYID0000000000%2F20261204&X-Amz-Signature=${SIG}`, 'https://b.s3.amazonaws.com/a/report.zip?[redacted]'],
    [`https://storage.googleapis.com/b/shot.png?X-Goog-Algorithm=GOOG4-RSA-SHA256&X-Goog-Signature=${SIG}`, 'https://storage.googleapis.com/b/shot.png?[redacted]'],
    [`https://acct.blob.core.windows.net/c/log.txt?sv=2024-11-04&sr=b&sp=r&sig=${B64}%3D`, 'https://acct.blob.core.windows.net/c/log.txt?[redacted]'],
    ['https://d111.cloudfront.net/video.mp4?Expires=1790000000&Signature=AbCdEf0123456789AbCdEf0123456789~_-&Key-Pair-Id=K2JCJMDEHXQW5F', 'https://d111.cloudfront.net/video.mp4?[redacted]'],
    [`https://example.com/download?token=${OPAQUE}`, 'https://example.com/download?[redacted]'],
    [`https://example.com/cb#access_token=${OPAQUE}&token_type=bearer`, 'https://example.com/cb#[redacted]'],
    // No telling name: a long opaque value is taken for a credential.
    ['https://example.com/file?k=0123456789abcdef0123456789abcdef', 'https://example.com/file?[redacted]'],
    [`wss://stream.example.com/socket?ticket=${OPAQUE}`, 'wss://stream.example.com/socket?[redacted]'],
    [`HTTPS://B.S3.AMAZONAWS.COM/a/report.zip?x-amz-signature=${SIG}`, 'HTTPS://B.S3.AMAZONAWS.COM/a/report.zip?[redacted]'],
    [`https://b.s3.amazonaws.com/a/report.zip?X%2DAmz%2DSignature=${SIG}`, 'https://b.s3.amazonaws.com/a/report.zip?[redacted]'],
    [`https://b.s3.amazonaws.com/a/report.zip?a=1&amp;X-Amz-Signature=${SIG}`, 'https://b.s3.amazonaws.com/a/report.zip?[redacted]'],
    [`b.s3.amazonaws.com/a/report.zip?X-Amz-Signature=${SIG}`, 'b.s3.amazonaws.com/a/report.zip?[redacted]'],
    [`//b.s3.amazonaws.com/a/report.zip?X-Amz-Signature=${SIG}`, '//b.s3.amazonaws.com/a/report.zip?[redacted]'],
    [`[report](https://b.s3.amazonaws.com/a/report.zip?X-Amz-Signature=${SIG}).`, '[report](https://b.s3.amazonaws.com/a/report.zip?[redacted]).'],
    [`<https://b.s3.amazonaws.com/a/report.zip?X-Amz-Signature=${SIG}>`, '<https://b.s3.amazonaws.com/a/report.zip?[redacted]>'],
    ['https://user:hunter2secret@example.com/path', 'https://[redacted]@example.com/path'],
  ];
  for (const [given, sealed] of cases) {
    assert.equal(redact(given), sealed);
    assert.equal(redact(sealed), sealed, `sealing again changes nothing: ${sealed}`);
    const out = seal.text(`See ${given} now`);
    for (const secret of [SIG, OPAQUE, B64, 'hunter2secret', '0123456789abcdef0123456789abcdef']) assert.ok(!out.includes(secret), `the one sealer every exit uses: ${out}`);
  }
  // A link cut in two, so no parser reads it whole: the parameter still loses its value.
  const cut = redact(`report.zip?X-Amz-Expires=3600\n&X-Amz-Signature=${SIG}`);
  assert.ok(!cut.includes(SIG), cut);
});

test('an ordinary link keeps its query', () => {
  for (const link of [
    'https://github.com/o/r/pull/5/files?diff=split&w=1',
    'https://example.com/list?page=2&sort=name#top',
    'https://example.com/search?q=fix+the+save+button&lang=en',
    'https://example.com/watch?v=dQw4w9WgXcQ',
    'see src/bot/runs.ts and docs.example.com/guide?page=2 for more',
  ]) assert.equal(redact(link), link);
});

test('a Discord webhook URL is sealed whole in every spelling a URL parser reads as one (NM-3561)', () => {
  const tail = '123456789012345678/abcDEF_tok-en';
  for (const hook of [
    `https://discord.com/api/webhooks/${tail}`,
    `https:discord.com/api/webhooks/${tail}`,
    `https:/discord.com/api/webhooks/${tail}`,
    `https://discord.com/api/./webhooks/${tail}`,
    `https://discord.com/api/x/../webhooks/${tail}`,
    `https://discord.com/api//webhooks/${tail}`,
    `https://discord.com\\api\\webhooks\\${tail.replace('/', '\\')}`,
    `HTTPS://DISCORD.COM.:443/api/webhooks/${tail}`,
    `https://discord.com/api/%77ebhooks/${tail}`,
    `https://ptb.discord.com/api/v10/webhooks/${tail}?wait=true`,
    `https://canary.discord.com/api/webhooks/${tail}/github`,
    `https://discordapp.com/api/webhooks/${tail}/slack`,
    `http://discord.com/api/webhooks/${tail}`,
    `discord.com/api/webhooks/${tail}`,
    `//discord.com/api/webhooks/${tail}`,
  ]) {
    const out = redact(`Posted to ${hook} today`);
    assert.match(out, /^Posted to (?:\/\/)?\[redacted\] today$/, hook);
  }
  // Not a webhook: Discord's own pages stay links.
  for (const link of ['https://discord.com/channels/1/2/3', 'https://discord.com/developers/docs/resources/webhook']) assert.equal(redact(link), link);
});
