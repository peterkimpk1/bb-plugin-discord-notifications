# BB Discord Notifications

A plugin that listens to BB harness events across providers. It sends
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
  copy your user ID. Only an approval decision mentions that user: an approval request,
  or a question about merging, deploying or production. The alert links the
  exact thread, where the decision is given. Test messages mention too.
  Other questions, failures, completions and stops are posted without mentions.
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

`test` queues a message and reports `sent`, `pending`, `sending`, `failed` or
`unknown`. A pending message is awaiting the delivery worker or a retry; it
does not prove delivery. `unknown` means Discord may or may not have it and it
will not be sent again; `test` exits non-zero for `failed` and `unknown`.
Status and logs never print the webhook URL or its token.

```sh
bb discord-notifications start "<request>" --person <name or Discord id> --channel <channel> [--json]
```

`start` (NM-3933) is what an agent or MCP client calls in place of `bb thread
spawn` when it starts work for a person. The bot posts the request in the
channel as its own message, which mentions no one, and from there it is that
person's own Discord message: the same ledger row, route, start gate, thread
and card. A root BB thread started any other way is logged once as **started
outside intake** (its machine, provider and model, no text), and counted in
`status` and on the Intake page. Nothing stops such a start.

```sh
bb discord-notifications preview --file reply.md [--event ui] [--image shot.png#"alt text"]
bb discord-notifications sample [--again]
```

`preview` formats agent Markdown for Discord and writes `payloads.json` and a
self-contained `preview.html` (dark and light) without posting anything. Run
`npm run preview -- --file reply.md` for the same thing outside BB. `sample`
posts one formatted message with two synthetic screenshots through the
configured webhook and then edits it once. It refuses to run a second time
without `--again`. The skill in `skills/discord-notifications` covers the
formatting rules and lists every Discord limit with its source.

## Delivery behavior

Notifications use a persistent SQLite outbox. Duplicate interaction IDs and
terminal events within the same run are suppressed for seven days. A thread
waiting on a question gets the question notification without an extra completed
notification. A new run gets its own terminal notification.

The single delivery worker uses fifteen-second request timeouts and waits for
Discord's confirmation. Delivery is at most once. Each row is marked `sending`
before its request leaves and settled after:

- `sent`: Discord confirmed it.
- back to `pending`: Discord is known not to have received it (a 429, a
  connection that never opened, a rate-limit hold). It is tried again, up to
  five real attempts.
- `failed`: Discord refused it with another 4xx, or the attempts ran out.
- `unknown`: Discord may have received it. A 5xx, a timeout or a dropped
  connection after the request left, or a stop or crash mid-request. It is
  never sent again and never counted as failed; `status` and the log show it.

Rate limits are kept in the plugin database, per webhook and per bot, and
survive a reload. Pending notifications expire after seven days. Events while
BB is offline are not replayed. Question text and thread titles are shared with the configured channel;
failure logs and complete assistant messages are not sent.

## Team feed (FV-4)

A second, team channel: one forum post per Factory run, for five events only.

- **Started**: a run Factory lists for the first time.
- **Needs a decision**: the run waits on a question, a Trail gate or an open
  decision task that names it (`checkIns.decisions`).
- **Pull request ready**: the run has an open pull request that is not a draft.
  The card shows the GitHub link and its checks.
- **Merged**: the run's pull request merged.
- **Failed**: the run failed.

Nothing else is posted: work in progress, stage changes, draft pull requests,
failing checks and endings without a merge stay quiet. A standing coordinator
such as the merge queue thread is skipped; its work items are runs.

The first event creates the run's forum post with its status card. Each later
event edits that card in place and replies once in the post, so people
following it see the change. Going back to work after a decision only edits the
card. Posts carry no BB link and mention no one. The only link is the pull
request on GitHub. (The bot's run card in a Discord thread is separate: it
has Open PR and, unless `discordCardBbLink` is off, Open in BB buttons.)

A run gets one post. Once Discord confirms it, every later card write is
edit-only. When Discord's answer to the create is unknown (a timeout, a 5xx or a
dropped connection), the post may exist, so it is never made again. When the
create definitely posted nothing (Discord refused it, the request never left,
or the feed was off), the run has no post, and its next event creates it.

It is off by default and one way. Turn on **Post run events to the team feed**
and set **Team feed webhook URL (forum channel)**, a secret setting sealed like
the other webhooks. The feed uses only that webhook, never the bot. Every 30
seconds it reads Factory's `runs_list` (the `factory-views` plugin). When
Factory is not installed or not running, it records the failed read and posts
nothing.

An incomplete answer from Factory is never read as a change. Until Factory's
first index finishes, its answer is not used. While Factory cannot read Tasks,
Trail or Pull requests (it lists them in `sources.unavailable`), a run does not
leave a decision, a ready pull request or a merge for a lower event, so no card
moves back and nothing is announced again when the source answers. A failure is
still posted.

A stopped Tasks, Trail or Pull requests plugin is not listed: Factory just
forgets what it said, as it also does for threads idle for three days. The
feed cannot tell that apart from a wait that ended, so it announces each thing
once per run:

- a decision once per decision task;
- a Trail gate once per gate, named by Factory's words for it (stored as a
  digest, never as text);
- a merge once per pull request;
- a pull request ready once per link.

A gate asked again in the same words on the same run moves the card back to
Needs input without a second reply. A question is announced every time: it
comes from BB's threads, which no stopped plugin empties. A new gate, a new
decision and a new pull request are always announced.

The first read after the feed comes on is a baseline. It records every run and
posts nothing, so turning the feed on does not post old runs. A run that started
after the baseline is posted from its first event. A run that already existed is
posted when it next changes. The feed's state is kept in the plugin database, so
repeated reads and restarts never post an event twice. Turning the feed off, or
clearing its webhook, refuses what it had queued and drops the baseline. Turning
it on again takes a new baseline.

Each post belongs to the webhook that made it, which is the only one that can
edit it. The feed tells webhooks apart by the webhook's id, the number in its
URL, and stores and logs nothing else of it: never the token or the URL. When
the webhook is replaced, what was queued for the old one is refused, and old
posts are left as they are. Each run still in progress gets one new post under
the new webhook on its next event. Finished runs have no next event, so they are
not posted again.

`status` shows a `teamFeed` block: whether it is on and configured, whether its
baseline is taken, runs tracked, runs with a post, its outbox rows by state and
its last read of Factory, with any of Tasks, Trail or Pull requests that Factory
could not read. The `teamFeed.status` RPC returns the same block. It never names
a run, a title or the webhook.

## Run evidence (FV-18)

A run's screenshots, screen recordings and self-contained HTML demo can follow
it into Discord. They come from the files attached to the run's BB task while it
worked. They go in the team feed's post for the run, after the card, and after a
Discord-started run's final reply, in its thread (`src/evidence/`). A channel
that shows summaries gets no evidence. It is off by default: turn on **Post
verified run evidence**. While it is off, no task is read.

Only media proven to come from a seeded local preview, or from a local capture
of a demo file, is uploaded. A file needs one of these:

- A valid `npi-manager/preview-provenance` v1 record, attached as a JSON file on
  the same task. It must match the file's SHA-256, byte count and kind, and a
  loopback origin. A screenshot or clip of a preview must also name an
  `npi-task-*` preview lease and at least one registered seed; a demo file and
  its clip name the demo file, served on a loopback address, instead. It must
  come from a clean worktree, and the record's own digest must hold. The check mirrors npi-manager's `scripts/dev/lib/preview-provenance.mjs`.
  The tests run both on the same records, so the two stay in step.
- For a PNG or JPEG screenshot, a verified `visual-render` attestation in an
  attached public verification receipt. The receipt's digest, its satisfied
  requirement and the attestation's digest must all hold.

A record binds bytes, not a name. A file is matched to its record by SHA-256,
and only then by file name, and it is posted under the record's name. The seed
registry is a copy of npi-manager's fixture names (`src/evidence/seeds.ts`).
A seed it does not know fails the check.

Everything else is withheld. The message says how many files were withheld and
why: no provenance record, an invalid record, a record that does not match the
file, not from a seeded preview, not from a local preview lease, uncommitted
changes, a clip too long, a file holding text that cannot be posted safely, or a
file that could not be read. It never names a withheld file, and never says what
its text was. A host path, lease, origin, token or webhook URL is never sent. A
file name the sealer or a run's text rules would change goes up as `screenshot`,
`clip` or `demo` instead, never part redacted.

A file is uploaded as its bytes, unchanged, and the sealer reads text, not bytes.
So every text in a file must be text the sealer, and the rules a run's final
reply passes (`redactRunText`), would leave as it is (`src/evidence/sealed.ts`):

- An HTML demo must be plain UTF-8, with no byte order mark, no NUL byte and no
  invalid sequence. Its text must pass both as written, with JavaScript escapes
  read, and as a reader sees it, without markup, comments or invisible
  characters. Both read HTML entities and `%XX` escapes themselves. A base64
  image, font or sound `data:` URI is set aside only when its bytes are the
  media its type names; those bytes are then checked as a file of their own.
- A screenshot or a clip is read byte for byte, so the sealer reads text in its
  metadata, in UTF-8 or UTF-16. The run-text rules read each run of 16 or more
  printable characters, and each PNG text chunk, inflated when compressed. A
  PNG that goes on after its end fails.

A file that fails is withheld, never changed, since its record vouches for its
bytes as they are. A demo and its clip are withheld together.

The run-text rules are strict for a page. Every link loses its query, where a
signed link carries its signature, so a demo that links a stylesheet with a
query (Google Fonts, for one) is withheld. So is one whose script pairs a
secret-named key with a value (`key: "x"`), or holds a long random-looking run
outside a media `data:` URI. In a sample of 2,678 agent-written design pages,
170 would pass. Images with XMP metadata, whose RDF link ends in `#`, are
withheld too. Browser screenshots and ffmpeg clips carry none of these.

A demo file goes with its clip, which its record names by the demo's SHA-256,
so a phone shows the clip without opening the file. When either half fails its
check, both are withheld. Nothing is hosted or linked: the files are uploaded
as attachments.

Each file goes up to Discord's 8 MiB upload limit. A larger verified clip is
re-encoded with this machine's `ffmpeg` when it has one, and the message says
so. When it has none, or the result is still too large, the clip is skipped with
a note. Reading evidence never holds or fails a run's card or reply. When BB
Tasks cannot be read, the team feed tries again on its next poll, up to three
times, and a final reply goes without evidence.

Each file is posted once per run, recorded by its SHA-256 and its attachment id
in the plugin database. Later polls, events and restarts post only what is new.

## Discord intake

The **Discord intake** page manages channels (name, area, BB project,
Discord channel, keywords, ceiling, who posts there,
outbound webhook), people (each sender's own machine, projects and ceiling)
and the learning ledger: versions with their replay scores, apply and revert,
accuracy by work type, and recent corrections.

With no `discordBotToken` the bot is off and the plugin behaves as before. With
one, the bot keeps a gateway connection on the runtime's own `WebSocket`,
reads only configured channels, by default only messages that mention the bot's
user, reacts with 👀 as soon as it reads one, and replies in a thread under it
with the route the message would take. The bot always asks Discord for the
Message Content intent, so it has to be turned on for the bot in the developer
portal (Bot, Privileged Gateway Intents) in every setup.
With Manage Roles, Claudia creates one mentionable role with no permissions
per registry work type in each server that holds a configured channel, once,
and records its id for that server (`src/bot/roles.ts`): typing `@chore`
autocompletes. A mention of such a role is read exactly as `#chore` is, in
every channel mode, while it is still in the server with no permissions: the
tag in the run of tags at the end, and anywhere before the end, found by its
id, not read, so nothing starts. It is not a mention of the bot: a channel
that answers only a mention still needs one. After creating a role Claudia
never edits, renames, assigns or deletes one. A recorded role missing from the
server is made again only after a later list confirms it is gone. A create
whose outcome is unknown is never retried on its own: status lists it as
unconfirmed, with its attempt number, until the owner chooses Create again on
the Intake page for that attempt; a create still in flight cannot be cleared. Without
Manage Roles nothing is asked of Discord, and status and the Intake page say
the permission is missing. A work type that leaves the registry keeps its role:
status lists it as orphaned, and Claudia never deletes it. Delete a retired
role by hand in Discord's server settings (Roles) once nothing uses it; after
the four-bucket registry swap (FV-42) those are `ui-small`, `ui-revamp-pair`,
`review`, `chore`, `planning` and `triage`. A channel can instead
answer every message and can show summaries only; a reply's form is fixed
when its first part is posted.
Without a TypeSafe key, a plain request gets the registry's kinds of work that
the channel's ceiling allows to pick from. The Channels page lists the channels the bot can see and what it is
missing in each, from the bot's own gateway connection (`src/bot/directory.ts`). With `discordStarts` on (the default since
2026-12-14), the owner's own typed message can start one ordinary BB thread on
the owner's machine, within the channel's ceiling, with no cap on runs per day
or at once (`src/bot/starts.ts`). With it off **the bot starts nothing**. Every channel may start every work type in
the routing registry, including ones added later: channels separate concerns
(area, project, keywords), not work types. To stop a channel starting anything,
turn its intake off. The bot replies once that it started, with
the route and the task, in fixed words over registry keys: at most three lines.
The machine, the BB thread's id and the permission mode stay in BB. Every fixed
sentence the bot says is one line of at most 140 characters
(`MAX_FIXED_REPLY`, held by `test/reply-length.test.ts`); a reply that only
says why nothing started leaves out the machine and the routing reasons, which
a `#dry` run still shows.
A request's name says what it asks, in its own words
(`src/intake/title.ts`): its first sentence without greetings, mentions,
links, paths, code or tags, at most eight words in sentence case, with the
task key at the end, such as `Fix the dated marketing test (NM-12)`. One too
thin to name is named with its channel (`Fix login in #factory`), and one the
seal changed, or with no words left, by its channel alone (`Request in
#factory`). The Discord thread under it and its BB thread both carry that
name; when the run is renamed in BB later, its Discord thread is renamed to
the new title, cleaned the same way (`discordSteering` on). When the run finishes, it posts the run's final reply
once in the same Discord thread (`discordRunReplies`, on by default,
`src/bot/run-replies.ts`): redacted, cut to one message with a plain note that
it continues in BB, with the run's GitHub pull request link and no mention; a
failed run gets a short failure line instead of its text. With
`discordSteering` on (the default, `src/bot/steer.ts`), the run also gets a
card in that thread with its state, its task's GitHub issue, its pull request,
its steps (NM-3889: at most five lines of the todo list BB keeps for the run,
done, current and next, each line sealed like other run text), the question it
waits on as buttons, and Stop. The owner's typed reply there
goes to the run, only the owner's presses count, and merging, deploying,
production and approvals stay in BB. With `discordThreadSpawns` on (off by
default, `src/bot/spawn.ts`) and starting runs on, the owner's
`spawn <request> [#work] [model:<id>] [effort:<level>]` in the thread of a run
that is still going starts a child BB thread whose parent is that run, in its
project, within the channel's ceiling and the caps. No work tag is needed: an
untagged request routes through the classifier as a channel message does, and
one nothing routes to a single kind of work is told to add a tag.
`model:` names a model BB lists, and a retired, unknown or signed-out model or
an effort it does not take is refused. The child gets its own linked Discord
thread in the same channel, where steering, Stop and its final reply work, and
the parent's thread gets a confirmation linking to it, with no BB link.
The card of a run that failed or was stopped has a Retry button: the starter
or the owner presses it, and the same request starts again as a new run in
its own linked thread, once per run, through the same start gate.
The card of a run that finished well suggests what to do next (NM-3896):
Address review comments while its pull request is open, and up to three
`Next:` lines from its final message, never one that reads like a merge, a
deploy or an approval. The starter or the owner presses one, once per run: on a
finished run it starts a follow-up run through the same start gate, routed as a
typed request is, in its own linked thread; on a run going again it is sent to
the run as a steer.

Four words typed at Claudia by themselves are answered and start nothing
(FV-60, FV-67, `src/bot/words.ts`, `src/bot/answers.ts`):

- `status`: the sender's runs from Discord that are still going, one line
  each, with the link to each card. The owner gets everyone's.
- `mine`: the sender's last five runs from Discord and how each ended.
- `help`: three lines on how to ask, steer and stop.
- `workload`: per person, open runs, runs waiting and open pull requests,
  with when each last moved, from the Factory plugin's `workload_get`. The
  owner gets a line for every People record and themselves; anyone else gets
  their own line. A count Factory could not read shows as unknown, never as
  zero, and a person whose runs are in their own BB shows as not visible
  here, never as idle.

Only the word by itself, mentioning the bot and with no file, counts:
`status page shows the wrong date #chore` is a request like any other and may
start a run. Without the mention, a bare word in a channel that reads every
message is ignored (it was said to someone else; it is not a one-word request),
and in a run's thread it goes to the run like any reply. A word with a file is
a request with a file, read as one. `status` reads BB for
at most 15 seconds in all; runs it did not reach are counted as not read. A run is named by its request's title only in the channel it was started
from; runs from other channels are counted. A start BB has not confirmed is
listed as not confirmed. Every line is at most 140 characters. Which sources
Factory could not read is named to the owner only. A word's reply thread is
not bound to a request, so Factory does not list it. The owner's `workload` and
`status` are posted in the thread under their message, so everyone who can
read that channel sees them.

A Discord reply that mentions the bot is read like a new message (NM-3934):
its own text is the request, and its brief quotes the message it replies to
under the author's People name, after up to 10 messages the bot stored before
it in that channel, as context and not as the request. A spawn command carries
its thread's stored messages the same way. Context comes only from the sealed
copies the plugin already stored, never from Discord at start time; a context
message the seal changed is left out and counted in the reply. A forward, and
a reply with no mention typed in it, are still refused.
With `discordCollaboratorStarts` on too (the default, FV-14), a collaborator's
own typed message starts a run without the owner's say, under the same rules:
on the machine their People record names and never another, in its projects,
within the seats its ceiling and the channel's both allow, with no cap.
A record with no
machine, or one that is offline, starts nothing. The brief names them from
their People record and quotes their message whole. Only they and the owner can
steer, answer or stop their run, and only they can spawn from its thread; no one
acts on anyone else's run. Turning it on or off opens a new start window, so a
message sent while it was off never starts later. Off, collaborators get a dry
run exactly as before. No start is
decided by the machine's wall clock: a message's time and its start window's
are both Discord's. Each clock lookup uses a unique URL. The plugin accepts a Date
only when the CDN reports an origin response, Age is absent, and the Date's second
overlaps the local request. Otherwise the window waits for a fresh reading. Everything that allowed a start is read again in the same
turn as the spawn call (the bot running with a usable token, the switch, a
pause, the start window, the channel record as last saved, the owner, and the
route itself, made again under the registry file and the records as they are,
and under BB's projects and the tagged task's project as read from BB just
before), so a request that waited starts nothing once any of it has changed. A start needs one word
of the owner's own and a message addressed to the bot: a mention, or a work tag at its end. No work
tag is needed (NM-3854): the run goes where routing sends it, a tag first, then a learned rule, then
the classifier. A `#general` that Discord turned into a channel mention is read as the tag that was typed.
Tags are read only at the end of the message, as the unbroken run of whole
tokens after the last word: write `Fix the login #chore`, not `Fix #chore the login`.
A tag typed anywhere else is not read, and a message that has one starts
nothing. `#dry` counts wherever it is typed, even inside a link or code. The
plugin does not read Markdown: a link, brackets and code are the owner's text.
A key is the word and its colon, so `project: other` counts like
`project:other`. A number is a reference however it is wrapped (`«NM 47»`,
`[Widget “47”]`), and no word of the owner's.
There is one text: the one the sealer stored. A message the sealer changed
never starts a run, whatever it changed: a link only this machine or BB opens,
a credential, a home path, a configured secret. Whether it changed anything is
recorded with the message when it is stored (`bot_messages.seal_changed`), and
a message with no record of it, as one stored before the upgrade, starts
nothing either. The reply is fixed words: "I removed a secret or private link from this message, so it cannot start a run. Send it again without it." So
the brief of the owner's run holds the message as typed, because the stored
text is the typed one, and the plugin keeps no second copy of it.
A refusal names the key and never the value: `project: names no BB project`,
`task: has a value that is not a task key like NM-123`. No reply, log line or
ledger reason repeats a value or a word from the message. The reply
goes only to the request's own thread, never to the channel itself. Every run starts in the auto permission
mode, for every provider, unless its machine allows less, and its brief lets it open a ready pull request; nothing
enforces that line. The bot never sends into a BB thread. A project can name its own
environment command (`src/bot/workspace.ts`, run on the machine by `host.ts`
in a process group of its own, which is killed whole when the call answers;
the result is the shell's own exit, and an exit seen after the deadline is a
timeout whatever its code: `src/host/run.ts`), through an environment
provider on BB's environment provider API 2.
The message grammar, commands, settings and safety rules are in
`skills/discord-notifications/SKILL.md`.

Three rules hold the bot together, each in one place:

- One gate in (`src/bot/gate.ts`). Whether a message is read is decided from
  gateway fields and settings when it arrives, and recorded before the
  gateway's resume cursor moves past it.
- At most once (`src/bot/store.ts`, `src/discord/outcome.ts`). An inbound
  message and an outbound send each move through one durable state machine.
  Everything a handled message does is one database transaction.
- One way out (`src/egress.ts`). Every string that leaves for Discord, the
  classifier or the plugin's own tables passes through one sealer. A run's
  brief is not one of those exits.

The bot's replies are rows in the same outbox as every other message,
formatted by the shared formatter (FV-12) through `src/bot/seam.ts`. Its only
requests of its own ask Discord the time when a start window opens (`GET
/gateway`, with no token), ask Discord what kind of channel a configured id is
(`GET /channels/{id}`, once per id and load: a thread is not a channel, and no
thread is started under a message in one) and download a request's image attachments from Discord's
attachment hosts into the plugin database (`src/bot/attachments.ts`,
`src/intake/images.ts`): up to 10 a message, at most `intakeImageMaxMiB` each,
apart from handling so a slow download holds up only its own message, and
named in the reply when skipped. The links are held only in memory. Everything that reads a past message's
images, including the Learning page and learning replays, reads the stored
copy and never asks Discord. The rules are under **Images** in the skill. A background service returns from `start` as soon
as its signal aborts (`src/lifecycle.ts`).

Classification uses TypeSafe's Jev (`jev-1.14.0`) through plain `fetch`, with
answers cached in the plugin database. Routing reads the routing skill's
`registry.json` from the `registryPath` setting.

The intake page's **Seats** tab lists each registry seat with its provider,
model, effort, pool and the work types that use it, and switches a seat's
model and effort (`src/intake/seats.ts`). Providers are the ones BB has
(`providers.list`), never the registry's rows, and each provider's models are
the ones BB lists for it (`providers.models`), offered as their own choices
even when two providers share a model id. One seat is edited at a time: the
other rows stay locked until its edit is saved or discarded. Save sends only
that seat; it names the provider and model picked and saves exactly that pair. A provider
whose answer is not its own is unavailable: it offers no models and no seat is
saved to it. On a provider change the tab asks for the registry pool, preset to
the one that provider's other seats use; a pool picked stays through model
changes on that provider. A move to a provider no seat uses yet, other than
Claude Code and Codex, also offers a new pool, named for the provider when
that name is free; the owner can type another name, checked as the writer
checks it (lower-case letters, digits and dashes, not `__proto__`,
`constructor` or `prototype`, not a pool the registry has), with the reason
shown under the box. The registry gets it only when the owner picks it and
saves (`newPool` in the request), and a pool the registry lacks is refused
otherwise. Save stays off
until the seat's edit is valid in full: a model BB lists for its provider now,
an effort BB reports for that model at or above the floor, and a pool; the
server refuses the same. While a
save is in flight the tab is read-only. A committed save ends the edit and the
tab reads the file again. The edit is kept with the token of the file it was
started on, above the tab and any error view, so leaving the tab or a failed
load never loses it; a view with another token (a reload, a refresh, a
changed path) discards it, and the tab says which seat lost it. The registry reader refuses a
seat or work type named `__proto__`, `constructor` or `prototype`; tables
keyed by names have no prototype, so any other name works.
Claude Code and Codex seats are saved as before: on `default`, the tier
Discord starts pin, where BB reports tiers for the provider, and with no field
otherwise; every Claude Code and Codex start names `default`. A seat on any
other provider gets a **Tier** picker with the tiers BB reports for its
provider, or none; the save refuses a tier BB does not report (`serviceTier`
in the request), and a stored tier BB stopped reporting must be picked again
before the seat saves. A start or dry run of such a seat sends its stored tier
exactly as stored, or none, and asks BB nothing about providers: starts, dry
commands, classification and history import make no `providers.list` call.
If BB no longer takes the seat's tier or effort and does not confirm the
start, the reply names the seat to change on the Seats page. Claude Code and
Codex keep main's effort rule everywhere (reader, Seats page, save, start): an
effort must be in the registry's `effortOrder`, at or above the floor. On any
other provider the efforts are the names BB reports for the model; a name the
registry orders must meet the floor, or a higher one a work type the seat
serves sets, and a name it does not order always passes. A model BB lists
with no effort names, only a default, is offered at "model default" and saved
with `"effortMode": "model-default"` on the seat, its `effort` keeping BB's
name for that default for tools that read every seat's effort; the plugin
reads such a seat as having no effort and starts it with no reasoning level,
so BB uses its default, and the floor does not refuse it. A real effort with
any name, `model-default` included, is an effort like any other. A start on
such a provider sends only the effort the seat runs at for the work: a typed
`effort:` that differs is refused, naming the seat and that effort, as the
save checked only that one against the model, and a summary reply names the
route as well. The Seats page's lists use values no pool or effort name can
take, so a pool or effort named like a page action is only itself. A move to such a
provider is refused, naming them, when an `effortByWork` effort for a work
type the seat serves, or its subagents, would not run on the new model; the
page never rewrites them. A sign-in problem
names Claude Code and Codex in the plugin's own words, any other provider by
BB's display name when it is plain words, else by its id.

The tab's token is the file's real path and content hash. A save reads the
active `registryPath` again after its last wait on BB and is refused when it
names another file, the content changed, or the file holds a number a parse
and stringify would change; it may normalise formatting, never values. It
writes a temporary file, reads it back with the starts path's reader,
hard-links the old file as `registry.json.bak-<UTC time>`, checks the link
still has the token's hash and the path still names that file, and renames. A
committed save always answers with the token of the bytes written, even when
the plugin stops before it answers; reading the seats again afterwards can fail
on its own without undoing it. The next start
reads the new file; a run already started keeps its model.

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

### Four work types, fallbacks and efforts (FV-42)

The routing registry decides the work types. With the four-bucket registry
(`test/fixtures/registry-four.json`): `ui` (any screen work), `complex-backend`
(migrations with RLS or privileged functions, ledger and costing math, sync,
METRC, concurrency, and performance: slow pages, p95, "make X faster"),
`long-horizon` (an epic or multi-PR delivery) and `general` (everything else).
`routing/work-criteria.json` describes them to Jev, with keyword hints that
tell Jev performance words usually mean `complex-backend`; it keeps the older
nine types' descriptions under `retired` for a registry that still names them.

- **Unsure goes to general.** Below the threshold, a request routes to the
  `general` work type when the registry has one and its seat fits the channel's
  ceiling, instead of asking which kind of work it is. Without one, the person
  picks, as before. The production, merge and deploy refusals, the chatter rule
  and an explicit tag are unchanged. A question goes to the registry's
  `questionWork`, else the criteria's.
- **Fallbacks.** A seat may list `fallbacks`: `{provider, model, effort}` or
  `{provider, model, effortMode: "model-default"}` entries, tried in order. A
  start runs on the seat when its provider is on in BB, BB lists its model at
  that effort, the provider is signed in on the sender's machine
  (`system.providerStates`) and is not at a usage limit there
  (`system.usageLimits`, a window at 100%). Otherwise it tries each fallback,
  then the last resort: the first model BB lists, provider by provider in the
  order `claude-code`, `codex`, `acp-antigravity`, then any other provider BB
  has (`src/intake/fallback.ts`). The Started reply names the seat, the model
  that ran and why, in one line. A typed `effort:` is kept: a fallback or
  last-resort model runs only if it takes that effort, and at it, and when none
  does the start is refused naming it. A typed `model:` is never moved, and neither
  is a seat set to an effort its own listed model does not take: that is a
  registry mistake, refused as before. When nothing is available the start is
  refused. The Seats page edits each seat's list from
  every model BB lists, on any provider it has on.
- **Antigravity spawns are spaced.** A spawn on `acp-antigravity` waits until
  the thread the plugin last spawned there has started, for at most 30 seconds,
  then goes out anyway. It never falls back for this. The wait is off the
  message queue: messages after it, on any provider, are handled at once, and
  the waiting start reads and decides again before its spawn.
- **Every effort.** With no `effortFloor` in the registry, every effort BB lists
  for a model can be saved on the Seats page and started. A registry with a
  floor keeps the floor rules.

`node scripts/replay-buckets.ts --ledger <ledger.db>` scores the fold into four
types with the learning replay on the hand-labelled seeds, from the Jev answers
the ledger recorded; it asks Jev nothing.

`scripts/intake.ts` runs the same code outside BB against a local ledger in
`.intake/` to seed from history and measure accuracy:

```sh
node scripts/intake.ts index --concurrency 6   # read BB history through the bb CLI
node scripts/intake.ts seed                    # classify new seed messages (TYPESAFE_API_KEY or .env)
node scripts/intake.ts label                   # apply the AE-1 test set and routing/hand-labels.json
node scripts/intake.ts report --out report.html [--notes notes.txt]
node scripts/intake.ts fixtures                # record Jev's AE-1 answers for the tests (no brief text)
```

`node demo/build.mjs <esbuild dir> <out.html>` builds a self-contained demo of
the intake page on synthetic data, after `bb plugin build .`.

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
thread routes, mention restrictions, destination validation, and at-most-once
delivery. Bot tests run against a fake gateway and a fake Discord HTTP side:
the gate, the inbound state machine, crash and reload recovery, and a stop
during each kind of pending call.
Intake tests cover the grammar, refusals of models and efforts the registry
does not allow, parity with `check_routing.py`, allow-lists and ceilings, the
confidence gate, replay rejection of a worse learned change, the AE-1 test set
on recorded Jev answers, write-only webhooks, and that nothing is spawned.
