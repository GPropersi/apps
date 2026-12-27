-- +goose Up
-- A trip's own custom item types and its items. Migration 00004 of Trips (expand-only): 00003 is trips, trip members and
-- person settings. Every row hangs off a trip and is removed with it (ON DELETE CASCADE). Dates and times are local wall
-- times in the item's own zone, so there is no timestamptz column for them.
CREATE TABLE custom_types (
    id         bigserial PRIMARY KEY,
    trip_id    bigint NOT NULL REFERENCES trips (id) ON DELETE CASCADE,
    name       varchar(40) NOT NULL CONSTRAINT custom_types_name_check CHECK (char_length(btrim(name)) BETWEEN 1 AND 40),
    icon       text NOT NULL CONSTRAINT custom_types_icon_check CHECK (icon IN ('travel', 'stay', 'food', 'activity', 'rest', 'explore', 'star', 'heart', 'camera', 'music', 'bag', 'sun', 'mountain', 'car', 'boat', 'bike', 'gift', 'flag')),
    tint       smallint NOT NULL CONSTRAINT custom_types_tint_check CHECK (tint BETWEEN 0 AND 5),
    version    bigint NOT NULL DEFAULT 1 CONSTRAINT custom_types_version_check CHECK (version >= 1),
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now(),
    -- The target of items' composite foreign key, so an item can only name a type of its own trip.
    CONSTRAINT custom_types_id_trip_id_key UNIQUE (id, trip_id)
);

-- A type name is unique within a trip, case-insensitively.
CREATE UNIQUE INDEX custom_types_trip_name_idx ON custom_types (trip_id, lower(name));

CREATE TABLE items (
    id                  bigserial PRIMARY KEY,
    trip_id             bigint NOT NULL REFERENCES trips (id) ON DELETE CASCADE,
    type                text NOT NULL CONSTRAINT items_type_check CHECK (type IN ('travel', 'stay', 'food', 'activity', 'rest', 'explore', 'custom')),
    custom_type_id      bigint NULL,
    title               varchar(120) NOT NULL CONSTRAINT items_title_check CHECK (char_length(btrim(title)) BETWEEN 1 AND 120),
    start_date          date NOT NULL,
    start_time          time NULL,
    slot                text NULL CONSTRAINT items_slot_check CHECK (slot IN ('morning', 'afternoon', 'evening')),
    time_zone           text NOT NULL CONSTRAINT items_time_zone_check CHECK (char_length(time_zone) BETWEEN 1 AND 64),
    end_date            date NULL CONSTRAINT items_end_date_check CHECK (end_date >= start_date),
    end_time            time NULL,
    end_time_zone       text NULL CONSTRAINT items_end_time_zone_check CHECK (end_time_zone IS NULL OR type = 'travel'),
    confirmation_number text NOT NULL DEFAULT '' CONSTRAINT items_confirmation_number_check CHECK (char_length(confirmation_number) <= 100),
    address             text NOT NULL DEFAULT '' CONSTRAINT items_address_check CHECK (char_length(address) <= 300),
    link                text NOT NULL DEFAULT '' CONSTRAINT items_link_check CHECK (char_length(link) <= 2000),
    cost                text NOT NULL DEFAULT '' CONSTRAINT items_cost_check CHECK (char_length(cost) <= 50),
    notes               text NOT NULL DEFAULT '' CONSTRAINT items_notes_check CHECK (char_length(notes) <= 2000),
    version             bigint NOT NULL DEFAULT 1 CONSTRAINT items_version_check CHECK (version >= 1),
    created_at          timestamptz NOT NULL DEFAULT now(),
    updated_at          timestamptz NOT NULL DEFAULT now(),
    CONSTRAINT items_custom_type_check CHECK ((type = 'custom') = (custom_type_id IS NOT NULL)),
    CONSTRAINT items_slot_time_check CHECK (NOT (slot IS NOT NULL AND (start_time IS NOT NULL OR end_time IS NOT NULL))),
    -- Deferred: checked at COMMIT, after both ON DELETE CASCADE cascades of a trip delete have run, so the delete
    -- succeeds whichever table cascades first. A refused delete of a used type therefore fails at COMMIT; the service's
    -- type_in_use pre-check (inside the trip lock) gives the friendly 409 and this is the backstop.
    CONSTRAINT items_custom_type_fkey FOREIGN KEY (custom_type_id, trip_id) REFERENCES custom_types (id, trip_id) DEFERRABLE INITIALLY DEFERRED
);

CREATE INDEX items_trip_start_idx ON items (trip_id, start_date);

-- +goose Down
DROP TABLE items;
DROP TABLE custom_types;
