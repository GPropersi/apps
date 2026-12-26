-- +goose Up
-- Trips, their members with a role, and per-person settings. Migration 00003 of Trips (expand-only): 00001 is the phone
-- notifications tables, 00002 the signed-in members. Trip membership is trip_members because `members` is taken by the
-- sign-in record. Every person key is a lowercase email with no foreign key to members, as in the other tables.
CREATE TABLE trips (
    id         bigserial PRIMARY KEY,
    name       varchar(100) NOT NULL CONSTRAINT trips_name_check CHECK (char_length(btrim(name)) BETWEEN 1 AND 100),
    start_date date NOT NULL,
    end_date   date NOT NULL,
    time_zone  text NOT NULL CONSTRAINT trips_time_zone_check CHECK (char_length(time_zone) BETWEEN 1 AND 64),
    status     text NOT NULL DEFAULT 'active' CONSTRAINT trips_status_check CHECK (status IN ('active', 'draft')),
    version    bigint NOT NULL DEFAULT 1 CONSTRAINT trips_version_check CHECK (version >= 1),
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now(),
    -- The 365-day span is a deliberate product limit, mirrored by the service validation.
    CONSTRAINT trips_dates_check CHECK (end_date >= start_date AND end_date - start_date <= 365)
);

CREATE TABLE trip_members (
    trip_id    bigint NOT NULL REFERENCES trips (id) ON DELETE CASCADE,
    email      text NOT NULL CONSTRAINT trip_members_email_check CHECK (email = lower(email)),
    role       text NOT NULL CONSTRAINT trip_members_role_check CHECK (role IN ('owner', 'editor', 'viewer')),
    created_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (trip_id, email)
);

CREATE INDEX trip_members_email_idx ON trip_members (email);
-- At most one owner per trip.
CREATE UNIQUE INDEX trip_members_one_owner_idx ON trip_members (trip_id) WHERE role = 'owner';

CREATE TABLE person_settings (
    email        text PRIMARY KEY CONSTRAINT person_settings_email_check CHECK (email = lower(email)),
    color_scheme text NOT NULL DEFAULT 'confetti' CONSTRAINT person_settings_color_scheme_check CHECK (color_scheme IN ('confetti', 'frosting', 'candle')),
    updated_at   timestamptz NOT NULL DEFAULT now()
);

-- +goose Down
DROP TABLE person_settings;
DROP TABLE trip_members;
DROP TABLE trips;
