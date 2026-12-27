-- +goose Up
-- Send copies: pending send batches with snapshotted items, link groups and per-user link cuts. Expand-only: four new
-- tables plus one nullable column and a partial index on birthdays, so the previous app version's queries are unaffected.
-- Rollback past this release is forward-fix only, like 00004-00008: Down drops everything and loses every pending send,
-- link group and cut.
-- Items snapshot the kind NAME as text (kinds have NO ACTION FKs: a kind delete must never leave a date kindless), and
-- copy birthdays' three date CHECKs so accept can always insert the snapshot. source_birthday_id is SET NULL so deleting
-- a date never fails because a pending item points at it.
CREATE TABLE link_groups (
    id         bigserial PRIMARY KEY,
    created_at timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE birthdays ADD COLUMN link_group_id bigint NULL REFERENCES link_groups (id);
CREATE INDEX birthdays_link_group_idx ON birthdays (link_group_id) WHERE link_group_id IS NOT NULL;

CREATE TABLE send_batches (
    id           bigserial PRIMARY KEY,
    sender_id    bigint NOT NULL REFERENCES users (id) ON DELETE CASCADE,
    recipient_id bigint NOT NULL REFERENCES users (id) ON DELETE CASCADE,
    link         boolean NOT NULL,
    created_at   timestamptz NOT NULL DEFAULT now(),
    CONSTRAINT send_batches_not_self CHECK (sender_id <> recipient_id)
);
CREATE INDEX send_batches_sender_idx ON send_batches (sender_id, recipient_id);
CREATE INDEX send_batches_recipient_idx ON send_batches (recipient_id);
CREATE INDEX send_batches_created_idx ON send_batches (created_at);

CREATE TABLE send_batch_items (
    id                 bigserial PRIMARY KEY,
    batch_id           bigint NOT NULL REFERENCES send_batches (id) ON DELETE CASCADE,
    source_birthday_id bigint NULL REFERENCES birthdays (id) ON DELETE SET NULL,
    link_group_id      bigint NULL REFERENCES link_groups (id),
    name               varchar(100) NOT NULL,
    month              smallint NOT NULL CHECK (month BETWEEN 1 AND 12),
    day                smallint NOT NULL,
    year               smallint NULL CHECK (year BETWEEN 1900 AND 2200),
    yearly             boolean NOT NULL,
    kind_name          varchar(50) NOT NULL,
    CONSTRAINT send_batch_items_day_valid CHECK (
        day BETWEEN 1 AND CASE WHEN month = 2 THEN 29 WHEN month IN (4, 6, 9, 11) THEN 30 ELSE 31 END
    ),
    CONSTRAINT send_batch_items_feb29_year_leap CHECK (
        NOT (month = 2 AND day = 29 AND year IS NOT NULL)
        OR (year % 4 = 0 AND (year % 100 <> 0 OR year % 400 = 0))
    ),
    CONSTRAINT send_batch_items_one_off_needs_year CHECK (yearly OR year IS NOT NULL)
);
CREATE INDEX send_batch_items_batch_idx ON send_batch_items (batch_id);
CREATE INDEX send_batch_items_source_idx ON send_batch_items (source_birthday_id);

CREATE TABLE link_cuts (
    group_id   bigint NOT NULL REFERENCES link_groups (id) ON DELETE CASCADE,
    cutter_id  bigint NOT NULL REFERENCES users (id) ON DELETE CASCADE,
    target_id  bigint NOT NULL REFERENCES users (id) ON DELETE CASCADE,
    created_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (group_id, cutter_id, target_id),
    CONSTRAINT link_cuts_not_self CHECK (cutter_id <> target_id)
);
CREATE INDEX link_cuts_cutter_idx ON link_cuts (cutter_id);
CREATE INDEX link_cuts_target_idx ON link_cuts (target_id);

-- +goose Down
-- Forward-fix only: the platform never runs Down on rollback.
DROP TABLE link_cuts;
DROP TABLE send_batch_items;
DROP TABLE send_batches;
DROP INDEX birthdays_link_group_idx;
ALTER TABLE birthdays DROP COLUMN link_group_id;
DROP TABLE link_groups;
