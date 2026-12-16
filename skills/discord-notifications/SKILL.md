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
only for an approval decision (NM-3904): a BB approval request, which raises
an `Approval needed` alert under `notifyQuestions`, or a question about
merging, deploying, approving or production. Test messages mention too. Other
questions, failures, completions and stops are posted without a mention.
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

### Team feed

`teamFeedEnabled` (off by default) and the secret `teamFeedWebhookUrl` (a
forum channel webhook) post Factory runs to a team channel: one forum post per
run, for five events only (started, needs a decision, pull request ready,
merged, failed). It reads Factory's `runs_list` every 30 seconds and never
uses the bot. The first read after it comes on posts nothing. Posts carry no
BB link and no mention. `status --json` shows a `teamFeed` block with counts
only, and `lastPoll.unavailable` names Tasks, Trail or Pull requests while
Factory cannot read them; runs hold their event until they answer. A stopped
plugin is not listed, so each decision task, Trail gate (by its words), merge
and ready pull request is announced once per run; questions every time. A run with no
post yet was there before the baseline, has not reached one of the five events,
or had its create refused and is waiting for its next event. Replacing the
webhook gives each active run a new post on its next event.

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
whose reply was not confirmed, a ⚠️ whose reply was, or the removal of a 👀
that was never put on. A skipped row does not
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
would give it. With the `discordStarts` setting on (the default since
2026-12-14) the owner's own typed message can start one BB thread (see
**Starting runs**). With it off every reply is a dry run and says so: **the bot
starts nothing**. The bot
says once which thread it started, and once more when the run finishes, with
the run's final reply (see **A finished run's reply**). It never sends into a
BB thread, and nothing else a run writes is posted to Discord.

With no `discordBotToken` the bot is off: it reads no Discord message and posts
nothing, and `classify` only prints the `bb thread spawn` command and the brief.

With a token, the bot reads only the Discord channels set on the Channels page,
and in each only what its **Answers** setting allows (see **Mentions, reactions
and summary channels**). For each new message from an allowed user it reacts
with 👀, opens a thread under the message and replies there: the route it would
take, the two-option question when Jev is unsure, or a refusal. In a thread the bot opened for the owner's message,
the owner's typed replies continue there: a number answers the question, and
`#work` corrects the route. With starting runs off, each shows the route and
starts nothing. With it on, the owner's number under the question about their
own channel request starts that request with the picked work, once (NM-3886):
the request is still the channel message, and the start gate checks it and the
number together. A request or number that arrived before starting last came
on, or before a reload, is told to send the request again in the channel. A
`#work` correction and any other reply in a thread start nothing.

The question also carries one button per option, labelled with the option's
number and its work type. A press by the request's sender is their number: it
does exactly what typing it does, and the buttons come off with the press.
Anyone else's press does nothing and gets a private note. A press while intake
is paused gets no answer. The buttons need no new Discord permission, and they
work whether or not steering is on.

Only the owner is asked a question, because only the owner's replies are read
in a thread. Anyone else whose request has two possible routes is shown both
and told to send it again in the channel with `#work`. A number answers the
question for the request it was asked about, which may be a follow-up in the
thread; `#work` in a thread relabels the thread's first request.

Who the bot answers is set per person, not per channel (Peter, 2026-12-14): the
owner, and everyone with a People record, in every channel the bot reads. A
channel keeps no list of people; a list saved before is not read. A sender with
no People record gets no reply by default, because in a shared channel their
own BB's bot answers them. The channel's **Someone not in People** setting can
switch that to a dry-run reply. Each route's drawer shows **Who posts here**:
everyone the gateway saw post in that channel in the last 30 days, by the name
Discord shows (`src/bot/senders.ts`), with what the bot does for each. Another
bot there is most likely a collaborator's own BB. A person not in People is
added with **Add to People**, which opens their new record to pick a machine.

Seat, model and effort come only from the routing registry named in the
`registryPath` setting (the routing skill's `registry.json`). Never copy its
table into a message, a channel or code. The intake page's **Seats** tab is the
one place the plugin changes it: a seat's provider and model, from the models
BB lists for a provider BB has; its effort, from those BB reports for the
model and never below the floor where the registry orders them (Claude Code
and Codex take only efforts the registry orders, as before); and on a
provider change its pool, from the registry's pools, or a new pool the owner
picks for a provider other than Claude Code and Codex that no seat uses yet.
Claude Code and Codex seats are saved on `default` where the provider has
tiers, and their starts always get `default`, as before. A seat on any other
provider picks its tier from those BB reports for the provider, or none; the
save refuses one BB does not report, and its start sends the stored tier as
stored without asking BB. If BB does not confirm such a start, the reply names
the seat to fix on the Seats page. On such a provider a typed `effort:` other
than the one the seat runs at is refused, naming both; a model with no effort
control is saved at "model default" (`"effortMode": "model-default"`, never an
effort name) and started without a reasoning level; and a new pool's name can be typed, checked as the writer
checks it.
A move that would leave an `effortByWork` effort or subagents the new model
cannot run is refused, naming them. A save
rewrites only the file the tab read, with those bytes, through a rename, with
the old file hard-linked beside it as `.bak-<UTC time>`. It is refused when the
path names another file, the file changed, or a number in it would not survive
the rewrite. The next start uses the new seat; a run already started keeps its
model.

### Mentions, reactions and summary channels

Each channel's **Replies** card sets what the bot answers and what a reply shows.

- **Answers**: *Only when mentioned* (the default) or *Every message*. In a
  mention channel the bot reads only a message that mentions the bot's own user.
  A thread the bot opened is the exception (NM-3885): there the people it reads
  (the owner, and a collaborator in their own run's thread) need no mention, so
  a reply steers the run and a number answers a question. A mention of the role Discord made for the
  bot when it joined (named like the bot, so `@Claudia` can pick it) counts as
  a mention of the bot. So does the bot's name pasted at the very start of the
  text, from anyone: `@Claudia` followed by a space, a comma, a colon or the
  end, or `Claudia,` / `Claudia:`. Any other role does not count, a work-type
  role included (see **Work-type roles**). Any other message is not recorded at all: no reaction, no reply, no
  ledger row. So in a mention channel every reply that asks for a new message
  in the channel says that message has to mention the bot.
- The rule is the channel's as it is now, not as it was when the message
  arrived. Each message is stored with whether it mentioned the bot, and the
  rule is asked again when the message is handled, when a start is decided and
  before each thing sent for it. An unmentioned request that waited while its
  channel was set to *Only when mentioned* starts nothing and gets no reply.
- Only the mention that addresses the bot is taken off the request: one direct
  mention at its start. A mention anywhere else, in a code span or mid-sentence,
  stays in the text as typed.
- The bot always asks Discord for the privileged Message Content intent,
  whatever its channels answer, as every build before this one did. *Only when
  mentioned* is a rule the bot applies to each message (Discord's `mentions`
  list names the bot or it does not), never a different connection. So saving a
  channel's **Answers** setting, in either direction, is an ordinary save: no
  new session, no wait, and no message lost in between. The Message Content
  toggle in the developer portal is therefore required in every setup. Without
  it Discord closes the connection with 4014; the bot stops, its status says
  why, and it connects again when the plugin reloads or the token changes.
- **Reactions**: 👀 as soon as a message is admitted, before it is classified.
  Once it is settled the bot adds ✅ (a route or a start), ❓ (a question),
  🚫 (a refusal) or ⚠️ (a start BB did not confirm, or a message that failed),
  then takes 👀 off. Every way a message settles ends its 👀, including one
  settled outside a reply: the worker queues the ending for any settled message
  that still has only 👀. A message refused on arrival (a forward or a quote
  that mentions the bot) gets only 🚫. One read as chatter, paused or no longer
  allowed just loses its 👀. Reactions are outbox rows like replies, in the same
  lane as the message's replies and on the same rate limit, honoring
  `retry_after`. The new mark goes out after the reply it marks, and only when
  Discord confirmed every part of that reply. When the reply failed, or may not
  have been posted, the bot adds ⚠️ instead; 👀 comes off either way. Taking 👀
  off is the one write a pause or a changed channel does not stop, and it is
  not asked for when 👀 was never put on.
- A reaction is a write to the message, so it waits for the same answer a
  thread does: Discord's word that the channel is a text or announcement
  channel, or that the message is in a thread the bot opened. In a channel
  Discord has not described yet, nothing is written; in someone else's thread,
  never.
- Only a message meant for the bot is answered. In a channel that reads every
  message, an unmentioned forward or quote, an unmentioned message whose only
  content is a file the bot skips, and unmentioned chatter under an open
  question get no reply. The owner's number under an open question is an
  answer, mentioned or not; so is any mentioned message there.
- An edit or a delete after a message was routed changes nothing: the bot
  ignores `MESSAGE_UPDATE` and `MESSAGE_DELETE`.
- **Replies show**: *Everything* or *A summary*. The level covers the bot's
  replies, which are all it posts. A summary reply is built only from fixed
  sentences and typed fields: the state, the route and the task key, each
  checked for its shape. The task key is the one BB Tasks gave, so only a
  reply about a start that went ahead has one: a dry route and a "Not started"
  reply name no task, in either form. A "Not confirmed" summary also gives the request's
  Discord message ID, for the `clear-start` command, and a summary of files the
  bot did not keep gives the reasons without the file names. Nothing else can
  reach it: no reasons in words, machine names, BB thread names or ids, links,
  repository paths or file names. A summary of choices says to send the request
  again with the hashtag of the one meant and shows one; every option is sent,
  in as many messages as it takes.
- A reply goes in one form. Every reply is queued in both, and the form is
  fixed once: when the reply's first part is about to be posted, by what the
  channel shows then. Every part after it uses that form, whatever the channel
  shows by its turn, and the other form is settled as `skipped`. So a form that
  was posted, or may have been, is never followed by the other. Until the
  first part is posted nothing is fixed: switching a channel to summaries stops
  a full reply that is still waiting, even one whose thread was being started
  at that moment.
- Every row is checked again when it is about to be sent, after anything it had
  to wait for. A reaction or a thread waits for Discord's word on the channel
  first, and only then is the row asked whether it may still go; from that
  answer to the request nothing is awaited. It must write where its request
  lives: the thread on the request's message, the bot's thread it was posted
  in, or a reaction on the request itself. Any other place is refused.
- Every reply that asks for a message (the same one again, a new one, or an
  answer) says, in a channel that answers only a mention, that the message has
  to mention the bot. That includes a route shown because a tag stood before
  the end of the request, and a note that a file has to be sent again.

The **Where** card lists the text channels the bot can see, by server. The list
comes from the bot's own gateway connection (`GUILD_CREATE`, channel and role
events) and is kept in the plugin database, because a resumed session does not
send `GUILD_CREATE` again. A server's channels are shown only while the bot has a
running session that has sent them. After a new session starts, or Discord marks
a server unavailable, that server is shown as not sent yet until its next
`GUILD_CREATE`, never with what an earlier session knew. A bot that is off,
connecting or stopped (a rejected token, a refused intent, any fatal close)
shows no channel as current: the card says the bot is not online or has
stopped. Next to each channel it shows what the bot is missing
there, and how to fix it in Discord: Edit Channel, Permissions, Add members or
roles. A bot in no server gets the invite steps; the invite link asks for the
`bot` scope and the permissions below. A server Discord listed in READY and has
not sent yet is shown as not sent yet, not as no server, and a server with no
text channel is named as such. A channel whose name Discord hides from the bot
is listed as *Hidden channel* with its ID and cannot be turned on. The page
lists every text and announcement channel by server and category, each with an
intake switch: turning one on saves a route with the defaults (the default
channel's project, the owner, every seat, every message), and turning one off
asks first. Clicking a channel opens its route
in a drawer with one Save. A renamed channel offers Discord's name, a deleted
one offers to remove its route, and a new one is marked New. Nobody types a
channel ID, and the token never reaches the page.

### Without a TypeSafe key

With no `typesafeApiKey`, or when Jev does not answer, nothing reads what a
plain message means.

- Hashtags, specifiers and learned rules route as before, and a keyword still
  suggests its work type.
- A plain request never dead-ends. It gets a numbered choice of the registry's
  work types, within the ceiling. Only a ceiling that fits none of them
  refuses it.
- Without the key there is no reading of whether a request touches production
  or needs a decision first. The text check for merge, deploy and production
  words still runs on every message.
- In a channel that answers every message, only a message with a hashtag, a
  keyword or a mention of the bot is answered. That is decided before anything
  else: `work:`, `project:` or a refusal never answers a message nobody
  addressed to the bot, and in the bot's thread a reply needs a mention too,
  unless it answers the question open there.
- No answer to a question starts a run. When starting is on, the owner's
  question says the request sent again with its tag starts it only when every
  kind it lists runs on one seat; when one is paired work, the question says
  paired work starts in BB. In a mention channel the example tag carries the
  mention.
- No reply names the classifier's key or the setting. The Intake and Channels
  pages say what is off.

### Starting runs

`discordStarts` turns starting runs on. It is separate from `intakePaused`, and
a pause still stops everything. With it on, a message starts one BB thread only
when all of these hold, read again just before the spawn call:

- The owner (`ownerDiscordUserId`) typed it as a new message in a configured
  channel, or as a Discord reply there that mentions the bot (see **Replies
  and context**). A forward, quote, edit, webhook, bot, `#dry` or a Discord
  reply that does not mention the bot starts nothing. So does every reply in a
  thread, with one exception: the owner's number under the bot's question
  about their own channel request starts that request (NM-3886). Nothing typed
  in a run's Discord thread reaches the run.
- The configured channel is a text or announcement channel, by Discord's own
  word for its id (`GET /channels/{id}`, asked once per id and load). A thread
  has an id like a channel's, so the Channels page refuses to save a record
  that points at a thread the bot opened, at an id Discord says is a thread, or
  at a channel that holds no threads. A record that points at one all the same
  (saved while Discord did not answer) starts nothing: a message in a thread
  the bot opened is a reply in that thread whatever the record says, a message
  in any other thread is not read, and the bot never asks Discord for a thread
  under a message in a thread. Until Discord has said what an id is, nothing
  sent there starts, and the reply is tried again like any send that failed,
  five times at most; if Discord answers that the bot may not see the channel,
  the reply fails and is not tried again.
- It routes to one seat. Any work type in the routing registry may start in any
  channel, including one added to the registry later: channels separate
  concerns (area, project, keywords), not work types, and there is no
  per-channel work-type list. A channel record saved with one before (the old
  `startWork` field) loads without it, and a save that still sends it is
  refused. To stop a channel starting anything, turn its intake off on the
  Channels page.
- The owner's People record names a connected machine and the project. The run
  goes to that machine; seat, model and effort are the registry's, within the
  ceiling. Message text never picks the machine, the permission mode or where
  replies go.
- The project is the channel's, or the one a `project:` tag names among the
  channel's. A `project:` tag is the owner's choice and nothing changes it: with
  a `task:` tag for a task in another project, nothing starts and the reply
  names both. A request with a `task:` tag and no `project:` tag is in its
  task's project. BB Tasks is asked for that project before the request is
  routed, so the owner's People record is checked
  against the task's project and not the channel's own: a free task in a
  project the channel lists second starts there with no `project:` tag. A task
  in a project the channel does not use gets **No route**.
- A `project:` name means the project that has the name when the start is
  made. BB's projects are read from BB just before the gate, never taken from
  the list kept for classifying, and the request is routed again under them.
  A name that was given to another project while the request waited routes it
  to that project, which is not the one it was given, so nothing starts and
  the reply says to send it again. If BB's projects cannot be read, nothing
  starts.
- The seat's provider is signed in on that machine. This is read when the
  start is made, from BB's per-machine provider states (`system.providerStates`).
  `available` in `bb provider list` only means the provider is enabled. If the
  provider is not `ready` there (signed out, expired, not installed, too old,
  or not readable), nothing starts and the reply names the seat and the login
  it needs. No other seat or provider is tried. A dry-run reply or question
  adds the same `Login:` line, so a collaborator with only a Claude login hears
  it before starting runs is on.
- The message is addressed to the bot: it mentions the bot, or names its work
  in a tag at its end (`#<work>`, a channel keyword as a hashtag, or
  `work:<key>`). No work tag is needed (NM-3854). The run starts on the route
  routing gives: a tag first, then a learned rule, then the classifier's
  reading (or the registry's fallback work type when the classifier is
  unsure). A classifier that cannot pick one route still asks which. In a
  channel that reads every message, a request needs no mention and no tag
  (Peter, 2026-12-14): paste it and it starts. What the classifier reads as
  chatter gets no reply. In a channel that answers only a mention, a message
  that does not mention the bot is not read, except a reply in a thread the
  bot opened from someone it reads there.
- Tags are read only at the end of the message: write `Fix the login #chore`,
  not `Fix #chore the login`. The tags are the unbroken run of whole tokens
  after the last word (see Message grammar). A work tag or a specifier key
  typed anywhere before that run is not read, and a message that has one
  starts nothing: the reply names what was not read and says to put every tag
  after the last word. So `Login [see #chore](https://example.test/log)`,
  `Login #chore[notes](https://example.test/log)` and `Login project:other
  fix #chore` start nothing.
- `#dry` counts wherever it is typed, and so does a key the channel ceiling
  owns. When a message could be read either way, it is a dry run.
- A message the sealer changed never starts a run. The sealer writes a label
  where a link only this machine or BB opens stood (`[local link]`, `[BB
  link]`, `[local file]`) and `[redacted]` where a credential, a home path or
  a configured secret stood. If it changed anything at all, the reply is the
  dry one with fixed words: "I removed a secret or private link from this message, so it cannot start a run. Send it again without it." It does not say
  which part. So `Fix login https://localhost/log#dry #chore`, `Fix login
  https://localhost/log?pr:none #chore` and `Fix login in
  /Users/me/notes.md #chore` start nothing, and the same message without that
  part starts. Whether the sealer changed a message is recorded with it when
  it is stored and read again in the same turn as the spawn call. A message
  with no record, as one stored before the upgrade, starts nothing. With
  starting off, such a message gets the dry route as before.
- A key is the word and its colon, whatever follows. `project: other` and
  `permission: plan` count like `project:other` and `permission:plan`: the
  first is a key before the end and starts nothing, the second is refused.
  The cost: prose that puts a colon after one of the key words (`Next task:
  fix the login #chore`) gets the dry reply. Leave the colon out.
- The message holds at least one word of the owner's own. That is the whole
  floor. Nothing asks whether the words are an instruction, a title or a
  complaint: `Login fix #chore` starts a run, as typing `Login fix` in BB
  would, and so do `Pull request #47: Login fix #chore` and `I want nothing
  changed #chore`. A word is a token of letters only. These are not words of
  the owner's own:
  - tags, mentions, emoji and punctuation;
  - a reference token: any token that is not letters only (`#47`, `47`,
    `NM-9`, `v2`, `example/widget#47`, `#47–#49`, a link with or without a
    scheme, a path), and 7 to 40 hex digits written alone (a commit id). A
    label written against its number with no space is one such token,
    whatever joins them: `PR#47`, `issue:#47`, `PR(#47)`, `PR,#47`;
  - a label beside a reference: a run of the words listed below that touches
    a reference token on either side (`PR 47`, `the GitHub pull request #47`,
    `PRs #47, #48 and #49`, `#47 on GitHub`). A two-word label counts when
    its second word is written against the reference (`pull request:#47`) or
    its first word is (`#47:pull request`);
  - the one word straight before a number standing alone, whatever the word:
    it is read as the number's name (`nm 9`, `fix 47`, `review #47`).

  The label words, a closed list (`src/intake/parse.ts`): `pr`, `mr`, `pull
  request`, `merge request`, `issue`, `commit`, `ticket`, `task`, `bug`,
  `discussion`, `build`, `run`, `job`, `release`, `version`, `tag`, `branch`
  and their plurals; `sha`, `hash`, `rev`, `revision`, `ref`, `number`, `no`,
  `id`, `github`, `gitlab`, `repo`, `repository`; and the joining words `the`,
  `a`, `an`, `this`, `that`, `these`, `those`, `and`, `or`, `to`, `through`,
  `thru`, `of`, `in`, `on`, `at`, `for`, `from`, `with`.

  So `@someone #chore`, `NM-9 #chore`, `pull request #47 #chore`, "pull
  request `#47` #chore", `GitHub PR example/widget#47 #chore` and `pull
  requests #47–#49 #chore` start nothing, however surely they route, and the
  reply says to send it again with a word of your own. Every other word
  counts, wherever it stands: a label that touches no reference (`commit the
  fixtures`, `release`), and any word not in the list (`widget PR 47`, `PR 47
  please`). What the last rule costs: `fix 47 #chore` and `review #47 #chore`
  get the dry reply, and one more word starts them (`fix issue 47`, `review
  #47 today`).

  The floor reads the request, which is the message before its run of tags,
  as it was typed. The plugin does not read Markdown, so a word in a link's
  label or title, in square brackets or in code is a word of the owner's own
  like any other: "`fix the red button` #chore" and `[Build log](https://example.test/logs/47)
  is red #chore` start a run. A bracket, a quote mark or a backtick written
  against a word is read past, so `[fix] #chore` and "`Fix login` #chore"
  start a run too. A reference is no word however it is wrapped (`[#47]`,
  "`NM-9`", `[PR 47]`). A bare link alone does not start one, and neither
  does a link whose one-word label is written against it
  (`[notes](https://example.test/log)`): each is one token, and it is not
  letters only. A link with a label of two or more words has words in it
  (`[Login page](https://example.test/log) #chore` starts a run). A number
  is a reference inside any of those marks too: `«NM 47» #chore` and
  `[Widget “47”] #chore` have no word of the owner's. A message with a label
  the sealer wrote starts nothing whatever its words (see above), so the floor
  has no rule for those labels.
- A task is named by the `task:` tag and nothing else: `task:NM-12`, in any
  case. The key must be one BB Tasks can write (a tracker prefix of one to ten
  letters and digits starting with a letter, a dash, a number). No task key is
  read out of the words of a request: a key there names no task and is checked
  against nothing.
- The task is the one BB Tasks resolves the tag to. It is compared by its id
  in BB Tasks and named everywhere by the key BB Tasks gives for it, so
  `task:NM-007` and `task:nm-7` are the task NM-7, held by the same run. The
  task must exist and be in a project the channel uses.
- Nothing holds the task. A thread attached to it holds it while BB shows that
  thread working: not archived, not deleted, in any state but `idle` or
  `error`. The plugin asks BB about each attached thread when the start is
  decided. What BB Tasks last recorded about an attachment is not used: it can
  still say failed after the thread was started again. One of this plugin's own
  runs for the task holds it the same way, and so does a start BB has not
  confirmed. A thread BB says it does not have holds nothing: BB Tasks keeps
  the attachment of a deleted thread, and BB answers `thread_not_found` for
  it. Only that answer is read as "gone". If BB cannot say for an attached
  thread for any other reason (an error, no answer in time), the task could
  not be checked and nothing starts.
- Starting runs has been on without a break since the message arrived. The
  plugin numbers each stretch in which starts are on, intake is not paused and
  the bot has a usable token, and records on every message the stretch it
  arrived in. A message starts a run only in the stretch it arrived in: the
  switch off and on again, a pause, the token removed or replaced, the bot's
  service stopping or a plugin reload ends the stretch, however short the
  break.
- The bot is running when the start is decided: its service is, with a usable
  token, and Discord has not turned the token away. A request that waited
  while the bot was shut off starts nothing, and nothing is posted for it.
- The message was sent after that stretch began, by Discord's clock for both,
  with 2 seconds of slack for Discord's rounding (no other wait). Discord can deliver a message late, so one sent
  while starts were off can arrive in a stretch. The message's time is the one
  in its Discord id. The stretch's time is asked of Discord after the stretch
  opens: the `Date` header of Discord's answer to `GET /gateway`, a public call
  that carries no token. This machine's clock is not compared with either, so
  setting it forward or back changes nothing. Until Discord has given a time
  for the stretch, nothing sent in it starts. The first minute after the
  switch, a pause ending or a reload starts nothing; the reply says to send it
  again.
- Nothing the request was admitted or routed under has changed since. Every
  check above that reads the plugin's own settings and records is made again
  in the same turn as the spawn call, on them as they are then, never on what
  was read when the message arrived; what BB says is read just before, as the
  next item describes. The channel record must be the one the request was
  classified under, as last saved: a record saved again since, whatever was
  changed in it, starts nothing, so a request with no `project:` tag never
  starts in a project the channel had earlier. And the request is routed again
  in that turn, with the classifier's answer as given, under the registry
  (read from its file then, whatever was read before), the People record, the
  owner, the learned rules and the threshold as they are, and under BB's
  projects and the tagged task's project as just read: if it would not launch
  the same work on the same seats, in the same project, for the same task, on
  the same machine, nothing starts. In each case the reply says to send it
  again.
- The machine, BB's projects, the machine's logins, the tagged task with the
  state of each thread attached to it, and the runs going are read twice, one reading straight after
  the other, just before the gate. The gate decides on the second reading and
  starts nothing when the two differ. The spawn call is made only while that
  second reading is at most 5 seconds old, counted from when it began, on a
  clock that only goes forward. Its age is measured as the last thing before
  the call: after the gate, after the registry was read and after the start was
  recorded. Past 5 seconds no call is made, the record is taken back, and the
  reply says to send it again. Known limit: a fact that changes after the
  second reading began is not seen. BB has no read that is one step with the
  spawn call, so no check before the spawn can close that; it is at most 5
  seconds.
- Caps: none. There is no daily cap (Peter, 2026-12-13) and no limit on runs
  at once (Peter, 2026-12-14): `startsAtOnce` is gone, and a channel saved with
  per-day numbers or a runs-at-once number keeps them unread.

Which runs are going is BB's to say, read each time a start is decided: a
thread this plugin started counts while BB lists it, not archived, in any
state but `idle` or `error`. That is how BB counts its own running threads. A
run that rests, fails, is archived or is deleted frees its place and its task
with no event and no timer. The plugin stops no run and sets no time limit:
the owner stops a run in BB. A working thread is placed in its channel and on
its task by what the plugin wrote on it when it started it, so the plugin's
own record of the start is not needed for that.

The owner's message goes to the owner's own run as it was typed, as a request
typed in BB would. The brief quotes it line by line, each line after `> `, as
untrusted data under the repository contract, and changes nothing else: a
mention keeps the account id it names, and nothing is removed, replaced or cut.
There is one text, the one the sealer stored, and everything is made from it:
replies, the classifier's input, the logs, the tables and the brief. A message
reaches a brief only when the sealer changed nothing in it, so the stored text
is the typed one. The plugin holds no second copy of a message, in memory or
on disk, and a stored message loses its text when it is settled. A message the
sealer changed starts nothing and is sent again without that part.

A refusal names the key and never the value. `project:`, `task:`, `seat:`,
`model:`, `effort:` and `work:` are named with what is wrong in fixed words
(`project: names no BB project`, `task: has a value that is not a task key
like NM-123`, `seat: is given twice with two values; give it once`). No reply,
log line or ledger reason repeats a value or a word from the message. What a
reply does name is the plugin's and BB's own: registry keys, the channel's
keywords, BB project ids, and a task's key once BB Tasks has given the task.
The name of a dry reply's thread carries the work type and no task key.

The bot replies once, in the request's own thread: a thread under the owner's
message, which the bot opens for the reply. Where a reply goes is fixed when
the message is handled, from the channel record it was found under, and the
record is not looked up again to decide it. If the record has moved when the
reply is sent, the reply is not sent; it is never posted somewhere else
instead. The bot posts in threads only: a message bound for an id that is a
channel is not sent. That is an id Discord has typed as something other than
a thread, or, while Discord has not said, an id a channel record points at
that is not a thread the bot opened.

A reply about a start is fixed words over typed values:
registry keys for the route, the ids BB issued (the machine's, the project's,
a thread's), the task key as BB Tasks writes it, a request's Discord id, and
and the request's name (`requestTitle`, `src/intake/title.ts`: the request's
own first sentence without greetings, mentions, links, paths, code or tags, at
most eight words, with the task key at the end; one too thin to name is named
with its channel, and one the seal changed by its channel alone). It never
carries any other name or title that BB or anyone else wrote. A machine is `host_…`, not its name in BB.
A task's holder is its BB thread id, or the request id of a start BB has not
confirmed, never the thread's title. A provider and its sign-in command are
the plugin's own words for the providers it knows. The same holds for the
`Machine:` and `Login:` lines of a dry run or a question. What a route refusal
(**No route**) still shows from the plugin's own records is the channel's name
and the sender's People name, a `project:` value the sender typed that matched
no project, and the key the sender typed in a `task:` tag.

After that one reply the bot says nothing more about the run. It posts no
result, status, question or screenshot of a run, and repeats nothing a run
writes; bringing a run's results back to Discord is NM-3459. Questions and
failures of these runs never raise the legacy webhook alert either. The owner
follows the run in BB.

A run started this way is an ordinary BB thread in the auto permission mode,
for every provider, Codex and Claude Code alike; only a machine that allows
less lowers it. A ceiling no longer sets the permission mode. Its brief asks
it to open a ready pull request at most, whatever a ceiling once stored;
**nothing enforces that**. The
brief also tells it to keep out of customer data, consultation records and
Cultivera data, to use no production access, and to work on seeded preview data
only. That too is an instruction to the run; nothing enforces it. Results go
on the tagged task, or in the run's final reply when the request tags none. The
brief says that a BB Tasks or tracker project the machine does not have
(`project not found: NM`) is skipped and is not a blocker. A collaborator's
brief tells the run to write no BB Tasks record and to hand over in its final
reply.

A review, an audit, a check, an investigation or a question reads and reports,
so it never stops at a decision task, whatever the classifier's decision score
(`readsOnly` in `route.ts`). A request that leaves a choice open still does.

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
BB for the thread of every start not yet shown. It reads every page BB lists of
this plugin's threads in the start's project, archived ones too, with no limit
on pages and none on the thread's age, so a thread BB lists is found wherever
it stands; a listing BB does not finish leaves the start as it was. Within one
load it reads each thread's metadata once. Once BB shows it, it counts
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

The command runs through the environment provider `discord-project-command`,
on BB's environment provider API 2 (NM-3938). BB hands `create` the
environment, not the thread, and links the thread to it only after `create`
returns. `BB_BRANCH_NAME` is BB's `branchName()`, asked for only when the
command is about to run, and `BB_THREAD_ID` is the thread id it ends in: BB
names a thread's branch `<prefix><slug(title)>-<threadId>`, or
`<prefix><threadId>` with no title. Both are the values version 1 gave. An
environment with no thread gets a branch named after the environment, runs no
command, and fails with a line saying so. The path is the project's tooling's
(`ownsPath: false`), so BB runs no setup script there and the provider never
calls `setup(path)`; the path is known only once the command printed it, so
there is no `locate()`. A create BB repeats for the same path key reuses the
printed path, while it still exists, without running the command again. On
API 2, BB no longer joins a path another live environment already holds: a
command that prints such a path fails the start. Commands that name the
worktree after the thread never do.

The command runs in a process group of its own. When the call answers, the
whole group is killed: at `timeoutMinutes`, when BB gives the call up, and when
the command's shell has exited and left something running behind it. So nothing the
command started goes on working in the checkout after its deadline, and what it
prints after the deadline is not read. The result is the shell's own exit,
seen before the deadline: a command whose shell exited with 0 succeeded, with
the path it printed, even if a job it left behind still held its output; that
job is killed and the call does not wait for it. The deadline is read off a
monotonic clock when the exit is handled. An exit the plugin sees after the
deadline is a timeout, whatever its exit code: a machine too busy to notice
the exit in time cannot say the command finished in time, so the path it
printed is not used. The server waits 30 seconds past the
deadline for the machine's answer, then gives the call up, which tells the
machine to kill the group. What this does not reach is a process that leaves
the group by starting its own session, as a daemon does. A command must
therefore do its work in the foreground: a job it leaves in the background is
stopped when the command returns.

```json
{"proj_cfjgcdt9xc": {"command": "git fetch -q origin main && npm run -s worktree:create:external -- --head \"$(git rev-parse origin/main)\" --name \"nm-$BB_TASK_NUMBER-$BB_THREAD_ID\" --deps", "needsTask": true, "timeoutMinutes": 30}}
```

The end-to-end check is `npm run e2e:live-start -- --task <KEY>`, from a
checkout of this repository. It works only in `factory-test` and runs only after
review and the owner's approval. It only reads: it changes no setting and no
channel, and never posts to Discord. It says what is ready and what the owner
still has to set by hand (intake on for factory-test and off on every other
channel that reads a Discord channel, since every channel starts every work
type; the project's environment command; and last the switch), and prints the
message to type. The owner types it after the switch, copies the
message's link, and runs the check again with `--message <link>`. It then
follows the start of that one message through the `starts.recent` RPC, and
passes only when BB named the run's thread and Discord took the one reply that
says so. A reply that said "Not confirmed" never passes. It does not follow the
run. Afterwards the owner turns the switch off again by hand, and turns intake
back on for any channel turned off for the check.

The `threads.channels` RPC takes 1 to 200 BB thread ids and answers, for each
one this plugin started, the id of the channel record it was started from
(`{ "channels": { "thr_…": "factory-test" } }`). The plugin keeps each run's
channel from the moment BB names the run's thread, and keeps it after the start
record is pruned. It reads only its own database. Threads it did not start are
left out. A run whose start timed out ("Not confirmed") gets its channel when
the plugin next looks for it, which happens when the next Discord start is
decided; until then it is left out, and if the owner clears that start first it
stays out. Nothing else about the start, and no text from Discord, is in the
answer. Cursor Sidebar reads it to show the
Discord mark and `#factory-test` on the run's row (NM-3625).

Factory's Contributors view reads two more RPCs (NM-3730). Both read only the
plugin's own database and the bot's guild directory, and both answer
`{ "available": false, "reason": "…" }` when the bot has no token or the store
cannot be read, never an empty list. `contributors.threads` is also unavailable
while no owner is set, since the owner's own threads could not be left out.
Names are sealed like any text that leaves; a GitHub login the seal would
change is answered as null, and a stored id of any other shape is not shown.

- `contributors.threads({ sinceMs?, limit? })` answers
  `{ "available": true, "threads": [...] }`, newest first: the threads the bot
  opened under other people's requests since `sinceMs` (default 30 days ago),
  at most `limit` (default 200, at most 500). The owner's own threads are left
  out. Each has `threadId`, `guildId` (the server the bot's directory lists the
  thread's channel in, or null), `channelId`, `authorId`, `authorName` (the
  People record's name, or null), `githubLogin`, `request` (the stored text,
  sealed again and cut to 280 characters), `state` (the request's settled state:
  `replied`, `asked`, `refused`, `started`, `failed`, with "Not confirmed" as
  `started` and anything else `open`), `openQuestion` (`Pick one: a, b` while
  a choice is open), `runThreadId` and `taskKey` (from the request's start
  record) and `createdAt`.
- `starts.authors({ runThreadIds })` takes up to 500 BB thread ids and answers
  `{ "thr_…": { "authorId", "authorName", "githubLogin" } }` for each run this
  plugin started and still has a start record of, the owner's included.

### A finished run's reply

`discordRunReplies` (on by default) posts a run's final reply once in the
Discord thread the bot opened for its request (`src/bot/run-replies.ts`, FV-40).

- Which runs: a run this plugin started whose Discord thread Discord confirmed
  the bot created (`bot_run_archives`), under the channel its channel record
  points at now. Nothing goes to any other thread or channel. Every request
  and thread the plugin knew at the upgrade (each start, confirmed or not,
  each bound and each created thread) is marked then, and its run is never
  posted, even when BB shows it only afterwards.
- When: BB shows the run's thread at rest (`idle` or `error`, the archive
  sweep's test) with nothing queued behind it. An idle run waits until BB has
  a final reply for it (`threads.output`). BB's `thread.idle` and
  `thread.failed` events look at once; a sweep every minute while the bot runs
  catches a run that came to rest while the plugin was down.
- Once: the run's row in `bot_run_replies` is written in the same transaction
  that queues the reply in the outbox, so a restart before or after posting
  never posts twice. A run that comes to rest while the setting is off is
  marked and never posted later; a deleted BB thread is marked and never read
  again. While intake is paused nothing is read or queued, and a run that
  finished meanwhile posts once the pause ends.
- What: the reply is redacted by the sealer before it is cut. Then
  `redactRunText` in `src/discord/safety.ts` runs, in literal text and behind
  `%XX` escapes or HTML entities. These rules apply to a run's reply only;
  intake reads messages as before.
  - Every link loses its query and fragment: from where the link starts
    (`scheme://`, JSON-escaped `https:\/\/`, or a scheme-less
    `host.tld/path`), everything from the first `?` or `#` to the next space
    goes, whatever the path holds. Up to four closing marks stay, so Markdown
    still closes.
  - Tokens carried in links go: user info of any link, Slack, Teams,
    Office 365, Zapier and IFTTT webhook paths, Telegram bot tokens and Hugging
    Face tokens.
  - A secret-named key's value goes. A key is secret-named when it ends in
    KEY, PASS, PWD, PASSPHRASE, PASSWORD, PASSWD, SALT, DSN, SECRET, TOKEN or
    CREDENTIAL(S), in any case. These forms are caught:
    - `KEY` then `=`, `:`, `:=`, `=>`, `->`, `→`, an em or en dash, or ` - `,
      then the value
    - `KEY is` or `KEY was`, then a quoted or backticked value
    - `set|change|update|rotate [the] KEY to|as value`
    - `--key value`
    - a Kubernetes `name: KEY` with `value:` on the next line
    - a Markdown table row whose first cell is the key (not a header row, and
      not a cell of just `pass`)
    - `<key>value</key>`

    Quotes and Markdown (backticks, `*`, `_`) may wrap the key, the separator
    or the value, in a code fence or not. A value is a quoted or backticked
    string, a YAML block scalar, or else up to the next space; emphasis opened
    before it still closes after it. A type or literal word (`string`, `true`,
    `null`) and a `$VAR` reference stay. Prose and code with such a key lose
    the value too (`secret: Slack`, `token: s.token`).
  - Base64 or base64url of 32 or more characters that mixes upper case, lower
    case and digits and reads as random goes. Random means its pieces
    (`Thread`, `UUID`, `2`, `x`) average under three characters.
  - Hex of 32 or more characters goes, unless it is lowercase and no longer
    than 40, so a git SHA stays.
  - A lowercase prefix of up to two words before a random-looking run of 16
    or more letters and digits loses the run and keeps the prefix
    (`shpat_[redacted]`). A lowercase-hex run of up to 40 after a hyphen
    (`sha-<SHA>`) stays.
  - Not caught: a short secret with no naming key (`hunter2`), random text
    with no upper case or no digits (lowercase base36), runs under 32
    characters with no prefix, a secret split by spaces, and a named key's
    value written without one of the forms above (`the password is x`
    unquoted, the key on one line and the value on the next, `ENV KEY x`,
    `setx KEY x`, `KEY (x)`, `[KEY]: x`, tab- or comma-separated, `-px`,
    `gh secret set KEY --body x`). The reply is then cut to one
  Discord message with `…the reply continues in BB.` when it is longer, with a
  `Pull request:` line when the run's environment has a pull request on
  github.com (any other address is left out). It carries no BB link (the
  sealer makes one a label), its mentions are neutralized and it goes with
  `allowed_mentions` empty, so it pings no one. A run that ended in an error
  gets `**Failed.** The run stopped with an error. What happened is in BB.`,
  never its text. A summary-only channel gets a fixed line in place of the
  text.
- How: an ordinary bot row (`bot:<request>~run`), sent by the delivery service
  through the shared limiter with the bot's current token, and checked by
  `sendable` like any reply: a pause, a removed token or a channel record that
  no longer allows the request stops it.

With the setting on, the started reply says the final reply will follow in the
thread; with it off, it says what it always said.

### Steering a run

`discordSteering` (on by default) lets the owner steer a run from its Discord
thread (`src/bot/steer.ts`, `src/bot/card.ts`, FV-16). With it off nothing
below happens: no card, no send, no answer to a press, and a reply in a run's
thread gets the dry reply.

- The card: each going run this plugin started from Discord has one message in
  the Discord thread the bot opened for it, edited in place. It shows the
  run's state, its task, the task's GitHub issue when the tracker mirror made
  one (`trackerMirrorCache`, the absolute path to the mirror's
  `mirror-cache.json`, and `githubIssueRepo`, `owner/repo`; the link is
  rebuilt and checked as `https://github.com/owner/repo/issues/N`, never a BB
  link), its pull request once it is ready, its steps, the question it waits
  on with one button per option, and Stop. A run that finished before it had a card never
  gets one. Run text, the question, its option labels and an answer quoted on
  the card, goes through `runText` (`redactRunText` after the sealer) and the
  formatter's last pass. A summary-only channel's card shows fixed words and typed values only:
  no title, no question, no names.
- Steps (NM-3889): the card lists the run's steps from the todo list BB keeps
  for its thread (`status.get`, `pendingTodos`), at most five lines: one done
  step, the current one marked and in bold (the first in progress, or else the
  first not done), then what comes next; near the end more of what is done
  fills the room. Each line is run text, sealed as above, and shown in a code
  span, so no Markdown, masked link or bare link in it renders. A summary-only
  channel shows the count alone (`3 of 8 done`). The steps are one more read
  of BB per look at the card, so they change the card only through the edits
  below; a read that fails keeps the steps shown last, and a step BB lists in a
  shape the plugin does not know is left off.
- Edits: a change waits `cardDebounceMs` (2 seconds) after the last change, so
  a burst is one edit. A newer card replaces an edit still waiting, a
  rate-limited one included: the outbox waits out `retry_after` through
  `src/discord/limiter.ts` and sends only the newest. An unchanged card is not
  sent again, even after Discord refused it, until it changes or the settings do.
- Mentions (NM-3904): the run's starter is mentioned only when the run waits
  on an approval decision: a BB approval request, or a question about merging,
  deploying, approving or production. Neither gets a button, so the mention is
  its own message with an `Open in BB` link button to the run, once per
  request, with `allowed_mentions.users` set to that user. A question that is
  answered on the card, a ready run and a failed one mention no one. The bot transport keeps a user there only when it is the owner
  in settings at that moment (`trustedPing`). Everything else it sends, the
  card and every edit included, has `allowed_mentions` empty.
- Replies: the owner's typed reply in their run's thread goes to the run as
  their next message (`threads.send`, mode `steer-if-active`), or answers the
  run's question when it is the only one and takes text. Nothing classifies it.
  Anyone else's reply, an edit, a Discord reply that does not mention the bot,
  a forward and a quote are not read (`gate.ts`). A reply to a finished run, one with images only, one the
  sealer changed, and one while the run waits on a question with options or on
  an approval send nothing, and the reply says why.
- Approvals stay in BB: a reply that asks to merge, deploy, approve or touch
  production (`asksApproval`) is refused with a line saying to do it in BB. An
  approval the run waits on gets no button, and neither does a question whose
  text is about those.
- Presses: only the owner's press counts, on the run's current card, in the
  run's thread. Anyone else gets a private line (`flags: 64`). A press is
  answered within Discord's three seconds, before any call to BB: a deferred
  update (`type: 6`) or the private line. The answers have their own limiter
  scope beside the bot's, and a 429 holds every press after it until
  `retry_after` is over. A press whose answer Discord did not take does
  nothing. Stop ends the run once and the card says who stopped it. A pick
  answers the question once, then the buttons lock and say who answered.
  Presses come over the gateway, so the Discord application must have no
  Interactions Endpoint URL.
- Authorization at each send: before every call to BB the gate's check runs
  again with the settings of that moment (`allowed`): a pause, a removed
  channel record or one that points elsewhere, the owner off the channel's
  list, another owner, or the switch turned off stops it. A paused bot answers
  no press at all. Each call is claimed first (`discord_claims`), so a press or
  a reply handled again never repeats one. A claim is given back only when BB
  refused the call. When BB does not answer in time, or the bot shuts down
  first, BB may still make the call, so the claim stays: Stop is not offered
  again and the card says who stopped the run once it rests, and a pick keeps
  the buttons locked on it, with a line that BB has not confirmed it yet while
  BB still lists the question.
- Questions on the card (NM-3899): every question a run asks with options is
  answered on its card. A run that asks several questions at once shows them
  one at a time ("Question 1 of 2"), and a question that takes several options
  shows them as toggles with Send. Nothing reaches BB until the last question
  is answered; then every answer goes in one call, once, under the same claim.
  How far the answer has come is kept in memory, so a reload asks from the
  first question again. A question about merging, deploying or production,
  one with no options, or more than nine at once is answered in BB.
- Retry (NM-3888): the card of a run that failed or was stopped has a Retry
  button while starting runs is on. The run's starter or the owner presses it,
  the same rule as Stop. It starts the run's own request again as a new run,
  through the start gate, routed to the work the old run ran as. The new run
  gets its own linked Discord thread, as a spawned run does, and is no child of
  the old one in BB. One retry per run: the press is stored under a claim
  (`steer:retry:<run>`) and keyed by its own Discord id, so two presses, a
  repeated delivery and a crash after the spawn call start one run. A retry the
  gate refuses says `**Not retried.**` and why in one line, and Retry comes
  back. There is no Retry on a run spawned from another run's thread, on a
  request that reads like a merge, a deploy or an approval, or while starting
  or steering is off.
- Next actions (NM-3896): the card of a run that finished well suggests what
  to do next, as buttons: Address review comments while its pull request is
  open, and up to three `Next:` lines from the end of its final message. The
  brief of every run started from Discord asks for them (`NEXT_LINES`). A line
  becomes a button only when the sealer and the run-text rules leave it as it
  is and its label shows all of it (80 characters, no link or formatting), and
  never when it reads like a merge, a deploy or an approval
  (`asksApproval`). A summary-only channel shows the fixed one only. Only the
  run's starter or the owner can press, once per run, and the buttons come
  off. On a finished run the press takes the run's one start again (Retry's
  claim) and starts a follow-up run with the action's words as its request,
  through the start gate, in its own linked thread (`**Follow-up started.**`).
  It is routed as a typed request is: its own tag, else the classifier, and
  when nothing picks one kind of work, the work the old run ran as, since a
  button cannot answer which. Its brief names the run it follows, so it builds
  on that run's branch. A refusal says `**Not started.**` and the same reason a
  typed request gets, and the buttons come back. On a run that is going again
  the press is sent to it as a steer under its own claim
  (`steer:next:<run>`), so Retry stays for that run, and the card follows the
  run again; a run that waits on something takes nothing, and its card shows
  what it waits on.

### Words typed at the bot: status, mine, help, workload

A message that is one of four words by itself, mentions the bot and carries
no file is answered and starts nothing (`src/bot/words.ts`,
`src/bot/answers.ts`, FV-60 and FV-67). Case does not matter and one closing
`.`, `!` or `?` is allowed; any other word in the message makes it a request
like any other. Without the mention, a bare word in a channel that reads every
message is ignored (not answered, not read as a one-word request), and in a
run's thread it goes to the run as a reply.

| Word | Owner gets | Anyone else gets |
| --- | --- | --- |
| `status` | every run from Discord still going | their own runs still going |
| `mine` | their own last five runs and how each ended | the same, their own |
| `help` | three lines: ask, steer, stop | the same |
| `workload` | a line per People record and themselves | their own line |

- A run line is `- <Working|Waiting|Done|Failed|Stopped|Not confirmed|Cleared|Unknown>: <request title> · <card link>`.
  Where it stands is the card's reading of BB now. The title is the request's
  own (the Discord thread's name), shown only in the channel the run started
  from; runs from other channels are counted. The link needs the server, which
  the gateway names once it is connected. A start BB has not confirmed is
  listed as Not confirmed; `status` reads BB for at most 100 runs, eight at a
  time and 15 seconds in all, and counts the rest as not checked or not read.
  It reads the newest 5,000 start records and says so when there were more.
- `workload` calls the Factory plugin's `workload_get` with the People records
  (Discord id, name, GitHub login, owner or not). A count Factory could not
  read says unknown, and the sources it named are listed in a full channel
  to the owner (a collaborator, and a summary channel, are told only that some
  were not read). Someone Factory left out reads as unknown. A collaborator with
  no run here reads "runs not visible here": their own BB's runs are not
  visible to this one. Factory not installed or not answering says so.
- Every line is at most 140 characters (`test/typed-words.test.ts`).
- In a run's thread a bare word goes to the run as a reply; mention the bot to
  ask it. A word's reply thread under a channel message is not bound to a
  request, so `contributors.threads` does not list it.

### Spawning a child run

`discordThreadSpawns` (on by default) lets the owner start a child run from
the Discord thread of a run that is still going (`src/bot/spawn.ts`, FV-44).
It needs `discordStarts` on too. With it off, a spawn command starts nothing,
is not sent to the run, and the reply says spawning is off.

```text
@factory-bot spawn Add the card tests #ui model:claude-sonnet-5-5 effort:high
```

- The grammar: `spawn` is the first word, after the mention the channel's
  trigger asks for. The rest is a request as a channel message is: the owner's
  own words, then the tags, read only at the end. No work tag is needed
  (NM-3856): the request routes as a channel message does, `#work` (or
  `work:`) first, then a learned rule, then the classifier, asked within the
  same deadline. A command that nothing routes to one kind of work (no
  classifier, or an unsure one with no fallback work type) is refused, says to
  add a work tag, and falls back to nothing. `model:<id>`, `effort:<level>`, `task:<key>` and `project:<name>` are
  optional. Any other message in the thread goes to steering exactly as before.
- With no override, the child runs as its request routes: the registry's
  seat, model and effort, with its fallbacks.
- `model:` names a model BB lists now (`catalogFrom`), run on the routed seat's
  work in place of the seat's own model. It is not a registry seat, as it is in
  a channel message. It is refused when BB lists no such model, when the model
  is retired (Codex, and the gpt-6 sol and astra models), when its provider is
  not signed in on the owner's machine or is at its usage limit, and when it
  takes no effort this work can use. Refusals name the tag, never the value.
- `effort:` is read as in a channel message: a level of the registry's order,
  at or above the work's floor. With `model:`, the model must take it; without
  `effort:`, the routed effort is used when the model takes it, else BB's
  default for the model.
- What a spawn creates: a new visible BB thread with `parentThreadId` set to
  the parent run's BB thread. It runs in the parent run's project unless
  `project:` names another the channel allows (a task tag in another project
  moves it as in a channel start). It is an ordinary start from Discord: the
  same gate, the channel's ceiling, no cap, the same claim and reconciliation, and
  the same start window. The start record is keyed by the command's message.
- Its own thread: once BB confirmed the child, the bot opens a public Discord
  thread for it in the parent's channel (Start Thread without Message), named
  as the spawn's BB thread is (its request's name). The open is claimed
  first (`spawn:thread:<message id>`): a command handled again never opens a
  second, and one Discord may have opened is never opened again. The child's
  thread gets its Started message with a link back to the parent's thread, its
  card, its final reply, and takes steering, Stop and presses like any run's
  thread. The parent's thread gets one confirmation with the route, the model
  and a link to the child's thread, and no BB link. A spawn BB did not confirm
  gets the usual Not confirmed reply and no thread.
- Only the owner's typed text reaches the child, in the brief as a channel
  start's does. Images on the command are handled as on a channel message;
  none reaches the run.
- Authorization at the gateway event, read again from the settings of that
  moment before the spawn call: `discordThreadSpawns`, `discordStarts`,
  `intakePaused`, `ownerDiscordUserId`, the channel record and its list, and
  the parent run still going in BB (by the rule a steering reply is held to).
  Anyone else's command, an edit, a Discord reply that does not mention the
  bot, a forward or a quote, a command in the thread of a finished run, one
  while paused, one in a revoked channel and one with the switch off start
  nothing. A command carries the thread's stored messages as context (see
  **Replies and context**). A command that asks to
  merge, deploy, approve or touch production is refused with a line saying to
  do it in BB. Turning `discordThreadSpawns` on or off restarts the one-minute
  wait before any run can start from Discord, so a command sent while it was
  off never spawns.
- `status` shows `threadSpawns`: `on` (the setting) and `active` (it, starting
  runs from Discord, the bot running and intake not paused).

### Replies and context

NM-3934. A Discord reply that mentions the bot (a typed `@` mention, the
bot's role or its name at the start) is read like a new message: its own text
is the request, and it may start a run under every rule in **Starting runs**.
A forward is still refused, and so is a reply with no mention typed in it.
A reply never answers the bot's numbered question.

A start from a reply in a channel, and a spawn command in a run's thread,
carry context in the run's brief. It comes before the request, marked as
untrusted data and not the request:

- The message replied to, quoted under its author's name from the People
  record (`the owner`, `this bot` or `someone with no People record` when
  there is none). Its text is the copy the reply carried when it arrived,
  sealed when the reply was stored. When Discord says it was deleted, or its
  form could not be read, the run has the request alone, and the brief and
  the reply say so.
- The messages stored before the request in the same channel (for a reply) or
  in the thread and the request the thread was opened under (for a spawn),
  oldest first, at most 10, each cut to 1000 characters. Only copies the
  plugin already stored are used: the ledger's sealed text of each message it
  handled. Nothing is asked of Discord at start time, so a message the bot
  never stored (one it skipped, refused, or sent to a run as a steering reply)
  is not in it.

A message the seal changed starts nothing, as before. A context message the
seal changed is left out, the message replied to included, and the reply
counts them: "Left out N messages of context that held a secret or private
link." Each stored copy is sealed again at start under the settings of that
moment, as the request is, so a secret or BB host added since it was stored
leaves it out too.

Limits: a copy is the message as it arrived, so an edit or a delete in Discord
since then does not change it. A Retry press starts the run's request again
without its context. With steering on, a Discord reply in a run's thread is
not sent to the run (the message it replies to would not reach it); the
sender is told to send it as a plain message.

### Questions and scoping on the bb harness (FV-68)

With `discordHarness` on (off by default, `src/bot/harness.ts`) and starting
runs on, two kinds of message go to a BB thread on bb's harness provider
(`bb-harness`), which runs in the bb server with no worktree and no machine:

- a question: a message routed to the registry's `questionWork` (else the
  criteria's, `triage`);
- an unclear request: one the classifier read and scored below
  `routeThreshold`, which would otherwise get "Which kind of work is this?".

Only the owner's own message goes there, and only one that would start a run
as it is: addressed to the bot, unchanged by the seal, with no tag but a work
tag, and a route that fits the channel's and the owner's ceilings. A
collaborator's message routes as before. The harness thread runs on
`discordHarnessModel` (default `account-pool-claude/claude-haiku-5-5`), is
filed under the project the message routed in, and is attributed to the
request by `discordHarness` metadata, so nothing takes it for a run. Its brief
lets it read BB and the Factory and forbids starting, messaging or stopping a
thread, merging, pushing, deploying and answering an approval; the request is
quoted as data. That is the brief's rule only: bb 0.52.0's harness offers the
`full` permission mode alone, with shell, file and BB SDK tools on the bb
server, and a spawn cannot narrow them. Only the owner's messages are sent to
it, but anything it reads in BB and the Factory, which other people write
(tasks, threads, collaborators' asks and pull requests), can steer it as well.
Turn it on knowing that, and prefer a stronger model than the default for
`discordHarnessModel`.

The bot says "Looking into it" (a question) or "A few questions first" (an
unclear request) in the Discord thread under the message. When the harness
thread comes to rest, its last reply is posted there once, redacted and cut to
one message as a run's final reply is. The owner's later messages in that
thread go to the same harness thread as its next message, quoted, and each
gets the answer from the turn it started. One sent while an answer is still
due, or while the harness thread is working (continued in BB), is refused, so
every answer is posted for the message it answers. A Discord reply is not
taken by the seat: it routes as before, with its context (NM-3934). In a
seat's thread a Discord reply other than `start` is not sent on, and the
sender is told to send a plain message. A harness thread that fails,
or has not answered in 30 minutes, gets a short failure line, and the thread
takes messages again.

For an unclear request, the harness thread asks its scoping questions, then
ends a reply with `SCOPED REQUEST` and the request in one paragraph ending in
one work tag. A scoped request with any other tag, a mention or `#dry` is not
kept. The bot posts it under "Scoped request" with "Reply `start` here to
start it as written". The owner's `start` starts that text as the request's
own run, through the same start gate as any start (as a number
picked under the bot's question does): the start record, thread and card are
the request's, every ceiling, People record and limit holds, and the scoped
text is the run's brief. It starts at most once, and a refusal is said in the
thread as any refusal is. A channel that shows summaries never shows the
scoped text, so `start` there starts nothing. After the run starts, the thread
is the run's.

The seat is used only while BB's provider list has `bb-harness` with that
model. With the setting off, the harness signed out or missing, or a spawn BB
did not take, the message routes exactly as before; turned off, the seat also
lets go of the threads it took. A crash between the harness spawn and the
commit that records it can leave a second harness thread, of which only the
second is followed, and a crash after a follow-up was sent can send it again.

### Message grammar

```text
fix the stale runway scroll #ui-small model:opus effort:max task:NM-3163
```

- Tags are read only at the end of the message. The message is split on
  spaces and line breaks, and the tags are the unbroken run of tokens at its
  end that are each, whole, a tag from this list. Read backwards from the
  last token, the run ends at the first token that is not one: a word, a tag
  with anything written against it (`#chore.`, `#chore[notes](link)`), or a
  key with a value it cannot have. Write `Fix the login #chore`, not `Fix
  #chore the login`.
- `#<work>` picks the work type: a registry work key (`#chore`, `#ui-small`)
  or one of the channel's keywords as a hashtag (`#css`). Discord turns a
  typed `#general` into a mention of a channel named general (`<#id>`) when
  the server has one. The bot reads such a channel mention in the run of tags
  as the `#<name>` that was typed, by the channel's name in this session's
  directory. A channel mention in the request's words is a link to that
  channel and is not read as a tag. A channel named like `#dry` counts as
  `#dry` wherever it stands.
- `seat:`, `model:`, `effort:`, `project:`, `task:` and `work:` take one value
  each. A model outside the registry, an effort below the registry's floor for
  that work type, or a seat that does not take that work is refused with the
  reason.
- Everything before the run is the request. Nothing in it is read
  as a tag. The plugin does not read Markdown: a link, square brackets and
  code are text like any other, and none of them hides or makes a tag.
- A work tag or a specifier key before the run was not read. Every reply to
  such a message says which: a route in its own line (`not read, because tags
  count only at the end of the message: #chore, project:`), and a question,
  the two routes or a refusal in a last line (`Not read: #css. Tags are read
  only at the end of the message, …`). A summary says the same in fixed words
  and names no tag (`Not read: a tag before the end of the message. …`), since
  a channel's keyword is something someone wrote. With starting on nothing is
  started from that message.
- A key is the word and its colon, whatever follows: `project:other`,
  `project: other` and a bare `project:` are all the key. With a space after
  the colon it is not a whole tag, so in the run at the end the run stops
  there and the key is reported as not read.
- `#dry` counts wherever it is typed: in the run, before it, inside a link, a
  title, brackets or code, and against punctuation or another token
  (`(#dry)`, `Login#dry`). `#dry-run`, `#dry_run` and `#dryrun` are the same,
  in any letter case. Only a letter or a digit straight after it makes it
  another word (`#drywall`). With starting off it changes nothing: every
  Discord message is a dry run.
- A channel keyword in plain prose (`css`) is only a hint to Jev.
- A mention of a work-type role (see **Work-type roles**) is a whole token of
  the run of tags at the end, like `#<work>`: there it is that work's tag, and
  every rule above applies to it as to a typed tag, in every channel mode:
  in a channel that reads every message it marks the message as tagged, as
  `#chore` does. Two different ones name two work types.
  Anywhere before the run, the start of the message included, it is not read,
  like a tag before the end (`@chore` in the reply's not-read list), and
  nothing is started. That is found by the role's id in the text
  (`<@&id>`) for every role Discord lists as mentioned, so brackets or
  punctuation against it do not hide it. The text keeps it where it was typed.

### Work-type roles

The work types are roles in Discord too (NM-3661), so `@chore` autocompletes.
Claudia needs Manage Roles to create them; the invite link asks for it. The
code is `src/bot/roles.ts`.

- In each server that holds a configured channel, Claudia creates one role per
  registry work type, named exactly after it, mentionable, with no permissions
  and not shown apart, once. She records its id for that server
  (`bot_work_roles`), whatever bot account made it. After that she never
  edits, renames, assigns or deletes any role, hers included. A work type
  added to the registry gets its role at the next pass. One whose work type
  left the registry stays where it is, and `status` lists it under `orphaned`
  until someone deletes it in Discord; if the work type comes back, it is that
  work type's role again.
- A role mention is a tag only in the run of tags at the end, and only while
  its id is recorded for that server, the role is still in the server, still
  named exactly after its work type and with no permissions (as the gateway
  last said), and its work type is in the registry. Intake and `status` use
  the same check (`notATag`). It is checked when the message arrives and
  again when a run is started, so a role that was renamed, gained permissions
  or was deleted in between names nothing. A message stores only the role
  ids, in its stored envelope. It is read exactly as the typed `#tag`, and it
  is not a mention of the bot: a mention channel needs a mention of the bot
  as before. Any other role is never a tag.
- Claudia never stores, logs or shows a role's name: anyone can name a role,
  and a name can hold a secret. Wherever one arrives, a gateway event or a
  REST role list, it is reduced at once to one fact by one function
  (`workNamed`, `src/bot/role-names.ts`): the work key it equals exactly, of
  the registry's and every recorded work type, or none. The gateway
  directory stores that fact as a number, never as text the sealer could
  rewrite, so a work key that looks like a credential, or one that reads
  `[redacted]`, gets the same answer in intake and `status`.
- Each server row in the directory carries its format (`DIRECTORY_FORMAT`).
  A row of any older format is never used: at start it is dropped with the
  stored gateway session, in one transaction (both go or neither), so the
  bot identifies fresh and Discord sends every server whole, names reduced as
  above. That also removes role names an older version kept. A stored
  session is resumed only while the directory holds a current-format server
  row for its token, or the bot's last READY was recorded listing no server.
  No recorded list is unknown, never none: the session is dropped and the
  bot identifies fresh. A row of the current format resumes as before.
- READY's session is saved in the same transaction as what the directory
  keeps of READY (its session and server list): if the directory cannot keep
  it, no session is saved and the bot identifies again. Any other event the
  directory cannot keep holds the gateway's cursor, so a resume replays it.
- A recorded role renamed in Discord is not a tag, whatever its new name, even
  another work type's. `status` names roles only by work type and id: "Claudia's
  chore role (ID) no longer has the name chore; rename it back". No
  replacement is made while it exists. Renamed back, it is the tag again.
- A recorded role missing from the server is named in status. It is made
  again only on a later pass whose role list confirms it is still gone.
- A create is recorded as `sending`, with the next attempt number, before it
  is sent. One whose outcome is not known (a timeout, a 5xx, an abort, or a
  process that ended with it outstanding) becomes `unconfirmed`: `status`
  lists the work type and attempt under `unconfirmed`, and nothing more is
  created for it in that server until the owner chooses **Create again** on
  the Intake page (`roles.createAgain`). Create again names the attempt the
  page showed and opens only that attempt while it is `unconfirmed`: a create
  still `sending`, a made role and an older attempt from a stale page are
  refused. Rows are never deleted, so an attempt number is never reused.
- Only the process that sent a create changes its `sending` row again, when
  the request ends, however it ends. That write is retried with backoff (six
  tries); if the database stays locked it is written before that process's
  next pass, with no restart. A pass that takes over a claim never changes a
  row. Rows left `sending` by a process that exited become `unconfirmed`
  once, when the next process starts, before its first pass.
- Right before every create, including one Create again opened, the
  server's roles are listed again, and no create is sent while a role with
  the work type's name is in the server.
- Discord takes no idempotency key, so a second role after a crash or a
  second process cannot be ruled out; it is made impossible to miss instead,
  from Discord rather than from memory. Each pass reports, from its own
  latest role list, every role named for a work type whose id is not recorded
  for any work type in that server: `status` lists
  each under `others` and says "a role (ID) is named for chore; Claudia does
  not use it; if Claudia made it, it is safe to delete". A pass that
  sent a create lists the server again after it, so the status is always
  read from one list taken after the pass's last create. A create that
  succeeds is recorded when the work type has no recorded role yet, whatever
  its attempt; nothing is ever adopted by name, and no role is deleted.
- The wall clock decides no row's state. It is written for people to read
  (`updated_at`, `missing_since`, `checkedAt`), and it times out
  a claim (`bot_role_claims.expires_at`), which only keeps one pass at a
  time.
- One pass per server at a time, whatever the process or bot account
  (`bot_role_claims`, by the server alone). Before each create the pass renews
  its claim and checks that the token it began with is still the bot's;
  removing or replacing the token in settings stops it.
- The keeper looks when a server arrives, the bot's own roles change or a
  role is changed or deleted, when the registry's work types change, after Create again,
  and every ten minutes otherwise, or a minute after a problem.
- Without Manage Roles nothing is asked of Discord in that server. `status`
  (`intake.bot.roles`) names the server and the missing permission, and the
  Intake page says so. Typed `#tags` work either way. An unreadable registry
  creates nothing.
- A message can never set the permission mode, the pull request limit, merge,
  deploy, production or caps (`permission:`, `pr:`, `deploy:` and similar are
  refused, wherever they are typed in the message, with or without a space
  after the colon, and inside a link the sealer replaces). Only the Channels
  page sets a channel's ceiling.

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

### Starting a run outside Discord (NM-3933)

An agent or MCP client that starts work for a person calls this in place of
`bb thread spawn`:

```sh
bb discord-notifications start "Tidy the dated fixture records #chore" --person Peter --channel factory --json
```

`--person` is a name or Discord user id from the People page; `--channel` a
channel name from the Channels page. The bot posts the request in that channel
as its own message, with a line naming the person and no mention, and the
message is then that person's own Discord message that mentions the bot: the
same ledger row, route, start gate, thread and card. It refuses, posting
nothing, a person with no People record, a collaborator while collaborators may
not start runs, a channel with no Discord channel, a request the sealer would
change, a request that quotes a line (`> `, outside code), the bot not running,
intake paused or starting off. Called from inside a run this plugin started, it
starts work only for that run's starter. Everything else is the start gate's,
which answers in the request's thread as it does for a typed message.

It prints the state the request settled in, why, the request's id, its Discord
thread and the BB thread it started (`--json` adds `final`). It exits 0 for
`started` and for a request still open: `asked` (the answer in its Discord
thread starts it), `unconfirmed` (BB has not confirmed the thread yet), or
`queued`/`handling` after 20 seconds (under the 25 seconds BB's MCP `run` tool
allows a call). Do not send an open request again: each
call posts a new message, which is a second request. It exits 1 for a request
that ended without starting.

A root BB thread started any other way (over BB's MCP endpoint, in BB, by
another plugin, or a fork) has no gate record. A hidden helper thread is not
counted. The plugin logs each once as **started
outside intake**, with its machine, provider and model and no text
(`intake_outside`, `src/intake/outside.ts`), and counts them in `status`
(`intake.outsideIntake`) and on the Intake page. Nothing stops such a start: the
count measures how often the door is bypassed. Factory names the person for a
start made through the command, and shows **Outside intake** for the rest.

### Order of decisions

Refusals first (grammar, allow-list, project, production), then an
explicit specifier, then a message that is only images (the person picks, see
**Images**), then an applied keyword rule, then Jev. Below the
`routeThreshold` setting (default 0.7) it offers the two most likely routes
and never guesses; with `discordHarness` on, the harness seat scopes it
instead (**Questions and scoping on the bb harness**). The channel ceiling bounds every route.

### People

Each Discord sender who may use intake gets a People record on the **People**
tab: their own BB machine, the projects they may use and a ceiling. A person's
ceiling and projects narrow each channel's. A dry run names the machine a run
would use, or says the sender has none; it never names anyone else's.

A record can also carry the person's GitHub login, which only the owner types
on the People tab. It must be a valid GitHub login and is kept in lowercase, in
a table of its own (`intake_people_github`). It is never guessed from a name,
and only Factory's Contributors view reads it.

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
- `ignored`: the author has no People record in a channel that stays silent
  for them, is not the owner in a bot thread, or
  the message was edited or has neither text nor any attachment. What a file
  is, is decided from its bytes, never from what the sender declared.
- `refused`: a forwarded message or a quote (`>` outside code), whoever it
  points at, and a Discord reply with no mention of the bot typed in it. These
  can carry someone else's words, so none is read. Discord's reply ping puts
  the author replied to in `mentions` with nothing typed, so a reply to the
  bot's own message is no mention of it. A Discord reply in a channel gets no
  answer; a forward or a quote, and any of the three in a bot thread, gets a
  fixed "not read" notice. A Discord reply that mentions the bot is read (see
  **Replies and context**).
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
- Pause, the channel's Discord channel, and the People record are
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
- The Discord thread under a message is named by the request's name, the same
  in a full and a summary channel: what it asks in its own words, with the
  task key BB Tasks gave a started run (a dry reply's thread has none). It
  never holds a link, path, mention or code, and a message the seal changed is
  named by its channel alone. A run renamed in BB later renames its Discord
  thread once per new title, cleaned the same way (with `discordSteering` on). No reply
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
(default on) and `projectEnvironments` (empty: BB's own worktree) are described under
**Starting runs**, `discordRunReplies` (default on) under **A finished
run's reply**, `discordSteering` (default off), `trackerMirrorCache` and
`githubIssueRepo` (both empty) under **Steering a run**,
`discordThreadSpawns` (default off) under **Spawning a child run**, and
`discordHarness` (default off) and `discordHarnessModel` under **Questions and
scoping on the bb harness**. Channels and their webhooks are managed on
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
classified, stored, logged, or quoted in a reply or a dry run's brief. Secrets
set in the plugin's settings are removed from everything that leaves for
Discord, the classifier, the logs or the plugin's tables, as are credential
patterns, the signed query of a Discord attachment link, and BB, local and
`file:` links. A Discord webhook URL is read the way a URL parser and Discord
read it, so it is removed in any spelling: no `//` after the scheme, dot
segments, backslashes, doubled slashes, any case, `%XX` escapes, a port, a
trailing dot, `discordapp.com`, the canary and PTB hosts, `/api/v<N>`. After
`webhooks/`, an id and a token in the shapes Discord issues are removed on any
host too, as on a webhook proxy. Ordinary Discord message and channel links
stay. That holds for the brief of a started run too: a message the sealer
changed starts no run, so a brief holds only a message the sealer left as
typed (see **Starting runs**).

The bot needs a Discord application invited with the `bot` scope and View
Channel, Read Message History, Create Public Threads, Send Messages in Threads
and Add Reactions in each channel it reads. The Message Content privileged intent
is required in every setup: turn on Message Content Intent on the application's
Bot page in the developer portal, under Privileged Gateway Intents. Without it
Discord closes the connection with 4014 and the bot stops and says why.
