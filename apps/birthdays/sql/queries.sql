-- Access rule, used by every viewer-scoped query: a viewer sees birthday B iff B.owner_id = viewer id, or a
-- birthday_shares row (B.id, viewer email) exists. No query takes a birthday id without the viewer. The viewer email is
-- already trimmed and lowercased (ensureUser / EmailOf), so no query lowercases it.

-- ---------------------------------------------------------------- users and settings

-- name: UpsertUser :one
-- The no-op DO UPDATE makes RETURNING work for an existing row.
INSERT INTO users (email)
VALUES (sqlc.arg(email))
ON CONFLICT (email) DO UPDATE SET email = EXCLUDED.email
RETURNING *;

-- name: SearchUsersByEmailPrefix :many
-- Prefix search as a range (the ~>=~ / ~<~ operators use the text_pattern_ops index users_email_prefix_idx under any
-- collation; there is no LIKE, so no escaping). COLLATE "C" keeps that index in the plan and gives byte order.
SELECT u.email FROM users u
WHERE u.email ~>=~ sqlc.arg(prefix)::text
  AND u.email ~<~ sqlc.arg(upper)::text
  AND u.id <> sqlc.arg(viewer_id)::bigint
  AND NOT EXISTS (SELECT 1 FROM birthday_shares s WHERE s.birthday_id = sqlc.arg(birthday_id)::bigint AND s.email = u.email)
ORDER BY u.email COLLATE "C"
LIMIT sqlc.arg(max_rows);

-- name: UpdateSettings :one
UPDATE users
SET auto_remind     = COALESCE(sqlc.narg(auto_remind), auto_remind),
    default_offsets = COALESCE(sqlc.narg(default_offsets)::smallint[], default_offsets),
    start_tab       = COALESCE(sqlc.narg(start_tab), start_tab),
    list_view       = COALESCE(sqlc.narg(list_view), list_view),
    calendar_zoom   = COALESCE(sqlc.narg(calendar_zoom), calendar_zoom),
    color_scheme    = COALESCE(sqlc.narg(color_scheme), color_scheme),
    send_hour       = COALESCE(sqlc.narg(send_hour)::smallint, send_hour),
    time_zone       = COALESCE(sqlc.narg(time_zone)::text, time_zone),
    default_ntfy    = COALESCE(sqlc.narg(default_ntfy)::text, default_ntfy)
WHERE id = sqlc.arg(user_id)
RETURNING *;

-- name: ClearCutoverNotice :exec
UPDATE users SET cutover_notice = NULL, cutover_dropped = false WHERE id = $1;

-- name: SetNtfyUser :exec
UPDATE users SET ntfy_user_id = sqlc.arg(ntfy_user_id) WHERE id = sqlc.arg(user_id);

-- name: LockUserNtfy :exec
-- Per-user transaction-scoped advisory lock taken first in the ntfy provisioning transaction, so two concurrent first
-- calls provision once (the second waits, then sees the stored id).
SELECT pg_advisory_xact_lock(sqlc.arg(user_id)::bigint);

-- name: GetNtfyUser :one
SELECT ntfy_user_id FROM users WHERE id = sqlc.arg(user_id);

-- name: GetDestinationCounts :one
SELECT count(*)::bigint AS total, (count(*) FILTER (WHERE stale))::bigint AS stale
FROM destinations
WHERE user_id = sqlc.arg(user_id);

-- ---------------------------------------------------------------- birthdays (viewer-scoped)

-- Viewer-effective kind (ListViewerBirthdays and GetViewerBirthday share the same joins and column list): sk is the
-- stored kind. The owner sees sk; another viewer sees sk when it is a built-in, else their own custom kind with the
-- same name (case-insensitive, vk), else Other kinds (3). A non-owner's kind_overrides row (ko) wins over all of that.
-- owner_kind_name is the stored kind's name (the handler blanks it for the owner). kind_source is 'owner', 'refiled'
-- (an override row exists) or 'default'.
-- name: ListViewerBirthdays :many
SELECT b.id, b.name, b.month, b.day, b.year, b.yearly,
       (b.owner_id = sqlc.arg(viewer_id))::boolean AS is_mine,
       o.email AS owner_email,
       COALESCE(rs.offsets, ARRAY[]::smallint[])::smallint[] AS reminder_offsets,
       ek.id AS kind_id, ek.name AS kind_name, (ek.user_id IS NULL)::boolean AS kind_built_in, ek.tint AS kind_tint,
       COALESCE(ks.gift_ideas, ek.gift_ideas)::boolean AS kind_gift_ideas, COALESCE(ks.notes, ek.notes)::boolean AS kind_notes,
       sk.name AS owner_kind_name,
       (CASE WHEN b.owner_id = sqlc.arg(viewer_id)::bigint THEN 'owner' WHEN ko.kind_id IS NOT NULL THEN 'refiled'
             ELSE 'default' END)::text AS kind_source,
       dh.send_hour AS send_hour_override
FROM birthdays b
JOIN users o ON o.id = b.owner_id
JOIN kinds sk ON sk.id = b.kind_id
LEFT JOIN kinds vk ON vk.user_id = sqlc.arg(viewer_id)::bigint AND lower(vk.name) = lower(sk.name)
                  AND sk.user_id IS NOT NULL AND b.owner_id <> sqlc.arg(viewer_id)::bigint
LEFT JOIN kind_overrides ko ON ko.birthday_id = b.id AND ko.user_id = sqlc.arg(viewer_id)::bigint
JOIN kinds ek ON ek.id = CASE WHEN b.owner_id = sqlc.arg(viewer_id)::bigint THEN sk.id
                              WHEN ko.kind_id IS NOT NULL THEN ko.kind_id
                              WHEN sk.user_id IS NULL THEN sk.id
                              WHEN vk.id IS NOT NULL THEN vk.id ELSE 3 END
LEFT JOIN kind_settings ks ON ks.user_id = sqlc.arg(viewer_id)::bigint AND ks.kind_id = ek.id
LEFT JOIN reminder_settings rs ON rs.birthday_id = b.id AND rs.user_id = sqlc.arg(viewer_id)
LEFT JOIN date_send_hours dh ON dh.birthday_id = b.id AND dh.user_id = sqlc.arg(viewer_id)
WHERE b.owner_id = sqlc.arg(viewer_id)
   OR EXISTS (SELECT 1 FROM birthday_shares s WHERE s.birthday_id = b.id AND s.email = sqlc.arg(viewer_email))
ORDER BY b.id;

-- name: GetViewerBirthday :one
SELECT b.id, b.name, b.month, b.day, b.year, b.yearly,
       (b.owner_id = sqlc.arg(viewer_id))::boolean AS is_mine,
       o.email AS owner_email,
       COALESCE(rs.offsets, ARRAY[]::smallint[])::smallint[] AS reminder_offsets,
       ek.id AS kind_id, ek.name AS kind_name, (ek.user_id IS NULL)::boolean AS kind_built_in, ek.tint AS kind_tint,
       COALESCE(ks.gift_ideas, ek.gift_ideas)::boolean AS kind_gift_ideas, COALESCE(ks.notes, ek.notes)::boolean AS kind_notes,
       sk.name AS owner_kind_name,
       (CASE WHEN b.owner_id = sqlc.arg(viewer_id)::bigint THEN 'owner' WHEN ko.kind_id IS NOT NULL THEN 'refiled'
             ELSE 'default' END)::text AS kind_source,
       dh.send_hour AS send_hour_override
FROM birthdays b
JOIN users o ON o.id = b.owner_id
JOIN kinds sk ON sk.id = b.kind_id
LEFT JOIN kinds vk ON vk.user_id = sqlc.arg(viewer_id)::bigint AND lower(vk.name) = lower(sk.name)
                  AND sk.user_id IS NOT NULL AND b.owner_id <> sqlc.arg(viewer_id)::bigint
LEFT JOIN kind_overrides ko ON ko.birthday_id = b.id AND ko.user_id = sqlc.arg(viewer_id)::bigint
JOIN kinds ek ON ek.id = CASE WHEN b.owner_id = sqlc.arg(viewer_id)::bigint THEN sk.id
                              WHEN ko.kind_id IS NOT NULL THEN ko.kind_id
                              WHEN sk.user_id IS NULL THEN sk.id
                              WHEN vk.id IS NOT NULL THEN vk.id ELSE 3 END
LEFT JOIN kind_settings ks ON ks.user_id = sqlc.arg(viewer_id)::bigint AND ks.kind_id = ek.id
LEFT JOIN reminder_settings rs ON rs.birthday_id = b.id AND rs.user_id = sqlc.arg(viewer_id)
LEFT JOIN date_send_hours dh ON dh.birthday_id = b.id AND dh.user_id = sqlc.arg(viewer_id)
WHERE b.id = sqlc.arg(birthday_id)
  AND (b.owner_id = sqlc.arg(viewer_id)
       OR EXISTS (SELECT 1 FROM birthday_shares s WHERE s.birthday_id = b.id AND s.email = sqlc.arg(viewer_email)));

-- name: CountOwnedBirthdays :one
SELECT count(*)::bigint FROM birthdays WHERE owner_id = sqlc.arg(owner_id);

-- name: InsertBirthday :one
INSERT INTO birthdays (owner_id, name, month, day, year, kind_id, yearly)
VALUES (sqlc.arg(owner_id), sqlc.arg(name), sqlc.arg(month), sqlc.arg(day), sqlc.narg(year), COALESCE(sqlc.narg(kind_id)::bigint, 1),
        COALESCE(sqlc.narg(yearly)::boolean, true))
RETURNING id, name, month, day, year, yearly;

-- name: UpdateOwnedBirthday :one
UPDATE birthdays
SET name = sqlc.arg(name), month = sqlc.arg(month), day = sqlc.arg(day), year = sqlc.narg(year),
    kind_id = COALESCE(sqlc.narg(kind_id)::bigint, kind_id), yearly = COALESCE(sqlc.narg(yearly)::boolean, yearly),
    updated_at = now()
WHERE id = sqlc.arg(birthday_id) AND owner_id = sqlc.arg(owner_id)
RETURNING id, name, month, day, year, yearly;

-- name: DeleteOwnedBirthday :execrows
DELETE FROM birthdays WHERE id = sqlc.arg(birthday_id) AND owner_id = sqlc.arg(owner_id);

-- ---------------------------------------------------------------- shares (owner-scoped, except the recipient's own removal)

-- name: ListOwnedShares :many
SELECT s.email
FROM birthday_shares s
JOIN birthdays b ON b.id = s.birthday_id
WHERE b.id = sqlc.arg(birthday_id) AND b.owner_id = sqlc.arg(owner_id)
ORDER BY s.created_at, s.email;

-- Row locks that serialize a count-then-insert limit check and the unshare cleanup (READ COMMITTED has no other guard).
-- name: LockUser :one
SELECT id FROM users WHERE id = sqlc.arg(user_id) FOR UPDATE;

-- name: LockUserNoKey :one
-- Second lock flavour: an FK insert (send_batches.recipient_id) takes a key-share on the users row, which conflicts with
-- FOR UPDATE (LockUser) but not with FOR NO KEY UPDATE. Send locks sender and recipient with this, in ascending id order.
SELECT id FROM users WHERE id = sqlc.arg(user_id) FOR NO KEY UPDATE;

-- name: LockOwnedBirthday :one
SELECT id FROM birthdays WHERE id = sqlc.arg(birthday_id) AND owner_id = sqlc.arg(owner_id) FOR UPDATE;

-- name: LockBirthdayShared :one
-- A recipient's write takes this lock, so it waits for a concurrent unshare (which holds LockOwnedBirthday) and then
-- fails its own access check instead of leaving an orphan row.
SELECT id FROM birthdays WHERE id = sqlc.arg(birthday_id) FOR SHARE;

-- name: InsertOwnedShare :execrows
INSERT INTO birthday_shares (birthday_id, email)
SELECT b.id, sqlc.arg(email)::text
FROM birthdays b
WHERE b.id = sqlc.arg(birthday_id) AND b.owner_id = sqlc.arg(owner_id)
ON CONFLICT DO NOTHING;

-- name: DeleteOwnedShare :execrows
DELETE FROM birthday_shares s
USING birthdays b
WHERE s.birthday_id = b.id AND b.id = sqlc.arg(birthday_id) AND b.owner_id = sqlc.arg(owner_id)
  AND s.email = sqlc.arg(email);

-- name: DeleteSharedPersonReminders :exec
DELETE FROM reminder_settings rs
USING birthdays b, users u
WHERE rs.birthday_id = b.id AND b.id = sqlc.arg(birthday_id) AND b.owner_id = sqlc.arg(owner_id)
  AND rs.user_id = u.id AND u.email = sqlc.arg(email);

-- name: DeleteSharedPersonGifts :exec
DELETE FROM gift_ideas g
USING birthdays b, users u
WHERE g.birthday_id = b.id AND b.id = sqlc.arg(birthday_id) AND b.owner_id = sqlc.arg(owner_id)
  AND g.author_id = u.id AND u.email = sqlc.arg(email);

-- A recipient removing the birthday from their own list: their share row, then their own reminders and gifts.
-- name: DeleteOwnShare :execrows
DELETE FROM birthday_shares
WHERE birthday_id = sqlc.arg(birthday_id) AND email = sqlc.arg(viewer_email);

-- name: DeleteOwnReminders :exec
DELETE FROM reminder_settings
WHERE birthday_id = sqlc.arg(birthday_id) AND user_id = sqlc.arg(viewer_id);

-- name: DeleteOwnGifts :exec
DELETE FROM gift_ideas
WHERE birthday_id = sqlc.arg(birthday_id) AND author_id = sqlc.arg(viewer_id);

-- ---------------------------------------------------------------- reminder settings (viewer-scoped)

-- name: UpsertViewerReminder :execrows
INSERT INTO reminder_settings (birthday_id, user_id, offsets)
SELECT b.id, sqlc.arg(viewer_id)::bigint, sqlc.arg(offsets)::smallint[]
FROM birthdays b
WHERE b.id = sqlc.arg(birthday_id)
  AND (b.owner_id = sqlc.arg(viewer_id)
       OR EXISTS (SELECT 1 FROM birthday_shares s WHERE s.birthday_id = b.id AND s.email = sqlc.arg(viewer_email)))
ON CONFLICT (birthday_id, user_id) DO UPDATE SET offsets = EXCLUDED.offsets;

-- name: DeleteViewerReminder :execrows
DELETE FROM reminder_settings rs
USING birthdays b
WHERE rs.birthday_id = b.id AND b.id = sqlc.arg(birthday_id) AND rs.user_id = sqlc.arg(viewer_id)
  AND (b.owner_id = sqlc.arg(viewer_id)
       OR EXISTS (SELECT 1 FROM birthday_shares s WHERE s.birthday_id = b.id AND s.email = sqlc.arg(viewer_email)));

-- ---------------------------------------------------------------- gift ideas (viewer-scoped)

-- name: ListViewerGifts :many
-- The viewer's own ideas plus the shared ideas of other people, on a birthday the viewer can see.
SELECT g.id, g.text, g.shared, a.email AS author_email, (g.author_id = sqlc.arg(viewer_id))::boolean AS mine
FROM gift_ideas g
JOIN users a ON a.id = g.author_id
JOIN birthdays b ON b.id = g.birthday_id
WHERE b.id = sqlc.arg(birthday_id)
  AND (b.owner_id = sqlc.arg(viewer_id)
       OR EXISTS (SELECT 1 FROM birthday_shares s WHERE s.birthday_id = b.id AND s.email = sqlc.arg(viewer_email)))
  AND (g.author_id = sqlc.arg(viewer_id) OR g.shared)
ORDER BY g.id;

-- name: CountViewerGifts :one
SELECT count(*)::bigint FROM gift_ideas
WHERE birthday_id = sqlc.arg(birthday_id) AND author_id = sqlc.arg(viewer_id);

-- name: InsertViewerGift :one
INSERT INTO gift_ideas (birthday_id, author_id, text, shared)
SELECT b.id, sqlc.arg(viewer_id)::bigint, sqlc.arg(text)::varchar, sqlc.arg(shared)::boolean
FROM birthdays b
WHERE b.id = sqlc.arg(birthday_id)
  AND (b.owner_id = sqlc.arg(viewer_id)
       OR EXISTS (SELECT 1 FROM birthday_shares s WHERE s.birthday_id = b.id AND s.email = sqlc.arg(viewer_email)))
RETURNING id, text, shared;

-- name: GetOwnGiftBirthday :one
-- The birthday an idea hangs off, for its author only; the handler then re-checks the author can still see that birthday.
SELECT birthday_id FROM gift_ideas
WHERE id = sqlc.arg(gift_id) AND author_id = sqlc.arg(author_id);

-- name: UpdateOwnGiftShared :one
UPDATE gift_ideas
SET shared = sqlc.arg(shared)
WHERE id = sqlc.arg(gift_id) AND author_id = sqlc.arg(author_id)
RETURNING id, text, shared;

-- name: DeleteOwnGift :execrows
DELETE FROM gift_ideas WHERE id = sqlc.arg(gift_id) AND author_id = sqlc.arg(author_id);

-- ---------------------------------------------------------------- date notes (viewer-scoped, one per date and author)

-- name: UpsertViewerNote :one
-- Creates or replaces the viewer's one note on a birthday the viewer can see. A NULL shared keeps the stored value
-- (false on create). The Notes toggle is never consulted here.
WITH ins AS (
  INSERT INTO date_notes (birthday_id, author_id, text, shared)
  SELECT b.id, sqlc.arg(viewer_id)::bigint, sqlc.arg(text)::varchar, COALESCE(sqlc.narg(shared)::boolean, false)
  FROM birthdays b
  WHERE b.id = sqlc.arg(birthday_id)
    AND (b.owner_id = sqlc.arg(viewer_id)
         OR EXISTS (SELECT 1 FROM birthday_shares s WHERE s.birthday_id = b.id AND s.email = sqlc.arg(viewer_email)))
  ON CONFLICT (birthday_id, author_id) DO UPDATE
  SET text = EXCLUDED.text, shared = COALESCE(sqlc.narg(shared)::boolean, date_notes.shared), updated_at = now()
  RETURNING text, shared, updated_at
)
SELECT text, shared, updated_at FROM ins;

-- name: ListViewerNotes :many
-- The viewer's own note first, then the shared notes of other people ordered by author email, on a birthday the viewer
-- can see.
SELECT n.text, n.shared, a.email AS author_email, (n.author_id = sqlc.arg(viewer_id))::boolean AS mine, n.updated_at
FROM date_notes n
JOIN users a ON a.id = n.author_id
JOIN birthdays b ON b.id = n.birthday_id
WHERE b.id = sqlc.arg(birthday_id)
  AND (b.owner_id = sqlc.arg(viewer_id)
       OR EXISTS (SELECT 1 FROM birthday_shares s WHERE s.birthday_id = b.id AND s.email = sqlc.arg(viewer_email)))
  AND (n.author_id = sqlc.arg(viewer_id) OR n.shared)
ORDER BY (n.author_id = sqlc.arg(viewer_id)) DESC, a.email;

-- name: UpsertViewerSendHour :one
-- Creates or replaces the viewer's send-hour override on a birthday the viewer can see; no row (ErrNoRows) otherwise.
INSERT INTO date_send_hours (user_id, birthday_id, send_hour)
SELECT sqlc.arg(user_id)::bigint, b.id, sqlc.arg(send_hour)::smallint
FROM birthdays b
WHERE b.id = sqlc.arg(birthday_id)
  AND (b.owner_id = sqlc.arg(user_id)
       OR EXISTS (SELECT 1 FROM birthday_shares s WHERE s.birthday_id = b.id AND s.email = sqlc.arg(viewer_email)))
ON CONFLICT (user_id, birthday_id) DO UPDATE
SET send_hour = EXCLUDED.send_hour, updated_at = now()
RETURNING send_hour;

-- name: DeleteViewerSendHour :exec
DELETE FROM date_send_hours WHERE user_id = sqlc.arg(user_id) AND birthday_id = sqlc.arg(birthday_id);

-- name: DeleteOwnNote :exec
DELETE FROM date_notes
WHERE birthday_id = sqlc.arg(birthday_id) AND author_id = sqlc.arg(viewer_id);

-- name: DeleteSharedPersonNotes :exec
DELETE FROM date_notes n
USING birthdays b, users u
WHERE n.birthday_id = b.id AND b.id = sqlc.arg(birthday_id) AND b.owner_id = sqlc.arg(owner_id)
  AND n.author_id = u.id AND u.email = sqlc.arg(email);

-- name: DeleteOwnNotes :exec
DELETE FROM date_notes
WHERE birthday_id = sqlc.arg(birthday_id) AND author_id = sqlc.arg(viewer_id);

-- ---------------------------------------------------------------- notification destinations (owner-scoped)

-- name: ListDestinations :many
SELECT id, notifs_id, kind, label, hint, stale, fingerprint
FROM destinations
WHERE user_id = sqlc.arg(user_id)
ORDER BY id;

-- name: CountDestinations :one
SELECT count(*)::bigint FROM destinations WHERE user_id = sqlc.arg(user_id);

-- name: InsertDestination :one
INSERT INTO destinations (user_id, notifs_id, kind, label, hint, fingerprint)
VALUES (sqlc.arg(user_id), sqlc.arg(notifs_id), sqlc.arg(kind), sqlc.arg(label), sqlc.arg(hint), sqlc.narg(fingerprint))
RETURNING id, notifs_id, kind, label, hint, stale, fingerprint;

-- name: GetOwnDestination :one
SELECT id, notifs_id, kind, label, hint, stale, fingerprint
FROM destinations
WHERE id = sqlc.arg(destination_id) AND user_id = sqlc.arg(user_id);

-- name: GetOwnWebPushByFingerprint :one
SELECT id, notifs_id, kind, label, hint, stale, fingerprint
FROM destinations
WHERE user_id = sqlc.arg(user_id) AND kind = 'webpush' AND fingerprint = sqlc.arg(fingerprint)::text;

-- name: UpdateOwnWebPushDestination :one
-- Replace a device in place: only the caller's own webpush row (another user's id or a non-webpush row matches nothing).
UPDATE destinations
SET notifs_id = sqlc.arg(notifs_id), label = sqlc.arg(label), fingerprint = sqlc.arg(fingerprint)::text,
    hint = sqlc.arg(hint), stale = false
WHERE id = sqlc.arg(destination_id) AND user_id = sqlc.arg(user_id) AND kind = 'webpush'
RETURNING id, notifs_id, kind, label, hint, stale, fingerprint;

-- name: SetOwnDestinationStale :execrows
-- Compare-and-set on notifs_id: a replace that committed since the caller read the row changes nothing.
UPDATE destinations SET stale = sqlc.arg(stale)
WHERE id = sqlc.arg(destination_id) AND user_id = sqlc.arg(user_id) AND notifs_id = sqlc.arg(notifs_id);

-- name: DeleteOwnDestination :execrows
-- Compare-and-set on notifs_id, like SetOwnDestinationStale.
DELETE FROM destinations
WHERE id = sqlc.arg(destination_id) AND user_id = sqlc.arg(user_id) AND notifs_id = sqlc.arg(notifs_id);

-- ---------------------------------------------------------------- kinds (owner-scoped)
-- Built-ins are user_id NULL (ids 1 Birthday, 2 Anniversary, 3 Other kinds). Other kinds (3) is never listed.
-- A name clashes when any built-in name (Other kinds included) or one of the caller's customs matches it, case-insensitively.

-- name: ListKinds :many
SELECT k.id, k.name, (k.user_id IS NULL)::boolean AS built_in, k.tint,
       COALESCE(ks.gift_ideas, k.gift_ideas)::boolean AS gift_ideas, COALESCE(ks.notes, k.notes)::boolean AS notes,
       (SELECT count(*) FROM birthdays b WHERE b.owner_id = sqlc.arg(user_id)::bigint AND b.kind_id = k.id)::bigint AS date_count
FROM kinds k
LEFT JOIN kind_settings ks ON ks.user_id = sqlc.arg(user_id)::bigint AND ks.kind_id = k.id
WHERE (k.user_id IS NULL AND k.id <> 3) OR k.user_id = sqlc.arg(user_id)::bigint
ORDER BY (k.user_id IS NOT NULL), CASE WHEN k.user_id IS NULL THEN k.id END, lower(k.name), k.id;

-- name: GetKind :one
-- The caller's own custom kinds plus every built-in (Other kinds included; the handler decides what to do with it).
SELECT k.id, k.name, (k.user_id IS NULL)::boolean AS built_in, k.tint,
       COALESCE(ks.gift_ideas, k.gift_ideas)::boolean AS gift_ideas, COALESCE(ks.notes, k.notes)::boolean AS notes,
       (SELECT count(*) FROM birthdays b WHERE b.owner_id = sqlc.arg(user_id)::bigint AND b.kind_id = k.id)::bigint AS date_count
FROM kinds k
LEFT JOIN kind_settings ks ON ks.user_id = sqlc.arg(user_id)::bigint AND ks.kind_id = k.id
WHERE k.id = sqlc.arg(kind_id)::bigint AND (k.user_id IS NULL OR k.user_id = sqlc.arg(user_id)::bigint);

-- name: CountCustomKinds :one
SELECT count(*)::bigint FROM kinds WHERE user_id = sqlc.arg(user_id)::bigint;

-- name: InsertKind :one
-- Returns no row when the name clashes (the unique indexes stay as a backstop only).
INSERT INTO kinds (user_id, name, tint, gift_ideas, notes)
SELECT sqlc.arg(user_id)::bigint, sqlc.arg(name)::varchar, sqlc.arg(tint)::smallint,
       COALESCE(sqlc.narg(gift_ideas)::boolean, false), COALESCE(sqlc.narg(notes)::boolean, true)
WHERE NOT EXISTS (
  SELECT 1 FROM kinds k
  WHERE lower(k.name) = lower(sqlc.arg(name)::varchar) AND (k.user_id IS NULL OR k.user_id = sqlc.arg(user_id)::bigint))
RETURNING id, name, tint, gift_ideas, notes;

-- name: UpdateOwnedKind :one
-- A null name or tint is left unchanged. Returns no row for a name clash (never the row itself, so a case-only
-- self-rename succeeds) or when the kind is not the caller's own custom.
UPDATE kinds
SET name = COALESCE(sqlc.narg(name)::varchar, name),
    tint = COALESCE(sqlc.narg(tint)::smallint, tint),
    gift_ideas = COALESCE(sqlc.narg(gift_ideas)::boolean, gift_ideas),
    notes = COALESCE(sqlc.narg(notes)::boolean, notes)
WHERE id = sqlc.arg(kind_id)::bigint AND user_id = sqlc.arg(user_id)::bigint
  AND (sqlc.narg(name)::varchar IS NULL OR NOT EXISTS (
    SELECT 1 FROM kinds k
    WHERE lower(k.name) = lower(sqlc.narg(name)::varchar) AND (k.user_id IS NULL OR k.user_id = sqlc.arg(user_id)::bigint)
      AND k.id <> sqlc.arg(kind_id)::bigint))
RETURNING id, name, tint, gift_ideas, notes;

-- name: UpsertKindSettings :exec
-- One person's overrides of a built-in kind (1 or 2). A null toggle leaves that column as it was.
INSERT INTO kind_settings (user_id, kind_id, gift_ideas, notes)
VALUES (sqlc.arg(user_id)::bigint, sqlc.arg(kind_id)::bigint, sqlc.narg(gift_ideas)::boolean, sqlc.narg(notes)::boolean)
ON CONFLICT (user_id, kind_id) DO UPDATE
SET gift_ideas = COALESCE(EXCLUDED.gift_ideas, kind_settings.gift_ideas),
    notes = COALESCE(EXCLUDED.notes, kind_settings.notes);

-- name: DeleteOwnedKind :execrows
DELETE FROM kinds WHERE id = sqlc.arg(kind_id)::bigint AND user_id = sqlc.arg(user_id)::bigint;

-- name: ReassignKindDates :execrows
UPDATE birthdays SET kind_id = sqlc.arg(target_kind_id)::bigint
WHERE owner_id = sqlc.arg(owner_id)::bigint AND kind_id = sqlc.arg(old_kind_id)::bigint;

-- name: CountKindDates :one
SELECT count(*)::bigint FROM birthdays WHERE owner_id = sqlc.arg(owner_id)::bigint AND kind_id = sqlc.arg(kind_id)::bigint;

-- name: ListViewerAccessForIds :many
-- Which of the ids the viewer can see (owner, or shared with their email) and whether each is theirs. An id with no
-- access and an id that does not exist both return no row.
SELECT b.id, (b.owner_id = sqlc.arg(viewer_id)::bigint)::boolean AS is_mine
FROM birthdays b
WHERE b.id = ANY(sqlc.arg(ids)::bigint[])
  AND (b.owner_id = sqlc.arg(viewer_id)::bigint
       OR EXISTS (SELECT 1 FROM birthday_shares s WHERE s.birthday_id = b.id AND s.email = sqlc.arg(viewer_email)::text))
ORDER BY b.id;

-- name: SetOwnedBirthdaysKind :execrows
-- Counts every matched row, including one already at the target kind.
UPDATE birthdays SET kind_id = sqlc.arg(target_kind_id)::bigint, updated_at = now()
WHERE owner_id = sqlc.arg(owner_id)::bigint AND id = ANY(sqlc.arg(ids)::bigint[]);

-- ---------------------------------------------------------------- re-files and routing rules (viewer-scoped)
-- Every query is keyed by the caller's users.id. destination_ids are local destinations.id values with no foreign key.

-- name: UpsertKindOverride :exec
INSERT INTO kind_overrides (user_id, birthday_id, kind_id)
VALUES (sqlc.arg(user_id), sqlc.arg(birthday_id), sqlc.arg(kind_id))
ON CONFLICT (user_id, birthday_id) DO UPDATE SET kind_id = EXCLUDED.kind_id;

-- name: DeleteKindOverride :exec
DELETE FROM kind_overrides WHERE user_id = sqlc.arg(user_id) AND birthday_id = sqlc.arg(birthday_id);

-- name: RepointKindOverrides :exec
UPDATE kind_overrides SET kind_id = sqlc.arg(to_kind)::bigint
WHERE user_id = sqlc.arg(user_id) AND kind_id = sqlc.arg(from_kind)::bigint;

-- name: DeleteKindOverridesForKind :exec
DELETE FROM kind_overrides WHERE user_id = sqlc.arg(user_id) AND kind_id = sqlc.arg(kind_id);

-- name: DeleteRecipientKindOverride :exec
-- The re-file of the recipient with this email on one date (an unshare or a recipient's self-removal).
DELETE FROM kind_overrides ko
USING users u
WHERE ko.user_id = u.id AND u.email = sqlc.arg(email) AND ko.birthday_id = sqlc.arg(birthday_id);

-- name: DeleteRecipientSendHour :exec
-- The per-date send-hour override of the recipient with this email on one date.
DELETE FROM date_send_hours dh
USING users u
WHERE dh.user_id = u.id AND u.email = sqlc.arg(email) AND dh.birthday_id = sqlc.arg(birthday_id);

-- name: DeleteRecipientDateRoute :exec
-- The date rule of the recipient with this email on one date.
DELETE FROM date_routes dr
USING users u
WHERE dr.user_id = u.id AND u.email = sqlc.arg(email) AND dr.birthday_id = sqlc.arg(birthday_id);

-- name: UpsertKindRoute :exec
INSERT INTO kind_routes (user_id, kind_id, ntfy, destination_ids)
VALUES (sqlc.arg(user_id), sqlc.arg(kind_id), sqlc.arg(ntfy), sqlc.arg(destination_ids)::bigint[])
ON CONFLICT (user_id, kind_id) DO UPDATE
SET ntfy = EXCLUDED.ntfy, destination_ids = EXCLUDED.destination_ids, updated_at = now();

-- name: DeleteKindRoute :exec
DELETE FROM kind_routes WHERE user_id = sqlc.arg(user_id) AND kind_id = sqlc.arg(kind_id);

-- name: ListKindRoutes :many
SELECT kind_id, ntfy, destination_ids FROM kind_routes WHERE user_id = sqlc.arg(user_id) ORDER BY kind_id;

-- name: UpsertDateRoute :exec
INSERT INTO date_routes (user_id, birthday_id, ntfy, destination_ids)
VALUES (sqlc.arg(user_id), sqlc.arg(birthday_id), sqlc.arg(ntfy), sqlc.arg(destination_ids)::bigint[])
ON CONFLICT (user_id, birthday_id) DO UPDATE
SET ntfy = EXCLUDED.ntfy, destination_ids = EXCLUDED.destination_ids, updated_at = now();

-- name: DeleteDateRoute :exec
DELETE FROM date_routes WHERE user_id = sqlc.arg(user_id) AND birthday_id = sqlc.arg(birthday_id);

-- name: ListDateRoutes :many
-- Only dates the user can still view (owner, or a share row for their email).
SELECT dr.birthday_id, dr.ntfy, dr.destination_ids
FROM date_routes dr
JOIN birthdays b ON b.id = dr.birthday_id
WHERE dr.user_id = sqlc.arg(user_id)::bigint
  AND (b.owner_id = sqlc.arg(user_id)::bigint
       OR EXISTS (SELECT 1 FROM birthday_shares s WHERE s.birthday_id = b.id AND s.email = sqlc.arg(viewer_email)::text))
ORDER BY dr.birthday_id;

-- name: ListReminderRules :many
-- The rules that could apply to one reminder: the viewer's date rule for the birthday and their kind rule for the
-- viewer-effective kind (at most one of each).
SELECT 'date'::text AS source, dr.ntfy, dr.destination_ids
FROM date_routes dr
WHERE dr.user_id = sqlc.arg(user_id)::bigint AND dr.birthday_id = sqlc.arg(birthday_id)::bigint
UNION ALL
SELECT 'kind'::text AS source, kr.ntfy, kr.destination_ids
FROM kind_routes kr
WHERE kr.user_id = sqlc.arg(user_id)::bigint AND kr.kind_id = sqlc.arg(kind_id)::bigint;

-- name: CountOwnDestinationsByIds :one
-- How many of the (distinct) ids are the caller's own destinations rows.
SELECT count(*)::bigint FROM destinations WHERE user_id = sqlc.arg(user_id)::bigint AND id = ANY(sqlc.arg(ids)::bigint[]);

-- name: ListOwnTopicKinds :many
-- The kinds that need an own-topic channel: a kind rule with ntfy 'own', or the viewer-effective kind (same CASE as the
-- viewer queries, override first) of a viewable date with a date rule ntfy 'own'. Order: Birthday, Anniversary, the
-- caller's custom kinds by lower(name), Other kinds last.
SELECT k.id, k.name
FROM kinds k
WHERE EXISTS (SELECT 1 FROM kind_routes kr WHERE kr.user_id = sqlc.arg(user_id)::bigint AND kr.kind_id = k.id AND kr.ntfy = 'own')
   OR EXISTS (
     SELECT 1
     FROM date_routes dr
     JOIN birthdays b ON b.id = dr.birthday_id
     JOIN kinds sk ON sk.id = b.kind_id
     LEFT JOIN kind_overrides ko ON ko.birthday_id = b.id AND ko.user_id = sqlc.arg(user_id)::bigint
     LEFT JOIN kinds vk ON vk.user_id = sqlc.arg(user_id)::bigint AND lower(vk.name) = lower(sk.name)
                       AND sk.user_id IS NOT NULL AND b.owner_id <> sqlc.arg(user_id)::bigint
     WHERE dr.user_id = sqlc.arg(user_id)::bigint AND dr.ntfy = 'own'
       AND (b.owner_id = sqlc.arg(user_id)::bigint
            OR EXISTS (SELECT 1 FROM birthday_shares s WHERE s.birthday_id = b.id AND s.email = sqlc.arg(viewer_email)::text))
       AND k.id = CASE WHEN b.owner_id = sqlc.arg(user_id)::bigint THEN sk.id
                       WHEN ko.kind_id IS NOT NULL THEN ko.kind_id
                       WHEN sk.user_id IS NULL THEN sk.id
                       WHEN vk.id IS NOT NULL THEN vk.id ELSE 3 END)
ORDER BY CASE WHEN k.id IN (1, 2) THEN 0 WHEN k.id = 3 THEN 2 ELSE 1 END,
         CASE WHEN k.id IN (1, 2) THEN k.id END, lower(k.name), k.id;

-- ---------------------------------------------------------------- jobs

-- name: InsertJobRun :execrows
INSERT INTO job_runs (idempotency_key, job)
VALUES ($1, $2)
ON CONFLICT DO NOTHING;

-- name: ListReminderCandidates :many
-- Every reminder setting with the birthday's date; the scan applies the date rules in Go.
-- Pre-filter: keep a viewer only when they can receive something (a non-stale destination or an ntfy id) or hold a
-- rule that applies to this very date (its date rule, or the kind rule for the viewer-effective kind; same CASE as
-- GetViewerBirthday).
SELECT rs.birthday_id, rs.user_id, rs.offsets, b.month, b.day, b.year, b.yearly,
       u.time_zone, COALESCE(dh.send_hour, u.send_hour)::smallint AS send_hour
FROM reminder_settings rs
JOIN birthdays b ON b.id = rs.birthday_id
JOIN users u ON u.id = rs.user_id
LEFT JOIN date_send_hours dh ON dh.user_id = rs.user_id AND dh.birthday_id = rs.birthday_id
JOIN kinds sk ON sk.id = b.kind_id
LEFT JOIN kinds vk ON vk.user_id = rs.user_id AND lower(vk.name) = lower(sk.name)
                  AND sk.user_id IS NOT NULL AND b.owner_id <> rs.user_id
LEFT JOIN kind_overrides ko ON ko.birthday_id = b.id AND ko.user_id = rs.user_id
WHERE EXISTS (SELECT 1 FROM destinations d WHERE d.user_id = rs.user_id AND NOT d.stale)
   OR COALESCE(u.ntfy_user_id, '') <> ''
   OR EXISTS (SELECT 1 FROM date_routes dr WHERE dr.user_id = rs.user_id AND dr.birthday_id = rs.birthday_id)
   OR EXISTS (SELECT 1 FROM kind_routes kr WHERE kr.user_id = rs.user_id
              AND kr.kind_id = CASE WHEN b.owner_id = rs.user_id THEN sk.id
                                    WHEN ko.kind_id IS NOT NULL THEN ko.kind_id
                                    WHEN sk.user_id IS NULL THEN sk.id
                                    WHEN vk.id IS NOT NULL THEN vk.id ELSE 3 END)
ORDER BY rs.birthday_id, rs.user_id;

-- name: ListRemindersSentSince :many
SELECT birthday_id, user_id, occurrence, offset_days
FROM reminders_sent
WHERE occurrence >= sqlc.arg(since)::date;

-- name: GetReminderContext :one
-- The send job's re-read: the birthday, the person, whether they still have access and their current offsets.
-- kind_id and kind_name are the viewer-effective kind (same CASE as GetViewerBirthday), not the owner's stored kind.
SELECT b.name, b.month, b.day, b.year, b.yearly, ek.id AS kind_id, ek.name AS kind_name, u.email, u.ntfy_user_id,
       COALESCE(rs.offsets, ARRAY[]::smallint[])::smallint[] AS offsets,
       (b.owner_id = u.id OR EXISTS (SELECT 1 FROM birthday_shares s WHERE s.birthday_id = b.id AND s.email = u.email))::boolean AS has_access,
       u.time_zone, COALESCE(dh.send_hour, u.send_hour)::smallint AS send_hour, u.default_ntfy
FROM birthdays b
JOIN users u ON u.id = sqlc.arg(user_id)
JOIN kinds sk ON sk.id = b.kind_id
LEFT JOIN kinds vk ON vk.user_id = u.id AND lower(vk.name) = lower(sk.name)
                  AND sk.user_id IS NOT NULL AND b.owner_id <> u.id
LEFT JOIN kind_overrides ko ON ko.birthday_id = b.id AND ko.user_id = u.id
JOIN kinds ek ON ek.id = CASE WHEN b.owner_id = u.id THEN sk.id
                              WHEN ko.kind_id IS NOT NULL THEN ko.kind_id
                              WHEN sk.user_id IS NULL THEN sk.id
                              WHEN vk.id IS NOT NULL THEN vk.id ELSE 3 END
LEFT JOIN reminder_settings rs ON rs.birthday_id = b.id AND rs.user_id = u.id
LEFT JOIN date_send_hours dh ON dh.user_id = u.id AND dh.birthday_id = b.id
WHERE b.id = sqlc.arg(birthday_id);

-- name: InsertReminderSent :execrows
INSERT INTO reminders_sent (birthday_id, user_id, occurrence, offset_days, outcome, at)
VALUES (sqlc.arg(birthday_id), sqlc.arg(user_id), sqlc.arg(occurrence), sqlc.arg(offset_days), sqlc.arg(outcome)::text,
        CASE WHEN sqlc.arg(outcome)::text = 'sent' THEN now() END)
ON CONFLICT DO NOTHING;

-- ---------------------------------------------------------------- send copies

-- name: GetUserIDByEmail :one
-- Read-only lookup (UpsertUser would create the row).
SELECT id FROM users WHERE email = sqlc.arg(email)::text;

-- name: SearchRecipientsByEmailPrefix :many
-- SearchUsersByEmailPrefix without the share clause: same range operators and COLLATE "C".
SELECT u.email FROM users u
WHERE u.email ~>=~ sqlc.arg(prefix)::text
  AND u.email ~<~ sqlc.arg(upper)::text
  AND u.id <> sqlc.arg(viewer_id)::bigint
ORDER BY u.email COLLATE "C"
LIMIT sqlc.arg(max_rows);

-- name: LockOwnedBirthdaysForSend :many
-- Ascending id order, so two sends over overlapping ids lock in the same order.
SELECT id, link_group_id FROM birthdays
WHERE owner_id = sqlc.arg(owner_id)::bigint AND id = ANY(sqlc.arg(ids)::bigint[])
ORDER BY id
FOR UPDATE;

-- name: ListUserLinkGroups :many
-- The groups (out of the given ones) the user already has a date in.
SELECT DISTINCT link_group_id::bigint AS link_group_id FROM birthdays
WHERE owner_id = sqlc.arg(user_id)::bigint AND link_group_id = ANY(sqlc.arg(groups)::bigint[]);

-- name: InsertLinkGroup :one
INSERT INTO link_groups DEFAULT VALUES RETURNING id;

-- name: SetBirthdayLinkGroup :execrows
-- Does not touch updated_at: joining a group is not an edit.
UPDATE birthdays SET link_group_id = sqlc.arg(link_group_id)::bigint
WHERE id = sqlc.arg(birthday_id)::bigint AND owner_id = sqlc.arg(owner_id)::bigint AND link_group_id IS NULL;

-- name: CountPendingSent :one
SELECT (count(*) FILTER (WHERE recipient_id = sqlc.arg(recipient_id)::bigint))::bigint AS pair,
       count(*)::bigint AS total
FROM send_batches WHERE sender_id = sqlc.arg(sender_id)::bigint;

-- name: InsertSendBatch :one
INSERT INTO send_batches (sender_id, recipient_id, link)
VALUES (sqlc.arg(sender_id)::bigint, sqlc.arg(recipient_id)::bigint, sqlc.arg(link)::boolean)
RETURNING id;

-- name: InsertSendBatchItems :execrows
-- Snapshots the owner's stored kind name (kinds have NO ACTION FKs, so the item holds text, not an id).
INSERT INTO send_batch_items (batch_id, source_birthday_id, link_group_id, name, month, day, year, yearly, kind_name)
SELECT sqlc.arg(batch_id)::bigint, b.id, CASE WHEN sqlc.arg(link)::boolean THEN b.link_group_id END,
       b.name, b.month, b.day, b.year, b.yearly, k.name
FROM birthdays b
JOIN kinds k ON k.id = b.kind_id
WHERE b.owner_id = sqlc.arg(owner_id)::bigint AND b.id = ANY(sqlc.arg(ids)::bigint[]);

-- name: ListSentBatches :many
SELECT sb.id, u.email AS recipient_email, sb.link, sb.created_at,
       (SELECT count(*) FROM send_batch_items i WHERE i.batch_id = sb.id)::bigint AS item_count
FROM send_batches sb
JOIN users u ON u.id = sb.recipient_id
WHERE sb.sender_id = sqlc.arg(sender_id)::bigint
ORDER BY sb.created_at DESC, sb.id DESC;

-- name: DeleteSentBatch :execrows
-- The DELETE takes the batch row lock; items cascade.
DELETE FROM send_batches WHERE id = sqlc.arg(batch_id)::bigint AND sender_id = sqlc.arg(sender_id)::bigint;

-- name: DeleteExpiredSendBatches :execrows
-- The expire-pending sweep: a batch still exists only while pending, and one created at or before the cutoff is expired
-- (exactly 30 days old goes, the cutoff is a parameter so the job clock controls it). Items cascade; link groups stay.
-- Postgres DELETE has no SKIP LOCKED, so the MATERIALIZED CTE (evaluated once) takes the row locks and skips any batch an
-- accept, decline or Cancel is holding; the next run removes it if that answer rolls back.
WITH expired AS MATERIALIZED (
    SELECT id FROM send_batches
    WHERE created_at <= sqlc.arg(cutoff)::timestamptz
    ORDER BY id
    FOR UPDATE SKIP LOCKED
)
DELETE FROM send_batches
WHERE id IN (SELECT id FROM expired);

-- ---------------------------------------------------------------- link groups: linked items (owner-gated reads)

-- name: ListLinkedNotes :many
-- The shared notes of the other members of the viewer's copy's link group, one per author (their newest), hidden when
-- either side cut the other. No row (so no results) for a non-owner or an ungrouped date.
SELECT DISTINCT ON (n.author_id) n.text, a.email AS author_email, n.updated_at
FROM birthdays vb
JOIN birthdays nb ON nb.link_group_id = vb.link_group_id
JOIN date_notes n ON n.birthday_id = nb.id AND n.author_id = nb.owner_id
JOIN users a ON a.id = n.author_id
WHERE vb.id = sqlc.arg(birthday_id)::bigint AND vb.owner_id = sqlc.arg(viewer_id)::bigint AND vb.link_group_id IS NOT NULL
  AND n.author_id <> sqlc.arg(viewer_id)::bigint
  AND n.shared
  AND NOT EXISTS (SELECT 1 FROM link_cuts c WHERE c.group_id = vb.link_group_id
                  AND ((c.cutter_id = sqlc.arg(viewer_id)::bigint AND c.target_id = n.author_id)
                    OR (c.cutter_id = n.author_id AND c.target_id = sqlc.arg(viewer_id)::bigint)))
ORDER BY n.author_id, n.updated_at DESC, n.birthday_id DESC;

-- name: ListLinkedGifts :many
-- The shared gift ideas the other group members wrote on their own copies, under the same group and cut rules.
SELECT g.id, g.text, a.email AS author_email
FROM birthdays vb
JOIN birthdays nb ON nb.link_group_id = vb.link_group_id
JOIN gift_ideas g ON g.birthday_id = nb.id AND g.author_id = nb.owner_id
JOIN users a ON a.id = g.author_id
WHERE vb.id = sqlc.arg(birthday_id)::bigint AND vb.owner_id = sqlc.arg(viewer_id)::bigint AND vb.link_group_id IS NOT NULL
  AND g.author_id <> sqlc.arg(viewer_id)::bigint
  AND g.shared
  AND NOT EXISTS (SELECT 1 FROM link_cuts c WHERE c.group_id = vb.link_group_id
                  AND ((c.cutter_id = sqlc.arg(viewer_id)::bigint AND c.target_id = g.author_id)
                    OR (c.cutter_id = g.author_id AND c.target_id = sqlc.arg(viewer_id)::bigint)))
ORDER BY g.id;

-- name: ListLinkedWith :many
-- The other people holding a date in the viewer's copy's group: i_cut is the viewer's own cut, sharing is true when
-- neither side cut the other.
SELECT u.email,
       EXISTS (SELECT 1 FROM link_cuts c WHERE c.group_id = vb.link_group_id
               AND c.cutter_id = sqlc.arg(viewer_id)::bigint AND c.target_id = u.id) AS i_cut,
       NOT EXISTS (SELECT 1 FROM link_cuts c WHERE c.group_id = vb.link_group_id
                   AND ((c.cutter_id = sqlc.arg(viewer_id)::bigint AND c.target_id = u.id)
                     OR (c.cutter_id = u.id AND c.target_id = sqlc.arg(viewer_id)::bigint))) AS sharing
FROM birthdays vb
JOIN users u ON u.id IN (SELECT nb.owner_id FROM birthdays nb WHERE nb.link_group_id = vb.link_group_id)
WHERE vb.id = sqlc.arg(birthday_id)::bigint AND vb.owner_id = sqlc.arg(viewer_id)::bigint AND vb.link_group_id IS NOT NULL
  AND u.id <> sqlc.arg(viewer_id)::bigint
ORDER BY u.email;

-- ---------------------------------------------------------------- send copies: recipient side

-- name: ListIncomingBatches :many
-- The recipient's pending batches, newest first, with the sender email.
SELECT sb.id, su.email AS sender_email, sb.link, sb.created_at
FROM send_batches sb
JOIN users su ON su.id = sb.sender_id
WHERE sb.recipient_id = sqlc.arg(recipient_id)::bigint
ORDER BY sb.created_at DESC, sb.id DESC;

-- name: ListIncomingItems :many
-- Every item of the recipient's batches, grouped by batch in Go.
SELECT i.id, i.batch_id, i.name, i.month, i.day, i.year, i.yearly, i.kind_name
FROM send_batch_items i
JOIN send_batches sb ON sb.id = i.batch_id
WHERE sb.recipient_id = sqlc.arg(recipient_id)::bigint
ORDER BY i.batch_id, i.id;

-- name: LockIncomingBatch :one
-- No row for a missing, answered, cancelled or another recipient's batch.
SELECT id, sender_id, link FROM send_batches
WHERE id = sqlc.arg(batch_id)::bigint AND recipient_id = sqlc.arg(recipient_id)::bigint
FOR UPDATE;

-- name: ListBatchItems :many
-- A batch's item ids and snapshot groups, ascending id.
SELECT id, link_group_id FROM send_batch_items WHERE batch_id = sqlc.arg(batch_id)::bigint ORDER BY id;

-- name: InsertBirthdayCopies :many
-- Owned copies of the selected items: kind by case-insensitive name among built-ins and the owner's customs, else Other (3);
-- the group is kept only when it is in joinable.
INSERT INTO birthdays (owner_id, name, month, day, year, yearly, kind_id, link_group_id)
SELECT sqlc.arg(owner_id)::bigint, i.name, i.month, i.day, i.year, i.yearly,
       COALESCE((SELECT k.id FROM kinds k WHERE lower(k.name) = lower(i.kind_name)
                   AND (k.user_id IS NULL OR k.user_id = sqlc.arg(owner_id)::bigint)
                 ORDER BY k.user_id NULLS FIRST LIMIT 1), 3),
       CASE WHEN i.link_group_id = ANY(sqlc.arg(joinable)::bigint[]) THEN i.link_group_id END
FROM send_batch_items i
WHERE i.batch_id = sqlc.arg(batch_id)::bigint AND i.id = ANY(sqlc.arg(item_ids)::bigint[])
ORDER BY i.id
RETURNING id;

-- name: InsertCopyReminders :execrows
-- One reminder_settings row per owned copy.
INSERT INTO reminder_settings (birthday_id, user_id, offsets)
SELECT b.id, sqlc.arg(user_id)::bigint, sqlc.arg(offsets)::smallint[]
FROM birthdays b
WHERE b.owner_id = sqlc.arg(user_id)::bigint AND b.id = ANY(sqlc.arg(ids)::bigint[]);

-- name: DeleteIncomingBatch :execrows
-- Accept and decline both end here; the items cascade.
DELETE FROM send_batches WHERE id = sqlc.arg(batch_id)::bigint AND recipient_id = sqlc.arg(recipient_id)::bigint;

-- name: GetNotifyBatchContext :one
-- What the notify-batch job needs; no row once the batch is answered or cancelled.
SELECT sb.recipient_id, ru.email AS recipient_email, ru.ntfy_user_id, ru.default_ntfy, su.email AS sender_email,
       (SELECT count(*) FROM send_batch_items i WHERE i.batch_id = sb.id)::bigint AS item_count
FROM send_batches sb
JOIN users ru ON ru.id = sb.recipient_id
JOIN users su ON su.id = sb.sender_id
WHERE sb.id = sqlc.arg(batch_id)::bigint;

-- ---------------------------------------------------------------- link groups: cut, Unlink and last-copy cleanup (write paths)

-- name: LockOwnedBirthdayGroup :one
-- The owner's date row FOR UPDATE with its group read under the lock (taken after LockUserNoKey).
SELECT id, link_group_id FROM birthdays WHERE id = sqlc.arg(birthday_id)::bigint AND owner_id = sqlc.arg(owner_id)::bigint FOR UPDATE;

-- name: GetOwnedBirthdayLinkGroup :one
-- No row lock: read under the owner's user lock, which every link_group_id writer also takes.
SELECT link_group_id FROM birthdays WHERE id = sqlc.arg(birthday_id)::bigint AND owner_id = sqlc.arg(owner_id)::bigint;

-- name: ClearBirthdayLinkGroup :execrows
-- Does not touch updated_at: leaving a group is not an edit (mirrors SetBirthdayLinkGroup).
UPDATE birthdays SET link_group_id = NULL
WHERE id = sqlc.arg(birthday_id)::bigint AND owner_id = sqlc.arg(owner_id)::bigint AND link_group_id IS NOT NULL;

-- name: InsertLinkCut :exec
INSERT INTO link_cuts (group_id, cutter_id, target_id)
VALUES (sqlc.arg(group_id)::bigint, sqlc.arg(cutter_id)::bigint, sqlc.arg(target_id)::bigint)
ON CONFLICT DO NOTHING;

-- name: DeleteLinkCut :execrows
DELETE FROM link_cuts
WHERE group_id = sqlc.arg(group_id)::bigint AND cutter_id = sqlc.arg(cutter_id)::bigint AND target_id = sqlc.arg(target_id)::bigint;

-- name: DeleteUserGroupCuts :execrows
-- Every cut in the group where the user is the cutter or the target (their last copy left the group).
DELETE FROM link_cuts
WHERE group_id = sqlc.arg(group_id)::bigint AND (cutter_id = sqlc.arg(user_id)::bigint OR target_id = sqlc.arg(user_id)::bigint);
