# BB Discord Notifications

A headless plugin that listens to BB harness events across providers. It sends
Discord notifications for native and plugin AskUserQuestion prompts, completed
turns, stopped threads, and failures. Every notification includes an **Open in BB
web** link when a public BB URL is configured. BB desktop currently registers no
native URL scheme, so links open the web app.

## Configure

Install with `bb plugin install /absolute/path/to/bb-plugin-discord-notifications`.
Open **Settings → Discord Notifications** in BB (under Plugins):

- Enter the **Discord webhook URL** in its secret setting. Do not paste it into
  chat or a command argument. Use a text channel webhook, or include a Discord
  `thread_id` query parameter for a forum thread.
- Set **Public BB URL for thread links** to your BB Connect URL.
- Optionally set **Discord user ID to ping**. Enable Discord developer mode and
  copy your user ID. Questions, failures, and test messages mention that user.
  Thread completions and stops send notifications without mentions.
  Only that user can be mentioned; `@everyone`, roles, and
  mentions embedded in a question cannot trigger pings.
- Questions, stops, and failures are enabled by default. Hidden workers are
  excluded by default; visible child threads are included.

Settings take effect immediately. With no webhook configured, the plugin sends
nothing and records no notifications. Delivery continues while BB is running.

## Commands

```sh
bb discord-notifications status --json
bb discord-notifications test --json
bb plugin logs discord-notifications
```

`test` queues a message and reports `sent`, `pending`, or `failed`. A pending
message is awaiting the delivery worker or a retry; it does not prove delivery.
Status and logs never print the webhook URL or its token.

## Delivery behavior

Notifications use a persistent SQLite outbox. Duplicate interaction IDs and
terminal events within the same run are suppressed for seven days. A thread
waiting on a question gets the question notification without an extra completed
notification. A new run gets its own terminal notification.

The single delivery worker uses ten-second request timeouts, waits for Discord
confirmation, respects webhook rate limits across the queue, and retries network
and server errors up to five attempts. Other HTTP errors fail immediately and
remain visible in delivery counts and logs. Pending notifications expire after
seven days. Delivery is at least once: a connection loss after Discord accepted a
message can result in a duplicate on retry. Events while BB is offline are not
replayed. Question text and thread titles are shared with the configured channel;
failure logs and complete assistant messages are not sent.

## Development

Use the exact SDK version in `package.json`:

```sh
npm run typecheck
npm test
bb plugin types --check
bb plugin build .
```

Tests drive harness lifecycle events against real temporary SQLite and exercise
question recognition, hidden-thread filtering, duplicates, stop detection,
thread routes, mention restrictions, destination validation, and delivery retries.
