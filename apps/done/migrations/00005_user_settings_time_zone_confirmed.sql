-- +goose Up
-- Whether the person has explicitly confirmed their time zone (set only by a settings PATCH that includes time_zone).
-- Expand-only: a NOT NULL column with a default, so the previous binary's inserts still work. Existing rows read false.
ALTER TABLE user_settings ADD COLUMN time_zone_confirmed boolean NOT NULL DEFAULT false;

-- +goose Down
-- Forward-fix only: a rollback drops the confirmation state.
ALTER TABLE user_settings DROP COLUMN time_zone_confirmed;
