-- +goose Up
-- Per-person default send hour and time zone, and a per-viewer per-date send-hour override. Expand-only: two new NOT NULL
-- columns on users that carry defaults, so the previous app version's INSERT INTO users (email) still works, plus one new
-- table the previous version never touches. Existing rows get hour 7 and America/Los_Angeles with no backfill. Rollback
-- past this release is forward-fix only, like 00004-00007: Down drops the table and both columns and loses every
-- send hour, zone and override.
-- The override is its own table, not a reminder_settings column: a viewer with reminders off has no reminder_settings
-- row, and clearing reminders deletes that row, but the override must survive both.
ALTER TABLE users ADD COLUMN send_hour smallint NOT NULL DEFAULT 7
  CONSTRAINT users_send_hour_check CHECK (send_hour BETWEEN 0 AND 23);
ALTER TABLE users ADD COLUMN time_zone text NOT NULL DEFAULT 'America/Los_Angeles'
  CONSTRAINT users_time_zone_check CHECK (char_length(time_zone) BETWEEN 1 AND 64);

CREATE TABLE date_send_hours (
  user_id     bigint NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  birthday_id bigint NOT NULL REFERENCES birthdays(id) ON DELETE CASCADE,
  send_hour   smallint NOT NULL CONSTRAINT date_send_hours_hour_check CHECK (send_hour BETWEEN 0 AND 23),
  updated_at  timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, birthday_id)
);
CREATE INDEX date_send_hours_birthday_idx ON date_send_hours (birthday_id);

-- +goose Down
-- Forward-fix only: the platform never runs Down on rollback.
DROP TABLE date_send_hours;
ALTER TABLE users DROP COLUMN time_zone, DROP COLUMN send_hour;
