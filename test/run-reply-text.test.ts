/**
 * What of a run's final reply reaches Discord (FV-40, NM-3737, review read 2). Each case goes through
 * the real sweep on a bare database: the real migrations, sealer, cleaning and formatter, with BB
 * faked. Only the full form's message text is read.
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import Database from 'better-sqlite3';
import { MIGRATIONS } from '../src/db.ts';
import { createSealer } from '../src/egress.ts';
import { recordCreatedRunThread } from '../src/bot/archive.ts';
import { createRunReplies } from '../src/bot/run-replies.ts';
import type { DiscordPayload } from '../src/discord/types.ts';
import { CH, PETER } from './fakes/host.ts';

let seq = 0;
/** The text Discord would be sent for a run whose final reply is `output`. */
async function posted(output: string): Promise<string> {
  const db = new Database(':memory:');
  for (const sql of MIGRATIONS) db.exec(sql);
  const id = String(1600000000000000000n + BigInt(++seq));
  db.prepare(`INSERT INTO bot_starts(request_id,channel,author_id,state,project_id,host_id,seat,work,provider,model,effort,permission_mode,pull_request,workspace,title,sent_at,run_thread_id)
    VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(id, 'factory', PETER, 'confirmed', 'proj_npi', 'host_peter', 'chores-reviews', 'chore', 'codex', 'gpt-6.2-sol', 'high', 'accept-edits', 'ready', 'bb-worktree', 'title', 0, 'thr_run');
  db.prepare('INSERT INTO bot_threads(discord_thread_id,origin_message_id,channel,parent_channel_id,author_id,request,created_at) VALUES(?,?,?,?,?,?,?)').run(id, id, 'factory', CH, PETER, 'request', 0);
  recordCreatedRunThread(db as never, id);
  let payloads: DiscordPayload[] = [];
  const sweep = createRunReplies({
    db: db as never, seal: createSealer(() => ({ secrets: [], bbHosts: [] })),
    runs: {
      get: async ({ threadId }) => ({ id: threadId, status: 'idle', deletedAt: null, queuedMessageCount: 0, environmentId: null }),
      output: async () => ({ output }),
      pullRequest: async () => ({ outcome: 'absent' }),
    },
    channels: { get: () => ({ discordChannelId: CH }) as never },
    delivery: { postPayloads: (_e: string, _l: string, _d: string, p: DiscordPayload[]) => { payloads = p; return true; } } as never,
    on: () => true, paused: () => false, queued: () => undefined,
  });
  await sweep(() => true, new AbortController().signal);
  const full = payloads.filter(p => p.shows === 'full');
  assert.equal(full.length, 1, 'one message was queued');
  return String(full[0]!.body.content ?? '');
}

const SIG = 'Zm9vYmFyU2lnbmF0dXJlVmFsdWUxMjM0NTY3ODkw';

// Item 1: a link's query and fragment go, wherever a link pattern would have stopped.
const QUERIES: [string, string, string][] = [
  ['an Azure SAS link with parentheses in its path (read 2)', `https://acct.blob.core.windows.net/reports/Q4%20report(1).pdf?sv=2022-11-02&se=2026-12-31&sr=b&sp=r&sig=${SIG}%3D`, 'https://acct.blob.core.windows.net/reports/Q4%20report'],
  ['an apostrophe in the path', `https://cdn.example.com/files/Peter's%20notes.pdf?token=${SIG}`, 'https://cdn.example.com/files/Peter'],
  ['braces in the path', `https://api.example.com/v1/{tenant}/export?sig=${SIG}`, 'https://api.example.com/v1/'],
  ['a pipe in the path', `https://files.example.com/a|b/c.zip?X-Amz-Signature=${SIG}`, 'https://files.example.com/a'],
  ['a backslash in the path', `https://files.example.com/a\\b/c.zip?X-Amz-Signature=${SIG}`, 'https://files.example.com/a'],
  ['a caret in the path', `https://files.example.com/a^b/c.zip?X-Amz-Signature=${SIG}`, 'https://files.example.com/a'],
  ['a fragment carrying a token', `https://app.example.com/callback#access_token=${SIG}&state=1`, 'https://app.example.com/callback'],
  ['a JSON-escaped link', `{"url": "https:\\/\\/bucket.s3.amazonaws.com\\/x.png?X-Amz-Signature=${SIG}"}`, 'bucket.s3.amazonaws.com'],
  ['a link with no scheme', `Upload to acct.blob.core.windows.net/c/b.pdf?sv=2022&sig=${SIG} next`, 'acct.blob.core.windows.net/c/b.pdf'],
  ['a link inside a Markdown link', `[the file](https://files.example.com/a(b)/c.zip?sig=${SIG})`, 'files.example.com'],
  ['a fully percent-encoded link', `https%3A%2F%2Ffiles.example.com%2Fc.zip%3Fsig%3D${SIG}`, 'files.example.com'],
];
for (const [name, line, kept] of QUERIES) {
  test(`run text: the query of ${name} never reaches Discord (review read 2, item 1)`, async () => {
    const content = await posted(`Here it is.\n\n${line}\n\nDone.`);
    assert.ok(!content.includes(SIG), `the signature went out: ${content}`);
    assert.ok(content.includes(kept), `the link before its query stays: ${content}`);
    assert.match(content, /Done\./);
  });
}

// Item 2: the value of a key that names a secret goes, quoted or not, in a code fence or not.
const KEYS: [string, string][] = [
  ['APP_KEY=', 'APP_KEY=base64:2fl+Ktvkfl+Fuz4Qp/A75G2RTiWVA/ZoKZvp6fiiM10='],
  ['DB_PASS=', 'DB_PASS=Hunter2xyz9'],
  ['SMTP_PASS=', 'SMTP_PASS="mail pass 77"'],
  ['MYSQL_PWD=', "MYSQL_PWD='zz9top'"],
  ['GPG_PASSPHRASE:', 'GPG_PASSPHRASE: correcthorse'],
  ['WP_AUTH_SALT=', 'WP_AUTH_SALT=ab#cd!ef'],
  ['SENTRY_DSN=', 'SENTRY_DSN=https://abc123@o1.ingest.sentry.io/42'],
  ['CLIENT_SECRET:', 'CLIENT_SECRET: shh'],
  ['GITHUB_TOKEN =', 'GITHUB_TOKEN = plainvalue'],
  ['GOOGLE_CREDENTIALS=', 'GOOGLE_CREDENTIALS={"type":"service_account"}'],
  ['encryption_key:', 'encryption_key: lowercasevalue'],
  ['SIGNING_KEY:', 'SIGNING_KEY: 9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08'],
  ['"api_key":', '{"api_key": "abc"}'],
];
for (const [key, line] of KEYS) {
  for (const fenced of [false, true]) {
    test(`run text: the value of ${key} never reaches Discord${fenced ? ' inside a code fence' : ''} (review read 2, item 2)`, async () => {
      const value = line.slice(line.indexOf(key) + key.length).trim().replace(/^["']|["'}]+$/g, '');
      const content = await posted(fenced ? `The env:\n\n\`\`\`env\n${line}\n\`\`\`\n\nDone.` : `The env: ${line}\n\nDone.`);
      assert.ok(!content.includes(value), `the value went out: ${content}`);
      assert.ok(content.includes(key.replace(/\s*[=:]\s*$/, '').replace(/^"|"$/g, '').replace(/"$/, '')), `the key stays: ${content}`);
    });
  }
}

// Review read 3: a secret-named key's value, however the reply formats the pair in Markdown, as a
// hash entry, a table row, or a common way a model writes key and value (the sweep after read 3).
const PW = 'Hunter2xyz9';
const FORMATTED: [string, string][] = [
  ['a list item with a backticked key and value', `- \`DB_PASS\`: \`${PW}\``],
  ['a backticked value after =', `DB_PASS = \`${PW}\``],
  ['a bold key before the colon', `**DB_PASS**: ${PW}`],
  ['a bold key with the colon inside', `**Password:** ${PW}`],
  ['a PHP or Ruby hash entry, single-quoted', `'password' => '${PW}',`],
  ['a hash entry, double-quoted', `"DB_PASS" => "${PW}"`],
  ['a Markdown table row', `| Name | Value |\n|---|---|\n| DB_PASS | ${PW} |`],
  ['a table row with a backticked key and value', `| \`DB_PASS\` | \`${PW}\` |`],
  ['double underscore emphasis', `__DB_PASS__: ${PW}`],
  ['single asterisk emphasis', `*DB_PASS*: ${PW}`],
  ['single underscore emphasis', `_DB_PASS_: ${PW}`],
  ['bold code around the key', `**\`DB_PASS\`**: ${PW}`],
  ['a bold value', `DB_PASS: **${PW}**`],
  ['bold code around the value', `DB_PASS: **\`${PW}\`**`],
  ['a backticked value with a space in it', `DB_PASS: \`${PW} 77\``],
  ['a YAML list item', `env:\n  - DB_PASS: ${PW}`],
  ['a compose environment list item', `environment:\n  - DB_PASS=${PW}`],
  ['an arrow separator', `DB_PASS -> ${PW}`],
  ['set ... to ... in prose', `I set \`DB_PASS\` to \`${PW}\` in the vault.`],
  ['updated ... to ... in prose', `Updated SMTP_PASS to ${PW} for the mailer.`],
  ['a Kubernetes name and value pair', `env:\n  - name: DB_PASS\n    value: "${PW}"`],
  ['a command-line flag with a space', `mysql --password ${PW} -h db`],
  ['an XML element', `<password>${PW}</password>`],
  ['a unicode arrow', `DB_PASS → ${PW}`],
  ['an em dash after a bold key', `* **DB_PASS** — \`${PW}\``],
  ['a spaced hyphen', `DB_PASS - ${PW}`],
  ['set the ... to ... in prose', `I set the DB_PASS to ${PW} today.`],
  ['is and a backticked value', `The password is \`${PW}\`.`],
  ['a YAML block scalar', `DB_PASS: |\n  ${PW}\n  second line`],
];
for (const [name, text] of FORMATTED) {
  test(`run text: a secret-named key's value in ${name} never reaches Discord (review read 3)`, async () => {
    const content = await posted(`Done:\n\n${text}\n\nThat is all.`);
    assert.ok(!content.includes(PW), `the value went out: ${content}`);
    // The formatter drops HTML tags, so an XML element's name does not reach Discord either.
    assert.match(content, name === 'an XML element' ? /\[redacted\]/ : /PASS|password/i, `the key stays: ${content}`);
    assert.match(content, /That is all\./);
  });
}

const FORMATTED_KEPT: [string, string][] = [
  ['a table header whose first column is Key', '| Key | Description |\n|---|---|\n| a | b |'],
  ['a check results table', '| Check | Result | Time |\n|---|---|---|\n| Build | pass | 2m |\n| pass | 584 | 3m |'],
  ['a type word in a backticked value', '- `DB_PASS`: `string`'],
  ['a variable reference in a hash entry', "'password' => '${DB_PASS}',"],
  ['bold emphasis that closes after a redacted value', 'DB_PASS: **x9y8z7**'],
];
for (const [name, text] of FORMATTED_KEPT) {
  test(`run text: ${name} stays readable (review read 3)`, async () => {
    const content = await posted(`Done:\n\n${text}\n\nThat is all.`);
    if (name.startsWith('bold emphasis')) assert.ok(content.includes('DB_PASS: **[redacted]**'), content);
    // The formatter draws a table as aligned columns in a code block, so the header's words are what stay.
    else if (name.startsWith('a table header')) assert.match(content, /Key +Description/, content);
    else if (name.startsWith('a check results')) assert.match(content, /Build +pass +2m\npass +584 +3m/, content);
    else assert.ok(content.includes(text), `it was changed: ${content}`);
  });
}

/** A fake token built at run time, so a secret scanner reading the source sees no token. */
const fake = (...parts: string[]) => parts.join('');

// Item 3: a long high-entropy run, or a prefixed key shape, goes; ordinary text and git SHAs stay.
const CAUGHT: [string, string][] = [
  ['a base64 run of 40', 'Qm9iIGlzIGEgc2VjcmV0IGtleSBmb3IgdGVzdHM5'],
  ['a base64url run of 43', 'dGhpc0lzQVNlY3JldEtleV9mb3ItdGVzdHMxMjM0NTY'],
  ['a base64 run with slashes', 'kJ8s/Qw3Lm9Zx2Vb7Np4Rt6Yu1Io0PaSdFgHjKlZx'],
  ['a hex run longer than 40', '9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08'],
  ['a Shopify token', fake('shp', 'at_4f8a2c91d7e3b6058c1fa94e2d7b3c60')],
  ['a Linear key', fake('lin', '_api_Ab3dE5gH7jK9mN1pQ3sT5vW7yZ9bC1dE3fG5hJ7')],
  ['a PyPI token', fake('py', 'pi-AgEIcHlwaS5vcmcCJGFiY2RlZjEyLTM0NTYtNzg5MA')],
  ['a DigitalOcean token', fake('dop', '_v1_0123456789abcdef0123456789abcdef0123456789abcdef0123456789ab')],
  ['a Grafana service account token', fake('gl', 'sa_Ab3dE5gH7jK9mN1pQ3sT5vW7yZ9bC1dE_0a1b2c3d')],
];
for (const [name, secret] of CAUGHT) {
  test(`run text: ${name} never reaches Discord (review read 2, item 3)`, async () => {
    const content = await posted(`It used ${secret} to sign in.\n\nDone.`);
    assert.ok(!content.includes(secret), `it went out: ${content}`);
    assert.match(content, /It used .* to sign in\./);
  });
}

const KEPT: [string, string][] = [
  ['a full git SHA', '722055bfef7ec2af04e458ac5d755e1e8e2087fe'],
  ['a short git SHA', '135ed9c'],
  ['a UUID', '3f2b8c1e-4d5a-4e6f-9a7b-1c2d3e4f5a6b'],
  ['a UUID that starts with a letter', 'a3f2b8c1-4d5a-4e6f-9a7b-1c2d3e4f5a6b'],
  ['a branch name', 'feat/NM-3737-post-run-reply'],
  ['a test name with digits', 'test_createRunRepliesForEveryThread2'],
  ['a link to a heading in a file', 'docs/README.md#a-finished-runs-reply'],
  ['a GitHub file link with capitals and digits', 'https://github.com/Org/Repo2/blob/main/src/FileName.ts'],
  ['a file path', 'src/bot/run-replies.ts'],
  ['a long camelCase identifier', 'createRunRepliesForEveryThreadInChannel'],
  ['a long path with capitals', 'src/components/UserProfile/AvatarEditor'],
  ['a pull request link', 'https://github.com/peterkimpk1/bb-plugin-discord-notifications/pull/20'],
  ['a Discord id', '1577815718064427038'],
  ['an npm script', 'npm run test:parity -- 97e70f9'],
];
for (const [name, text] of KEPT) {
  test(`run text: ${name} stays readable (review read 2, item 3)`, async () => {
    const content = await posted(`See ${text} for it.`);
    assert.ok(content.includes(text), `it was changed: ${content}`);
  });
}
