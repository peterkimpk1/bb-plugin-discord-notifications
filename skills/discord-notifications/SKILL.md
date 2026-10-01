---
name: discord-notifications
description: Inspect or test BB harness Discord notifications, configure question and thread stop alerts, or diagnose failed delivery.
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
