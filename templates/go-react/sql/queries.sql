-- name: ListItems :many
SELECT id, text, created_by, source, created_at
FROM items
ORDER BY id DESC
LIMIT 50;

-- name: CreateItem :one
INSERT INTO items (text, created_by, source)
VALUES ($1, $2, $3)
RETURNING id, text, created_by, source, created_at;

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
SELECT id, notifs_id, kind, label, hint, stale, fingerprint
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
INSERT INTO destinations (email, notifs_id, kind, label, hint, fingerprint)
VALUES (sqlc.arg(email), sqlc.arg(notifs_id), sqlc.arg(kind), sqlc.arg(label), sqlc.arg(hint), sqlc.narg(fingerprint))
RETURNING id, notifs_id, kind, label, hint, stale, fingerprint;

-- name: GetOwnDestination :one
SELECT id, notifs_id, kind, label, hint, stale, fingerprint
FROM destinations
WHERE id = sqlc.arg(destination_id) AND email = sqlc.arg(email);

-- name: GetOwnWebPushByFingerprint :one
SELECT id, notifs_id, kind, label, hint, stale, fingerprint
FROM destinations
WHERE email = sqlc.arg(email) AND kind = 'webpush' AND fingerprint = sqlc.arg(fingerprint)::text;

-- name: UpdateOwnWebPushDestination :one
-- Replace a device in place: only the caller's own webpush row (another email's id or a non-webpush row matches nothing).
UPDATE destinations
SET notifs_id = sqlc.arg(notifs_id), label = sqlc.arg(label), fingerprint = sqlc.arg(fingerprint)::text,
    hint = sqlc.arg(hint), stale = false
WHERE id = sqlc.arg(destination_id) AND email = sqlc.arg(email) AND kind = 'webpush'
RETURNING id, notifs_id, kind, label, hint, stale, fingerprint;

-- name: SetOwnDestinationStale :execrows
-- Compare-and-set on notifs_id: a replace that committed since the caller read the row changes nothing.
UPDATE destinations SET stale = sqlc.arg(stale)
WHERE id = sqlc.arg(destination_id) AND email = sqlc.arg(email) AND notifs_id = sqlc.arg(notifs_id);

-- name: DeleteOwnDestination :execrows
-- Compare-and-set on notifs_id, like SetOwnDestinationStale.
DELETE FROM destinations
WHERE id = sqlc.arg(destination_id) AND email = sqlc.arg(email) AND notifs_id = sqlc.arg(notifs_id);

-- name: InsertJobRun :execrows
INSERT INTO job_runs (idempotency_key, job)
VALUES ($1, $2)
ON CONFLICT DO NOTHING;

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
