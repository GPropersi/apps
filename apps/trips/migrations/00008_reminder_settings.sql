-- +goose Up
-- A person's reminder send hour and time zone (Trips' to-do reminders arrive at that local hour).
-- Migration 00008 of Trips (expand-only): the previous image's upsert names neither column, so the defaults keep it
-- working during the deploy. Nothing reads these yet for sending.
ALTER TABLE person_settings
    ADD COLUMN send_hour smallint NOT NULL DEFAULT 7 CONSTRAINT person_settings_send_hour_check CHECK (send_hour BETWEEN 0 AND 23),
    ADD COLUMN time_zone text NOT NULL DEFAULT 'America/Los_Angeles' CONSTRAINT person_settings_time_zone_check CHECK (char_length(time_zone) BETWEEN 1 AND 64);

-- +goose Down
ALTER TABLE person_settings DROP COLUMN time_zone, DROP COLUMN send_hour;
