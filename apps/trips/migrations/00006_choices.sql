-- +goose Up
-- Choices (two to six plans at the same time of day, shown as one fork) and marks ("I'm in" on an option or an idea).
-- Migration 00006 of Trips (expand-only): 00005 is ideas. Rolling back to the previous image is safe but can leave a
-- degenerate choice and a removed person's marks behind (see the README): the view treats them as plain items.

-- The target of marks' composite foreign key, so a mark can only name an idea of its own trip.
ALTER TABLE ideas ADD CONSTRAINT ideas_id_trip_key UNIQUE (id, trip_id);

CREATE TABLE choices (
    id         bigserial PRIMARY KEY,
    trip_id    bigint NOT NULL REFERENCES trips (id) ON DELETE CASCADE,
    version    bigint NOT NULL DEFAULT 1 CONSTRAINT choices_version_check CHECK (version >= 1),
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now(),
    CONSTRAINT choices_id_trip_key UNIQUE (id, trip_id)
);

CREATE INDEX choices_trip_idx ON choices (trip_id);

-- item_id is the primary key, so a plan is in at most one choice.
CREATE TABLE choice_options (
    item_id   bigint PRIMARY KEY,
    choice_id bigint NOT NULL,
    trip_id   bigint NOT NULL,
    CONSTRAINT choice_options_item_fkey FOREIGN KEY (item_id, trip_id) REFERENCES items (id, trip_id) ON DELETE CASCADE,
    CONSTRAINT choice_options_choice_fkey FOREIGN KEY (choice_id, trip_id) REFERENCES choices (id, trip_id) ON DELETE CASCADE
);

CREATE INDEX choice_options_choice_idx ON choice_options (choice_id);

CREATE TABLE marks (
    id         bigserial PRIMARY KEY,
    trip_id    bigint NOT NULL REFERENCES trips (id) ON DELETE CASCADE,
    -- Cleared by deleteMemberData when the person is removed from the trip.
    email      text NOT NULL CONSTRAINT marks_email_check CHECK (email = lower(email) AND email <> ''),
    item_id    bigint NULL,
    idea_id    bigint NULL,
    created_at timestamptz NOT NULL DEFAULT now(),
    CONSTRAINT marks_item_fkey FOREIGN KEY (item_id, trip_id) REFERENCES items (id, trip_id) ON DELETE CASCADE,
    CONSTRAINT marks_idea_fkey FOREIGN KEY (idea_id, trip_id) REFERENCES ideas (id, trip_id) ON DELETE CASCADE,
    CONSTRAINT marks_target_check CHECK (num_nonnulls(item_id, idea_id) = 1)
);

CREATE UNIQUE INDEX marks_item_email_key ON marks (item_id, email) WHERE item_id IS NOT NULL;
CREATE UNIQUE INDEX marks_idea_email_key ON marks (idea_id, email) WHERE idea_id IS NOT NULL;
CREATE INDEX marks_trip_idx ON marks (trip_id);

-- +goose Down
DROP TABLE marks;
DROP TABLE choice_options;
DROP TABLE choices;
ALTER TABLE ideas DROP CONSTRAINT ideas_id_trip_key;
