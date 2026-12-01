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

## Discord intake (Phase A: dry run only)

Intake classifies a Discord-style request and prints where it would go. In
Phase A it reads no Discord message, posts nothing to Discord and starts no
thread. It only prints the `bb thread spawn` command and the brief.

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

### Settings

`registryPath`, `typesafeApiKey` (secret), `routeThreshold`,
`ownerDiscordUserId`, `learningMode` (`off`, `propose` by default, `apply`) and
`learningMinDiscord` (default 100). Channels and their webhooks are managed on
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

Only allow-listed Discord users can start work in a channel. A collaborator
(anyone but the owner) runs only on the channel's isolated runner, a machine
or environment with no merge-capable GitHub token and no production keys. A
channel without one lets only the owner start work. A Discord request can
never merge, deploy, touch production or raise its own ceiling. The message is
quoted as untrusted data below the repository contract in the brief.
