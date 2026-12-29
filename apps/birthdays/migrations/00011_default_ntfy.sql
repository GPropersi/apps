-- +goose Up
-- Stored default route for reminders: 'main' keeps today's implicit default (ntfy main plus every destination), 'off' stops
-- sending to the ntfy app by default. Expand-only: one new NOT NULL column on users that carries a default, so the previous
-- app version's INSERT INTO users (email) still works. Existing rows get 'main' with no backfill. Rollback past this release
-- is forward-fix only, like 00008: Down drops the column and loses every stored choice.
ALTER TABLE users ADD COLUMN default_ntfy text NOT NULL DEFAULT 'main'
  CONSTRAINT users_default_ntfy_check CHECK (default_ntfy IN ('main', 'off'));

-- +goose Down
-- Forward-fix only: the platform never runs Down on rollback.
ALTER TABLE users DROP COLUMN default_ntfy;
