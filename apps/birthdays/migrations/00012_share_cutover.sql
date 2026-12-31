-- +goose Up
-- Share cutover: every live birthday_shares row whose recipient has signed in becomes the recipient's own copy in the
-- original's link group (their reminders, notes, gift ideas, route and send hour move onto it), every touched user is
-- flagged for a one-time notice, and all share rows are deleted. Rollback past this release is forward-fix only, like
-- 00004-00011: Down drops the two new columns and restores nothing (no share row, copy or move is undone).
-- The block between the cutover markers is one statement, re-runnable on a migrated database (test_image.sh extracts it
-- by the marker lines and runs it on its own). It locks users rows, then the original date rows (both ascending id), then
-- birthday_shares, all until commit (goose runs this file in one transaction), so affected users' old-app writes wait for
-- the commit. birthday_shares comes last because both old share handlers hold the date row while they write that table.
-- Narrow deadlocks stay possible: an unshare in flight (handleDeleteShare) holds its date row and then needs users
-- (DeleteSharedPersonReminders ... USING users) while this block holds users and wants that date row; a single-statement
-- insert with foreign keys to both a shared date and a user (the reminder scan's reminders_sent insert) has the same
-- shape. Postgres aborts one of the two; if it aborts this migration nothing is converted, startup fails and the deploy
-- is rerun. A share inserted by an old-app request that was waiting on these locks lands after the commit: it is not
-- converted and not deleted.
ALTER TABLE users
    ADD COLUMN cutover_notice text NULL
        CONSTRAINT users_cutover_notice_check CHECK (cutover_notice IN ('owner', 'recipient', 'both')),
    ADD COLUMN cutover_dropped boolean NOT NULL DEFAULT false;

-- +goose StatementBegin
-- cutover:begin
DO $$
DECLARE
    v_row       record;
    v_group     bigint;
    v_kind      bigint;
    v_copy      bigint;
    v_converted bigint;
    v_dropped   bigint;
    v_self      bigint;
    v_over      bigint;
BEGIN
    PERFORM 1 FROM users WHERE id IN (
        SELECT b.owner_id FROM birthday_shares s JOIN birthdays b ON b.id = s.birthday_id
        UNION
        SELECT r.id FROM birthday_shares s JOIN users r ON r.email = s.email
    ) ORDER BY id FOR UPDATE;
    PERFORM 1 FROM birthdays WHERE id IN (SELECT birthday_id FROM birthday_shares) ORDER BY id FOR UPDATE;
    LOCK TABLE birthday_shares IN EXCLUSIVE MODE;

    CREATE TEMP TABLE cutover_conv (
        birthday_id  bigint NOT NULL,
        owner_id     bigint NOT NULL,
        recipient_id bigint NOT NULL
    ) ON COMMIT DROP;

    FOR v_row IN
        SELECT s.birthday_id AS bid, b.owner_id AS owner_id, b.name AS name, b.month AS month, b.day AS day,
               b.year AS year, b.yearly AS yearly, b.kind_id AS skind, r.id AS rid
        FROM birthday_shares s
        JOIN birthdays b ON b.id = s.birthday_id
        JOIN users r ON r.email = s.email
        WHERE r.id <> b.owner_id
        ORDER BY s.birthday_id, r.id
    LOOP
        SELECT link_group_id INTO v_group FROM birthdays WHERE id = v_row.bid;
        IF v_group IS NULL THEN
            INSERT INTO link_groups DEFAULT VALUES RETURNING id INTO v_group;
            UPDATE birthdays SET link_group_id = v_group WHERE id = v_row.bid;
        END IF;

        -- The recipient's viewer-effective kind: the same CASE as GetViewerBirthday.
        SELECT CASE WHEN ko.kind_id IS NOT NULL THEN ko.kind_id
                    WHEN sk.user_id IS NULL THEN sk.id
                    WHEN vk.id IS NOT NULL THEN vk.id
                    ELSE 3 END
        INTO v_kind
        FROM kinds sk
        LEFT JOIN kinds vk ON vk.user_id = v_row.rid AND lower(vk.name) = lower(sk.name) AND sk.user_id IS NOT NULL
        LEFT JOIN kind_overrides ko ON ko.birthday_id = v_row.bid AND ko.user_id = v_row.rid
        WHERE sk.id = v_row.skind;

        INSERT INTO birthdays (owner_id, name, month, day, year, yearly, kind_id, link_group_id)
        VALUES (v_row.rid, v_row.name, v_row.month, v_row.day, v_row.year, v_row.yearly, v_kind, v_group)
        RETURNING id INTO v_copy;

        UPDATE reminder_settings SET birthday_id = v_copy WHERE birthday_id = v_row.bid AND user_id = v_row.rid;
        UPDATE reminders_sent SET birthday_id = v_copy WHERE birthday_id = v_row.bid AND user_id = v_row.rid;
        UPDATE gift_ideas SET birthday_id = v_copy WHERE birthday_id = v_row.bid AND author_id = v_row.rid;
        UPDATE date_notes SET birthday_id = v_copy WHERE birthday_id = v_row.bid AND author_id = v_row.rid;
        UPDATE date_routes SET birthday_id = v_copy WHERE birthday_id = v_row.bid AND user_id = v_row.rid;
        UPDATE date_send_hours SET birthday_id = v_copy WHERE birthday_id = v_row.bid AND user_id = v_row.rid;
        DELETE FROM kind_overrides WHERE birthday_id = v_row.bid AND user_id = v_row.rid;

        INSERT INTO cutover_conv (birthday_id, owner_id, recipient_id) VALUES (v_row.bid, v_row.owner_id, v_row.rid);
    END LOOP;

    SELECT count(*) INTO v_converted FROM cutover_conv;
    SELECT count(*) INTO v_dropped FROM birthday_shares s
        WHERE NOT EXISTS (SELECT 1 FROM users r WHERE r.email = s.email);
    SELECT count(*) INTO v_self FROM birthday_shares s
        JOIN birthdays b ON b.id = s.birthday_id JOIN users r ON r.email = s.email
        WHERE r.id = b.owner_id;

    UPDATE users u SET cutover_notice = f.notice
    FROM (
        SELECT x.uid,
               CASE WHEN bool_or(x.is_owner) AND bool_or(x.is_recipient) THEN 'both'
                    WHEN bool_or(x.is_owner) THEN 'owner'
                    ELSE 'recipient' END AS notice
        FROM (
            SELECT owner_id AS uid, true AS is_owner, false AS is_recipient FROM cutover_conv
            UNION ALL
            SELECT recipient_id, false, true FROM cutover_conv
            UNION ALL
            SELECT b.owner_id, true, false
            FROM birthday_shares s JOIN birthdays b ON b.id = s.birthday_id
            WHERE NOT EXISTS (SELECT 1 FROM users r WHERE r.email = s.email)
        ) x
        GROUP BY x.uid
    ) f
    WHERE u.id = f.uid;

    UPDATE users SET cutover_dropped = true WHERE id IN (
        SELECT b.owner_id FROM birthday_shares s JOIN birthdays b ON b.id = s.birthday_id
        WHERE NOT EXISTS (SELECT 1 FROM users r WHERE r.email = s.email)
    );

    DELETE FROM birthday_shares;

    SELECT count(*) INTO v_over FROM (
        SELECT owner_id FROM birthdays GROUP BY owner_id HAVING count(*) > 500
    ) o;
    RAISE NOTICE 'share cutover: converted=% dropped_never_signed_in=% dropped_self=% users_over_500=%',
        v_converted, v_dropped, v_self, v_over;
END
$$;
-- cutover:end
-- +goose StatementEnd

-- +goose Down
-- Forward-fix only: the platform never runs Down on rollback. Dropping the columns restores no share row or copy.
ALTER TABLE users DROP COLUMN cutover_dropped, DROP COLUMN cutover_notice;
