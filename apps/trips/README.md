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
only, 4 KiB at most (the guard also exists in a 64 KiB form for the item create and update routes, which arrive in the next step), and refuse cross-site requests (403 `cross_site`, 415 `unsupported_media_type`, 413 `too_large`).
A `trip` is `{id, name, start_date, end_date, time_zone, status, version, role, updated_at}`; `role` is the caller's own.

| Method and path | Who | Body | Success | Failures |
|---|---|---|---|---|
| `GET /api/trips` | anyone | none | 200 `{"trips":[...]}` (active trips the caller belongs to, `[]` when none) | none |
| `POST /api/trips` | anyone | `name`, `start_date`, `end_date`, `time_zone` | 201 `{"trip":...}` (owner, active, version 1) | 400 validation codes, `status_not_allowed`; 409 `too_many_trips` (200 owned) |
| `GET /api/trips/{tripID}` | any member (a draft: owner only) | none | 200 `{"trip":...}` | 404 `trip_not_found` |
| `PUT /api/trips/{tripID}` | owner, editor | the four fields plus `version` | 200 `{"trip":...}` (version + 1) | 404; 403 `role_denied`; 400; 409 `version_conflict`, `dates_strand_items` |
| `DELETE /api/trips/{tripID}` | owner | `{"version":n}` | 204, no body | 404; 403 `role_denied`; 400 `invalid_body`, `invalid_version`; 409 `version_conflict` |
| `PATCH /api/settings` | anyone | `{"color_scheme"?}` (`confetti`, `frosting`, `candle`) | 200 `{"color_scheme":...}` (the full settings object) | 400 `empty`, `invalid_setting`, `invalid_body`; 413 `too_large` |

`GET /api/me` also returns `"settings":{"color_scheme":...}`, the default (`confetti`) for anyone who never picked one.

| Role | Read | Edit trip fields | Delete |
|---|---|---|---|
| owner | yes | yes | yes |
| editor | yes | yes | no |
| viewer | yes | no | no |

An unknown role gets nothing. 404 `trip_not_found` means the trip is missing, the id is malformed, or the caller is not
a member (or the trip is a draft and the caller is not its owner); the bodies are identical so a stranger learns nothing.
403 `role_denied` means the caller is a member whose role cannot do that. Both are decided before any field check, so a
stranger always gets 404 and a viewer 403 for any JSON-object body; a body that is not a JSON object is 400
`invalid_body` for everyone.

Validation codes (400, first failure in this order): `invalid_body`, `status_not_allowed` (any `status` key on POST and PUT),
`invalid_name`, `invalid_date`, `invalid_dates` (end before start, or more than 365 days), `invalid_zone`, `invalid_version`.

Version rule: PUT and DELETE carry the `version` they read. A stale one is 409 `{"error":"version_conflict","current":trip}`
with the stored record, and nothing changes.

Date changes: a trip PUT whose new dates would leave items outside them is 409
`{"error":"dates_strand_items","items":[{id,title,start_date,end_date}…]}` naming every stranded item (item-list order);
nothing changes. Check order on the PUT: role/membership, body validation (400), version compare (409 `version_conflict`),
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
- `type_in_use` (409) refuses deleting a type any item uses: `{"error":"type_in_use","items":[{id,title,start_date,end_date}]}`,
  ordered like the item list, and nothing is deleted.
- `duplicate_type` (409): the trimmed name equals another type of the trip or a built-in label (Travel, Stay, Food,
  Activity, Rest, Explore), ignoring case. A type may keep its own name or change only its case.
- Check order on every type write: write guard (403, 415, 413), identity (401), trip id (404), body is an object (400),
  **record id (410, before authorize, so a viewer with a malformed id gets 410 and not 403)**, role (404, 403), field
  validation (400), load the record (410), version (409), rule checks (409), write.
- Body limits: 4 KiB for every write except the item create and update routes, which allow 64 KiB.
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
| `PUT /api/trips/{tripID}/items/{itemID}` | owner, editor | the item fields and `version` | 200 `{"item":...}` (version + 1) | 404; 403; 400; 410 `item_gone`; 409 `version_conflict` |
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

## Development

Run tests with `make test-app APP=trips`; regenerate sqlc with `make app-sqlc APP=trips` after changing
`sql/queries.sql` or the migrations. Every migration must stay compatible with the previous app version.
