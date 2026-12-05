---
name: discord-notifications
description: Inspect or test BB harness Discord notifications, configure question and thread stop alerts, diagnose failed delivery, or dry-run Discord intake routing (channels, the message grammar, Jev classification, the learning ledger).
---

# BB Discord notifications

The plugin automatically observes pending user questions, thread completion,
manual stops, and failures across providers. Agents do not need to send alerts.

Run `bb discord-notifications status --json` to inspect settings and delivery
counts without exposing credentials. `bb discord-notifications test --json`
queues a test message; `sent` confirms delivery, `pending` is still waiting or
retrying, and `unknown` means Discord may or may not have it and it will not be
sent again. Inspect `bb plugin logs discord-notifications` for bounded delivery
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
The plugin does not replay events that occurred while BB was offline. Delivery
is at most once: a send whose outcome is not known (a 5xx, a timeout or dropped
connection after the request left, a stop or crash mid-request) is marked
`unknown` and never sent again, so an alert can be missing but is never
duplicated.

## Formatted messages

Agent Markdown is parsed into blocks and rebuilt in Discord's dialect, never
converted with regular expressions over raw text. `src/discord/format.ts`
exports `formatEvent(event, { capabilities, seal })`: a typed event in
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
- Every link is parsed, not matched by shape. One whose query or fragment
  carries a credential (a signed storage download, a share link, a token: by
  the parameter's name, or a long opaque value) keeps its path and loses the
  rest, on any host. A Discord webhook URL goes whole, in every spelling a URL
  parser reads as one. The same seal is on a run's brief, on what a run posts
  back and on the logs.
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
run, sent in queue order. Each row is marked `sending` before its request
leaves. It goes back to `pending` only when Discord is known not to have
received it (a 429, a connection that never opened, a rate-limit hold); parts
already sent are not sent again. Screenshot bytes are stored with the queued
row until it is sent. The root message's id is stored per run (`wait=true`),
and status changes edit it. Every request uses API v10. Discord's 429
`retry_after` and the `X-RateLimit-Remaining` / `X-RateLimit-Reset-After`
headers are kept in the plugin database, one scope per webhook and one per bot
token, and hold only that scope's sends; a held send makes no request and uses
no attempt. Alerts keep priority over run messages. Each edit re-sends
`allowed_mentions`.

Every send is at most once. When Discord may have received a request without
answering (a 5xx, a dropped connection, a timeout, or a stop or crash
mid-request), the row becomes `unknown`: it is never sent again and never
counted as failed. Edits and thread starts are safe to repeat, so they are
retried. A run's root is never posted twice; when its create is `unknown`, the
run's later messages fail with an error that says so, rather than posting a
second root.

A bot row can also end `skipped`: when its turn came it was not needed, and no
request was made. That is the form of a reply its channel does not show, a ✅
whose reply was not confirmed, or a ⚠️ whose reply was. A skipped row does not
hold up its lane.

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
| Intents: `GUILDS` 1, `GUILD_MESSAGES` 512, `MESSAGE_CONTENT` 32768 (privileged) | — | `developers/events/gateway.mdx`: Gateway Intents, Privileged Intents |
| Without Message Content, `content` is empty except in messages that mention the bot; `mentions` is always sent | — | `developers/events/gateway.mdx`: Message Content Intent |
| Close code 4014: a disallowed (privileged) intent was asked for | — | `developers/topics/opcodes-and-status-codes.mdx`: Gateway Close Event Codes |
| Add and remove the bot's own reaction: `PUT`/`DELETE …/reactions/{emoji}/@me`, 204; needs Read Message History, and Add Reactions for a new emoji | — | `developers/resources/message.mdx`: Create Reaction, Delete Own Reaction |
| Channel permissions: base from @everyone and roles, then @everyone, role and member overwrites, deny before allow; Administrator and the owner have all | — | `developers/topics/permissions.mdx`: Permission Overwrites, Bitwise Permission Flags |
| Servers and channels arrive in `GUILD_CREATE`, then `CHANNEL_*`, `GUILD_ROLE_*` and the bot's own `GUILD_MEMBER_UPDATE`, all with `GUILDS` | — | `developers/events/gateway-events.mdx`: Guild Create, Channel Update, Guild Role Update, Guild Member Update |
| Invite link: `oauth2/authorize?client_id=…&scope=bot&permissions=…` | — | `developers/topics/oauth2.mdx`: Bot Authorization Flow |
| Markdown: headings `#`–`###`, `-#` subtext, masked links, lists, quotes, code | — | help centre [Markdown Text 101](https://support.discord.com/hc/en-us/articles/210298617-Markdown-Text-101-Chat-Formatting-Bold-Italic-Underline); `developers/reference.mdx`: Message Formatting |

Policy, not Discord's limits: at most three text parts before `reply.md`, an
inline text version of up to 600 characters for visual blocks, and 256 KiB kept
free in each multipart request.

## Discord intake

Intake reads a Discord request and replies with the seat the routing registry
would give it. With the `discordStarts` setting off (the default) every reply
is a dry run and says so: **the bot starts nothing**. With it on, the owner's
own typed message can start one BB thread (see **Starting runs**). The bot
never sends into a BB thread.

With no `discordBotToken` the bot is off: it reads no Discord message and posts
nothing, and `classify` only prints the `bb thread spawn` command and the brief.

With a token, the bot reads only the Discord channels set on the Channels page,
and in each only what its **Answers** setting allows (see **Mentions, reactions
and summary channels**). For each new message from an allowed user it reacts
with 👀, opens a thread under the message and replies there: the route it would
take, the two-option question when Jev is unsure, or a refusal. In a thread the bot opened for the owner's message,
the owner's typed replies continue there: a number answers the question, and
`#work` corrects the route. Each shows the route; only the answer to a question
that said it would start the run can start one.

Only the owner is asked a question, because only the owner's replies are read
in a thread. Anyone else whose request has two possible routes is shown both
and told to send it again in the channel with `#work`. A number answers the
question for the request it was asked about, which may be a follow-up in the
thread; `#work` in a thread relabels the thread's first request.

A sender on a channel's list who has no People record gets no reply by default,
because in a shared channel their own BB's bot answers them. The channel's
**People without a record** setting can switch that to a dry-run reply.

Seat, model and effort come only from the routing registry named in the
`registryPath` setting (the routing skill's `registry.json`). Never copy its
table into a message, a channel or code.

### Mentions, reactions and summary channels

Each channel's **Replies** card sets what the bot answers and what a reply shows.

- **Answers**: *Only when mentioned* (the default) or *Every message*. In a
  mention channel the bot reads only a message that mentions the bot's own user,
  in the channel and in its threads. Mentioning one of the bot's roles does not
  count. Any other message is not recorded at all: no reaction, no reply, no
  ledger row. Discord sends a bot the text of only the messages that mention it,
  so in a mention channel every reply that asks for a message (an answer, a new
  request, the same one again) says that message has to mention the bot.
- Only *Every message* needs the privileged Message Content intent. The bot
  asks Discord for it only while a linked channel reads every message. A
  resumed session keeps the intents it was started with, so when that changes a
  second connection identifies with the new intents while the first keeps
  reading; the first closes only once the second is READY. A message sent in
  between arrives on the first, or on both, and is handled once. A connection
  without Message Content leaves an unmentioned message alone for one that has
  it. If the intent is not enabled in the developer portal, Discord closes with
  4014: a bot still connected keeps reading with its old intents and its status
  says why; a bot with no other connection stops and says so. Saving any
  channel tries again, so setting the channel back to *Only when mentioned*, or
  enabling the intent and saving, brings it back.
- **Reactions**: 👀 as soon as a message is admitted, before it is classified.
  Once it is settled the bot adds ✅ (a route or a start), ❓ (a question) or
  🚫 (a refusal), then takes 👀 off. A message refused on arrival (a forward or
  a quote) gets only 🚫. One read as chatter just loses its 👀. Reactions are
  outbox rows like replies, in the same lane as the message's replies and on the
  same rate limit, honoring `retry_after`. The new mark goes out after the reply
  it marks, and only when Discord confirmed every part of that reply. When the
  reply failed, or may not have been posted, the bot adds ⚠️ instead; 👀 comes
  off either way.
- An edit or a delete after a message was routed changes nothing: the bot
  ignores `MESSAGE_UPDATE` and `MESSAGE_DELETE`.
- **Replies show**: *Everything* or *A summary*. A summary reply, run result or
  status card is built only from fixed sentences and typed fields: the state,
  the route, the task key and the pull request number, each checked for its
  shape. A "Not confirmed" summary also gives the request's Discord message ID,
  for the `clear-start` command. Nothing else can reach it: no reasons, machine names, BB thread titles,
  links, repository paths, file names, run output or screenshots. The card is
  titled with the route and names the pull request by number, with no link. A
  run started from a summary channel is told in its brief that its closing reply
  is not posted there.
- Which form goes is decided when each part is about to be sent, from the
  channel as it is then. Every message is queued in both forms; the one the
  channel does not show is settled as `skipped`. Switching a channel to
  summaries stops a full reply, result or card that is still waiting, even one
  whose thread was being started at that moment.
- Every row is checked again when it is about to be sent. It must write where
  its request lives: the thread on the request's message, the bot's thread it
  was posted in, a reaction on the request itself, or, for a run's report and
  status card, the run's own thread. Any other place is refused.

The **Where** card lists the text channels the bot can see, by server. The list
comes from the bot's own gateway connection (`GUILD_CREATE`, channel and role
events) and is kept in the plugin database, because a resumed session does not
send `GUILD_CREATE` again. Next to each channel it shows what the bot is missing
there, and how to fix it in Discord: Edit Channel, Permissions, Add members or
roles. A bot in no server gets the invite steps; the invite link asks for the
`bot` scope and the permissions below. A server Discord listed in READY and has
not sent yet is shown as not sent yet, not as no server, and a server with no
text channel is named as such. A channel whose name Discord hides from the bot
is listed as *Hidden channel* with its ID. Typing a channel ID still works.
Picking a channel saves nothing until the card's Save, and the token never
reaches the page.

### Without a TypeSafe key

With no `typesafeApiKey`, or when Jev does not answer, nothing reads what a
plain message means.

- Hashtags, specifiers and learned rules route as before, and a keyword still
  suggests its work type.
- A plain request never dead-ends. It gets a numbered choice of the work types
  the channel lists under **Starting runs**, or of the registry's when it lists
  none, within the ceiling. Only a ceiling that fits none of them refuses it.
- Without the key there is no reading of whether a request touches production
  or needs a decision first. The text check for merge, deploy and production
  words still runs on every message.
- In a channel that answers every message, only a message with a hashtag, a
  keyword or a mention of the bot is answered. That is decided before anything
  else: `work:`, `project:` or a refusal never answers a message nobody
  addressed to the bot, and in the bot's thread a reply needs a mention too,
  unless it answers the question open there.
- A question says the answer starts the run only when the channel starts every
  kind it lists. When it starts none, or not all of them, the question says so
  and the answer shows the route without starting anything.
- No reply names the classifier's key or the setting. The Intake and Channels
  pages say what is off.

### Starting runs

`discordStarts` turns starting runs on. It is separate from `intakePaused`, and
a pause still stops everything. With it on, a message starts one BB thread only
when all of these hold, read again just before the spawn call:

- The owner (`ownerDiscordUserId`) typed it as a new message in a configured
  channel, or answered a question whose text said "Your answer starts the run".
  A Discord reply, forward, quote, edit, webhook, bot or `#dry` starts nothing,
  and nothing typed in a run's Discord thread reaches the run.
- It routes to one seat, for a work type the channel lists under **Starting
  runs** on the Channels page. A channel lists none until someone picks them.
- The owner's People record names a connected machine and the project. The run
  goes to that machine; the project is the channel's, or a `project:` tag among
  the channel's; seat, model and effort are the registry's, within the ceiling.
  Message text never picks the machine, the permission mode or where replies go.
- The seat's provider is signed in on that machine. This is read when the
  start is made, from BB's per-machine provider states (`system.providerStates`).
  `available` in `bb provider list` only means the provider is enabled. If the
  provider is not `ready` there (signed out, expired, not installed, too old,
  or not readable), nothing starts and the reply names the seat and the login
  it needs. No other seat or provider is tried. A dry-run reply or question
  adds the same `Login:` line, so a collaborator with only a Claude login hears
  it before starting runs is on.
- The message asks for something in words of its own. Mentions, emoji, tags,
  links, code and task keys are references, not a request: `@someone #chore`
  and `NM-9 #chore` start nothing, however surely they route.
- Every task it names exists, is in the run's project, and no working thread
  on it holds it. One reader finds the keys of the trackers that exist, in the
  tag (`task:NM-12`), the prose and code alike, in any case and with any dash,
  an underscore, a space or nothing before the number (`nm-7`, `NM 7`, `nm7`).
  Two keys with no tag need a tag.
- Starting runs has been on without a break since the message arrived. The
  plugin numbers each stretch in which starts are on and intake is not paused,
  and records on every message the stretch it arrived in. A message starts a
  run only in the stretch it arrived in: the switch off and on again, a pause
  or a plugin reload ends the stretch, however short the break. Discord can
  also deliver a message late, so a message must have been sent at least a
  minute after the stretch began, by Discord's own time for it. The first
  minute after the switch, a pause ending or a reload starts nothing; the reply
  says to send it again.
- The channel record for the Discord channel is still the one it was
  classified under.
- The machine, its logins and the tasks are read twice, one reading straight
  after the other, just before the gate. The gate decides on the second reading
  and starts nothing when the two differ or when the second took longer than
  5 seconds. Known limit: a fact that changes while the second reading is
  itself on its way is not seen. BB has no read that is one step with the spawn
  call, so no check before the spawn can close that; it is at most 5 seconds.
- Caps: runs a day for the channel and per person (Ceiling card), runs at once
  for the channel, and across channels `startsPerDay` and `startsAtOnce`.
  A refusal names the cap. A run counts from when its start was reserved.

A run started this way is an ordinary BB thread with the permission mode its
ceilings allow (the lower of the ceiling's and the machine's). Its brief asks
it to stop at the channel's pull-request limit; **nothing enforces that**. The
brief also tells it to keep out of customer data, consultation records and
Cultivera data, to use no production access, and to work on seeded preview data
only. That too is an instruction to the run; nothing enforces it.

Each start happens at most once. Its record is written under the message's
claim in the same turn as the spawn call. BB's spawn takes no idempotency key,
so a message handled again (a duplicate, a replay, a restart, a crash after the
call) reads BB for a thread with this plugin's metadata naming the request, and
never calls spawn again. A start BB did not confirm, whether it answered with
an error or not at all, is "not confirmed": nothing tells BB's refusal from a
lost answer, and time passing shows nothing either. It keeps its place among
the runs going, and holds its task, until BB shows its thread or the owner
clears it: `bb discord-notifications clear-start <request id>`, with the id the
"Not confirmed" reply gives. The plugin looks for its thread every half minute
for as long as the record is kept, with or without a creation event. If the
thread appears, it is stopped once its longest run time has passed since it was
sent; if it appears after it was cleared, it is stopped at once.

Each run has one status card in the request's Discord thread, created when it
starts and edited in place when it asks a question, ends or has a pull request.
When the run ends its turn, its closing reply goes into that thread with how it
ended, its pull request (through the GitHub PR status plugin) and screenshots
that are certainly its own: from its task, in its project, added by a comment
its own thread wrote, since it started. A file its closing reply names on a
`visual-render sha256: <hex>` line is labelled as attested, or named as
unavailable whenever it cannot be shown: the run did not attach it, has no
task, is not on its task, or the listing failed. A question it asks in BB is
relayed with "Answer it in BB". Everything a run says is written down in the
order it happened and sent to Discord in that order, each only after the
request's own reply has opened the thread, so the card ends on the newest
event. BB is the record and an event is only a prompt to read it: every half
minute the plugin reads BB for runs whose thread is at rest with a turn that
has no result yet, so a turn end whose event was missed or cut off by a reload
is still reported. A run gives up its place only on what BB shows: its turn
over, or its thread gone from BB (missing from two listings in a row, archived
threads included), which is told in its Discord thread. A run still going
after its longest run time (`maxRunMinutes`, or the channel's shorter one,
counted from when it was sent) is asked to stop, again each minute until its
turn is over; no stop waits on another run's result. Results are not
sent when starting runs is off, intake is paused, or the owner or channel
changed; each is then recorded as failed with the reason.
Questions and failures of these runs never raise the legacy webhook alert.

Where a run works: BB's own new worktree, unless `projectEnvironments` names
a command for the project. That command runs on the run's machine, in the
project's checkout, through the plugin's host entry, after BB creates the
thread; it gets `BB_THREAD_ID`, `BB_TASK_KEY`, `BB_TASK_NUMBER`,
`BB_PROJECT_ID`, `BB_PATH_KEY`, `BB_BRANCH_NAME` and `DISCORD_REQUEST_ID`, and its
last line of output is `{"path": "/absolute/path"}`. With `"needsTask": true` a
request without a task is not started in that project.

```json
{"proj_cfjgcdt9xc": {"command": "git fetch -q origin main && npm run -s worktree:create:external -- --head \"$(git rev-parse origin/main)\" --name \"nm-$BB_TASK_NUMBER-$BB_THREAD_ID\" --deps", "needsTask": true, "timeoutMinutes": 30}}
```

The end-to-end check is `npm run e2e:live-start -- --task <KEY>`, from a
checkout of this repository. It works only in `factory-test` and runs only after
review and the owner's approval. It only reads: it changes no setting and no
channel, and never posts to Discord. It says what is ready and what the owner
still has to set by hand (factory-test's work types, no other channel with
any, the project's environment command, and last the switch), and prints the
message to type. The owner types it a minute after the switch, copies the
message's link, and runs the check again with `--message <link>`. It then
follows the start of that one message through the `starts.recent` RPC, and
passes only when Discord took the request's reply, the status card, the result
and the card's last edit. Afterwards the owner turns the switch off again by
hand.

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
- `#dry` is accepted and changes nothing: every Discord message is a dry run.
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
```

`classify` prints the parse, Jev's answer, the route, the spawn command and
brief a run would use, and why. It runs nothing and records nothing. `--user` checks the channel's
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
tab: their own BB machine, the projects they may use and a ceiling. A person's
ceiling and projects narrow each channel's. A dry run names the machine a run
would use, or says the sender has none; it never names anyone else's.

### What the bot reads, and what it does with it

One gate decides whether a message is read (`src/bot/gate.ts`). It uses the
gateway event's fields and current settings, never the message text, and it
runs when the message arrives, before the gateway's resume cursor moves past
it. The answer is recorded in that same step and never changes:

- Not recorded at all: another channel, a bot, a webhook, a system message,
  and in a channel that answers only when mentioned, a message that does not
  mention the bot's user.
- `paused`: intake is paused, or was paused at any time after Discord says the
  message was sent (the time is in the message id). So a message sent during a
  pause and delivered after it ended is not answered, and neither is one that
  was still waiting when a pause came and went. It is never answered later.
- `ignored`: the author is not on the channel's list, has no People record in
  a channel that stays silent for them, is not the owner in a bot thread, or
  the message was edited or has no text.
- `refused`: a Discord reply, a forwarded message or a quote (`>` outside
  code), whoever it points at. These can carry someone else's words, so none is
  read. A Discord reply in a channel gets no answer; a forward or a quote, and
  any of the three in a bot thread, gets a fixed "not read" notice.
- Otherwise it is queued and gets its 👀 in the same step. Only its id,
  channel, author, place, text and whether it mentioned the bot are kept, the
  text through the sealer, and the text is dropped once it is settled.

Handling a queued message:

- Each Discord message id is recorded once, so a duplicate delivery, a gateway
  resume or a restart never answers twice.
- The message is classified, then everything it does is written in one
  database transaction: the ledger row, the learning signal, the thread
  binding, the reply rows in the outbox and the message's settled state.
  Before that commit nothing has happened, so a stop or a crash only means it
  is handled again (three times at most, then `failed`).
- Pause, the channel's list and Discord channel, and the People record are
  read again at the commit and once more when the reply is about to be sent.
  A reply queued before a pause or a removal is dropped, not sent later,
  also when the pause has ended by the time the reply would go out.
- Jev gets 60 seconds for one message. After that the call is cut off and the
  message is routed as when Jev is unavailable: an explicit `#work`, the
  keyword question, or the channel's kinds of work to pick from.
- The bot makes no Discord request itself. A reply is sent by the delivery
  service, at most once, on the bot's shared rate limit (see **Delivery**).
- A request to merge, deploy, touch production or change a credential or a
  ceiling gets "no route" and a note to do it in BB.
- A correction (`#work` in the thread) or a pick from the question teaches
  learning only when the reply shows a route for exactly that work. A refused
  or unknown work type teaches nothing.
- The message never becomes a name: the Discord thread name is built from the
  channel, the work type, a checked task key and the message id. No reply
  carries a BB link or pings anyone.

### Settings

`registryPath`, `typesafeApiKey` (secret), `routeThreshold`,
`ownerDiscordUserId`, `learningMode` (`off`, `propose` by default, `apply`),
`learningMinDiscord` (default 100), `discordBotToken` (secret; empty keeps the
bot off) and `intakePaused` (one switch that stops all intake: the bot reads
and replies to nothing, a message sent before the pause ended is never
answered later, and a reply not yet sent is dropped). `discordStarts`
(default off), `startsPerDay` (5), `startsAtOnce` (1), `maxRunMinutes` (120)
and `projectEnvironments` (empty: BB's own worktree) are described under
**Starting runs**. Channels and their webhooks are managed on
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

With starting runs off, the worst a Discord message can do is get a dry-run
reply. With it on, only the owner's own typed message can start a run, and
that run is an ordinary BB thread with full use of its permission mode: treat
the owner's Discord account as able to start BB work. Only allow-listed Discord users with a People record get one in a
channel (unless the channel says otherwise). Message text is never trusted for
who sent it, never becomes a name, and passes through the sealer before it is
classified, stored or quoted. Secrets set in the plugin's settings are removed
from everything that leaves, as are credential patterns and BB, local and
`file:` links.

The bot needs a Discord application invited with the `bot` scope and View
Channel, Read Message History, Create Public Threads, Send Messages in Threads
and Add Reactions in each channel it reads. The Message Content privileged intent
is needed only while a channel answers every message.
