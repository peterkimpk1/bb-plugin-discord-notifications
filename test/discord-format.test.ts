import { sealer } from './fakes/seal.ts';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { formatBody, formatEvent, webhookCapabilities } from '../src/discord/format.ts';
import { LIMITS, POLICY } from '../src/discord/limits.ts';
import type { DiscordPayload, FormatEvent, FormatOptions, RunRef, ScreenshotInput } from '../src/discord/types.ts';

const options: FormatOptions = { capabilities: webhookCapabilities('forum-post'), seal: sealer(['peter.getbb.app']) };
const run: RunRef = { id: 'run_1', title: 'Fix the login form', taskKey: 'NM-1', seat: 'Opus 5.5 · xhigh' };
const reply = (markdown: string, screenshots: ScreenshotInput[] = []): FormatEvent => ({ kind: 'run.message', run, markdown, screenshots, at: 0 });
const text = (payloads: DiscordPayload[]) => payloads.map(p => p.body.content ?? '').join('\n');
const convert = (markdown: string) => text(formatEvent(reply(markdown), options));

test('a table becomes an aligned code block, or one line per row when too wide', () => {
  const out = convert('| Check | Result | Time |\n|---|:---:|---:|\n| typecheck | **pass** | 12s |\n| tests | fail | 3m |');
  assert.equal(out, [
    '```',
    'Check      Result  Time',
    '---------  ------  ----',
    'typecheck   pass    12s',
    'tests       fail     3m',
    '```',
  ].join('\n'));
  const wide = convert(`| Name | Notes |\n|---|---|\n| alpha | ${'long words '.repeat(8)}|`);
  assert.match(wide, /^- \*\*alpha\*\* — Notes: long words/);
  assert.ok(!wide.includes('|'));
});

test('headings Discord cannot show become bold; the three it can stay headings', () => {
  assert.equal(convert('# One\n\n### Three\n\n#### Four\n\n###### Six'), '# One\n\n### Three\n\n**Four**\n\n**Six**');
});

test('a task list keeps its boxes and a nested list keeps its depth', () => {
  assert.equal(convert('- [x] typecheck\n- [ ] deploy\n  - [ ] wait for checks\n    1. first\n    2. second'),
    '- ☑ typecheck\n- ☐ deploy\n  - ☐ wait for checks\n    1. first\n    2. second');
  assert.equal(convert('3. three\n4. four\n\n   continued'), '3. three\n4. four\n   continued');
});

test('a web link stays a named link; a BB, local or file link becomes its label; images are never linked', () => {
  const out = convert('See [the PR](https://github.com/acme/app/pull/12), [run](https://peter.getbb.app/threads/thr_1), '
    + '[preview](http://localhost:5173/a), [server.ts](/Users/someone/app/server.ts:12), @thread:thr_abc123, '
    + 'https://x.getbb.app/p, ![after](https://example.com/a.png) and <https://example.com/docs>.');
  assert.equal(out, 'See [the PR](https://github.com/acme/app/pull/12), run, preview, server.ts, a BB thread, a BB page, '
    + '(image: after) and https://example.com/docs.');
});

test('a ui or app block becomes its text version, or a one-line note when it has none', () => {
  assert.equal(convert('```inline-vis\n<div><h3>Revenue</h3><p>Up 12%</p><script>x()</script></div>\n```'),
    '-# Text version of an interactive view:\n> Revenue\n> Up 12%');
  assert.equal(convert('```ui\n{"type":"card","title":"Deploy","body":"Ready"}\n```'), '-# Text version of an interactive view:\n> Deploy\n> Ready');
  assert.equal(convert('```app\n<canvas></canvas>\n```'), '-# An app view was left out; it only displays in BB.');
  assert.equal(convert('::task{key="NM-12"}\n\n::inline-vis{file="chart.html"}'), 'Task **NM-12**\n\n-# A visual was left out; it only displays in BB.');
});

test('HTML is removed and its text kept', () => {
  assert.equal(convert('<details><summary>Logs</summary>\nAll <b>green</b><br>done\n</details>'), '**Logs**\nAll green\ndone');
  assert.equal(convert('Press <kbd>Enter</kbd> <!-- hidden --> now'), 'Press Enter  now');
});

test('a code fence keeps its language and its content, and an inner fence cannot close it', () => {
  assert.equal(convert('```ts\nconst a = `x` || "__y__";\n```'), '```ts\nconst a = `x` || "__y__";\n```');
  assert.equal(convert('````md\n```js\nx\n```\n````'), '```md\n`​``js\nx\n`​``\n```');
});

test('Discord-only syntax in prose is escaped: spoilers, subtext and underline', () => {
  assert.equal(convert('a || b, __bold__ and snake__case__name\n-# not subtext'), 'a \\|\\| b, **bold** and snake__case__name\n\\-# not subtext');
});

function longReply(): string {
  const sections: string[] = [];
  for (let i = 0; i < 6; i++) {
    sections.push(`## Section ${i}`, '', `Paragraph ${i} `.repeat(20), '',
      '```ts', ...Array.from({ length: 8 }, (_, l) => `const value${i}_${l} = compute(${l}); // ${'x'.repeat(20)}`), '```', '',
      ...Array.from({ length: 4 }, (_, n) => `- item ${i}.${n} ${'detail '.repeat(10)}`), '');
  }
  return sections.join('\n');
}

test('a long reply splits on block boundaries: no part over the limit, no fence or list item cut', () => {
  const md = longReply().split('## Section 3')[0]!;
  const body = formatBody(md, options);
  assert.equal(body.file, null);
  assert.ok(body.parts.length > 1 && body.parts.length <= POLICY.maxTextParts);
  for (const [i, part] of body.parts.entries()) {
    assert.ok(part.length <= LIMITS.content, `part ${i} is ${part.length}`);
    assert.equal((part.match(/```/g) ?? []).length % 2, 0, `part ${i} leaves a fence open`);
    assert.match(part, new RegExp(`-# ${i + 1}/${body.parts.length}$`));
  }
  for (let s = 0; s < 3; s++) for (let n = 0; n < 4; n++) {
    const item = `- item ${s}.${n} ${'detail '.repeat(10)}`.trimEnd();
    assert.equal(body.parts.filter(p => p.includes(item)).length, 1, `item ${s}.${n} is whole in one part`);
  }
  assert.ok(body.parts.every(p => !/## Section \d\n*(?:-# \d\/\d)?$/.test(p)), 'no part ends on a heading');
});

test('past the part limit the reply becomes a Markdown file with a short summary', () => {
  const payloads = formatEvent(reply(longReply()), options);
  assert.equal(payloads.length, 1);
  const [only] = payloads;
  assert.ok(only!.body.content!.length <= 1000);
  assert.match(only!.body.content!, /-# The full reply is attached as reply\.md \(\d+ lines\)\.$/);
  assert.equal(only!.files.length, 1);
  assert.equal(only!.files[0]!.filename, 'reply.md');
  assert.equal(only!.files[0]!.source.kind, 'text');
  assert.ok(only!.files[0]!.source.kind === 'text' && only!.files[0]!.source.text.includes('const value5_7'));
  assert.deepEqual(only!.body.attachments, [{ id: 0, filename: 'reply.md', description: 'The full reply as Markdown' }]);
  // One block too long for any message also falls back.
  const huge = formatEvent(reply('```\n' + 'line\n'.repeat(600) + '```'), options);
  assert.equal(huge[0]!.files[0]!.filename, 'reply.md');
});

test('no payload can ping, whatever the agent text says', () => {
  const hostile = '@everyone @here <@123456789012345678> <@!123456789012345678> <@&234567890123456789> <#345678901234567890> ping';
  const events: FormatEvent[] = [
    reply(`${hostile}\n\n> ${hostile}\n\n- ${hostile}\n\n| a |\n|---|\n| ${hostile} |`),
    { kind: 'message', title: hostile, markdown: hostile, screenshots: [], at: 0 },
    { kind: 'run.status', run: { ...run, title: hostile, seat: hostile }, status: 'pr_ready', pullRequest: { number: 3, url: 'https://github.com/a/b/pull/3', title: hostile }, checks: null, summary: hostile, at: 0 },
    { kind: 'alert', alert: 'question', title: hostile, detail: hostile, threadId: 'thr_1', link: null, ping: null, at: 0 },
  ];
  for (const event of events) {
    for (const p of formatEvent(event, options)) {
      assert.deepEqual(p.body.allowed_mentions, { parse: [], users: [] });
      const json = JSON.stringify(p.body);
      assert.ok(!/@(everyone|here)/.test(json), json);
      assert.ok(!/<@[!&]?\d+>|<#\d+>/.test(json), json);
    }
  }
  // The operator's own configured ping is the only mention a payload can carry.
  const alert = formatEvent({ kind: 'alert', alert: 'question', title: 't', detail: hostile, threadId: 'thr_1', link: null, ping: { userId: '123456789012345678' }, at: 0 }, options)[0]!;
  assert.deepEqual(alert.body.allowed_mentions, { parse: [], users: ['123456789012345678'] });
  assert.equal(alert.body.content, '<@123456789012345678> Question needs your answer');
});

test('credentials and home paths are redacted everywhere, including code and file names', () => {
  const secrets = [
    'ghp_0123456789abcdefghijklmnopqrstuvwxyzAB', 'github_pat_11ABCDEFG0123456789_abcdefghijklmnopqrstuvwxyz',
    'sk-ant-api03-abcdefghijklmnopqrstuvwxyz0123', 'AKIAIOSFODNN7EXAMPLE', 'xoxb-1234567890-abcdefghij',
    'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U',
    'https://discord.com/api/webhooks/123/abcDEF-token',
  ];
  const md = [`Token ${secrets[0]} and \`${secrets[1]}\``, '', '```sh', `export ANTHROPIC_API_KEY=${secrets[2]}`, `aws ${secrets[3]} ${secrets[4]}`,
    `curl -H "Authorization: Bearer ${secrets[5]}" ${secrets[6]}`, 'psql postgres://admin:hunter2pass@db.example.com/app', '```', '',
    'password: s3cretValue!, but the secret: patience stays.', '', 'Edited /Users/someone/Projects/app/src/a.ts and /home/dev/notes.md'].join('\n');
  const out = convert(md);
  for (const secret of secrets) assert.ok(!out.includes(secret), secret);
  assert.ok(!out.includes('hunter2pass') && !out.includes('s3cretValue'));
  assert.ok(out.includes('the secret: patience stays'));
  assert.ok(out.includes('~/Projects/app/src/a.ts') && out.includes('~/notes.md'));
  assert.ok(!out.includes('someone') && !out.includes('/home/dev'));
  const shot: ScreenshotInput = { ref: 'r1', fileName: '/Users/someone/shot.png', contentType: 'image/png', bytes: 10, alt: `Key ${secrets[0]}`, label: null };
  const json = JSON.stringify(formatEvent(reply('ok', [shot]), options));
  assert.ok(!json.includes('someone') && !json.includes(secrets[0]!));
});

test('a UI event carries its screenshots as labelled attachments with alt text; bad images are skipped with a note', () => {
  const shots: ScreenshotInput[] = [
    { ref: 'sha-after', fileName: 'filter-bar.png', contentType: 'image/png', bytes: 120_000, alt: 'Dashboard with the new filter bar', label: 'after' },
    { ref: 'sha-before', fileName: 'dashboard-before.png', contentType: 'image/png', bytes: 110_000, alt: 'Before: dashboard with no filter bar', label: 'before' },
    { ref: 'sha-big', fileName: 'full-page.png', contentType: 'image/png', bytes: 30 * 1024 * 1024, alt: 'Full page', label: null },
    { ref: 'sha-gone', fileName: 'missing.png', contentType: 'image/png', bytes: null, alt: 'Missing', label: null },
    { ref: 'sha-svg', fileName: 'chart.svg', contentType: 'image/svg+xml', bytes: 900, alt: 'Chart', label: null },
  ];
  const payloads = formatEvent(reply('Moved the filters above the table.', shots), options);
  assert.equal(payloads.length, 1);
  const [p] = payloads;
  assert.deepEqual(p!.write, { kind: 'post-in-run', runId: 'run_1' });
  assert.deepEqual(p!.files.map(f => [f.index, f.filename, f.description, f.source]), [
    [0, 'dashboard-before.png', 'Before: dashboard with no filter bar', { kind: 'image', ref: 'sha-before', bytes: 110_000 }],
    [1, 'after-filter-bar.png', 'After: Dashboard with the new filter bar', { kind: 'image', ref: 'sha-after', bytes: 120_000 }],
  ]);
  assert.deepEqual(p!.body.attachments, [
    { id: 0, filename: 'dashboard-before.png', description: 'Before: dashboard with no filter bar' },
    { id: 1, filename: 'after-filter-bar.png', description: 'After: Dashboard with the new filter bar' },
  ]);
  assert.equal(p!.body.content, [
    'Moved the filters above the table.',
    '-# Screenshots: before, then after.',
    '-# Skipped full-page.png: 30 MiB is over the 20 MiB upload limit.',
    '-# Skipped missing.png: the image could not be read.',
    '-# Skipped chart.svg: Discord shows only PNG, JPEG, GIF and WebP images.',
  ].join('\n'));
  assert.ok(!JSON.stringify(p).includes('http'), 'no image is linked');
});

test('more than ten screenshots spill into further messages, each with at most ten', () => {
  const shots = Array.from({ length: 13 }, (_, i): ScreenshotInput => ({ ref: `r${i}`, fileName: `s${i}.png`, contentType: 'image/png', bytes: 1000, alt: `Shot ${i}`, label: null }));
  const payloads = formatEvent(reply('Thirteen screens.', shots), options);
  assert.deepEqual(payloads.map(p => p.files.length), [10, 3]);
  assert.deepEqual(payloads[1]!.files.map(f => f.index), [0, 1, 2]);
  assert.ok(payloads.every(p => p.write.kind === 'post-in-run'));
});

test('a status event is one card on the run root: title, colour, task, seat, pull request and checks', () => {
  const [card] = formatEvent({ kind: 'run.status', run, status: 'pr_ready', at: Date.UTC(2026, 11, 1),
    pullRequest: { number: 12, url: 'https://github.com/acme/app/pull/12', title: 'Fix login' }, checks: { passed: 11, failed: 0, pending: 1 },
    summary: 'Ready for review. See [run](https://peter.getbb.app/threads/thr_1).' }, options);
  assert.deepEqual(card!.write, { kind: 'run-root', runId: 'run_1', threadName: 'NM-1 · Fix the login form' });
  assert.equal(card!.rootReaction, '🟢');
  assert.deepEqual(card!.body.embeds, [{
    title: 'Fix the login form',
    description: '🟢 **Pull request ready**\nReady for review. See run.',
    color: 0x23a55a,
    fields: [
      { name: 'Task', value: 'NM-1', inline: true },
      { name: 'Seat', value: 'Opus 5.5 · xhigh', inline: true },
      { name: 'Pull request', value: '[#12](https://github.com/acme/app/pull/12) Fix login', inline: true },
      { name: 'Checks', value: '✅ 11 passed · ⏳ 1 pending', inline: true },
    ],
    timestamp: '2026-12-01T00:00:00.000Z',
  }]);
  // A pull request URL that is not GitHub keeps only its number.
  const [other] = formatEvent({ kind: 'run.status', run, status: 'working', pullRequest: { number: 4, url: 'https://peter.getbb.app/x', title: null }, checks: null, summary: null, at: 0 }, options);
  assert.equal(other!.body.embeds![0]!.fields!.find(f => f.name === 'Pull request')!.value, '#4');
});

test('without a thread, a run reply names its run in the channel; with a bot thread it goes under the run', () => {
  const flat = formatEvent(reply('Done.'), { ...options, capabilities: webhookCapabilities('channel-message') });
  assert.deepEqual(flat[0]!.write, { kind: 'post' });
  assert.equal(flat[0]!.body.content, '-# NM-1 · Fix the login form\nDone.');
  const bot = formatEvent(reply('Done.'), { ...options, capabilities: { runRoot: 'channel-message', threadFromMessage: true, reactions: false, maxFileBytes: 10 * 1024 * 1024 } });
  assert.deepEqual(bot[0]!.write, { kind: 'post-in-run', runId: 'run_1' });
  assert.equal(bot[0]!.body.content, 'Done.');
});

test('content with a link does not unfurl; embeds stay within every limit', () => {
  const [p] = formatEvent(reply('See https://github.com/acme/app/pull/1'), options);
  assert.equal(p!.body.flags, 1 << 2);
  assert.equal(formatEvent(reply('No links.'), options)[0]!.body.flags, undefined);
  const [card] = formatEvent({ kind: 'run.status', run: { ...run, title: 'T'.repeat(400), seat: 'S'.repeat(2000) }, status: 'failed', pullRequest: null, checks: null,
    summary: 'word '.repeat(3000), at: 0 }, options);
  const e = card!.body.embeds![0]!;
  assert.ok(e.title!.length <= LIMITS.embedTitle && e.description!.length <= LIMITS.embedDescription);
  assert.ok(e.fields!.every(f => f.name.length <= LIMITS.embedFieldName && f.value.length <= LIMITS.embedFieldValue));
});

test('BB and private links, credentials and home paths leave no output field, literal or encoded', () => {
  const token = 'ghp_0123456789abcdefghijklmnopqrstuvwxyzAB';
  const bb = 'https://peter.getbb.app/threads/thr_1';
  const leaks = (json: string) => [
    /getbb\.app/i, /localhost/, /10\.1\.2\.3/, /0123456789abcdefghijklmnopqrstuvwxyz/, /someone/,
    /%2F%2Fpeter/i, /ghp%5F/i, /&#103;hp/, /hunter2/,
  ].filter(p => p.test(json)).map(String);
  const events: FormatEvent[] = [
    // A code fence, a code span, a visual block and encoded forms, short enough for one message.
    reply([
      '```sh', `curl ${bb} http://localhost:5173/a http://10.1.2.3/x`, 'cat /Users/someone/.env', '```', '',
      `Open \`${bb}\` or peter.getbb.app/threads/thr_2.`, '',
      '```ui', `{"title":"See ${bb}","body":"tok \\u0067hp_0123456789abcdefghijklmnopqrstuvwxyzAB"}`, '```', '',
      `[web](https://example.com/?next=https%3A%2F%2Fpeter.getbb.app%2Fthreads) and key ghp%5F0123456789abcdefghijklmnopqrstuvwxyzAB`, '',
      'Entity &#103;hp_0123456789abcdefghijklmnopqrstuvwxyzAB', '',
    ].join('\n')),
    // One fence too long for a message: the reply goes to reply.md.
    reply('```\n' + `curl ${bb} -H "Authorization: Bearer ${token}"\n`.repeat(60) + '```'),
    { kind: 'message', title: `Title &#103;hp_0123456789abcdefghijklmnopqrstuvwxyzAB \`${bb}\``, markdown: 'ok', at: 0,
      screenshots: [{ ref: 'r', fileName: 'ghp%5F0123456789abcdefghijklmnopqrstuvwxyzAB.png', contentType: 'image/png', bytes: 10, alt: `Alt \`${bb}\` &#103;hp_0123456789abcdefghijklmnopqrstuvwxyzAB`, label: null }] },
    { kind: 'run.status', run: { ...run, title: `Run \`${bb}\``, seat: `\`http://localhost:3000\`` }, status: 'pr_ready', at: 0,
      pullRequest: { number: 7, url: 'https://user:hunter2@github.com/acme/app/pull/7?token=abc123secret#frag', title: `PR \`${bb}\`` },
      checks: null, summary: '```\n' + `${bb}\n`.repeat(400) },
    { kind: 'alert', alert: 'question', title: `Q \`${bb}\``, detail: '```\n' + `${bb} ${token}\n`.repeat(80), threadId: 'thr_1',
      link: 'https://user:hunter2@peter.example/threads/thr_1?token=abc123secret#x', ping: null, at: 0 },
  ];
  for (const event of events) {
    const payloads = formatEvent(event, options);
    const json = JSON.stringify(payloads);
    assert.deepEqual(leaks(json), [], `${event.kind}: ${json.slice(0, 400)}`);
  }
  const [card] = formatEvent(events[3]!, options);
  assert.equal(card!.body.embeds![0]!.fields!.find(f => f.name === 'Pull request')!.value, '[#7](https://github.com/acme/app/pull/7) PR [BB link]');
  const [alert] = formatEvent(events[4]!, options);
  assert.equal(alert!.body.embeds![0]!.url, 'https://peter.example/threads/thr_1', 'the alert keeps its BB link, without what could carry a secret');
  const [code] = formatEvent(events[0]!, options);
  assert.match(code!.body.content!, /^```sh\ncurl \[BB link\] \[local link\] \[local link\]\ncat ~\/\.env\n```/);
  // Web links are untouched.
  assert.equal(convert('[docs](https://example.com/docs?q=1) and `https://example.com/x`'), '[docs](https://example.com/docs?q=1) and `https://example.com/x`');
});

test('a status summary or a reply that is one long code fence still shows its first lines', () => {
  const log = Array.from({ length: 400 }, (_, i) => `line ${i}`).join('\n');
  const [card] = formatEvent({ kind: 'run.status', run, status: 'failed', pullRequest: null, checks: null, summary: '```\n' + log, at: 0 }, options);
  assert.match(card!.body.embeds![0]!.description!, /^🔴 \*\*Failed\*\*\nline 0\nline 1\n/);
  const [only] = formatEvent(reply('```\n' + log + '\n```'), options);
  assert.match(only!.body.content!, /^line 0\nline 1\n[\s\S]*\n-# The full reply is attached as reply\.md \(\d+ lines\)\.$/);
  assert.equal(only!.files[0]!.filename, 'reply.md');
});
