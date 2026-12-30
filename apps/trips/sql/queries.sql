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
SELECT email, role FROM trip_members
WHERE trip_id = sqlc.arg(trip_id)
ORDER BY (role <> 'owner'), email COLLATE "C";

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
INSERT INTO person_settings (email, color_scheme)
VALUES (sqlc.arg(email), COALESCE(sqlc.narg(color_scheme)::text, 'confetti'))
ON CONFLICT (email) DO UPDATE
SET color_scheme = COALESCE(sqlc.narg(color_scheme)::text, person_settings.color_scheme), updated_at = now()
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
