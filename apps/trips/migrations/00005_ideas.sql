-- +goose Up
-- Ideas (uncommitted maybe-plans), the server-side record behind "Add to plan" and Undo, and a person's display name.
-- Migration 00005 of Trips (expand-only): 00004 is custom types and items. Once ideas exist, rolling back to the previous
-- image is not safe (see the README): fix forward.

-- The target of ideas' composite foreign key, so an idea can only name an item of its own trip.
ALTER TABLE items ADD CONSTRAINT items_id_trip_key UNIQUE (id, trip_id);

CREATE TABLE ideas (
    id             bigserial PRIMARY KEY,
    trip_id        bigint NOT NULL REFERENCES trips (id) ON DELETE CASCADE,
    type           text NOT NULL CONSTRAINT ideas_type_check CHECK (type IN ('food', 'activity', 'rest', 'explore', 'custom')),
    custom_type_id bigint NULL,
    title          varchar(120) NOT NULL CONSTRAINT ideas_title_check CHECK (btrim(title) <> '' AND char_length(title) <= 120),
    note           text NOT NULL DEFAULT '' CONSTRAINT ideas_note_check CHECK (char_length(note) <= 500),
    item_id        bigint NULL,
    day            date NULL,
    -- NULL is a former member: deleteMemberData clears the email when the person is removed from the trip.
    author_email   text NULL,
    version        bigint NOT NULL DEFAULT 1 CONSTRAINT ideas_version_check CHECK (version >= 1),
    created_at     timestamptz NOT NULL DEFAULT now(),
    updated_at     timestamptz NOT NULL DEFAULT now(),
    CONSTRAINT ideas_custom_type_check CHECK ((type = 'custom') = (custom_type_id IS NOT NULL)),
    -- Attached to an item, to a day, or to neither (the Anytime list), never both.
    CONSTRAINT ideas_attachment_check CHECK (item_id IS NULL OR day IS NULL),
    -- Deferred like items_custom_type_fkey, so a trip delete succeeds whichever table cascades first.
    CONSTRAINT ideas_custom_type_fkey FOREIGN KEY (custom_type_id, trip_id) REFERENCES custom_types (id, trip_id) DEFERRABLE INITIALLY DEFERRED,
    -- NO ACTION on purpose (not RESTRICT, not CASCADE): deleting an item that still has ideas fails loudly, so a missing
    -- re-attach is a bug that shows; a trip delete that cascades to both tables in one statement still succeeds.
    CONSTRAINT ideas_item_fkey FOREIGN KEY (item_id, trip_id) REFERENCES items (id, trip_id)
);

CREATE INDEX ideas_trip_idx ON ideas (trip_id);
CREATE INDEX ideas_item_idx ON ideas (item_id);

-- What Undo restores: one row per converted idea, keyed by the item it became, so Undo never trusts client-sent data.
CREATE TABLE idea_conversions (
    item_id        bigint PRIMARY KEY,
    trip_id        bigint NOT NULL,
    item_version   bigint NOT NULL,
    idea_id        bigint NOT NULL,
    idea_version   bigint NOT NULL,
    type           text NOT NULL,
    custom_type_id bigint NULL,
    title          text NOT NULL,
    note           text NOT NULL,
    anchor_item_id bigint NULL,
    anchor_day     date NULL,
    was_anytime    boolean NOT NULL,
    author_email   text NULL,
    created_at     timestamptz NOT NULL DEFAULT now(),
    CONSTRAINT idea_conversions_item_fkey FOREIGN KEY (item_id, trip_id) REFERENCES items (id, trip_id) ON DELETE CASCADE
);

-- A person's display name belongs to the person, not to a trip: '' means none, and removing someone from a trip keeps it.
ALTER TABLE person_settings ADD COLUMN display_name varchar(40) NOT NULL DEFAULT '' CONSTRAINT person_settings_display_name_check CHECK (display_name = btrim(display_name));

-- +goose Down
ALTER TABLE person_settings DROP COLUMN display_name;
DROP TABLE idea_conversions;
DROP TABLE ideas;
ALTER TABLE items DROP CONSTRAINT items_id_trip_key;
