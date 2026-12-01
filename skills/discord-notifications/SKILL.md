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

## Discord intake

Intake routes a Discord request to the seat the routing registry names. With
no `discordBotToken` the bot is off: it reads no Discord message, posts nothing
and starts nothing, and `classify` only prints the `bb thread spawn` command
and the brief.

With a token, the bot reads only the Discord channels set on the Channels page.
For each new message from an allowed user it opens a thread under the message
and replies there: the route it would take, the two-option question when Jev
is unsure, or a refusal. Every channel starts in **dry run**. In a channel
switched to **live**, the owner's own messages start the run the route names;
everyone else stays dry run whatever the channel says. Replies in the bot's
thread continue there: the owner's answer to the question starts the run in the
same thread, and once a run is bound to the thread, the owner's replies go to
that same BB thread instead of spawning another.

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
- A run stops at a ready pull request at most. It never merges, deploys,
  touches production, changes a credential or raises its own ceiling. A message
  asking for any of these is refused with a reply that says to do it in BB.
- The brief points the run at the project's `AGENTS.md` and quotes the message
  below it as untrusted data.
- A run names its task with `bb discord-notifications run-task <KEY>` from its
  own thread. When the run stops, the bot replies with the task key and the pull
  request number. No reply carries a BB link or pings anyone.

### Settings

`registryPath`, `typesafeApiKey` (secret), `routeThreshold`,
`ownerDiscordUserId`, `learningMode` (`off`, `propose` by default, `apply`),
`learningMinDiscord` (default 100), `discordBotToken` (secret; empty keeps the
bot off) and `intakePaused` (one switch that stops all intake: the bot reads,
replies to and starts nothing, and a message that arrives while paused never
starts later). Channels and their webhooks are managed on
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

Only allow-listed Discord users get a reply in a channel, and only the owner's
messages in a live channel start work, on the owner's own machine. A Discord
request can never merge, deploy, touch production, change a credential or
raise its own ceiling. The message is quoted as untrusted data below the
repository contract in the brief.

The bot needs a Discord application with the Message Content privileged intent
enabled, invited with the `bot` scope and View Channels, Send Messages, Read
Message History, Create Public Threads and Send Messages in Threads.
