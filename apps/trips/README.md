# trips

Plan trips together on one shared timeline. Built from the `go-react` template (Go server with chi, pgx + sqlc and
goose, embedding a Vite + React page); template details are in
[`../../templates/go-react/README.md`](../../templates/go-react/README.md).

## Notifications

The app sets `notifs: true` in `app.yaml`, so notifications go out through 4irl-notifs (phone, Discord or webhook). After
the first deploy, run the manual `notifs-exchange` workflow for this app to fetch its key; until then the host refuses
the app's notifs key. See "Notifications" in [`../README.md`](../README.md) for the one-time operator steps. The setup
and destination routes (`/api/notify/*`) are unchanged from the template.

## Member search

`GET /api/members?q=<prefix>` suggests people who have signed in to this app, by the first letters of their email. It is
unchanged from the template (2-character minimum, 8-row cap, 60 requests per rolling minute per viewer, the typed text
is never logged).

## API

All routes need a signed-in person; every answer is `Cache-Control: no-store`. Writes (POST, PUT, PATCH, DELETE) are JSON
only, 4 KiB at most (the item and to-do create and update routes and every idea write use the 64 KiB form of the guard), and refuse cross-site requests (403 `cross_site`, 415 `unsupported_media_type`, 413 `too_large`).
A `trip` is `{id, name, start_date, end_date, time_zone, status, version, role, updated_at}`; `role` is the caller's own.

| Method and path | Who | Body | Success | Failures |
|---|---|---|---|---|
| `GET /api/trips` | anyone | none | 200 `{"trips":[...]}` (active trips the caller belongs to, `[]` when none) | none |
| `POST /api/trips` | anyone | `name`, `start_date`, `end_date`, `time_zone` | 201 `{"trip":...}` (owner, active, version 1) | 400 validation codes, `status_not_allowed`; 409 `too_many_trips` (200 owned) |
| `GET /api/trips/{tripID}` | any member (a draft: owner only) | none | 200 `{"trip":...}` | 404 `trip_not_found` |
| `PUT /api/trips/{tripID}` | owner, editor | the four fields plus `version` | 200 `{"trip":...}` (version + 1) | 404; 403 `role_denied`; 400; 409 `version_conflict`, `dates_strand_items` |
| `DELETE /api/trips/{tripID}` | owner | `{"version":n}` | 204, no body | 404; 403 `role_denied`; 400 `invalid_body`, `invalid_version`; 409 `version_conflict` |
| `PATCH /api/settings` | anyone | `{"color_scheme"?, "display_name"?, "send_hour"?, "time_zone"?}` (`confetti`, `frosting`, `candle`; a name is trimmed, 0-40 runes, no control characters, `""` clears it; `send_hour` an integer 0-23; `time_zone` an IANA name, trimmed, at most 64 bytes; at least one field must be non-null; a refused patch writes nothing) | 200 `{"color_scheme":...,"display_name":...,"send_hour":...,"time_zone":...}` (the full settings object) | 400 `empty`, `invalid_setting`, `invalid_display_name`, `invalid_hour`, `invalid_zone`, `invalid_body`; 413 `too_large` |

`GET /api/me` also returns `"settings":{"color_scheme":...,"display_name":...,"send_hour":...,"time_zone":...}`, the defaults (`confetti`, `""` for no name, 7, `America/Los_Angeles`) for anyone who never set them.

| Role | Read | Edit trip fields | Delete |
|---|---|---|---|
| owner | yes | yes | yes |
| editor | yes | yes | no |
| viewer | yes | no | no |

Every member, viewers included, can also add ideas, say "I'm in" on a choice option or an idea (`PUT /marks`) and tick
or untick a to-do (`PUT /todos/{todoID}/done`, the role action `tick`, allowed for every role). Creating, editing,
assigning and deleting to-dos is the plan-editing right (owner and editor).

An unknown role gets nothing. 404 `trip_not_found` means the trip is missing, the id is malformed, or the caller is not
a member (or the trip is a draft and the caller is not its owner); the bodies are identical so a stranger learns nothing.
403 `role_denied` means the caller is a member whose role cannot do that. Both are decided before any field check, so a
stranger always gets 404 and a viewer 403 for any JSON-object body; a body that is not a JSON object is 400
`invalid_body` for everyone.

Validation codes (400, first failure in this order): `invalid_body`, `status_not_allowed` (any `status` key on POST and PUT),
`invalid_name`, `invalid_date`, `invalid_dates` (end before start, or more than 365 days), `invalid_zone`, `invalid_version`.

Version rule: PUT and DELETE carry the `version` they read. A stale one is 409 `{"error":"version_conflict","current":trip}`
with the stored record, and nothing changes.

Date changes: a trip PUT whose new dates would leave items or day ideas outside them is 409
`{"error":"dates_strand_items","items":[{id,title,start_date,end_date}…],"ideas":[{id,title,day}…]}` naming every stranded
item (item-list order) and every stranded day idea (by day, id; both arrays always present, maybe empty; item-attached and
Anytime ideas never block a date change); nothing changes. Check order on the PUT: role/membership, body validation (400), version compare (409 `version_conflict`),
strand check (409 `dates_strand_items`), update. So an invalid body beats a stale one, and a stale one beats a strand. A
name-only or zone-only change never strands items.

### Custom types

A trip's own types. A `type` is `{id, name, icon, tint, version, updated_at}`. Lists are never `null` and are ordered by
`lower(name)` bytewise, then `id`.

| Method and path | Who | Body | Success | Failures |
|---|---|---|---|---|
| `GET /api/trips/{tripID}/types` | any member (a draft: owner only) | none | 200 `{"types":[...]}` (`[]` when none) | 404 `trip_not_found` |
| `POST /api/trips/{tripID}/types` | owner, editor | `name`, `icon`, `tint` | 201 `{"type":...}` (version 1) | 404; 403 `role_denied`; 400; 409 `duplicate_type`, `too_many_types` (50 per trip) |
| `PUT /api/trips/{tripID}/types/{typeID}` | owner, editor | `name`, `icon`, `tint`, `version` | 200 `{"type":...}` (version + 1; items that use it are untouched) | 404; 403; 400; 410 `item_gone`; 409 `version_conflict`, `duplicate_type` |
| `DELETE /api/trips/{tripID}/types/{typeID}` | owner, editor | `{"version":n}` | 204, no body | 404; 403; 400; 410 `item_gone`; 409 `version_conflict`, `type_in_use` |

Editing types needs the plan-editing right (owner and editor); a viewer reads only. Validation codes (400, first failure in
this order): `invalid_name` (trimmed, 1-40 characters, no NUL), `invalid_icon` (not in the allow-list), `invalid_tint`
(not an integer 0-5), `invalid_version` (PUT and DELETE only: not an integer of at least 1); a body that is not a JSON
object is `invalid_body`. **`null` means absent** on a type field (unlike trips, where `null` is `invalid_body`): a `null`
or absent `name`, `icon`, `tint` or `version` is that field's own code, so a type fetched with GET round-trips as a PUT body.

- `item_gone` (410) answers a PUT or DELETE of a type that does not exist in this trip: deleted, never existed, another
  trip's, or an id that is not canonical decimal (`01`, `+1`). It is the one gone code for every record kind.
- `version_conflict` (409) carries `"current":type`, the stored record. A stale save or delete changes nothing.
- `type_in_use` (409) refuses deleting a type any item or idea uses:
  `{"error":"type_in_use","items":[{id,title,start_date,end_date}],"ideas":[{id,title,day}]}` (`day` null for an item or
  Anytime idea; both arrays always present, maybe empty), items ordered like the item list, and nothing is deleted.
- Deleting an item moves its ideas to the item's start day (check-in or departure day for a stay or travel) in the same
  transaction, bumping each idea's version; a failed delete moves none.
- `duplicate_type` (409): the trimmed name equals another type of the trip or a built-in label (Travel, Stay, Food,
  Activity, Rest, Explore), ignoring case. A type may keep its own name or change only its case.
- Check order on every type write: write guard (403, 415, 413), identity (401), trip id (404), body is an object (400),
  **record id (410, before authorize, so a viewer with a malformed id gets 410 and not 403)**, role (404, 403), field
  validation (400), load the record (410), version (409), rule checks (409), write.
- Body limits: 4 KiB for every write except the item create and update routes and the idea routes, which allow 64 KiB.
- Duplicate detection is case-insensitive using Unicode lower-casing; it may be stricter than the database's unique index
  for non-ASCII names, and the index still backstops a race.

### Items

What sits on a trip's timeline. An `item` is `{id, type, custom_type_id, title, start_date, start_time, slot, time_zone,
end_date, end_time, end_time_zone, confirmation_number, address, link, cost, notes, version, updated_at}`. `type` is
`travel`, `stay`, `food`, `activity`, `rest`, `explore` or `custom`; `custom_type_id` is set exactly when `type` is
`custom`. Optional fields are `null` when absent, the booking fields are `""`. Lists are never `null`, ordered by
`start_date`, then `start_time` (untimed last), then `id`.

| Method and path | Who | Body | Success | Failures |
|---|---|---|---|---|
| `GET /api/trips/{tripID}/items` | any member (a draft: owner only) | none | 200 `{"items":[...]}` (`[]` when none) | 404 `trip_not_found` |
| `POST /api/trips/{tripID}/items` | owner, editor | the item fields | 201 `{"item":...}` (version 1) | 404; 403 `role_denied`; 400; 409 `too_many_items` (500 per trip) |
| `PUT /api/trips/{tripID}/items/{itemID}` | owner, editor | the item fields and `version` | 200 `{"item":...}` (version + 1) | 404; 403; 400; 410 `item_gone`; 409 `version_conflict`, `item_in_choice` (`{error, choice:{id, titles}}`, see "Choices") |
| `DELETE /api/trips/{tripID}/items/{itemID}` | owner, editor | `{"version":n}` | 204, no body | 404; 403; 400; 410 `item_gone`; 409 `version_conflict` |

PUT is a full replacement: an absent optional field is cleared, except `time_zone`, which keeps the stored zone. A body
`id` is ignored. **`null` on an optional item field means absent** (unlike trips, where `null` is `invalid_body`), so a GET
body round-trips as a PUT; a `null` `time_zone` keeps the stored zone and a `null` `end_time_zone` defaults to `time_zone`.
A `null` on `type`, `title` or `start_date` is that field's own code, never `invalid_body`.

Validation codes (400, first failure in this order): `invalid_type` (not a known type; `custom` needs a `custom_type_id`, a
built-in must not have one), `invalid_title` (trimmed, 1-120 characters, no NUL), `invalid_date`, `invalid_time` (strict
24-hour `HH:MM`; an `end_time` needs a `start_time` unless the item is a stay or carries a `slot`), `invalid_slot`
(`morning`, `afternoon` or `evening`; never with a time, `end_time` alone included, never on a stay or travel), `invalid_zone` (`time_zone`, or
`end_time_zone`, which only travel may carry), `invalid_range`, `invalid_link` (a link must be empty or an absolute
`http`/`https` URL with a host, at most 2000 bytes), `invalid_detail` (`confirmation_number` 100, `address` 300, `cost` 50, `notes` 2000
characters, no NUL), `invalid_version` (PUT and DELETE). Then a `custom` item whose type is not this trip's is
`invalid_type`. `outside_trip_dates` (400) comes last, after the 410 and 409 checks, so a stale or deleted item answers
those first.

- Shapes: every type needs `start_date`, and has either a `start_time`, a `slot`, or neither; `end_date` is not before
  `start_date`. A food, activity, rest or explore item has one zone, and when both times fall on one date the end must be
  later. A **stay** is one record: `end_date` (check-out) is required and after `start_date`; `start_time` (check-in) and
  `end_time` (check-out) are optional and independent. **Travel** may end in another `end_time_zone` (default: `time_zone`,
  also on update); its arrival instant must be strictly after its departure instant. A local time inside a DST transition is
  resolved by Go's `time.Date`, which may be off by the one-hour shift.
- Zones: an absent `time_zone` is the trip's zone on create (stored explicitly, so a later trip zone change does not move
  items) and the item's stored zone on update.
- Inside the trip: `start_date` is not before the trip's start and the last date (`end_date`, else `start_date`) is not after
  the trip's end. Overlapping items are always accepted.
- `item_gone` (410) is also the answer for an item that is deleted, never existed, belongs to another trip or has a
  non-canonical id; `version_conflict` (409) carries `"current":item`.
- Check order on every item write is the custom types' (guard, identity, trip id, body, record id, role, validation,
  custom-type existence, load, version, rule checks, write). Every write takes the trip-row lock.
- Body limits: 64 KiB for item POST and PUT, 4 KiB for item DELETE.

### Ideas

An idea is a maybe-plan: a type (`food`, `activity`, `rest`, `explore` or `custom` with a `custom_type_id`), a `title`
(1-120 runes, trimmed, no NUL), an optional `note` (up to 500 runes) and at most one attachment, an `item_id` or a `day`
(neither means Anytime). A trip holds 500 ideas. The trip view carries them as `ideas` (`[]` when none).

| Route | Who | Body | Success | Errors |
|---|---|---|---|---|
| `POST /api/trips/{tripID}/ideas` | any member (viewer too) | the idea fields | 201 `{"idea":...}` (version 1, author = the caller) | 404; 400 `invalid_type`, `invalid_title`, `invalid_detail`, `invalid_attachment`, `invalid_date`, `outside_trip_dates`; 409 `anchor_gone`, `too_many_ideas` |
| `PUT /api/trips/{tripID}/ideas/{ideaID}` | the author, an editor or the owner | the idea fields (a full replacement; this is how an idea moves between an item, a day and Anytime) and `version` | 200 `{"idea":...}` (version + 1) | 404; 403 `role_denied`; 400 as above plus `invalid_version`; 410 `item_gone`; 409 `version_conflict` (with `"current":idea`), `anchor_gone` |
| `DELETE /api/trips/{tripID}/ideas/{ideaID}` | the author, an editor or the owner | `{"version":n}` | 204, no body | 404; 403; 400 `invalid_version`; 410 `item_gone`; 409 `version_conflict` |
| `POST /api/trips/{tripID}/ideas/{ideaID}/add-to-plan` | an editor or the owner | `{"version":n}`, plus `start_date` (required) and `slot` (`morning`, `afternoon`, `evening` or null) for an Anytime idea only | 201 `{"item":...,"cleared_marks":n}`; the idea is deleted (`cleared_marks` counts the current members' "I'm in" marks it carried) | 404; 403 `role_denied`; 400 `invalid_version`, `invalid_attachment` (start_date or slot sent for a day or item idea), `invalid_date`, `invalid_slot`, `outside_trip_dates`; 410 `item_gone`; 409 `version_conflict`, `anchor_gone`, `too_many_items` |
| `POST /api/trips/{tripID}/items/{itemID}/undo-add-to-plan` | an editor or the owner | `{}` | 200 `{"idea":...}` (the original id and author, version + 1); the item is deleted | 404; 403 `role_denied`; 410 `item_gone`; 409 `undo_unavailable`, `undo_in_choice` (the new plan was put in a choice since; checked right after the 410), `too_many_ideas` |

- Add to plan runs in one transaction: it inserts the item (the shared item insert: custom type, trip dates, the 500-item
  cap), writes an `idea_conversions` record (the idea's fields, its anchor and the new item's version) and deletes the idea.
  A day idea becomes an item on its day; an item idea on the anchor's start day with the anchor's slot (none if it has
  none) and time zone; an Anytime idea on the body's day. The item's notes are the idea's note.
- Undo reads only that record, never client data. It needs the item still at the version recorded at conversion (any edit
  makes it `undo_unavailable`, as does an item that was never converted). Ideas attached to the item since move to its day
  first, then the item goes and the idea returns under its original id: on its original anchor item if that still exists,
  else on the anchor's day when that is within the trip's dates, else in Anytime; a custom type that is gone becomes
  `explore`. The idea cap is checked first (`too_many_ideas`).
- An idea renders as `{id, type, custom_type_id, title, note, item_id, day, author_email, author_name, can_edit, version,
  updated_at}`. `author_email` is null for a former member; `author_name` is the author's current display name, or null.
  `can_edit` is the server's own edit check for the caller (the author, or the edit-plan right), so a viewer sees it true
  only on their own ideas, and a former member's idea is editable by editors and the owner only.
- A failed author-name lookup after a committed create or update still answers 201 or 200 with `author_name: null` (and
  logs it), and a 409 still carries `current` with a null name. In the trip view the lookup is part of the read, so a
  failure fails the view (500).
- Check order on every idea write: write guard, identity, trip id, body is an object, record id (410 before authorize),
  role (404, or 403 for an unknown role) with the trip-row lock, field validation (400: type, title, note, attachment,
  day, version), load (410), version (409), edit right (403), attachment rules (400 `outside_trip_dates`, 409
  `anchor_gone`), cap (409), write. A stale version therefore beats a 403 and the attachment rules; a viewer on someone
  else's idea with a stale version learns the current record.
- Races: every write takes the trip-row lock, so a create racing an item delete either lands (and the delete moves it onto
  the item's start day) or gets `anchor_gone`; a create racing a date change or a custom type delete is refused or makes
  that change refused, never both and never an orphan.
- Body limits: 64 KiB for idea POST, PUT and DELETE (one shared guard with the item routes).

### Choices

A choice groups 2 to 6 plans that share a start day and a part of day (a slot, else the start time: before 12:00 morning, 12:00
to 16:59 afternoon, 17:00 and later evening; neither is "any time", which groups only with other any-time plans). Stays and
travel cannot be options. Creating, changing or ungrouping a choice never changes an item's version.

| Route | Who | Body | Success | Failures |
|---|---|---|---|---|
| `POST /api/trips/{tripID}/choices` | an editor or the owner | `{"item_ids":[…]}` | 201 `{"choice":{id,version,item_ids}}` (`item_ids` in timeline order) | 404; 403 `role_denied`; 400 `invalid_options` (not an array of positive integers, or duplicates), `too_few_options`, `too_many_options`; 409 `option_gone`, `option_type`, `item_in_choice` (each `{error, ids}` naming every offending id), `options_not_together` |
| `PUT /api/trips/{tripID}/choices/{choiceID}` | an editor or the owner | `{"version":n,"item_ids":[…]}` (the full new option set) | 200 `{"choice":…}` (version + 1 when the set changed) | as POST (a plan already in this choice is allowed), plus 400 `invalid_version`; 410 `item_gone`; 409 `version_conflict` with `"current":choice` |
| `DELETE /api/trips/{tripID}/choices/{choiceID}` | an editor or the owner | `{"version":n}` | 204, no body | 404; 403; 400 `invalid_version`; 410 `item_gone`; 409 `version_conflict` |

- Check order, POST: shape, count, existence, type, membership in another choice, togetherness. PUT: shape (`item_ids`, then
  `version`), count, choice gone (410), version (409), then the same four checks. DELETE: `invalid_version`, gone, version.
- A change deletes the marks on every option that left; an ungroup deletes the marks on every former option. Idea marks, marks
  on other choices and the items stay.
- Every write takes the trip-row lock, so two people grouping the same plan cannot both succeed (the second gets
  `item_in_choice`). Body limit: 4 KiB. A non-canonical `{choiceID}` answers 410 `item_gone`.
- Item edits: after the version check, `PUT /items/{itemID}` on a plan in a choice answers 409 `item_in_choice`
  `{error, choice:{id, titles}}` (`titles` are the other options' titles in timeline order) when the new `start_date` or
  part of day differs, or the type becomes stay or travel from one that is neither. Title, notes and a time within the same
  part of day are allowed, as is any edit of a plan an older image already turned into a stay or travel.
- Item deletes (and the delete inside Undo): when the choice would keep fewer than two options it is deleted with the marks
  on the remaining option (that plan's own version does not change); otherwise the choice version is bumped.

### I'm in (marks)

| Route | Who | Body | Success | Failures |
|---|---|---|---|---|
| `PUT /api/trips/{tripID}/marks` | any member (viewer too) | `{"kind":"option"\|"idea","id":n,"in":true\|false}` | 200 `{"kind","id","marks":[{"name","mine"}]}` (that target's marks after the write) | 404; 403 `role_denied` (unknown role); 400 `invalid_mark` (bad `kind`, `id` or a missing or non-boolean `in`); 410 `item_gone` (plan or idea gone); 409 `not_markable` (`in: true` on a plan that is in no choice) |

- Idempotent both ways: `in: true` twice keeps one mark, `in: false` when not marked is still 200. The mark belongs to the
  caller's lowercased email. `name` is the display name, else the part of the email before the `@`; marks are ordered by
  creation time. A take-back (`in: false`) skips the `not_markable` check: on a plan that left its choice it is a no-op 200.
- Only marks of current members of the trip are listed or counted (an older image leaves a removed person's marks behind).
- Check order: authorize (trip lock), shape, then existence and choice membership, then the write.
- `GET /api/trips/{tripID}/view` returns two more lists, never null: `choices` (`[{id, version, item_ids}]`, options in
  timeline order; a degenerate choice is still listed and the client treats its plans as plain) and `marks`
  (`[{kind:"option"|"idea", id, name, mine}]`; an option mark shows only while its plan is in a choice).
- A viewer can now say "I'm in" but still cannot change a choice, an item or a type.

### To-dos

A to-do is a thing to book or buy for the trip: a `title` (1-120 characters, trimmed, no NUL), a `start_date`, an optional
`due_date` (not before the start; both may lie outside the trip, because bookings happen before it), an optional `item_id`
tying it to one plan, a stored `cadence` (`daily`, `every_few_days` or `weekly`; sent but shown nowhere yet), assignees and a
done box. A trip holds 500 to-dos (409 `too_many_todos`) and a to-do at most 30 assignees. The trip view carries them as
`todos` (`[]` when none, in id order). A to-do renders as `{id, version, title, start_date, due_date, cadence, item_id,
end_date, assignees:[{email, name, mine}], done, done_by:{name, mine}|null, done_at}`. `end_date` is computed by the server
(one function): the linked plan's `start_date`, else `due_date`, else the trip's last day. A to-do is overdue when its
`end_date` is before the browser's local date (due today is not overdue); the web does that comparison.

| Route | Who | Body | Success | Errors |
|---|---|---|---|---|
| `POST /api/trips/{tripID}/todos` | owner, editor | `title`, `start_date`, optional `due_date`, `item_id`, `cadence` (default `daily`), `assignees` (absent means the caller; a list, possibly empty, is used as is) | 201 `{"todo":...}` | 404; 403 `role_denied`; 400 `invalid_body` (also a bad `item_id`), `invalid_title`, `invalid_date`, `due_before_start`, `invalid_cadence`, `invalid_assignees`; 409 `anchor_gone`, `not_member` (`{error, emails}`), `too_many_todos` |
| `PUT /api/trips/{tripID}/todos/{todoID}` | owner, editor | the same plus `version`; `assignees` is required and replaces the list; an absent `cadence` keeps the stored one | 200 `{"todo":...}` (version + 1) | as POST plus 400 `invalid_version`; 410 `item_gone`; 409 `version_conflict` (with `"current":todo`) |
| `DELETE /api/trips/{tripID}/todos/{todoID}` | owner, editor | `{"version":n}` | 204, no body | 404; 403; 400 `invalid_version`; 410 `item_gone`; 409 `version_conflict` |
| `PUT /api/trips/{tripID}/todos/{todoID}/done` | any member (viewer too) | `{"done":true\|false,"op_id":"<1-64 characters>"}` | 200 `{todo_id, done, done_by, done_at, previous:{done, done_by, done_at}, applied}` | 404; 400 `invalid_done` (missing or not a boolean, never read as false), `invalid_op_id`; 410 `item_gone` |

- A tick sends the wanted state with a client operation id, so a replay is safe: the same person, to-do and `op_id` returns
  the stored answer and writes nothing. The server's clock decides the last write: a tick applies when it changes the state
  and is not older than the stored `done_at`; asking for the state already held changes nothing (the first `done_by` and
  `done_at` stay). A tick never changes the to-do's `version`, so an open edit dialog does not conflict. Tick history
  (`todo_ticks`) is kept as long as the to-do.
- A removed person cannot replay (404). Their earlier tick shows as `former member` in another member's `previous`.
- Every answer that carries `members` (the trip view, member add, role change and remove) sends each member's `name`: the
  display name as typed, else the part of the email before the `@`.
- Assignees are trip members only; the view lists only current members, ordered by name then email. Removing a person from
  a trip drops them from every to-do's assignees there (`deleteMemberData`); a to-do they finished keeps its `done_by`,
  shown as `former member`.
- Deleting a plan (item) unlinks its to-dos in the same transaction (`item_id` becomes null) and bumps each to-do's
  `version`, so an open edit dialog sees a real change; the to-do stays, with a new `end_date` (its due date, else the
  trip's last day).
- Check order on the write routes is the others': guard, identity, trip id, body, record id (410 before authorize), role,
  field validation (400), load (410), version (409), rule checks (409), write. Body limit: 64 KiB for POST and PUT (30
  emails exceed 4 KiB), 4 KiB for DELETE and the done route. The done route checks, after membership: the to-do (410),
  `done` (400), `op_id` (400), then the replay lookup, then the write; it has no version check.

## Ideas storage

Migration `00005_ideas.sql` adds `ideas` (maybe-plans attached to an item, a day or neither, the "Anytime" list),
`idea_conversions` (the server-side record behind "Add to plan" and its Undo) and `person_settings.display_name`.
Removing a person from a trip clears their email from the ideas and conversion records they wrote there (the rows stay,
shown as "former member"); a display name belongs to the person and is kept.

**Roll forward only.** Once ideas exist, rolling back to the previous image is not safe: there, deleting an item that
has ideas fails (the `NO ACTION` foreign key from `ideas` to `items`, a 500) and deleting a custom type used only by an
idea fails at commit. Fix forward; if a rollback is unavoidable, clear the affected ideas by hand first.

## Choices and marks storage

Migration `00006_choices.sql` (expand-only) adds three tables and a unique key on `ideas (id, trip_id)`:

- `choices` (`id`, `trip_id`, `version`, timestamps): a group of plans at the same time of day. Deleting it deletes its options.
- `choice_options` (`item_id` primary key, `choice_id`, `trip_id`): the plans in a choice. The primary key means a plan is in at
  most one choice; both foreign keys are composite with `trip_id`, so an option cannot point at another trip's row.
  Deleting a plan deletes its option row.
- `marks` (`id`, `trip_id`, lowercase non-empty `email`, exactly one of `item_id` or `idea_id`, `created_at`): "I'm in" on a
  plan or an idea, at most one per person and target. Deleting a plan or idea deletes its marks; removing a person from a
  trip deletes their marks there (`deleteMemberData`).

**Rolling back to the previous image is safe, with two leftovers.** The old image knows nothing of these tables: it deletes
an item or idea through the cascades, and it can move a grouped plan out of its day or part of the day, or turn it into a stay
or travel. That can leave a degenerate choice (fewer than two options, options that are not together, or a stay or travel
option); the view treats it as plain items, still returns it, and editors can ungroup it. The old image also leaves behind the
marks of a person it removes from a trip, so every mark listing and count returns only marks whose email is a current member
of the trip.

## To-dos storage

Migration `00007_todos.sql` (expand-only) adds three tables:

- `todos` (`id`, `trip_id`, optional `item_id`, `title`, `start_date`, optional `due_date`, `cadence`, `done`, `done_by`,
  `done_at`, `version`, timestamps). `done_by` and `done_at` describe the last applied tick. The foreign key
  `(item_id, trip_id)` to `items` is `ON DELETE SET NULL (item_id)`: deleting a plan unlinks its to-dos (the app does it
  explicitly and bumps the version; the key action is the safety net for an older image).
- `todo_assignees` (`todo_id`, `trip_id`, lowercase `email`): no foreign key to members, so every read joins
  `trip_members`. An older image that removes a member leaves their assignee rows behind, and they never show.
- `todo_ticks` (one row per applied or ignored tick: who, `op_id`, wanted state, clock time, result and previous state):
  the replay record, unique on `(todo_id, email, op_id)`, kept as long as the to-do.

**Rolling back to the previous image is safe.** The old image knows nothing of these tables: deleting an item unlinks its
to-dos through the key action (no version bump), and deleting a trip cascades to all three.

## Private details

`internal/app/private.go` names six private categories: `confirmation_numbers`, `costs`, `exact_addresses`, `notes`,
`todos` (a to-do's title, start date, due date and cadence) and `peoples_names` (which also covers the assignees' names). Two profiles choose what an export leaves out by default: `download` leaves
out all six (a caller may tick categories back on); `copy` leaves out confirmation numbers and costs and keeps people's
names, which the caller may optionally leave out too. Every stored trip field has a class in `dbFieldClasses`
(`content`, `structural`, `never` or a category), and a test fails on any unclassified or stale field. Item links are kept as content, so a link that carries a code or
token in its URL is exported as is.

To-dos join the export as a `todos` section (`id`, `item_id`, `title`, `start_date`, `due_date`, `cadence`, `assignees`).
Excluding `todos` empties the section (`[]`, never `null`); excluding `peoples_names` empties every `assignees` list. The
assignee email, who finished a to-do, when, and the tick history are never exported.

Rule, in the same PR: every new table needs a `tripStructs` or `nonTripStructs` entry, and every new trip field a
`dbFieldClasses` entry.

## Development

Run tests with `make test-app APP=trips`; regenerate sqlc with `make app-sqlc APP=trips` after changing
`sql/queries.sql` or the migrations. Every migration must stay compatible with the previous app version.
