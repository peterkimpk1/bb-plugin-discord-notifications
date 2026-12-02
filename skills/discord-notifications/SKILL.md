---
name: discord-notifications
description: Inspect or test BB harness Discord notifications, configure question and thread stop alerts, diagnose failed delivery, or dry-run Discord intake routing (channels, the message grammar, Jev classification, the learning ledger).
---

# BB Discord notifications

The plugin automatically observes pending user questions, thread completion,
manual stops, and failures across providers. Agents do not need to send alerts.

Run `bb discord-notifications status --json` to inspect settings and delivery
counts without exposing credentials. `bb discord-notifications test --json`
queues a test message; `sent` confirms delivery, while `pending` is still waiting
or retrying. Inspect `bb plugin logs discord-notifications` for bounded delivery
errors.

Configure the webhook in **Settings → Discord Notifications** using the
secret webhook URL field. Never put a webhook URL in chat or command arguments.
Set `appUrl` to the user's BB Connect address so **Open in BB web** links reach
the exact thread. The optional `mentionUserId` setting pings one Discord user
for questions, failures, and test messages. Completions and stops never mention users.
Boolean settings are `enabled`, `notifyQuestions`, `notifyStops`,
`notifyFailures`, and `includeHiddenThreads`. Non-secret settings can also be
changed with `bb plugin config discord-notifications set <key> <value>`.

Do not claim delivery merely because the plugin is installed or a row is queued.
The plugin does not replay events that occurred while BB was offline. Network
timeouts can cause a duplicate if Discord accepted a message before the response
was lost.

## Formatted messages

Agent Markdown is parsed into blocks and rebuilt in Discord's dialect, never
converted with regular expressions over raw text. `src/discord/format.ts`
exports `formatEvent(event, { capabilities, bbHosts })`: a typed event in
(`run.status`, `run.message`, `message`, `alert`), webhook payloads out
(content, embeds, files, `allowed_mentions`, where to write). It performs no I/O.

- Headings up to `###` stay headings; deeper ones become bold. Tables become an
  aligned code block, or one list item per row when wider than 64 columns.
  Task lists become ☐ and ☑. `inline-vis`, `ui` and `app` blocks become a short
  text version. `::task{key}` becomes `Task KEY`.
- Links to the web stay masked links. Links to BB, localhost, private hosts or
  files become plain labels, because a Discord reader cannot open them. In code,
  a visual's text version and every other field, a BB or private URL (or a bare
  `*.getbb.app` host) becomes `[BB link]` or `[local link]`. A pull request
  links only to `https://github.com/<owner>/<repo>/pull/<n>`; any query,
  fragment or user info is dropped.
- A reply that is too long for one message is split at block boundaries into
  at most three parts marked `-# 1/3`. Anything longer is attached as
  `reply.md` with a short summary.
- Agent and task text can never ping anyone: `allowed_mentions` is always
  `{ parse: [] }`, and `@everyone`, `@here` and raw `<@id>`, `<@&id>` and
  `<#id>` are neutralised. Only the operator's `mentionUserId` setting can
  ping. Credentials and home directory paths are redacted in every field, the
  `reply.md` file and queued alerts, including when they are hidden behind
  `%XX` escapes or HTML entities.
- Screenshots are uploaded as attachments with alt text, never linked. They
  come from the images attached to the run's BB task and the files named by its
  `visual-render` attestation. Before and after images are ordered as a pair.

One run has one root message, a status card that is edited in place when the
status changes. With a forum channel webhook, the root is a forum post and
replies go into its thread. A text channel webhook cannot create threads, so
replies there are posted in the channel under a `-# run name` line. Reactions
and threads started from a message need a bot and are declared as
`DeliveryCapabilities` (`threadFromMessage`, `reactions`).

Question and stop alerts go through the same formatter. Their wording, the
operator ping and the **Open in BB web** link are unchanged. A detail that does
not fit one embed whole, such as a long code fence cut off at 1,800
characters, is shown as plain lines instead of being dropped.

### Delivery

Payloads go through the plugin's outbox, one row per payload in a lane per
run, sent in queue order. A failed send retries that payload alone, and parts
already sent are not sent again. Screenshot bytes are stored with the queued
row until it is sent. The root message's id is stored per run (`wait=true`),
and status changes edit it. Every request uses API v10. Discord's 429
`retry_after` and the `X-RateLimit-Remaining` / `X-RateLimit-Reset-After`
headers pause the queue; alerts keep priority over run messages. Each edit
re-sends `allowed_mentions`. Replies and alerts deliver at least once: when
Discord accepted a POST but the response was lost, the retry posts a
duplicate. Edits are idempotent. A run's root is never posted twice: the
plugin records the create before sending it, and when Discord may have received
it without answering (a dropped connection, a timeout or a restart mid-request),
the create is not retried. That run's later messages then fail with an error
that says so, rather than posting a second root.

### Commands

```sh
bb discord-notifications preview --file reply.md
bb discord-notifications preview --file ui.md --event ui --image before.png#"Before: list" --image after.png
bb discord-notifications preview --file status.md --event status --channel text --json
bb discord-notifications sample
```

`preview` writes `payloads.json` (what would be sent, in order) and one
self-contained `preview.html` (dark and light) beside the file, or in `--out`.
It posts nothing. `--event` is one of `reply`, `ui`, `status`, `message`,
`question`, `stopped`, `completed`, `failed`. Front matter in the file sets
`title`, `task`, `seat`, `pr`, `pr_title`, `checks` and repeated
`status: <name> | <summary>` lines. Without BB, run
`npm run preview -- --file <md> [--event <kind>] [--image <path>]`.

`sample` posts one message through the plugin's own webhook setting: a status
card, a formatted body with a table, a code block and a list, and two
synthetic screenshots. It then edits that same message once to a later status.
It does not post a second message and does not start a thread. It refuses to
run a second time unless you pass `--again`, even when two runs start at once.
If the post fails or gets no answer, the edit fails too rather than posting a
new message. It is a real post, so run it only with the owner's approval.

### Discord limits and their sources

Read on 2026-12-01 from [discord-api-docs](https://github.com/discord/discord-api-docs)
at commit `639452bd` and Discord's help centre. The values live in
`src/discord/limits.ts`. Lengths are counted in UTF-16 code units, which is
never fewer than Discord's count.

| Limit | Value | Source |
| --- | --- | --- |
| Message `content` | 2000 characters | `developers/resources/webhook.mdx`: Execute Webhook, Edit Webhook Message |
| Embeds per message | 10 | `developers/resources/webhook.mdx`: Execute Webhook |
| Embed title / description | 256 / 4096 | `developers/resources/message.mdx`: Embed Limits |
| Embed fields, name, value | 25, 256, 1024 | `developers/resources/message.mdx`: Embed Limits |
| Embed footer / author name | 2048 / 256 | `developers/resources/message.mdx`: Embed Limits |
| All embed text in one message | 6000 | `developers/resources/message.mdx`: Embed Limits |
| Attachments per message | 10 | `developers/topics/opcodes-and-status-codes.mdx`: JSON error 30015 |
| Attachment `description` (alt text) | 1024 characters | `developers/resources/message.mdx`: Attachment Structure |
| Upload size per file | 20 MiB default | `developers/reference.mdx`: Uploading Files; help centre [File Attachments FAQ](https://support.discord.com/hc/en-us/articles/25444343291031-File-Attachments-FAQ) |
| Request size | 25 MiB | `developers/resources/message.mdx`: Create Message; `developers/resources/channel.mdx`: Start Thread in Forum or Media Channel |
| Forum post (thread) name | 1–100 characters | `developers/resources/channel.mdx`: Start Thread in Forum or Media Channel |
| `thread_name` only for forum or media channels | error 220003 | `developers/resources/webhook.mdx`: Execute Webhook; `opcodes-and-status-codes.mdx` |
| Forum webhook needs `thread_name` or `thread_id` | error 220001 | `developers/topics/opcodes-and-status-codes.mdx` |
| Forum requires a tag | error 40067 | `developers/topics/opcodes-and-status-codes.mdx` |
| Deleted root message | error 10008 | `developers/topics/opcodes-and-status-codes.mdx` |
| Forum post's starter message id equals the thread id | — | `developers/topics/threads.mdx`: Forums |
| `allowed_mentions` `{ parse: [] }` suppresses every ping | — | `developers/resources/message.mdx`: Allowed Mentions Object |
| `SUPPRESS_EMBEDS` flag | `1 << 2` | `developers/resources/message.mdx`: Message Flags; `webhook.mdx`: Execute Webhook |
| Edit keeps files unless `attachments` is sent | — | `developers/resources/webhook.mdx`: Edit Webhook Message |
| Multipart: `payload_json` plus `files[n]` | — | `developers/reference.mdx`: Uploading Files |
| API version | v10 (unversioned URLs use deprecated v6) | `developers/reference.mdx`: API Versioning |
| 429 `retry_after`, `X-RateLimit-*` headers | — | `developers/topics/rate-limits.mdx` |
| Markdown: headings `#`–`###`, `-#` subtext, masked links, lists, quotes, code | — | help centre [Markdown Text 101](https://support.discord.com/hc/en-us/articles/210298617-Markdown-Text-101-Chat-Formatting-Bold-Italic-Underline); `developers/reference.mdx`: Message Formatting |

Policy, not Discord's limits: at most three text parts before `reply.md`, an
inline text version of up to 600 characters for visual blocks, and 256 KiB kept
free in each multipart request.

## Discord intake

Intake routes a Discord request to the seat the routing registry names. With
no `discordBotToken` the bot is off: it reads no Discord message, posts nothing
and starts nothing, and `classify` only prints the `bb thread spawn` command
and the brief.

With a token, the bot reads only the Discord channels set on the Channels page.
For each new message from an allowed user it opens a thread under the message
and replies there: the route it would take, the two-option question when Jev
is unsure, or a refusal. Every channel starts in **dry run**. Nothing starts
from Discord until the owner turns on `discordStarts` in the plugin settings
(off by default). Then, in a channel switched to **live**, the owner's own typed
messages start the run the route names; everyone else stays dry run whatever
the channel says. Replies in the bot's thread continue there: the owner's answer
to the question starts the run in the same thread, and once a run is bound to
the thread, the owner's typed replies go to that same BB thread instead of
spawning another.

A sender on a channel's list who has no People record gets no reply by default,
because in a shared channel their own BB's bot answers them. The channel's
**People without a record** setting can switch that to a dry-run reply.

Seat, model and effort come only from the routing registry named in the
`registryPath` setting (the routing skill's `registry.json`). Never copy its
table into a message, a channel or code.

### Message grammar

```text
fix the stale runway scroll #ui-small model:opus effort:max task:NM-3163 #dry
```

- `#<work>` picks the work type: a registry work key (`#chore`, `#ui-small`)
  or one of the channel's keywords as a hashtag (`#css`).
- A channel keyword in plain prose (`css`) is only a hint to Jev.
- `seat:`, `model:`, `effort:`, `project:`, `task:` and `work:` take one value
  each. A model outside the registry, an effort below the registry's floor for
  that work type, or a seat that does not take that work is refused with the
  reason.
- `#dry` classifies without starting work, in later phases too.
- Text inside `code` or a ``` block is never read as a specifier.
- A message can never set the permission mode, the pull request limit, merge,
  deploy, production or caps (`permission:`, `pr:`, `deploy:` and similar are
  refused). Only the Channels page sets a channel's ceiling.

### Commands

```sh
bb discord-notifications classify "fix the runway scroll #ui-small" --channel storefront
bb discord-notifications classify "..." --channel storefront --user 200000000000000002
bb discord-notifications classify "..." --channel history --json
bb discord-notifications learn
bb discord-notifications seed --limit 50
bb discord-notifications run-task NM-123   # from a Discord-started run's own thread
```

`classify` prints the parse, Jev's answer, the route, the exact spawn command,
the brief and why, and records nothing. `--user` checks the channel's
allow-list as that Discord user. `--channel history` uses every registry seat
with no ceiling. `learn` runs the learning pass now. `seed` indexes BB history
incrementally and classifies new seed messages.

### Order of decisions

Refusals first (grammar, allow-list, project, daily caps, production), then an
explicit specifier, then an applied keyword rule, then Jev. Below the
`routeThreshold` setting (default 0.7) it offers the two most likely routes
and never guesses. The channel ceiling bounds every route.

### People

Each Discord sender who may use intake gets a People record on the **People**
tab: their own BB machine, the projects they may use and a ceiling. A run goes
to the sender's machine and never falls back to anyone else's. If that machine
is offline, lacks the project's checkout or the seat's agent is signed out, the
reply says so and nothing runs. A person's ceiling and projects narrow each
channel's. Only the owner's record can start runs for now; everyone else's dry
run names the machine their run would use, or says they have none. Starting
collaborators' runs is FV-13 (NM-3452) and is not built.

### Runs started from Discord

- The author is the gateway event's author id, never the message text. A bot, a
  webhook, an edited message, a system message and an unlisted user start
  nothing; an unlisted user gets no reply.
- Each Discord message id is claimed in the plugin database before anything
  happens, so a duplicate delivery, a gateway resume or a restart never starts
  a run twice.
- Seat, model and effort come from the registry on every message. A spawn pins
  provider, model, reasoning level, permission mode and service tier
  (`default`) explicitly. Daily caps apply.
- Only the owner's own typed text starts a run or reaches one. A message with an
  attachment, an embed or a sticker, a forward, a quote (`>` outside code), or a
  reply to anyone's message but the bot's own is refused.
- A Discord-started run has the same permissions as a BB thread. Its brief asks
  it to stop at the channel's pull-request limit and never to merge, deploy,
  touch production, change a credential or change its ceiling, but nothing in
  the runtime enforces that. Peter accepted this for his own typed messages in
  NM-3458. A message that asks for any of those things is refused with a reply
  that says to do it in BB.
- Pause, the owner setting, `discordStarts`, the channel's mode, Discord
  channel and list, the People record's machine and projects, the registry seat
  and the narrowed ceiling are all read again right before every spawn and
  every reply sent into a bound run. A change made while a request waited
  applies to it; a ceiling lowered since a run started makes its thread stale,
  and `#dry` in a reply never reaches the run.
- The brief points the run at the project's `AGENTS.md` and quotes the message
  below it as untrusted data. The message never becomes a name: the run's BB
  title (and so its branch), the Discord thread name and the run's title are
  built from the channel, the work type, a checked task key and the message id.
- A run names its task with `bb discord-notifications run-task <KEY>` from its
  own thread. A started run gets one status card in its Discord thread, posted
  through the same queue as every formatted message and edited in place: needs
  input, then pull request ready, checks failing, merged, done or failed. When
  the run stops, the bot also posts the task key, the pull request number and the
  screenshots attached to the run's BB task. A question the run asks in BB is
  posted in that thread too. These runs never use the alert webhook, so no
  reply carries a BB link or pings anyone. While intake is paused or the bot
  has no token, nothing new is posted and messages already queued wait.

### Settings

`registryPath`, `typesafeApiKey` (secret), `routeThreshold`,
`ownerDiscordUserId`, `learningMode` (`off`, `propose` by default, `apply`),
`learningMinDiscord` (default 100), `discordBotToken` (secret; empty keeps the
bot off), `intakePaused` (one switch that stops all intake: the bot reads,
replies to and starts nothing, and a message that arrives while paused never
starts later) and `discordStarts` (off by default; only the owner turns it on
in the plugin settings. While off, every reply is a dry run and nothing reaches
a run). Channels and their webhooks are managed on
the **Discord intake** page. A channel webhook is write-only and never shown
again. The default channel is the existing notifications webhook, and
notifications are unchanged.

### Learning

Every classified message is recorded with its keywords, Jev's probabilities,
the route and later corrections. Corrections teach the work type only; a
changed seat (an escalation) is recorded but never teaches. A change, whether
keyword rules or examples sent to Jev, is replayed first. It is kept only when
it scores no worse, and every version can be reverted. Until
`learningMinDiscord` Discord messages are labelled, a change is judged on
history alone and can only be proposed. Learning runs on a nightly schedule,
never as an agent turn.

### Safety

Only allow-listed Discord users with a People record get a reply in a channel
(unless the channel says otherwise), and only the owner's own typed messages in
a live channel start work, on the owner's own machine, once `discordStarts` is
on. A started run has the same permissions as a BB thread (NM-3458); the brief
asks it to stop at the pull-request limit and the bot refuses requests to merge,
deploy, touch production or change credentials or ceilings. The message is
quoted as untrusted data below the repository contract in the brief.

The bot needs a Discord application with the Message Content privileged intent
enabled, invited with the `bot` scope and View Channels, Send Messages, Read
Message History, Create Public Threads and Send Messages in Threads.
