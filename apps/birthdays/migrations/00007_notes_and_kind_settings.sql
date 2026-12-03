-- +goose Up
-- One note per (date, viewer) and per-person Gift ideas / Notes toggles for the built-in kinds Birthday (1) and
-- Anniversary (2). Expand-only: two new tables only, no existing table changes, so the previous app version keeps
-- working. Rollback past this release is forward-fix only, like 00004-00006: Down drops both tables and loses every
-- note and every per-person toggle.
-- Custom-kind toggles stay on the kinds row. kind_settings holds only one person's overrides of a built-in; a NULL
-- column inherits the kinds row. Other kinds (3) never has a row.
CREATE TABLE date_notes (
  birthday_id bigint NOT NULL REFERENCES birthdays(id) ON DELETE CASCADE,
  author_id   bigint NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  text        varchar(1000) NOT NULL CHECK (btrim(text) <> ''),
  shared      boolean NOT NULL DEFAULT false,
  updated_at  timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (birthday_id, author_id)
);
CREATE INDEX date_notes_author_idx ON date_notes (author_id);

CREATE TABLE kind_settings (
  user_id    bigint NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  kind_id    bigint NOT NULL REFERENCES kinds(id) ON DELETE CASCADE,
  gift_ideas boolean,
  notes      boolean,
  PRIMARY KEY (user_id, kind_id),
  CONSTRAINT kind_settings_builtin_only CHECK (kind_id IN (1, 2))
);

-- Backfill: custom kinds created before this release default to Gift ideas off, which would hide their stored gift
-- ideas in the deployed web until the toggle UI ships. Turn it on for every custom kind; built-ins 1-3 keep their values.
UPDATE kinds SET gift_ideas = true WHERE user_id IS NOT NULL;

-- +goose Down
-- Forward-fix only: the platform never runs Down on rollback.
DROP TABLE kind_settings;
DROP INDEX date_notes_author_idx;
DROP TABLE date_notes;
