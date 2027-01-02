-- name: RecordMember :exec
-- Records everyone who has signed in (one row per lowercase email); a repeat sign-in is a no-op.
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

-- ===== Done base queries (items, settings, locks) =====
-- Visibility rule: an item is visible to a viewer exactly when an item_members row exists for (item, viewer email).
-- The viewer email is already lowercased in Go, so these queries never lowercase it. Every viewer query applies the
-- rule; a non-member reads nothing. Lock order for writers: LockItem first, then any membership read.

-- name: GetUserSettings :one
SELECT * FROM user_settings WHERE email = sqlc.arg(email);

-- name: EnsureUserSettings :exec
-- Creates the person's row with every column at its default; an existing row is left alone.
INSERT INTO user_settings (email) VALUES (sqlc.arg(email))
ON CONFLICT (email) DO NOTHING;

-- name: UpdateUserSettings :one
-- A null narg keeps the column. time_zone_confirmed turns true only when this write supplied time_zone.
UPDATE user_settings SET
  time_zone = COALESCE(sqlc.narg(time_zone), time_zone),
  day_ends_at = COALESCE(sqlc.narg(day_ends_at), day_ends_at),
  week_start = COALESCE(sqlc.narg(week_start), week_start),
  tap_mode = COALESCE(sqlc.narg(tap_mode), tap_mode),
  celebration = COALESCE(sqlc.narg(celebration), celebration),
  haptics = COALESCE(sqlc.narg(haptics), haptics),
  tile_look = COALESCE(sqlc.narg(tile_look), tile_look),
  scheme = COALESCE(sqlc.narg(scheme), scheme),
  time_zone_confirmed = (time_zone_confirmed OR sqlc.narg(time_zone) IS NOT NULL),
  updated_at = now()
WHERE email = sqlc.arg(email)
RETURNING *;

-- name: LockItem :one
-- Row lock that serialises concurrent writers of one item; take it before reading membership.
SELECT id FROM items WHERE id = sqlc.arg(id) FOR UPDATE;

-- name: IsItemMember :one
SELECT EXISTS (
  SELECT 1 FROM item_members WHERE item_id = sqlc.arg(item_id) AND email = sqlc.arg(email)
)::boolean AS is_member;

-- name: GetViewerItem :one
SELECT i.id, i.name, i.emoji, i.color, i.mode, i.target_kind, i.target_value, i.daily_goal, i.sharing_mode,
       i.created_at, i.updated_at, im.position, im.archived_at,
       EXISTS (SELECT 1 FROM logs l WHERE l.item_id = i.id)::boolean AS has_logs
FROM items i
JOIN item_members im ON im.item_id = i.id
WHERE i.id = sqlc.arg(item_id) AND im.email = sqlc.arg(viewer_email);

-- name: ItemHasLogs :one
-- True when any logs row exists for the item, note-only rows included (the mode lock).
SELECT EXISTS (SELECT 1 FROM logs WHERE item_id = sqlc.arg(item_id))::boolean AS has_logs;

-- name: ListViewerItems :many
SELECT i.id, i.name, i.emoji, i.color, i.mode, i.target_kind, i.target_value, i.daily_goal, i.sharing_mode,
       i.created_at, i.updated_at, im.position, im.archived_at,
       EXISTS (SELECT 1 FROM logs l WHERE l.item_id = i.id)::boolean AS has_logs
FROM items i
JOIN item_members im ON im.item_id = i.id
WHERE im.email = sqlc.arg(viewer_email)
ORDER BY im.position, i.id;

-- name: ListItemMembers :many
-- Members of an item with their join time and whether they are still pending (no members row). A viewer who is not
-- a member of the item gets no rows.
SELECT im.email, im.joined_at,
       NOT EXISTS (SELECT 1 FROM members m WHERE m.email = im.email) AS pending
FROM item_members im
WHERE im.item_id = sqlc.arg(item_id)
  AND EXISTS (SELECT 1 FROM item_members v WHERE v.item_id = sqlc.arg(item_id) AND v.email = sqlc.arg(viewer_email))
ORDER BY im.joined_at, im.email;

-- name: CountViewerItems :one
-- Memberships of one viewer, archived included.
SELECT count(*)::bigint FROM item_members WHERE email = sqlc.arg(viewer_email);

-- name: InsertItem :one
-- sharing_mode, created_at and updated_at take their column defaults.
INSERT INTO items (name, emoji, color, mode, target_kind, target_value, daily_goal)
VALUES (sqlc.arg(name), sqlc.arg(emoji), sqlc.arg(color), sqlc.arg(mode), sqlc.arg(target_kind),
        sqlc.narg(target_value), sqlc.narg(daily_goal))
RETURNING id;

-- name: UpdateItem :execrows
-- Whole-item edit; sharing_mode is untouched. Call it under the item lock (LockItem first).
UPDATE items SET
  name = sqlc.arg(name),
  emoji = sqlc.arg(emoji),
  color = sqlc.arg(color),
  mode = sqlc.arg(mode),
  target_kind = sqlc.arg(target_kind),
  target_value = sqlc.narg(target_value),
  daily_goal = sqlc.narg(daily_goal),
  updated_at = now()
WHERE id = sqlc.arg(id);

-- name: SetItemSharingMode :execrows
-- Switches how a shared item counts; logs are untouched. Call it under the item lock (LockItem first).
UPDATE items SET sharing_mode = sqlc.arg(sharing_mode), updated_at = now() WHERE id = sqlc.arg(id);

-- name: InsertItemMember :exec
-- Adds the person at the end of their own order (0 for their first item).
INSERT INTO item_members (item_id, email, position)
VALUES (sqlc.arg(item_id), sqlc.arg(email),
        (SELECT COALESCE(MAX(position) + 1, 0) FROM item_members WHERE email = sqlc.arg(email)));

-- name: CountItemMembers :one
-- Membership rows of one item, pending and archived included.
SELECT count(*)::bigint FROM item_members WHERE item_id = sqlc.arg(item_id);

-- name: SetItemArchived :execrows
-- Archives or restores the item for one member only. Re-archiving keeps the first archived_at; position is untouched.
UPDATE item_members
SET archived_at = CASE WHEN sqlc.arg(archived)::boolean THEN COALESCE(archived_at, now()) ELSE NULL END
WHERE item_id = sqlc.arg(item_id) AND email = sqlc.arg(email);

-- name: DeleteItemMember :execrows
-- Removes one person's membership row. Call it under the item lock (LockItem first).
DELETE FROM item_members WHERE item_id = sqlc.arg(item_id) AND email = sqlc.arg(email);

-- name: DeleteMemberLogs :exec
-- Removes one person's logs on the item. logs has no FK to item_members, so a leave deletes them explicitly.
DELETE FROM logs WHERE item_id = sqlc.arg(item_id) AND email = sqlc.arg(email);

-- name: DeleteMemberAppliedOps :exec
-- Removes one person's applied-op rows on the item (no FK to item_members either).
DELETE FROM applied_ops WHERE item_id = sqlc.arg(item_id) AND email = sqlc.arg(email);

-- name: DeleteItem :exec
-- Deletes the item; logs, item_members and applied_ops rows go with it (ON DELETE CASCADE). Call it under the item lock.
DELETE FROM items WHERE id = sqlc.arg(id);

-- name: LockViewerPositions :exec
-- Locks every membership row of one person in a fixed item_id order; nothing is read from the result. Take it before
-- ListViewerPositions so the order read afterwards includes any concurrent move that committed.
SELECT item_id FROM item_members WHERE email = sqlc.arg(email) ORDER BY item_id FOR UPDATE;

-- name: ListViewerPositions :many
-- The person's item ids in their order, archived included. Read after LockViewerPositions.
SELECT item_id FROM item_members WHERE email = sqlc.arg(email) ORDER BY position, item_id;

-- name: SetViewerPositions :exec
-- Rewrites the person's positions to 0..n-1 following the given id order.
UPDATE item_members im SET position = o.ord - 1
FROM unnest(sqlc.arg(item_ids)::bigint[]) WITH ORDINALITY AS o(item_id, ord)
WHERE im.email = sqlc.arg(email) AND im.item_id = o.item_id;

-- ===== Done logging queries (logs, applied_ops) =====

-- name: GetLog :one
SELECT * FROM logs WHERE item_id = sqlc.arg(item_id) AND email = sqlc.arg(email) AND day = sqlc.arg(day);

-- name: SetLog :exec
-- Upsert of one person's day. A new row gets logged_at = updated_at = now; an update keeps logged_at. Callers delete
-- the row instead of writing count 0 with a NULL note (logs_content_check). Call it under the item lock.
INSERT INTO logs (item_id, email, day, count, note, logged_at, updated_at)
VALUES (sqlc.arg(item_id), sqlc.arg(email), sqlc.arg(day), sqlc.arg(count), sqlc.narg(note), sqlc.arg(now), sqlc.arg(now))
ON CONFLICT (item_id, email, day) DO UPDATE
SET count = EXCLUDED.count, note = EXCLUDED.note, updated_at = EXCLUDED.updated_at;

-- name: DeleteLog :exec
DELETE FROM logs WHERE item_id = sqlc.arg(item_id) AND email = sqlc.arg(email) AND day = sqlc.arg(day);

-- name: DeleteDayLogsWithoutNote :exec
-- Clearing a shared check, step 1: every member's row of the day that holds no note. Call it under the item lock,
-- before ZeroDayCounts, so a noted row is never left breaking logs_content_check.
DELETE FROM logs WHERE item_id = sqlc.arg(item_id) AND day = sqlc.arg(day) AND note IS NULL;

-- name: ZeroDayCounts :exec
-- Clearing a shared check, step 2: the rows of the day that remain (they hold a note) keep the note at count 0;
-- updated_at moves only on rows whose count was above 0.
UPDATE logs SET count = 0, updated_at = sqlc.arg(now)
WHERE item_id = sqlc.arg(item_id) AND day = sqlc.arg(day) AND count > 0;

-- name: SumItemCount :one
-- All-time total of the item's counts; a NULL email sums every member's rows.
SELECT COALESCE(SUM(count), 0)::bigint AS total FROM logs
WHERE item_id = sqlc.arg(item_id) AND (sqlc.narg(email)::text IS NULL OR email = sqlc.narg(email)::text);

-- name: CountItemDoneDays :one
-- Number of days whose scope total is above 0; a NULL email covers every member's rows. A note-only day is not done.
SELECT COUNT(*)::bigint AS total FROM (
  SELECT day FROM logs
  WHERE item_id = sqlc.arg(item_id) AND (sqlc.narg(email)::text IS NULL OR email = sqlc.narg(email)::text)
  GROUP BY day
  HAVING SUM(count) > 0
) AS done_days;

-- name: ListDayCounts :many
-- Per-day totals over an inclusive day range; a NULL email covers every member's rows. A note-only row adds 0.
SELECT day, COALESCE(SUM(count), 0)::bigint AS total FROM logs
WHERE item_id = sqlc.arg(item_id)
  AND (sqlc.narg(email)::text IS NULL OR email = sqlc.narg(email)::text)
  AND day >= sqlc.arg(from_day) AND day <= sqlc.arg(to_day)
GROUP BY day
ORDER BY day;

-- name: GetAppliedOp :one
SELECT payload_hash, result FROM applied_ops
WHERE item_id = sqlc.arg(item_id) AND email = sqlc.arg(email) AND op_id = sqlc.arg(op_id);

-- name: InsertAppliedOp :exec
-- The pool runs QueryExecModeExec (no prepared statements), so a []byte argument is sent as bytea: result is decoded
-- from its UTF-8 bytes here, never passed as a bare jsonb parameter.
INSERT INTO applied_ops (item_id, email, op_id, payload_hash, result, created_at)
VALUES (sqlc.arg(item_id), sqlc.arg(email), sqlc.arg(op_id), sqlc.arg(payload_hash),
        convert_from(sqlc.arg(result)::bytea, 'UTF8')::jsonb, sqlc.arg(created_at));

-- name: PruneAppliedOps :execrows
-- Deletes up to batch rows older than the cutoff, oldest first; SKIP LOCKED never waits on a row another transaction holds.
DELETE FROM applied_ops WHERE (item_id, email, op_id) IN (
  SELECT item_id, email, op_id FROM applied_ops
  WHERE created_at < sqlc.arg(cutoff)::timestamptz
  ORDER BY created_at
  LIMIT sqlc.arg(batch)::int
  FOR UPDATE SKIP LOCKED
);

-- ===== Done read queries (home) =====

-- name: ListViewerItemMembers :many
-- Every member of every item the viewer belongs to, with whether they are still pending (no members row); one query
-- for the whole home screen, bounded by the viewer's item count.
SELECT im.item_id, im.email, im.joined_at,
       NOT EXISTS (SELECT 1 FROM members m WHERE m.email = im.email) AS pending
FROM item_members im
WHERE im.item_id IN (SELECT v.item_id FROM item_members v WHERE v.email = sqlc.arg(viewer_email))
ORDER BY im.item_id, im.joined_at, im.email;

-- name: ListViewerTodayLogs :many
-- Counted rows (count > 0) of one day for every item the viewer belongs to, every member's rows included.
SELECT l.item_id, l.email, l.count
FROM logs l
JOIN item_members v ON v.item_id = l.item_id AND v.email = sqlc.arg(viewer_email)
WHERE l.day = sqlc.arg(day) AND l.count > 0
ORDER BY l.item_id, l.email;

-- name: ListViewerWeekTotals :many
-- Per-item, per-day totals over an inclusive range for the items the viewer belongs to. The scope is chosen per item
-- here: a Together item sums every member's counted rows, any other sharing mode only the viewer's own.
SELECT l.item_id, l.day, SUM(l.count)::bigint AS total
FROM logs l
JOIN item_members v ON v.item_id = l.item_id AND v.email = sqlc.arg(viewer_email)
JOIN items i ON i.id = l.item_id
WHERE l.day >= sqlc.arg(from_day) AND l.day <= sqlc.arg(to_day) AND l.count > 0
  AND (l.email = sqlc.arg(viewer_email) OR i.sharing_mode = 'together')
GROUP BY l.item_id, l.day
ORDER BY l.item_id, l.day;

-- ===== Done read queries (item stats) =====

-- name: ItemWindowTallies :one
-- The week, 30-day and year windows of one item in one pass over the scope's per-day totals (a NULL email covers every
-- member's rows; only counted rows). Each window gives the sum of counts and the number of done days, so the caller
-- picks the tally unit by item mode. The 30-day and year windows end at to_day (the viewer's today); the week window
-- may run past it.
WITH d AS (
  SELECT day, SUM(count)::bigint AS total FROM logs
  WHERE item_id = sqlc.arg(item_id) AND count > 0
    AND (sqlc.narg(email)::text IS NULL OR email = sqlc.narg(email)::text)
  GROUP BY day
)
SELECT
  COALESCE(SUM(total) FILTER (WHERE day >= sqlc.arg(week_from)::date AND day <= sqlc.arg(week_to)::date), 0)::bigint AS week_sum,
  COUNT(*) FILTER (WHERE day >= sqlc.arg(week_from)::date AND day <= sqlc.arg(week_to)::date)::bigint AS week_days,
  COALESCE(SUM(total) FILTER (WHERE day >= sqlc.arg(month_from)::date AND day <= sqlc.arg(to_day)::date), 0)::bigint AS month_sum,
  COUNT(*) FILTER (WHERE day >= sqlc.arg(month_from)::date AND day <= sqlc.arg(to_day)::date)::bigint AS month_days,
  COALESCE(SUM(total) FILTER (WHERE day >= sqlc.arg(year_from)::date AND day <= sqlc.arg(to_day)::date), 0)::bigint AS year_sum,
  COUNT(*) FILTER (WHERE day >= sqlc.arg(year_from)::date AND day <= sqlc.arg(to_day)::date)::bigint AS year_days
FROM d;

-- name: ListWeekdayDoneDays :many
-- Done days of one item per ISO weekday (1 Monday .. 7 Sunday) over all time, future-dated rows included; a NULL email
-- covers every member's rows. A day is done when its scope total is above 0, so a note-only day adds nothing.
SELECT EXTRACT(ISODOW FROM day)::int AS isodow, COUNT(*)::bigint AS days FROM (
  SELECT day FROM logs
  WHERE item_id = sqlc.arg(item_id)
    AND (sqlc.narg(email)::text IS NULL OR email = sqlc.narg(email)::text)
  GROUP BY day
  HAVING SUM(count) > 0
) AS done_days
GROUP BY 1;

-- name: ListRecentNotes :many
-- The newest notes of an item from every member (note-only rows included), newest day first, then most recently
-- updated, then email so the order is total.
SELECT day, email, note FROM logs
WHERE item_id = sqlc.arg(item_id) AND note IS NOT NULL
ORDER BY day DESC, updated_at DESC, email
LIMIT 10;

-- name: ListMemberTallies :many
-- Each member's own counted rows of an item: the sum of counts and the number of done days, this week (inclusive range)
-- and all time. A member with no counted row has no row here.
SELECT email,
  COALESCE(SUM(count) FILTER (WHERE day >= sqlc.arg(week_from)::date AND day <= sqlc.arg(week_to)::date), 0)::bigint AS week_sum,
  COUNT(*) FILTER (WHERE day >= sqlc.arg(week_from)::date AND day <= sqlc.arg(week_to)::date)::bigint AS week_days,
  COALESCE(SUM(count), 0)::bigint AS all_sum,
  COUNT(*)::bigint AS all_days
FROM logs
WHERE item_id = sqlc.arg(item_id) AND count > 0
GROUP BY email;

-- ===== Done read queries (month calendars) =====

-- name: ListItemMonthLogs :many
-- One item's rows over an inclusive day range, for the month calendar: every member's counted rows (count > 0) and the
-- viewer's own rows of any kind. A note is returned only for the viewer's own row (empty otherwise; has_note tells a
-- real note from none), and another member's note-only row is not returned at all, so the result never carries
-- another member's note.
SELECT day, email, count,
       COALESCE(CASE WHEN email = sqlc.arg(viewer_email)::text THEN note END, '')::text AS note,
       (email = sqlc.arg(viewer_email)::text AND note IS NOT NULL)::boolean AS has_note
FROM logs
WHERE item_id = sqlc.arg(item_id)
  AND day >= sqlc.arg(from_day) AND day <= sqlc.arg(to_day)
  AND (count > 0 OR email = sqlc.arg(viewer_email)::text)
ORDER BY day, email;

-- name: ListViewerCalendarDays :many
-- The days of an inclusive range on which each of the viewer's non-archived items was done in its scope: a counted row
-- (count > 0) of any member for a Together item, of the viewer only otherwise. One query for every item, so the cost of
-- a month does not grow with the item count. Note-only rows add no dot.
SELECT l.item_id, l.day
FROM logs l
JOIN item_members v ON v.item_id = l.item_id AND v.email = sqlc.arg(viewer_email)::text AND v.archived_at IS NULL
JOIN items i ON i.id = l.item_id
WHERE l.day >= sqlc.arg(from_day) AND l.day <= sqlc.arg(to_day) AND l.count > 0
  AND (l.email = sqlc.arg(viewer_email)::text OR i.sharing_mode = 'together')
GROUP BY l.item_id, l.day
ORDER BY l.day, l.item_id;

-- ===== Done export =====

-- name: ListExportLogs :many
-- The viewer's own rows of every item they are a member of (archived items included, note-only rows included), one
-- keyset batch after (after_item_id, after_day) in (item_id, day) order. The item_members join is the visibility rule
-- and lets the query use item_members_email_idx and the logs primary key.
SELECT l.item_id, i.name, l.day, l.count, l.note, l.logged_at
FROM logs l
JOIN item_members v ON v.item_id = l.item_id AND v.email = sqlc.arg(viewer_email)::text
JOIN items i ON i.id = l.item_id
WHERE l.email = sqlc.arg(viewer_email)::text
  AND (l.item_id, l.day) > (sqlc.arg(after_item_id)::bigint, sqlc.arg(after_day)::date)
ORDER BY l.item_id, l.day
LIMIT sqlc.arg(max_rows)::int;
