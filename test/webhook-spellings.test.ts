/**
 * FV-38 (NM-3561): a Discord webhook URL is its own credential, so the sealer recognizes one the way
 * a URL parser and Discord read it, not by one literal spelling: no `//` after the scheme, dot
 * segments, backslashes, doubled slashes, any case, `%XX` escapes, a port, a trailing dot, user info,
 * `discordapp.com`, the canary and PTB hosts, and `/api/v<N>/webhooks`. Like a signed attachment
 * link's `hm=`, the webhook's id and token are a secret on any host or none. Ordinary Discord links
 * stay as they are. Nothing here talks to Discord, Jev or BB.
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createFakePluginHost } from '@get-bb/plugin-sdk/testing';
import { redactAll, redactRunText } from '../src/discord/safety.ts';
import { seal } from './fakes/seal.ts';
import { hostSetup, JEV_KEY, until, type Host } from './fakes/host.ts';

/** A token no other rule knows, so only the webhook rule can seal it. */
const tail = (i: number) => `wh${i}-plain-tail`;
/** Every spelling of one webhook URL that a URL parser or Discord reads as that webhook. */
const SPELLINGS: [string, (token: string) => string][] = [
  ['no slashes after the scheme', t => `https:discord.com/api/webhooks/1/${t}`],
  ['one slash after the scheme', t => `https:/discord.com/api/webhooks/1/${t}`],
  ['three slashes', t => `https:///discord.com/api/webhooks/1/${t}`],
  ['a dot segment', t => `https://discord.com/api/./webhooks/1/${t}`],
  ['a dot-dot segment', t => `https://discord.com/api/v10/../webhooks/1/${t}`],
  ['an escaped dot segment', t => `https://discord.com/api/%2E/webhooks/1/${t}`],
  ['backslashes', t => `https:\\\\discord.com\\api\\webhooks\\1\\${t}`],
  ['a doubled slash', t => `https://discord.com/api//webhooks/1/${t}`],
  ['a doubled slash after the host', t => `https://discord.com//api/webhooks/1/${t}`],
  ['port 443', t => `https://discord.com:443/api/webhooks/1/${t}`],
  ['upper case', t => `HTTPS://DISCORD.COM/API/WEBHOOKS/1/${t}`],
  ['a trailing dot on the host', t => `https://discord.com./api/webhooks/1/${t}`],
  ['an escaped path', t => `https://discord.com/%61pi/w%65bhooks/1/${t}`],
  ['an escaped host', t => `https://%64iscord.com/api/webhooks/1/${t}`],
  ['a full-width host', t => `https://ｄｉｓｃｏｒｄ.com/api/webhooks/1/${t}`],
  ['discordapp.com', t => `https://discordapp.com/api/webhooks/1/${t}`],
  ['the canary host', t => `https://canary.discord.com/api/webhooks/1/${t}`],
  ['the PTB host on discordapp.com', t => `https://ptb.discordapp.com/api/v9/webhooks/1/${t}`],
  ['an API version', t => `https://discord.com/api/v10/webhooks/1/${t}`],
  ['user info and no slashes', t => `https:someone@discord.com/api/webhooks/1/${t}`],
  ['JSON-escaped', t => `https:\\/\\/discord.com\\/api\\/webhooks\\/1\\/${t}`],
  ['no scheme', t => `discord.com/api/webhooks/1/${t}`],
  ['two .. segments at the end', t => `https://discord.com/api/webhooks/1/${t}/../..`],
  ['all of it at once', t => `HTTPS:\\\\User@Discord.COM.:443\\API\\.\\v10\\\\Webhooks\\1\\${t}`],
];
const cases = SPELLINGS.map(([name, spell], i) => ({ name, token: tail(i), url: spell(tail(i)) }));

/** What the run-reply path does to agent text before formatting it (`src/bot/run-replies.ts`). */
const runText = (text: string) => redactRunText(seal.redact(text));

test('a Discord webhook URL is sealed whole in every spelling a URL parser or Discord accepts', () => {
  for (const { name, token, url } of cases) {
    for (const [exit, clean] of [['seal.text', seal.text], ['redactAll', (s: string) => redactAll(s, [])], ['run text', runText]] as const) {
      const sealed = clean(`hook ${url} end`);
      assert.equal(sealed, 'hook [redacted] end', `${name}, ${exit}: ${sealed}`);
      assert.ok(!sealed.includes(token));
      assert.equal(clean(sealed), sealed, `${name}, ${exit}: sealing it again changes nothing`);
    }
  }
});

test('a webhook URL wrapped in Markdown, quotes or a query goes, and what wraps it stays', () => {
  const url = 'https:discord.com/api/./webhooks/1/wrapped-plain-tail';
  const wrapped: [string, string][] = [
    [`<${url}>`, '<[redacted]>'],
    [`[hook](${url})`, '[hook]([redacted])'],
    [`(see ${url}).`, '(see [redacted]).'],
    [`url="${url}"`, 'url="[redacted]"'],
    [`webhook=${url}`, 'webhook=[redacted]'],
    [`**${url}**`, '**[redacted]**'],
    [`https://example.com/next?to=${url}`, 'https://example.com/next?to=[redacted]'],
    [`[hook](https://someone:pw@discord.com/api//webhooks/1/wrapped-plain-tail)`, '[hook]([redacted])'],
  ];
  for (const [text, sealed] of wrapped) {
    assert.equal(seal.text(text), sealed, text);
    assert.equal(seal.text(sealed), sealed);
  }
});

test("a webhook's id and token are sealed on any host or none, however the link around them is written", () => {
  // Built at run time: a literal in the shape Discord issues would be a secret to a scanner.
  const id = ['1234567890', '12345678'].join('');
  const token = ['Ab3_', 'Cd4-', 'Ef5x'].join('').repeat(6);
  const texts = [
    `https://hooks.example.net/api/webhooks/${id}/${token}`,
    `curl -X POST "$DISCORD/api/webhooks/${id}/${token}"`,
    `webhooks\\${id}\\\\${token}`,
    `https://relay.example.org/WEBHOOKS/./${id}//${token}?wait=true`,
    `https://relay.example.org/webhooks/${id}/${token.replace(/A/g, '%41')}`,
  ];
  for (const text of texts) {
    for (const [exit, clean] of [['seal.text', seal.text], ['run text', runText]] as const) {
      const sealed = clean(text);
      assert.ok(!sealed.includes(token) && !sealed.includes(token.replace(/A/g, '%41')), `${exit}: ${sealed}`);
      assert.match(sealed, /\[redacted\]/, `${exit}: ${text}`);
      assert.equal(clean(sealed), sealed);
    }
  }
});

test('ordinary Discord links and pages about webhooks stay as they are', () => {
  const links = [
    'https://discord.com/channels/123456789012345678/223456789012345678/323456789012345678',
    'https://canary.discord.com/channels/@me/123456789012345678',
    'https://ptb.discordapp.com/channels/123456789012345678/223456789012345678',
    'https://discord.com/invite/abcdef',
    'https://discord.gg/abcdef',
    'https://discord.com/developers/docs/resources/webhook',
    'https://discord.com/api/v10/channels/123456789012345678/messages',
    'https://discord.com/api/webhooks',
    'https://discord.com/api/webhooks/',
    'https://support.discord.com/hc/en-us/articles/228383668-Intro-to-Webhooks',
    'https://github.com/o/r/blob/main/src/api/webhooks/1/handler.ts',
    'https://notdiscord.com/api/webhooks/1/handler',
    'Webhooks are set in Server Settings, then Integrations, then Webhooks.',
    'https://discord.com/channels/1/2/webhooks-notes/discord.com/channels/3',
  ];
  for (const link of links) {
    assert.equal(seal.text(`see ${link} now`), `see ${link} now`, link);
    assert.equal(runText(`see ${link} now`), `see ${link} now`, link);
  }
});

test('a run naming so many Discord hosts that reading each path would cost too much is sealed whole', () => {
  const run = `${'discord.com/'.repeat(17)}api/webhooks/1/many-hosts-tail`;
  assert.equal(seal.text(`see ${run} now`), 'see [redacted] now');
  // Under the cap each host's path is read, and the one that reaches the webhook API is sealed from its own start.
  assert.equal(seal.text(`see https://discord.com/channels/1/2,https://discord.com/api/./webhooks/1/few-hosts-tail now`), 'see https://discord.com/channels/1/2,[redacted] now');
});

const setup = hostSetup(createFakePluginHost as never);
const LIMITS = { runsAtOnce: 20, perUserDailyCap: 100, channelDailyCap: 100 };
const live = () => setup({ discordStarts: true, startsAtOnce: 20, startsPerDay: 100, typesafeApiKey: JEV_KEY, appUrl: 'https://peter.getbb.app' }, LIMITS, { live: true, repliesMs: 15 });
const jev = () => Response.json({ model: 'jev-1.14.0', answers: {
  work: { type: 'choice', choice: 'chore', confidence: 0.97, probabilities: { chore: 0.97, 'ui-small': 0.03 } },
  intent: { type: 'choice', choice: 'request', confidence: 0.97, probabilities: { request: 0.97, question: 0.02, chatter: 0.01 } },
  needs_decision: { type: 'noul', noul: 0.02 }, production: { type: 'noul', noul: 0.01 },
}, usage: { input_tokens: 40, output_tokens: 0 } });
/** Everything the plugin sent or kept: every request it made (Jev's included), its rows and its logs. */
const everything = (t: Host) => JSON.stringify([
  t.http.calls, t.logs, t.rows('SELECT * FROM intake_messages'), t.rows('SELECT * FROM bot_messages'), t.rows('SELECT * FROM bot_threads'), t.rows('SELECT * FROM notices'),
]);

test('every spelling is sealed in the Jev request, the ledger and the reply, and starts nothing', async () => {
  const t = await live();
  try {
    t.http.control.respond = call => (call.path === '/v1/systemone' ? jev() : undefined);
    // Each request in its own words: Jev keeps an answer for a request it was asked about already.
    const request = (i: number, url: string) => `Fix cron job ${i + 1} that posts to ${url} #chore`;
    for (const [i, { name, url }] of cases.entries()) {
      const m = t.send({ content: request(i, url) });
      await until(() => t.repliesIn(m).length === 1, 8000).catch(() => assert.fail(`${name}: no reply`));
      assert.match(t.repliesIn(m)[0]!, /removed a secret or private link from this message, so it cannot start a run/, `${name}: the sealer changed it, so it starts nothing`);
      await until(() => t.rows('SELECT 1 FROM intake_messages WHERE id=?', `discord:${m}`).length === 1).catch(() => assert.fail(`${name}: not in the ledger`));
      const [row] = t.rows<{ text: string }>('SELECT text FROM intake_messages WHERE id=?', `discord:${m}`);
      assert.equal(row?.text, request(i, '[redacted]'), `${name}: the ledger keeps the request with the URL sealed`);
    }
    // Jev is sent the request without its tag.
    const asked = t.http.calls.filter(c => c.path === '/v1/systemone').map(c => (c.body as { state: { message: string } }).state.message);
    assert.deepEqual(asked, cases.map((_, i) => request(i, '[redacted]').replace(/ #chore$/, '')), 'Jev was asked once about each request, with its URL sealed');
    const all = everything(t);
    for (const { name, token } of cases) assert.ok(!all.includes(token), `${name}: the token was sent or kept`);
    assert.equal(t.world.spawns.length, 0, 'no run was started');
  } finally { await t.stop(); }
});

test("a run's final reply holding a webhook URL in any spelling is posted with each one sealed", async () => {
  const t = await live();
  try {
    t.http.control.respond = call => (call.path === '/v1/systemone' ? jev() : undefined);
    const id = t.send({ content: 'Fix the marketing test #chore' });
    await until(() => t.repliesIn(id).length > 0, 8000);
    assert.match(t.repliesIn(id)[0]!, /Started/);
    await until(() => t.rows('SELECT 1 FROM bot_run_archives WHERE discord_id=? AND run_id IS NOT NULL', id).length === 1);
    const run = t.world.bb.threads[0]!;
    run.status = 'idle';
    run.output = ['The cron posts to these hooks:', ...cases.map(c => `- ${c.name}: ${c.url}`)].join('\n');
    await until(() => t.http.replies().filter(r => r.thread === id).length === 2, 8000);
    const reply = t.http.replies().filter(r => r.thread === id)[1]!.content;
    assert.match(reply, /The cron posts to these hooks:/);
    for (const { name, token } of cases) assert.ok(!reply.includes(token), `${name}: ${reply}`);
    assert.equal(reply.match(/\[redacted\]/g)?.length, cases.length, reply);
    const all = everything(t);
    for (const { name, token } of cases) assert.ok(!all.includes(token), `${name}: the token was sent or kept`);
  } finally { await t.stop(); }
});
