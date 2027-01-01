# birthdays

A family dates list with reminders: each person keeps their own dates (birthdays, anniversaries, other kinds, yearly or
one-off), can share them with other family members, track gift ideas, and choose how many days ahead to be reminded.
Built from the `go-react` template (Go server with chi, pgx + sqlc and goose, embedding a Vite + React page); template
details are in [`../../templates/go-react/README.md`](../../templates/go-react/README.md).

## Address

The app is served at `dates.<domain>` via `hostname: dates` in `app.yaml`. Its internal name, container, database and
jobs stay `birthdays`. Since the move, `birthdays.<domain>` returns 404, with no redirect.

Its hub `app_id` is `apps_dates` (`notifs_id: dates`). It was `apps_birthdays` until the operator hub rename
(4IRL/4irl-notifs#367) moved the hub binding and the installed key to `apps_dates` in place, so no new key exchange
was needed. The rename ran on 2026-12-24 (UTC), and its one-off `platform/lint/notifs-id-changes.txt` entry was then
removed.

## Notifications

The app sets `notifs: true` in `app.yaml`, so reminders go out through 4irl-notifs (phone, Discord or webhook). After
the first deploy, run the manual `notifs-exchange` workflow for this app to fetch its key; until then the host refuses
the app's notifs key and reminders are not sent. See "Notifications" in [`../README.md`](../README.md) for the one-time
operator steps and how the exchange works.

### Setup-page return link

The phone setup link carries an optional `return=` param so the setup page can link back to Dates. It resolves, in
order, to `NOTIFS_RETURN_URL` if set, else `https://<APP_HOSTNAME>.<PLATFORM_DOMAIN>/` when both are set, else it is
omitted. A value that is not a well-formed `https` URL (no userinfo, no port, at most 400 characters) is also omitted,
and startup logs `return_url` and `return_url_reason` (empty when the URL was accepted).

The link is built in one place and its query is sorted by key (`app`, `channel`, `name`, `return`, `user`) with
`name=Dates`. Each own-topic kind the person chose adds one `channel=k<kind id>:<label>` param (Birthday, Anniversary,
custom kinds by name, Other kinds last; at most 20; the label is the kind name cleaned and cut to 32 characters). With
no own-topic rules there are no `channel` params. The same link is returned by the ntfy setup, the ntfy reset and
`GET /api/routing`.

### Destinations API and web push

Personal destinations have kind `discord`, `webhook` or `webpush` (a browser device). Two routes serve web push:

| Route | Answers |
|---|---|
| `GET /api/notify/webpush-key` | always 200: `{"state":"enabled","public_key":"..."}`, `{"state":"disabled"}` or `{"state":"unavailable"}` |
| `POST /api/notify/webpush` (body: `{"subscription":{endpoint,keys},"device","replaces"?}`) | 201 inserted or 200 updated `{"destination","settings"}`; 400 `invalid_subscription`, `invalid_endpoint`, `invalid_label`; 404 `not_found`; 409 `not_webpush`, `too_many_destinations`, `webpush_disabled`, `webpush_limit`; 424 `webpush_unavailable` |

A `webpush` destination has one local row per device, keyed by an endpoint fingerprint, and `replaces` swaps a device
in place so routing rules keep working. Its JSON adds `fingerprint` (32 hex) and `expired` (equal to `stale`); no row
carries the endpoint or keys. Discord and webhook rows are unchanged.

A web push row also carries the device naming fields. `label` is the person's own name for the device; a new device
starts with the system part of its automatic text ("iPhone" for "Safari on iPhone", the whole text when no system is
known) and a re-register or `replaces` never renames it. `device_type` is the automatic text (set once at insert),
`standalone` says whether the page ran as an installed app (optional `standalone` boolean in the register body; an
absent value keeps the stored one, null means unknown), `created_at` is when the device was added and `last_sent_at` is
when the notification service last accepted a send for it (any reminder, Send test or date test; a failed or refused
send marks nothing, and a failed write is only logged). Dates are RFC 3339 UTC and omitted when empty.

| Route | Answers |
|---|---|
| `PATCH /api/notify/destinations/{id}` (body: `{"label": "..."}`) | 200 `{"destination"}`; 400 `invalid_label`; 404 `not_found`; 409 `not_webpush` (Discord and webhook rows are not renamed here) |

Every write that follows a read of a destination (stale, delete) is a compare-and-set on `notifs_id`. When a replace
committed in between, Remove, Check again and Send test answer 409 `destination_changed` with no write, and the web
reloads the list.

Every reminder carries a click URL, the return link base plus `#/b/<date id>` (query and fragment of the base dropped),
so tapping it opens that date. With no base the reminder carries no URL. A hub API refusal (401, 403 or 413) on Send test
is logged as `destination test refused` with the `destination_id` and status only.

### Test reminder for one date

`POST /api/birthdays/{id}/test` with body `{"destination_id": <id>}` sends that date's real reminder now (same title,
body and click link as the hourly job) to one of the caller's own web push devices, and to nothing else. The owner or
anyone who can view the date (a linked copy's owner sees their own) can test their own view of it. It never writes `reminders_sent`, `job_runs` or the queue,
and its idempotency key starts `test-date-`, so the real reminder still goes out once.

| Status | Code | When |
|---|---|---|
| 204 | (none) | sent to the hub and accepted |
| 400 | `invalid_destination` | body not JSON, or `destination_id` missing or below 1 |
| 404 | `not_found` | the date: bad id, not visible to the viewer, or no access |
| 404 | `destination_not_found` | the device: absent, another person's, or gone at the hub (row removed) |
| 409 | `not_webpush` | the device is Discord or a webhook |
| 409 | `destination_stale` | the device is expired, or the hub rejected it (now marked expired) |
| 409 | `destination_changed` | the device row was replaced while the test ran |
| 409 | `date_passed` | a one-off date with no future occurrence |
| 429 | `rate_limited` | same person, date and device within 30 s (`Retry-After` when this app refused), or the hub's own 429 |
| 500 | `notify_unavailable` | no hub client, zone cannot load, no return URL, or any other hub error |
| 500 | `internal` | a store error |

Failures log `date test unavailable` (or `date test destination changed`) with the `destination_id`, never the
endpoint, link, title or error text.

## Jobs

Jobs follow [`platform/jobs/CONTRACT.md`](../../platform/jobs/CONTRACT.md).

- `reminder-scan` runs hourly at minute 0 in the schedule zone (with catch-up: missed hours collapse into one run)
  and enqueues one `send-reminder` per birthday and viewer: the nearest due offset. Each reminder goes out at the
  first run at or after the viewer's send hour in their time zone (default 7 AM `America/Los_Angeles`); zones that
  are not on a whole hour are up to 30 or 45 minutes late. Any older due offsets are recorded as `skipped` so the same
  date is not announced twice; duplicates are ignored.
- `send-reminder` sends one reminder through 4irl-notifs and records the outcome (`sent`, `skipped` or `failed`). It
  re-checks access and the birthday date first, so a stale reminder is skipped, not sent.
- `notify-batch` notifies the recipient of one pending send batch. It is queued once per committed send, its payload is
  the batch id only, it has a 45 s timeout and is deduped per batch for 24 h.
- `expire-pending` runs daily at 07:20 in the schedule zone (with catch-up) and deletes every sent batch still unanswered
  30 days after it was sent (its items go with it; link groups stay). It skips a batch someone is accepting, declining
  or cancelling at that moment, and a repeated or caught-up run deletes nothing more.

## Linked copies

Dates are shared by sending copies. The web detail of a date you own shows a **Linked with** section: one row per
person in the copy's link group with a per-person Sharing switch (`PUT /api/birthdays/{id}/linked-with`), and an
"Unlink from everyone" button (set apart below the rows, with a line saying it stops sharing with everyone at once)
behind an inline confirm (`DELETE /api/birthdays/{id}/link`). The send flow (`POST /api/birthdays/send`) lives in
the Dates tab's select bar (the "Send copies…" row) and in the date's own **Send a copy** section; both open the same
send dialog. A non-owner `DELETE /api/birthdays/{id}` is `403 not_owner`.

### Share cutover (migration `00012`)

The cutover migration turned every live share whose recipient had signed in into the recipient's own linked copy (in
the original's link group), moved everything the recipient had set up on the original (reminders, gift ideas, notes,
re-file, date rule, send hour, reminder history) onto the copy, flagged every touched user for a one-time notice, and
deleted all share rows. It logs only counts (`RAISE NOTICE`, surfaced in the app log as `postgres notice`). A share to
the owner's own email is deleted with no copy. A recipient who already held a linked copy ends with a second one in the
same group (intended; they may delete either).

- `GET /api/me` answers `{email, settings, cutover_notice, cutover_dropped}`. `cutover_notice` is `"owner"`,
  `"recipient"`, `"both"` or `null`; `cutover_dropped` is true when the person had shares to people who had never
  signed in (those were dropped and need a resend). The Dates tab shows the notice until it is dismissed.
- `POST /api/me/cutover-notice/dismiss` clears both fields for the caller on every device and answers `204`
  (idempotent; a JSON content type is required, like every write).
- Retired addresses answer `410 {"error":"gone"}` for every method, after authentication, without reading the body:
  `/api/members` and `/api/birthdays/{id}/shares`. A stale browser tab learns the endpoint is gone. The old suggestion
  search is replaced by the recipient picker below. Rollback past this change is unsupported (forward-fix only).

### Send-copies routes

- `GET /api/members/recipients?q=<prefix>`: the recipient picker's search, not tied to one date: people who have signed
  in to this app (anyone with a `users` row), by the first letters of their email. `200` with at most 8 emails in byte
  order (`ORDER BY email COLLATE "C"`), leaving out only the viewer. A `q` shorter than 2 or longer than 64 characters,
  or holding a character outside printable ASCII, answers `[]` without a query. Matching is a range query (`~>=~` /
  `~<~` with bound parameters), so `%`, `_` and `\` are ordinary characters; migration
  `00003_users_email_prefix_idx.sql` adds the `text_pattern_ops` index that serves it. The term is never logged. A
  suggestion reveals that an email has signed in, so it is authenticated only, `404 not_found` when the viewer owns no
  date (checked first, spends no budget), and limited to 60 requests per rolling 60 s per viewer
  (`429 rate_limited` + `Retry-After`, whole seconds, minimum 1); an invalid or short `q` still spends one unit. It
  never touches the send budget (10 per minute), and sending never touches this one.
- `GET /api/birthdays/sent`: `200 {"batches":[{"id","email","link","created_at","count"}]}`, the viewer's unanswered
  sends newest first (`created_at` RFC 3339 UTC, `count` = dates in the batch), `[]` when none.
- `DELETE /api/birthdays/sent/{batch_id}`: cancels one of the viewer's unanswered batches (its items go with it), `204`.
  A non-numeric or `< 1` id, a missing, already answered or cancelled batch, or another sender's batch is `404
  batch_not_found`.
- `POST /api/birthdays/send` (16 KiB body cap): body `{"ids":[int],"email":"...","link":bool}`. `201
  {"batch_id","created","skipped"}` when a pending batch was made (one `notify-batch` job is queued after the commit);
  `200 {"created":0,"skipped":N}` (no `batch_id`) when every date was skipped. Errors: `400` `empty`, `too_many_ids`,
  `invalid_email`, `self_send`, `not_owned`; `404` `not_found`, `unknown_recipient`; `409` `too_many_pending_pair`,
  `too_many_pending`; `413 too_large`; `429 rate_limited` with an integer `Retry-After` (10 sends per minute). Each send
  logs one `send copies` line with the code, counts and link flag, never an email or id.
- `GET /api/birthdays/incoming`: the viewer's incoming batches, newest first, each with its snapshot items.
- `POST /api/birthdays/incoming/{batch_id}/accept` (body `{"item_ids":[int]}`): creates the viewer's own copies of the
  chosen items and answers the batch; `POST /api/birthdays/incoming/{batch_id}/decline` answers it with `204`.

## Kinds

Every date has a kind (Birthday, Anniversary or a custom one). Naming: the routes, table and handlers for dates keep the
`birthdays` name (`/api/birthdays`, table `birthdays`, `db.Birthday`); kinds are new (`/api/kinds`, table `kinds`,
`db.Kind`). The date column is `kind_id` (`destinations` already has an unrelated `kind` text column). Migration
`00004_kinds.sql` adds the table and column; existing dates read as Birthday.

- Built-in ids are fixed: Birthday = 1, Anniversary = 2, Other kinds = 3 (Go constants `kindBirthdayID`,
  `kindAnniversaryID`, `kindOtherID`; later features build topics on them). Built-ins cannot be renamed or deleted.
- The kind object: `{"id", "name", "built_in", "tint", "gift_ideas", "notes", "date_count"}`. `tint` is an integer 0-5
  (the six avatar tints). `gift_ideas` and `notes` are the caller's effective Gift ideas and Notes section toggles.
  A custom kind keeps them on its own row (new kinds default to Gift ideas off, Notes on). Birthday and Anniversary
  are per person: each person's overrides live in `kind_settings` (migration `00007`) and never change what anyone
  else sees. Other kinds is fixed with both on. Migration `00007` also backfills `gift_ideas = true` on every existing
  custom kind, so gift ideas stored before the toggles existed stay visible.
- Every date response (`GET /api/birthdays`, detail, create, PUT, re-file) carries the viewer-effective `kind` object,
  `{"id", "name", "built_in", "tint", "gift_ideas", "notes"}`; the two flags are the viewer's effective toggles for that
  kind. Create and PUT take an optional `kind_id`.
- `GET /api/kinds` answers `200 {"kinds": [...]}`.
- `POST /api/kinds` (`name` 1-50 characters, optional `tint`, `gift_ideas`, `notes`) answers `201` with the kind. At
  most 50 custom kinds per person.
- `PATCH /api/kinds/{id}` on a custom kind takes `name`, `tint`, `gift_ideas` and/or `notes` (absent or `null` is no
  change); a body that sets none of them is `400 invalid_name`, and a non-boolean toggle is `400 invalid_setting`. On
  Birthday (1) or Anniversary (2) it takes only the two toggles and stores them for the caller: a `name` or `tint`
  key, a malformed or non-object body, or a body with no boolean toggle is `403 builtin_kind_immutable`, a wrong-typed
  toggle is `400 invalid_setting` (nothing stored), and an oversized body is `413 too_large`. Other kinds (3) is always
  `403 builtin_kind_immutable`.
- `DELETE /api/kinds/{id}` answers `204`. The body `{"target_kind_id": N}` moves that kind's dates to the target
  (Birthday, Anniversary or one of the caller's own custom kinds; never Other kinds or the kind itself). It is required
  only when the kind still has dates; otherwise `400 invalid_kind_target`.
  The delete also cleans up the caller's re-files and kind rules for that kind: with a target the re-files follow it,
  without one they are removed, and the kind rules are removed either way (a refused delete changes none of them).
- `POST /api/birthdays/kind` with `{"ids": [...], "kind_id": N}` moves many dates to one kind, all or nothing (at most
  500 ids): an owned date's stored kind changes, a date shared with the caller gets their own re-file (the owner's
  kind never moves). An invisible id is `404 not_found`, a bad target `400 invalid_kind_target` (checked first). This
  route has its own 16 KiB body cap; every other write keeps 4 KiB.
- `PUT /api/birthdays/{id}/kind` with `{"kind_id": N}` re-files one date and answers `200 {"birthday": ...}`: for the
  owner it sets the stored kind, for a recipient it sets their own re-file. `DELETE /api/birthdays/{id}/kind` clears
  the re-file (`204`, also when none exists). Errors: `404 not_found` (bad id or a date the caller cannot view; also a
  date that vanished mid-write), `400 invalid_kind_target` (missing, null or non-integer `kind_id`, or Other kinds),
  `404 kind_not_found` (a missing or foreign custom kind). A malformed body is `400` before the visibility `404`.
- Every date response carries `kind_source`: `owner` (the caller owns it), `refiled` (the caller re-filed it) or
  `default` (built-in identity, name-match or Other kinds).
- New error codes: `404 kind_not_found` (a missing or foreign id in a `/api/kinds/{id}` path), `400
  invalid_kind_target` (a missing, foreign or forbidden kind used as a target: create/PUT `kind_id`, bulk `kind_id`,
  delete `target_kind_id`), `403 builtin_kind_immutable`, `409 too_many_kinds`, `409 duplicate_kind`, `400
  too_many_ids`. A bad name is `400 invalid_name`; a bad tint is `400 invalid_setting` (an existing code).
- Reminder titles and bodies follow the date's kind: "turns N" for a Birthday, "Nth anniversary" for an Anniversary,
  "Nth <Kind name>" for any other kind. One-offs and year-less dates carry no count, and a one-off reminds only until
  its day passes.

## Date notes and hidden sections

Each viewer of a date keeps one note on it (table `date_notes`, one row per date and author), private or shared with
the date's other viewers (the same visibility rule as gift ideas; the owner is not special).

- `PUT /api/birthdays/{id}/note` with `{"text": string, "shared"?: bool}` creates or replaces the caller's note and
  answers `200` with `{"text", "shared", "author_email", "mine", "updated_at"}` (`updated_at` is RFC 3339). `shared`
  absent or `null` keeps the stored value (false on create). The text is trimmed and limited to 1000 characters
  (runes); a blank note, a NUL character, a missing or non-string `text` or a non-JSON body is `400 invalid_text`, and a
  non-boolean `shared` is `400 invalid_shared` (when both are mistyped, the first in document order wins). A date the
  caller cannot view (or that was deleted while the request waited) is `404 not_found`; an oversized body is `413`.
- `DELETE /api/birthdays/{id}/note` removes the caller's own note and answers `204`, also when there is none; a date
  the caller cannot view is `404 not_found`.
- The detail `GET /api/birthdays/{id}` answers `{birthday, gifts, notes?}`. `notes` holds the caller's own note
  first, then other authors' shared notes ordered by author email. The sections follow the viewer's own effective
  toggles for the date's viewer-effective kind: when Gift ideas is off, `gifts` is `[]` (never absent, so the deployed
  web keeps working); when Notes is off the `notes` key is omitted. Hiding a section never deletes its data, and writes
  to a hidden section are still accepted. The list endpoint carries no gifts or notes.
- Deleting a date or a user cascades to its notes.

## One-off dates

Every date has a `yearly` flag (migration `00005_one_off_dates.sql`, default true, so existing dates stay yearly). A
one-off (`yearly: false`) needs a year: the API answers `400 invalid_year` when the effective flag is false and the
body's `year` is null or absent, and the DB CHECK `birthdays_one_off_needs_year` backs it up (a violation is also
`400 invalid_year`).

- Every date response (list, detail, create, PUT) carries `yearly`, always present.
- Create and PUT take an optional `yearly`. Absent or `null` means yearly on create and no change on PUT. A non-boolean
  value is `400 invalid_date`.
- These checks run right after the year-range and date checks, before `invalid_offsets` and `invalid_kind_target`.

## Per-date send hour

A viewer can override the hour their own reminders for one date go out (table `date_send_hours`, per viewer and date).
With no override the viewer's Settings hour applies; both are read in the viewer's time zone.

- `POST /api/birthdays` takes an optional `send_hour` (integer 0..23). Absent or `null` means follows Settings (no row
  stored, `send_hour: null` in the 201). Anything else (out of range, fraction, string, bool) is `400 invalid_hour`,
  checked after the other body checks and before the transaction. The hour is stored in the create transaction, also
  when reminders are off, and echoed in the 201; a failure storing it is `500 internal` and no date is created.
- `PUT /api/birthdays/{id}/send-hour` (`{"send_hour": 0..23}`) sets or replaces it, `DELETE` clears it back to the
  Settings hour; both are the viewer's own.
- `PUT /api/birthdays/{id}` ignores `send_hour`: later changes go through `/send-hour`.
- Every date response carries the viewer's `send_hour` (null when none).

## Re-files and routing rules (storage)

Migration `00006_routing.sql` adds three tables, all new (no existing table changes): `kind_overrides` (a viewer's
re-file of a shared date into one of their kinds), `kind_routes` (a routing rule per kind) and `date_routes` (a routing
rule per date). The viewer queries make a re-file win over the name-match and the built-in identity and report
`kind_source` (`owner`, `refiled` or `default`). `destination_ids` hold local `destinations.id` values with no foreign key.
The send path reads them (see "Reminder routing" below).

Rollback is forward-fix only: if the previous binary is deployed after this migration, a kind delete fails at the NO
ACTION foreign key for any kind referenced by `kind_overrides` or `kind_routes`. If a revert is unavoidable, purge those
rows first (`DELETE FROM kind_overrides; DELETE FROM kind_routes;`).

## Reminder routing

Per-viewer rules for where reminders go. `SendReminder` (`jobs.go`) resolves a rule for each viewer and date, in order:

1. The viewer's rule for this date.
2. Else the viewer's rule for the date's viewer-effective kind (a re-file wins over a same-name match). The Other kinds
   rule applies only to dates whose effective kind is Other kinds; it is not a catch-all, so a Birthday with no rule of
   its own uses the default.
3. Else the default: the main ntfy topic plus every non-stale destination (what was sent before rules existed).

An explicit rule sends to its ids that are still live destinations of the viewer; stale, deleted and dangling ids are
dropped silently. The ntfy mode decides the topic: `off` sends no ntfy (personal destinations only), `main` the shared
topic (channel `all`), `own` the kind's own topic (channel `k<kind id>`). The envelope per mode, destinations found
("ids") and ntfy id on file:

| ntfy mode | ids | ntfy id | Result |
|---|---|---|---|
| off | none | any | skipped, `routed_off` |
| off | some | any | personal, channel `all` |
| main | none | yes | ntfy, channel `all` |
| main | none | no | default: nothing recorded (`nowhere_to_send`); explicit: skipped, `no_route` |
| main | some | yes / no | both / personal, channel `all` |
| own | none | yes | ntfy, channel `k<kind id>` |
| own | none | no | skipped, `no_route` |
| own | some | yes / no | both / personal, channel `k<kind id>` |

An explicit rule that reaches nobody records `skipped` once (reason `routed_off` or `no_route`, visible on the
`send-reminder` log line like the other skip reasons, no migration). The default with nowhere to send records nothing, so
a destination added later still gets the catch-up. An unknown mode fails closed: `no_route`, logged at error level. A
stale-destination retry re-plans from the same rule with the surviving ids. Each `send-reminder` log line carries `rule`
(`date`, `kind` or `default`) and `ntfy` (the mode).

| Endpoint | Success | Errors |
|---|---|---|
| `GET /api/routing` | 200 `{"kind_rules": [...], "date_rules": [...], "setup_url": string or null}` | none beyond auth |
| `PUT /api/kinds/{id}/routing` | 200 routing view | 404 `kind_not_found`, 400 `invalid_rule`, 404 `destination_not_found` |
| `DELETE /api/kinds/{id}/routing` | 204 (also when no rule exists) | 404 `kind_not_found` |
| `PUT /api/birthdays/{id}/routing` | 200 routing view | 404 `not_found`, 400 `invalid_rule`, 404 `destination_not_found` |
| `DELETE /api/birthdays/{id}/routing` | 204 (also when no rule exists) | 404 `not_found` |

- Rule body: `{"ntfy": "off" | "main" | "own", "destination_ids": [int, ...]}`, both keys required. `invalid_rule` covers a
  malformed or non-object body, a missing, null or unknown `ntfy`, a missing, null or non-array `destination_ids`, an
  element that is not an integer of at least 1, and more than 10 distinct ids. Duplicates are removed first and ids are
  stored and returned ascending. An empty array is valid.
- A kind id is 1, 2, 3 (Other kinds is routable) or the caller's own custom kind. A date must be visible to the caller.
  Destinations must all be the caller's own (stale ones are accepted). A foreign or missing id is always 404, never 403.
- Check order: path id, body, kind or date, destinations, then the write.
- Only the caller's stored rules are listed (`kind_rules` by `kind_id`, `date_rules` by `birthday_id`, only for dates
  still viewable). `setup_url` is null without an ntfy id; an own-topic rule is still stored then.

## Service worker and icons

`web/public/sw.js` is the push service worker, served at `/sw.js` (scope `/`, `Cache-Control: no-cache`). It handles
`push` (show a notification), `notificationclick` (open the date) and `pushsubscriptionchange` (best-effort
re-register). It has no `fetch` handler, so it never caches or intercepts a request.

The PNG icons in `web/public/` (`apple-touch-icon`, `icon-192`, `icon-512`, `icon-maskable-512`,
`icon-monochrome-192`, `badge-96`) are generated once from `web/public/favicon.svg` and the variant sources in
`web/icons/`; the pinned tool and command are in `web/icons/README.md`. `test_image.sh` checks the built container
serves each with the right type and size.

## Shared platform package

`internal/platform/` is the shared helper package; never edit it inside this app. It is a copy of the template's, and
a lint compares the two, so change the template and copy it over.

## Development

Run tests with `make test-app APP=birthdays`; regenerate sqlc with `make app-sqlc APP=birthdays` after changing
`sql/queries.sql` or the migrations. Every migration must stay compatible with the previous app version, because a
rollback never reverts the schema.
