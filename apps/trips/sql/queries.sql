-- ---------------------------------------------------------------- phone notifications (per person, keyed by email)

-- name: LockNotifsEmail :exec
-- Per-person transaction-scoped advisory lock taken first in every read-then-write of a person's notify rows, so two
-- concurrent first calls provision once and the destination cap holds.
SELECT pg_advisory_xact_lock(hashtext(sqlc.arg(email)::text));

-- name: GetNtfyUserID :one
SELECT ntfy_user_id FROM notifs_users WHERE email = sqlc.arg(email);

-- name: SetNtfyUserID :exec
INSERT INTO notifs_users (email, ntfy_user_id)
VALUES (sqlc.arg(email), sqlc.arg(ntfy_user_id))
ON CONFLICT DO NOTHING;

-- name: ListDestinations :many
SELECT id, notifs_id, kind, label, hint, stale
FROM destinations
WHERE email = sqlc.arg(email)
ORDER BY id;

-- name: CountDestinations :one
SELECT count(*)::bigint FROM destinations WHERE email = sqlc.arg(email);

-- name: GetDestinationCounts :one
SELECT count(*)::bigint AS total, (count(*) FILTER (WHERE stale))::bigint AS stale
FROM destinations
WHERE email = sqlc.arg(email);

-- name: InsertDestination :one
INSERT INTO destinations (email, notifs_id, kind, label, hint)
VALUES (sqlc.arg(email), sqlc.arg(notifs_id), sqlc.arg(kind), sqlc.arg(label), sqlc.arg(hint))
RETURNING id, notifs_id, kind, label, hint, stale;

-- name: GetOwnDestination :one
SELECT id, notifs_id, kind, label, hint, stale
FROM destinations
WHERE id = sqlc.arg(destination_id) AND email = sqlc.arg(email);

-- name: SetOwnDestinationStale :execrows
UPDATE destinations SET stale = sqlc.arg(stale)
WHERE id = sqlc.arg(destination_id) AND email = sqlc.arg(email);

-- name: DeleteOwnDestination :execrows
DELETE FROM destinations WHERE id = sqlc.arg(destination_id) AND email = sqlc.arg(email);

-- ---------------------------------------------------------------- members (everyone who has signed in)

-- name: RecordMember :exec
INSERT INTO members (email) VALUES (sqlc.arg(email))
ON CONFLICT (email) DO NOTHING;

-- name: SearchMembers :many
-- Prefix search as a range (the ~>=~ / ~<~ operators use the text_pattern_ops index under any collation; there is no
-- LIKE, so no escaping). COLLATE "C" keeps that index in the plan and gives byte order.
SELECT email FROM members
WHERE email ~>=~ sqlc.arg(prefix)::text
  AND email ~<~ sqlc.arg(upper)::text
  AND email <> sqlc.arg(viewer_email)::text
ORDER BY email COLLATE "C"
LIMIT sqlc.arg(max_rows);

-- ---------------------------------------------------------------- trips, trip members and person settings

-- name: InsertTrip :one
INSERT INTO trips (name, start_date, end_date, time_zone)
VALUES (sqlc.arg(name), sqlc.arg(start_date), sqlc.arg(end_date), sqlc.arg(time_zone))
RETURNING *;

-- name: InsertTripMember :exec
INSERT INTO trip_members (trip_id, email, role)
VALUES (sqlc.arg(trip_id), sqlc.arg(email), sqlc.arg(role));

-- name: ListTripMembers :many
-- The owner first, then everyone else by email in byte order (COLLATE "C", so the test fake's Go sort is equivalent).
-- name is the person's display name as typed, '' when there is none (callers apply the markName rule).
SELECT tm.email, tm.role, coalesce(ps.display_name, '')::text AS name
FROM trip_members tm
LEFT JOIN person_settings ps ON ps.email = tm.email
WHERE tm.trip_id = sqlc.arg(trip_id)
ORDER BY (tm.role <> 'owner'), tm.email COLLATE "C";

-- name: UpdateTripMemberRole :execrows
-- The owner row is never re-roled here.
UPDATE trip_members SET role = sqlc.arg(role)
WHERE trip_id = sqlc.arg(trip_id) AND email = sqlc.arg(email) AND role <> 'owner';

-- name: DeleteTripMember :execrows
-- The owner row is never deleted here (only the trip's own delete cascades it).
DELETE FROM trip_members
WHERE trip_id = sqlc.arg(trip_id) AND email = sqlc.arg(email) AND role <> 'owner';

-- name: LockPersonTrips :exec
-- Per-person transaction-scoped advisory lock (own namespace, so it never collides with LockNotifsEmail) taken before
-- the owned-trip count, so two concurrent creates cannot both pass the cap.
SELECT pg_advisory_xact_lock(hashtext('trips:' || sqlc.arg(email)::text));

-- name: CountOwnedTrips :one
SELECT count(*)::bigint FROM trip_members WHERE email = sqlc.arg(email) AND role = 'owner';

-- name: GetTripForMember :one
SELECT sqlc.embed(t), tm.role
FROM trips t
JOIN trip_members tm ON tm.trip_id = t.id
WHERE t.id = sqlc.arg(trip_id) AND tm.email = sqlc.arg(email);

-- name: GetTripForMemberForUpdate :one
SELECT sqlc.embed(t), tm.role
FROM trips t
JOIN trip_members tm ON tm.trip_id = t.id
WHERE t.id = sqlc.arg(trip_id) AND tm.email = sqlc.arg(email)
FOR UPDATE OF t;

-- name: ListActiveTripsForMember :many
SELECT sqlc.embed(t), tm.role
FROM trips t
JOIN trip_members tm ON tm.trip_id = t.id
WHERE tm.email = sqlc.arg(email) AND t.status = 'active'
ORDER BY t.start_date, t.id;

-- name: UpdateTripVersioned :one
-- Optimistic concurrency: no row back means the expected version is stale. Status is never written here.
UPDATE trips
SET name = sqlc.arg(name), start_date = sqlc.arg(start_date), end_date = sqlc.arg(end_date), time_zone = sqlc.arg(time_zone),
    version = version + 1, updated_at = now()
WHERE id = sqlc.arg(id) AND version = sqlc.arg(expected_version)
RETURNING *;

-- name: DeleteTrip :execrows
DELETE FROM trips WHERE id = sqlc.arg(id);

-- name: GetPersonSettings :one
SELECT * FROM person_settings WHERE email = sqlc.arg(email);

-- name: UpsertPersonSettings :one
-- A NULL narg keeps the stored value; on a new email it inserts the default instead of NULL.
INSERT INTO person_settings (email, color_scheme, display_name, send_hour, time_zone)
VALUES (sqlc.arg(email), COALESCE(sqlc.narg(color_scheme)::text, 'confetti'), COALESCE(sqlc.narg(display_name)::text, ''),
        COALESCE(sqlc.narg(send_hour)::smallint, 7), COALESCE(sqlc.narg(time_zone)::text, 'America/Los_Angeles'))
ON CONFLICT (email) DO UPDATE
SET color_scheme = COALESCE(sqlc.narg(color_scheme)::text, person_settings.color_scheme),
    display_name = COALESCE(sqlc.narg(display_name)::text, person_settings.display_name),
    send_hour = COALESCE(sqlc.narg(send_hour)::smallint, person_settings.send_hour),
    time_zone = COALESCE(sqlc.narg(time_zone)::text, person_settings.time_zone),
    updated_at = now()
RETURNING *;

-- ---------------------------------------------------------------- custom types and items (every query scoped by trip_id)

-- name: ListCustomTypes :many
-- COLLATE "C" gives byte order whatever the database collation, so the test fake's Go sort is equivalent.
SELECT * FROM custom_types WHERE trip_id = sqlc.arg(trip_id) ORDER BY lower(name) COLLATE "C", id;

-- name: GetCustomType :one
SELECT * FROM custom_types WHERE trip_id = sqlc.arg(trip_id) AND id = sqlc.arg(id);

-- name: InsertCustomType :one
INSERT INTO custom_types (trip_id, name, icon, tint)
VALUES (sqlc.arg(trip_id), sqlc.arg(name), sqlc.arg(icon), sqlc.arg(tint))
RETURNING *;

-- name: UpdateCustomTypeVersioned :one
-- Optimistic concurrency: no row back means the expected version is stale (or the type is gone).
UPDATE custom_types
SET name = sqlc.arg(name), icon = sqlc.arg(icon), tint = sqlc.arg(tint), version = version + 1, updated_at = now()
WHERE id = sqlc.arg(id) AND trip_id = sqlc.arg(trip_id) AND version = sqlc.arg(expected_version)
RETURNING *;

-- name: DeleteCustomType :execrows
DELETE FROM custom_types WHERE id = sqlc.arg(id) AND trip_id = sqlc.arg(trip_id);

-- name: ListItemsUsingType :many
SELECT id, title, start_date, end_date
FROM items
WHERE trip_id = sqlc.arg(trip_id) AND custom_type_id = sqlc.arg(custom_type_id)
ORDER BY start_date, start_time NULLS LAST, id;

-- name: ListItems :many
SELECT * FROM items WHERE trip_id = sqlc.arg(trip_id) ORDER BY start_date, start_time NULLS LAST, id;

-- name: GetItem :one
SELECT * FROM items WHERE trip_id = sqlc.arg(trip_id) AND id = sqlc.arg(id);

-- name: CountItems :one
SELECT count(*)::bigint FROM items WHERE trip_id = sqlc.arg(trip_id);

-- name: InsertItem :one
INSERT INTO items (trip_id, type, custom_type_id, title, start_date, start_time, slot, time_zone, end_date, end_time,
                   end_time_zone, confirmation_number, address, link, cost, notes)
VALUES (sqlc.arg(trip_id), sqlc.arg(type), sqlc.narg(custom_type_id), sqlc.arg(title), sqlc.arg(start_date),
        sqlc.narg(start_time), sqlc.narg(slot), sqlc.arg(time_zone), sqlc.narg(end_date), sqlc.narg(end_time),
        sqlc.narg(end_time_zone), sqlc.arg(confirmation_number), sqlc.arg(address), sqlc.arg(link), sqlc.arg(cost),
        sqlc.arg(notes))
RETURNING *;

-- name: UpdateItemVersioned :one
-- Optimistic concurrency: no row back means the expected version is stale (or the item is gone).
UPDATE items
SET type = sqlc.arg(type), custom_type_id = sqlc.narg(custom_type_id), title = sqlc.arg(title),
    start_date = sqlc.arg(start_date), start_time = sqlc.narg(start_time), slot = sqlc.narg(slot),
    time_zone = sqlc.arg(time_zone), end_date = sqlc.narg(end_date), end_time = sqlc.narg(end_time),
    end_time_zone = sqlc.narg(end_time_zone), confirmation_number = sqlc.arg(confirmation_number),
    address = sqlc.arg(address), link = sqlc.arg(link), cost = sqlc.arg(cost), notes = sqlc.arg(notes),
    version = version + 1, updated_at = now()
WHERE id = sqlc.arg(id) AND trip_id = sqlc.arg(trip_id) AND version = sqlc.arg(expected_version)
RETURNING *;

-- name: DeleteItem :execrows
DELETE FROM items WHERE id = sqlc.arg(id) AND trip_id = sqlc.arg(trip_id);

-- name: ListItemsOutsideDates :many
-- The items a trip's new date range would strand: the mirror of the service's itemWithinTrip rule.
SELECT id, title, start_date, end_date
FROM items
WHERE trip_id = sqlc.arg(trip_id)
  AND (start_date < sqlc.arg(start_date)::date OR coalesce(end_date, start_date) > sqlc.arg(end_date)::date)
ORDER BY start_date, start_time NULLS LAST, id;

-- ---------------------------------------------------------------- ideas and their conversion records (every query scoped by trip_id)

-- name: InsertIdea :one
INSERT INTO ideas (trip_id, type, custom_type_id, title, note, item_id, day, author_email)
VALUES (sqlc.arg(trip_id), sqlc.arg(type), sqlc.narg(custom_type_id), sqlc.arg(title), sqlc.arg(note),
        sqlc.narg(item_id), sqlc.narg(day), sqlc.narg(author_email))
RETURNING *;

-- name: InsertIdeaWithID :one
-- Undo restores a converted idea under its original id and a bumped version.
INSERT INTO ideas (id, trip_id, type, custom_type_id, title, note, item_id, day, author_email, version)
VALUES (sqlc.arg(id), sqlc.arg(trip_id), sqlc.arg(type), sqlc.narg(custom_type_id), sqlc.arg(title), sqlc.arg(note),
        sqlc.narg(item_id), sqlc.narg(day), sqlc.narg(author_email), sqlc.arg(version))
RETURNING *;

-- name: GetIdea :one
SELECT * FROM ideas WHERE trip_id = sqlc.arg(trip_id) AND id = sqlc.arg(id);

-- name: ListIdeas :many
SELECT * FROM ideas WHERE trip_id = sqlc.arg(trip_id) ORDER BY created_at, id;

-- name: UpdateIdeaVersioned :execrows
-- Optimistic concurrency: 0 rows means the expected version is stale (or the idea is gone).
UPDATE ideas
SET type = sqlc.arg(type), custom_type_id = sqlc.narg(custom_type_id), title = sqlc.arg(title), note = sqlc.arg(note),
    item_id = sqlc.narg(item_id), day = sqlc.narg(day), version = version + 1, updated_at = now()
WHERE id = sqlc.arg(id) AND trip_id = sqlc.arg(trip_id) AND version = sqlc.arg(expected_version);

-- name: DeleteIdea :execrows
DELETE FROM ideas WHERE id = sqlc.arg(id) AND trip_id = sqlc.arg(trip_id);

-- name: CountIdeas :one
SELECT count(*)::bigint FROM ideas WHERE trip_id = sqlc.arg(trip_id);

-- name: ReattachItemIdeas :many
-- Deleting an item moves its ideas to the item's day (the NO ACTION foreign key refuses the delete otherwise).
UPDATE ideas
SET item_id = NULL, day = sqlc.arg(start_date), version = version + 1, updated_at = now()
WHERE trip_id = sqlc.arg(trip_id) AND item_id = sqlc.arg(item_id)
RETURNING *;

-- name: ListIdeasOutsideDates :many
-- The day ideas a trip's new date range would strand (item and Anytime ideas have no day).
SELECT id, title, day
FROM ideas
WHERE trip_id = sqlc.arg(trip_id)
  AND day IS NOT NULL
  AND (day < sqlc.arg(start_date)::date OR day > sqlc.arg(end_date)::date)
ORDER BY day, id;

-- name: ListIdeasUsingType :many
SELECT id, title, day
FROM ideas
WHERE trip_id = sqlc.arg(trip_id) AND custom_type_id = sqlc.arg(custom_type_id)
ORDER BY created_at, id;

-- name: ListIdeaAuthorNames :many
-- Each distinct idea author of the trip that has a non-empty display name, with the name.
SELECT ps.email, ps.display_name
FROM person_settings ps
WHERE ps.display_name <> ''
  AND ps.email IN (SELECT DISTINCT lower(i.author_email) FROM ideas i WHERE i.trip_id = sqlc.arg(trip_id) AND i.author_email IS NOT NULL)
ORDER BY ps.email COLLATE "C";

-- name: ClearIdeaAuthor :one
-- Removing a person from a trip clears their email from the ideas and conversion records they wrote there; returns the
-- number of rows cleared.
WITH cleared_ideas AS (
    UPDATE ideas SET author_email = NULL
    WHERE ideas.trip_id = sqlc.arg(trip_id) AND lower(ideas.author_email) = lower(sqlc.arg(email)::text)
    RETURNING ideas.id
), cleared_conversions AS (
    UPDATE idea_conversions SET author_email = NULL
    WHERE idea_conversions.trip_id = sqlc.arg(trip_id) AND lower(idea_conversions.author_email) = lower(sqlc.arg(email)::text)
    RETURNING idea_conversions.item_id
)
SELECT ((SELECT count(*) FROM cleared_ideas) + (SELECT count(*) FROM cleared_conversions))::bigint;

-- name: InsertIdeaConversion :exec
INSERT INTO idea_conversions (item_id, trip_id, item_version, idea_id, idea_version, type, custom_type_id, title, note,
                              anchor_item_id, anchor_day, was_anytime, author_email)
VALUES (sqlc.arg(item_id), sqlc.arg(trip_id), sqlc.arg(item_version), sqlc.arg(idea_id), sqlc.arg(idea_version),
        sqlc.arg(type), sqlc.narg(custom_type_id), sqlc.arg(title), sqlc.arg(note), sqlc.narg(anchor_item_id),
        sqlc.narg(anchor_day), sqlc.arg(was_anytime), sqlc.narg(author_email));

-- name: GetIdeaConversion :one
SELECT * FROM idea_conversions WHERE trip_id = sqlc.arg(trip_id) AND item_id = sqlc.arg(item_id);

-- ---------------------------------------------------------------- choices and their options (every query scoped by trip_id)

-- name: InsertChoice :one
INSERT INTO choices (trip_id) VALUES (sqlc.arg(trip_id)) RETURNING *;

-- name: GetChoice :one
SELECT * FROM choices WHERE trip_id = sqlc.arg(trip_id) AND id = sqlc.arg(id);

-- name: ListChoices :many
SELECT * FROM choices WHERE trip_id = sqlc.arg(trip_id) ORDER BY id;

-- name: BumpChoiceVersioned :execrows
-- Optimistic concurrency: 0 rows means the expected version is stale (or the choice is gone).
UPDATE choices SET version = version + 1, updated_at = now()
WHERE id = sqlc.arg(id) AND trip_id = sqlc.arg(trip_id) AND version = sqlc.arg(expected_version);

-- name: DeleteChoice :execrows
DELETE FROM choices WHERE id = sqlc.arg(id) AND trip_id = sqlc.arg(trip_id);

-- name: InsertChoiceOption :exec
INSERT INTO choice_options (item_id, choice_id, trip_id)
VALUES (sqlc.arg(item_id), sqlc.arg(choice_id), sqlc.arg(trip_id));

-- name: DeleteChoiceOption :execrows
DELETE FROM choice_options WHERE item_id = sqlc.arg(item_id) AND trip_id = sqlc.arg(trip_id);

-- name: ListChoiceOptions :many
SELECT choice_id, item_id FROM choice_options WHERE trip_id = sqlc.arg(trip_id) ORDER BY choice_id, item_id;

-- name: ListChoiceItems :many
SELECT item_id FROM choice_options WHERE trip_id = sqlc.arg(trip_id) AND choice_id = sqlc.arg(choice_id) ORDER BY item_id;

-- name: GetChoiceOfItem :one
SELECT choice_id FROM choice_options WHERE trip_id = sqlc.arg(trip_id) AND item_id = sqlc.arg(item_id);

-- ---------------------------------------------------------------- marks: "I'm in" (every query scoped by trip_id)

-- name: InsertMark :execrows
-- Idempotent: a second mark of the same person on the same target changes nothing (0 rows).
INSERT INTO marks (trip_id, email, item_id, idea_id)
VALUES (sqlc.arg(trip_id), sqlc.arg(email), sqlc.narg(item_id), sqlc.narg(idea_id))
ON CONFLICT DO NOTHING;

-- name: DeleteMark :execrows
DELETE FROM marks
WHERE trip_id = sqlc.arg(trip_id) AND email = sqlc.arg(email)
  AND item_id IS NOT DISTINCT FROM sqlc.narg(item_id) AND idea_id IS NOT DISTINCT FROM sqlc.narg(idea_id);

-- name: DeleteItemMarks :execrows
DELETE FROM marks WHERE trip_id = sqlc.arg(trip_id) AND item_id = sqlc.arg(item_id);

-- name: ListMarks :many
-- Only marks of current members of the trip; name is the person's display name, '' when none.
SELECT m.id, m.email, m.item_id, m.idea_id, coalesce(ps.display_name, '')::text AS name, m.created_at
FROM marks m
JOIN trip_members tm ON tm.trip_id = m.trip_id AND tm.email = m.email
LEFT JOIN person_settings ps ON ps.email = m.email
WHERE m.trip_id = sqlc.arg(trip_id)
ORDER BY m.created_at, m.id;

-- name: ListTargetMarks :many
-- One target's marks (an item or an idea), same rules as ListMarks.
SELECT m.id, m.email, m.item_id, m.idea_id, coalesce(ps.display_name, '')::text AS name, m.created_at
FROM marks m
JOIN trip_members tm ON tm.trip_id = m.trip_id AND tm.email = m.email
LEFT JOIN person_settings ps ON ps.email = m.email
WHERE m.trip_id = sqlc.arg(trip_id)
  AND m.item_id IS NOT DISTINCT FROM sqlc.narg(item_id) AND m.idea_id IS NOT DISTINCT FROM sqlc.narg(idea_id)
ORDER BY m.created_at, m.id;

-- name: CountIdeaMarks :one
-- The marks of current members on one idea.
SELECT count(*)::bigint
FROM marks m
JOIN trip_members tm ON tm.trip_id = m.trip_id AND tm.email = m.email
WHERE m.trip_id = sqlc.arg(trip_id) AND m.idea_id = sqlc.arg(idea_id);

-- name: DeleteMemberMarks :execrows
-- Removing a person from a trip clears their marks there.
DELETE FROM marks WHERE trip_id = sqlc.arg(trip_id) AND email = lower(sqlc.arg(email)::text);

-- ---------------------------------------------------------------- to-dos, assignees and ticks (every query scoped by trip_id)

-- name: InsertTodo :one
INSERT INTO todos (trip_id, item_id, title, start_date, due_date, cadence, cadence_days)
VALUES (sqlc.arg(trip_id), sqlc.narg(item_id), sqlc.arg(title), sqlc.arg(start_date), sqlc.narg(due_date), sqlc.arg(cadence),
        sqlc.narg(cadence_days))
RETURNING *;

-- name: GetTodo :one
SELECT * FROM todos WHERE trip_id = sqlc.arg(trip_id) AND id = sqlc.arg(id);

-- name: ListTodos :many
SELECT * FROM todos WHERE trip_id = sqlc.arg(trip_id) ORDER BY id;

-- name: CountTodos :one
SELECT count(*)::bigint FROM todos WHERE trip_id = sqlc.arg(trip_id);

-- name: UpdateTodoVersioned :one
-- Optimistic concurrency: no row back means the expected version is stale (or the to-do is gone). A tick never goes
-- through here (SetTodoDone leaves version alone).
UPDATE todos
SET item_id = sqlc.narg(item_id), title = sqlc.arg(title), start_date = sqlc.arg(start_date), due_date = sqlc.narg(due_date),
    cadence = sqlc.arg(cadence), cadence_days = sqlc.narg(cadence_days), version = version + 1, updated_at = now()
WHERE id = sqlc.arg(id) AND trip_id = sqlc.arg(trip_id) AND version = sqlc.arg(expected_version)
RETURNING *;

-- name: DeleteTodo :execrows
DELETE FROM todos WHERE id = sqlc.arg(id) AND trip_id = sqlc.arg(trip_id);

-- name: UnlinkItemTodos :execrows
-- Deleting a plan unlinks its to-dos explicitly (the foreign key's SET NULL is the rollback safety net) and bumps their
-- version, so an open edit dialog sees a real change.
UPDATE todos SET item_id = NULL, version = version + 1, updated_at = now()
WHERE trip_id = sqlc.arg(trip_id) AND item_id = sqlc.arg(item_id);

-- name: SetTodoDone :execrows
-- A tick: done, done_by and done_at only, never version. The timestamp comes from the caller's clock.
UPDATE todos SET done = sqlc.arg(done), done_by = sqlc.arg(done_by), done_at = sqlc.arg(done_at)
WHERE id = sqlc.arg(id) AND trip_id = sqlc.arg(trip_id);

-- name: ListTodoAssignees :many
-- Only current members of the trip; name is the person's display name, '' when none.
SELECT ta.todo_id, ta.email, coalesce(ps.display_name, '')::text AS name
FROM todo_assignees ta
JOIN trip_members tm ON tm.trip_id = ta.trip_id AND tm.email = ta.email
LEFT JOIN person_settings ps ON ps.email = ta.email
WHERE ta.trip_id = sqlc.arg(trip_id)
ORDER BY ta.todo_id, ta.email COLLATE "C";

-- name: DeleteTodoAssignees :execrows
DELETE FROM todo_assignees WHERE todo_id = sqlc.arg(todo_id) AND trip_id = sqlc.arg(trip_id);

-- name: InsertTodoAssignee :exec
INSERT INTO todo_assignees (todo_id, trip_id, email)
VALUES (sqlc.arg(todo_id), sqlc.arg(trip_id), sqlc.arg(email));

-- name: DeleteMemberAssignees :execrows
-- Removing a person from a trip clears them from the to-dos' assignees there.
DELETE FROM todo_assignees WHERE trip_id = sqlc.arg(trip_id) AND email = lower(sqlc.arg(email)::text);

-- name: GetTodoTick :one
SELECT * FROM todo_ticks WHERE todo_id = sqlc.arg(todo_id) AND email = sqlc.arg(email) AND op_id = sqlc.arg(op_id);

-- name: InsertTodoTick :exec
INSERT INTO todo_ticks (trip_id, todo_id, email, op_id, want_done, at, applied, done, done_by, done_at, prev_done, prev_by, prev_at)
VALUES (sqlc.arg(trip_id), sqlc.arg(todo_id), sqlc.arg(email), sqlc.arg(op_id), sqlc.arg(want_done), sqlc.arg(at),
        sqlc.arg(applied), sqlc.arg(done), sqlc.narg(done_by), sqlc.narg(done_at), sqlc.arg(prev_done), sqlc.narg(prev_by),
        sqlc.narg(prev_at));

-- ---------------------------------------------------------------- reminders: snoozes, sent record, scan and send reads

-- name: ListReminderCandidates :many
-- The hourly scan's rows: one per (open to-do, current assignee) the person may read (an active trip and a current member,
-- or a draft trip and its owner). Every per-day rule (dates, hour, cadence, snooze, already sent) is decided in Go from these
-- columns. time_zone and send_hour fall back to the person_settings defaults when the person has no row. link_start is the
-- linked plan's start date; last_reminded is the person's latest recorded reminder date for the to-do.
SELECT td.id AS todo_id, td.trip_id, t.name AS trip_name, tm.email, td.title, td.start_date, td.due_date, td.cadence,
       td.cadence_days, t.end_date AS trip_end, it.start_date AS link_start,
       coalesce(ps.time_zone, 'America/Los_Angeles')::text AS time_zone, coalesce(ps.send_hour, 7)::smallint AS send_hour,
       sn.until AS snooze_until,
       (SELECT max(r.local_date) FROM todo_reminders r WHERE r.todo_id = td.id AND r.email = tm.email)::date AS last_reminded,
       EXISTS (SELECT 1 FROM notifs_users nu WHERE nu.email = tm.email) AS has_ntfy,
       EXISTS (SELECT 1 FROM destinations d WHERE d.email = tm.email AND NOT d.stale) AS has_destination
FROM todos td
JOIN trips t ON t.id = td.trip_id
JOIN todo_assignees ta ON ta.todo_id = td.id AND ta.trip_id = td.trip_id
JOIN trip_members tm ON tm.trip_id = ta.trip_id AND tm.email = ta.email
LEFT JOIN items it ON it.id = td.item_id AND it.trip_id = td.trip_id
LEFT JOIN person_settings ps ON ps.email = tm.email
LEFT JOIN todo_snoozes sn ON sn.todo_id = td.id AND sn.email = tm.email
WHERE NOT td.done AND (t.status = 'active' OR (t.status = 'draft' AND tm.role = 'owner'))
ORDER BY td.id, tm.email COLLATE "C";

-- name: GetReminderFacts :one
-- The send job's re-read of one (to-do, person) pair: the same columns and readability rule as ListReminderCandidates.
-- No row means the person cannot be reminded (to-do gone, done, not assigned, not a member, or no access to the trip).
SELECT td.id AS todo_id, td.trip_id, t.name AS trip_name, tm.email, td.title, td.start_date, td.due_date, td.cadence,
       td.cadence_days, t.end_date AS trip_end, it.start_date AS link_start,
       coalesce(ps.time_zone, 'America/Los_Angeles')::text AS time_zone, coalesce(ps.send_hour, 7)::smallint AS send_hour,
       sn.until AS snooze_until,
       (SELECT max(r.local_date) FROM todo_reminders r WHERE r.todo_id = td.id AND r.email = tm.email)::date AS last_reminded,
       EXISTS (SELECT 1 FROM notifs_users nu WHERE nu.email = tm.email) AS has_ntfy,
       EXISTS (SELECT 1 FROM destinations d WHERE d.email = tm.email AND NOT d.stale) AS has_destination
FROM todos td
JOIN trips t ON t.id = td.trip_id
JOIN todo_assignees ta ON ta.todo_id = td.id AND ta.trip_id = td.trip_id
JOIN trip_members tm ON tm.trip_id = ta.trip_id AND tm.email = ta.email
LEFT JOIN items it ON it.id = td.item_id AND it.trip_id = td.trip_id
LEFT JOIN person_settings ps ON ps.email = tm.email
LEFT JOIN todo_snoozes sn ON sn.todo_id = td.id AND sn.email = tm.email
WHERE td.id = sqlc.arg(todo_id) AND tm.email = sqlc.arg(email)::text
  AND NOT td.done AND (t.status = 'active' OR (t.status = 'draft' AND tm.role = 'owner'));

-- name: InsertTodoReminderIfMember :execrows
-- Records a sent or failed reminder only while the person is still a member of the trip; a second insert for the same
-- (to-do, person, day) or one for a non-member changes 0 rows. Run after locking the trip row (GetTripForMemberForUpdate).
INSERT INTO todo_reminders (todo_id, trip_id, email, local_date, outcome, at)
SELECT td.id, td.trip_id, tm.email, sqlc.arg(local_date)::date, sqlc.arg(outcome)::text, sqlc.arg(at)::timestamptz
FROM todos td
JOIN trip_members tm ON tm.trip_id = td.trip_id
WHERE td.id = sqlc.arg(todo_id) AND td.trip_id = sqlc.arg(trip_id) AND tm.email = sqlc.arg(email)::text
ON CONFLICT DO NOTHING;

-- name: UpsertOwnSnooze :exec
INSERT INTO todo_snoozes (todo_id, trip_id, email, until, updated_at)
VALUES (sqlc.arg(todo_id), sqlc.arg(trip_id), sqlc.arg(email), sqlc.arg(until), now())
ON CONFLICT (todo_id, email) DO UPDATE SET until = EXCLUDED.until, updated_at = now();

-- name: DeleteOwnSnooze :execrows
DELETE FROM todo_snoozes WHERE todo_id = sqlc.arg(todo_id) AND trip_id = sqlc.arg(trip_id) AND email = sqlc.arg(email);

-- name: ListOwnSnoozes :many
SELECT todo_id, until FROM todo_snoozes WHERE trip_id = sqlc.arg(trip_id) AND email = sqlc.arg(email) ORDER BY todo_id;

-- name: DeleteUnassignedSnoozes :execrows
-- After an edit rewrites a to-do's assignees: a person no longer assigned loses their snooze.
DELETE FROM todo_snoozes s
WHERE s.todo_id = sqlc.arg(todo_id) AND s.trip_id = sqlc.arg(trip_id)
  AND NOT EXISTS (SELECT 1 FROM todo_assignees ta WHERE ta.todo_id = s.todo_id AND ta.email = s.email);

-- name: DeleteMemberSnoozes :execrows
-- Removing a person from a trip clears their snoozes there.
DELETE FROM todo_snoozes WHERE trip_id = sqlc.arg(trip_id) AND email = lower(sqlc.arg(email)::text);

-- name: DeleteMemberReminders :execrows
-- Removing a person from a trip clears their reminder history there.
DELETE FROM todo_reminders WHERE trip_id = sqlc.arg(trip_id) AND email = lower(sqlc.arg(email)::text);

-- name: ListMemberReachability :many
-- Per member of the trip: reachable is true when they have a notifs_users row or at least one non-stale destination.
SELECT tm.email,
       (EXISTS (SELECT 1 FROM notifs_users nu WHERE nu.email = tm.email)
        OR EXISTS (SELECT 1 FROM destinations d WHERE d.email = tm.email AND NOT d.stale))::boolean AS reachable
FROM trip_members tm
WHERE tm.trip_id = sqlc.arg(trip_id)
ORDER BY tm.email COLLATE "C";

-- name: SetDestinationStaleIfNotifs :execrows
-- Compare-and-set for the send ladder: only while the destination still has the notifs id that was rejected.
UPDATE destinations SET stale = sqlc.arg(stale)
WHERE id = sqlc.arg(destination_id) AND email = sqlc.arg(email) AND notifs_id = sqlc.arg(notifs_id);

-- name: DeleteDestinationIfNotifs :execrows
DELETE FROM destinations WHERE id = sqlc.arg(destination_id) AND email = sqlc.arg(email) AND notifs_id = sqlc.arg(notifs_id);
