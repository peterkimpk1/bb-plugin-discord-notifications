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
says once which thread it started and follows the run no further. It never
sends into a BB thread, and nothing a run writes is posted to Discord.

With no `discordBotToken` the bot is off: it reads no Discord message and posts
nothing, and `classify` only prints the `bb thread spawn` command and the brief.

With a token, the bot reads only the Discord channels set on the Channels page,
and in each only what its **Answers** setting allows (see **Mentions, reactions
and summary channels**). For each new message from an allowed user it reacts
with 👀, opens a thread under the message and replies there: the route it would
take, the two-option question when Jev is unsure, or a refusal. In a thread the bot opened for the owner's message,
the owner's typed replies continue there: a number answers the question, and
`#work` corrects the route. Each shows the route and starts nothing: a reply in
a thread never starts a run. To start a request the bot asked about, the owner
sends it again in the channel with its `#work` tag.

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
- **Replies show**: *Everything* or *A summary*. The level covers the bot's
  replies, which are all it posts. A summary reply is built only from fixed
  sentences and typed fields: the state, the route and the task key, each
  checked for its shape. A "Not confirmed" summary also gives the request's
  Discord message ID, for the `clear-start` command, and a summary of files the
  bot did not keep gives the reasons without the file names. Nothing else can
  reach it: no reasons in words, machine names, BB thread names or ids, links,
  repository paths or file names.
- Which form goes is decided when each part is about to be sent, from the
  channel as it is then. Every reply is queued in both forms; the one the
  channel does not show is settled as `skipped`. Switching a channel to
  summaries stops a full reply that is still waiting, even one whose thread was
  being started at that moment.
- Every row is checked again when it is about to be sent. It must write where
  its request lives: the thread on the request's message, the bot's thread it
  was posted in, or a reaction on the request itself. Any other place is
  refused.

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
- No answer to a question starts a run. When starting is on, the owner's
  question says the request sent again with its tag starts it only when the
  channel starts every kind it lists; when it starts none, or not all of them,
  the question says so. In a mention channel the example tag carries the
  mention.
- No reply names the classifier's key or the setting. The Intake and Channels
  pages say what is off.

### Starting runs

`discordStarts` turns starting runs on. It is separate from `intakePaused`, and
a pause still stops everything. With it on, a message starts one BB thread only
when all of these hold, read again just before the spawn call:

- The owner (`ownerDiscordUserId`) typed it as a new message in a configured
  channel. A Discord reply, forward, quote, edit, webhook, bot or `#dry` starts
  nothing. So does every reply in a thread, an answer to the bot's question
  included, and nothing typed in a run's Discord thread reaches the run.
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
- The message asks for something in words. A word is letters only, two or
  more, standing by itself: `fix`, `don't`. Mentions, emoji, tags, code, links
  with or without a scheme, Markdown links and their labels, anything in square
  brackets, and a name joined to a number (`NM-9`, `nm 9`, `issue #47`, `PR 12`)
  are references, not words: `@someone #chore`, `NM-9 #chore` and
  `example.test/issues/47 #chore` start nothing, however surely they route.
  This is a floor, not a judge of sense: `please #chore` has a word and starts.
- A task is named by the `task:` tag and nothing else: `task:NM-12`, in any
  case. The key must be one BB Tasks can write (a tracker prefix of one to ten
  letters and digits starting with a letter, a dash, a number). The task must
  exist, be in the run's project, and have no working thread on it, in BB Tasks
  or among this plugin's own runs. No task key is read out of the words of a
  request: a key there names no task and is checked against nothing.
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
- The machine, its logins, the tagged task and the runs going are read twice,
  one reading straight after the other, just before the gate. The gate decides
  on the second reading and starts nothing when the two differ or when the
  second took longer than 5 seconds, measured on a clock that only goes
  forward, so setting the machine's clock changes nothing. Known limit: a fact
  that changes while the second reading is itself on its way is not seen. BB
  has no read that is one step with the spawn call, so no check before the
  spawn can close that; it is at most 5 seconds.
- Caps: runs a day for the channel and per person (Ceiling card), runs at once
  for the channel, and across channels `startsPerDay` and `startsAtOnce`.
  A refusal names the cap. A day's run counts from when its start was reserved.

Which runs are going is BB's to say, read each time a start is decided: a
thread this plugin started counts while BB lists it, not archived, in any
state but `idle` or `error`. That is how BB counts its own running threads. A
run that rests, fails, is archived or is deleted frees its place and its task
with no event and no timer. The plugin stops no run and sets no time limit:
the owner stops a run in BB. A working thread is placed in its channel and on
its task by what the plugin wrote on it when it started it, so the plugin's
own record of the start is not needed for that.

The owner's message goes to the owner's own run as it was typed, as a request
typed in BB would. The brief quotes it as untrusted data under the repository
contract. It is held in memory from arrival to the spawn call and never
written down as typed: what the plugin stores, sends to the classifier and
logs went through the sealer first. A message the plugin no longer holds as
typed, after a reload, starts nothing and is sent again.

The bot replies once, in fixed words: the route, the task if one was tagged,
and the BB thread's name and id. Then it says nothing more about the run. It
posts no result, status, question or screenshot of a run, and repeats nothing
a run writes; bringing a run's results back to Discord is NM-3459. Questions
and failures of these runs never raise the legacy webhook alert either. The
owner follows the run in BB.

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
lost answer, and time passing shows nothing either. It counts as a run going,
and holds its task, until BB shows its thread or the owner clears it:
`bb discord-notifications clear-start <request id>`, with the id the
"Not confirmed" reply gives. Each time a start is decided, the plugin looks in
BB for the thread of every start not yet shown. Once BB shows it, it counts
like any run, while BB lists it working. Clearing only gives up the place; it
stops nothing. If BB shows a cleared start's thread after all, that thread
counts for its channel and its task while it works, and the owner stops it in
BB. The reply is not rewritten: a start BB showed later keeps its "Not
confirmed" reply.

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
passes only when BB named the run's thread and Discord took the one reply that
says so. A reply that said "Not confirmed" never passes. It does not follow the
run. Afterwards the owner turns the switch off again by hand.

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
explicit specifier, then a message that is only images (the person picks, see
**Images**), then an applied keyword rule, then Jev. Below the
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
  the message was edited or has neither text nor any attachment. What a file
  is, is decided from its bytes, never from what the sender declared.
- `refused`: a Discord reply, a forwarded message or a quote (`>` outside
  code), whoever it points at. These can carry someone else's words, so none is
  read. A Discord reply in a channel gets no answer; a forward or a quote, and
  any of the three in a bot thread, gets a fixed "not read" notice.
- Otherwise it is queued and gets its 👀 in the same step. Only its id,
  channel, author, place, text and whether it mentioned the bot are kept, the
  text through the sealer, and the text is dropped once it is settled. Its
  attachments are recorded in the same step (see **Images**).

Handling a queued message:

- Each Discord message id is recorded once, so a duplicate delivery, a gateway
  resume or a restart never answers twice.
- It is handled once none of its images still waits. They download apart
  from handling, so a slow download holds up only its own message (see
  **Images**).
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
  keyword question, the channel's kinds of work to pick from, or a refusal.
- The bot's only requests of its own are image downloads from Discord's
  attachment hosts. A reply is sent by the delivery service, at most once, on
  the bot's shared rate limit (see **Delivery**).
- A request to merge, deploy, touch production or change a credential or a
  ceiling gets "no route" and a note to do it in BB.
- A correction (`#work` in the thread) or a pick from the question teaches
  learning only when the reply shows a route for exactly that work. A refused
  or unknown work type teaches nothing.
- The message never becomes a name: the Discord thread name is built from the
  channel, the work type, a checked task key and the message id. No reply
  carries a BB link or pings anyone.

### Images

A request can carry screenshots. A message the gate admits has its attachments
downloaded right after admission, apart from handling, because Discord's
attachment links expire (`src/bot/attachments.ts`, `src/intake/images.ts`). It
is handled once none of its images still waits. Discord's developer
documentation (read 2026-12-02) is the source for the hosts and the default
limit.

- Up to 10 files a message. An 11th and later are not downloaded and are named
  in the reply. A file whose name has path characters (`/`, `\`, a control
  character, or only dots) is refused unfetched and named.
- What a file is, is decided from its bytes. The declared type, name and size
  decide nothing: a PNG labelled `application/octet-stream` is kept, and a
  `.png` that is not a PNG is skipped as soon as its first bytes arrive.
- Downloads go only to `cdn.discordapp.com` and `media.discordapp.net`, over
  https (Image Formatting: CDN Endpoints, Signed Attachment CDN URLs). A
  redirect is followed only to those two hosts, three hops at most. The bot
  token is not sent.
- Size: `intakeImageMaxMiB`, 20 by default, Discord's default upload limit per
  file (Uploading Files). At most 33, under the 35 MB a BB project attachment
  holds. A response that says it is longer is refused, and the transfer is cut
  as soon as the bytes received pass the limit. An image over 40 megapixels is
  skipped: shown later, it would take gigabytes to decode. The size is the
  canvas a decoder allocates, read from headers alone: PNG's IHDR, WebP's
  canvas and JPEG's first frame header fix it, and for a GIF every frame
  descriptor counts, since a decoder grows the logical screen to fit the first
  frame's offset plus its size. Nothing downloaded is executed, passed to a shell, or used as a path
  or an option.
- Time: one message's images get 60 seconds together, three at a time, and
  each download 30 seconds. One that is not done by then is skipped as
  failed. Two messages download at once. A download that ignores cancellation
  is abandoned, so it holds up nothing.
- Backlog: at most 30 images wait to download across all messages. A new
  message's images past that are skipped as busy and named, and the message
  is answered at once.
- Each attachment is one row: message id, position, the sender's file name
  (display text only, through the sealer) and its state: `pending`, `stored`,
  `skipped` with a reason, or `removed`. A stored copy has a generated name
  (`<message id>-<position>.<ext>`), its type, byte length, size in pixels and
  SHA-256, and its bytes in the plugin's database, written in the transaction
  that marks it `stored`: an image is kept whole or not at all.
- The link and its signed query are held only in the bot's memory, from
  admission to the download. No table has a column for them, so no database
  page or WAL frame ever holds one. A restart loses them: an image still
  waiting then is skipped as lost and named, never fetched again. The link is
  never logged or shown. The sealer removes the signed query from any link
  to the two hosts, however it is spelled (port, user info, trailing dot,
  case), and any `hm=` signature on its own.
- A pause stops every download in progress at once. An image is written only
  in a transaction that checks again that the message still waits and the
  gate would still read it, so nothing that arrives after a pause or a removal
  is kept.
- A duplicate delivery, a resume or a restart downloads nothing twice.
- A skipped file is named in the thread reply with the reason in plain words:
  too large, too many pixels, not an image type, download failed, not
  downloaded before a restart, too many waiting, storage full, path
  characters, or more than 10. The name is inline code on one line of at most
  80 characters, through the sealer, with mentions made inert. No reply can
  ping, and where a reply goes is decided from gateway ids alone.
- Jev is sent the text and how many images were kept (`attached_images`),
  never an image. TypeSafe's docs (docs.typesafe.ai/images) take only PNG and
  JPEG, 280 to 1568 pixels a side and never resized, behind a header they call
  not ready for production. A message that is only images is not guessed at:
  the person picks from two work types (the channel's keywords first, then the
  registry's, within the ceiling), and the pick routes it with its stored images.
- Stored copies stay within 512 MiB together after every write: a new copy
  makes its own room in the transaction that stores it, removing settled
  copies, those the learning ledger does not record first, then the oldest. A
  message still waiting keeps its own; when nothing else can go, the new image
  is skipped as storage full. Freed pages are reused, so the file stays near
  that size without a vacuum. When a message settles and the ledger does not
  record it, its rows and copies go, since nothing reads them again. A removed
  copy keeps its row so the Learning page can say so. `status` reports the total.
- Whatever reads a past message's images reads the stored copy through
  `ImageStore.of` and makes no request to Discord: a pick, a learning replay
  and the Learning page. The page loads a thumbnail when it scrolls into view,
  one image at a time, scaled down and the original let go; a full image loads
  only when opened. For a run, `ImageStore.forRun` returns a routed message's
  stored copies in order.

### Settings

`registryPath`, `typesafeApiKey` (secret), `routeThreshold`,
`ownerDiscordUserId`, `learningMode` (`off`, `propose` by default, `apply`),
`learningMinDiscord` (default 100), `discordBotToken` (secret; empty keeps the
bot off) and `intakePaused` (one switch that stops all intake: the bot reads
and replies to nothing, a message sent before the pause ended is never
answered later, and a reply not yet sent is dropped) and `intakeImageMaxMiB`
(the largest image kept, 1 to 33 MiB, 20 by default). `discordStarts`
(default off), `startsPerDay` (5), `startsAtOnce` (1)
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
from everything that leaves, as are credential patterns, the signed query of
a Discord attachment link, and BB, local and `file:` links.

The bot needs a Discord application invited with the `bot` scope and View
Channel, Read Message History, Create Public Threads, Send Messages in Threads
and Add Reactions in each channel it reads. The Message Content privileged intent
is needed only while a channel answers every message.
