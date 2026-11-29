-- +goose Up
-- Every date gets a kind. Built-ins (user_id NULL) are fixed ids 1 Birthday, 2 Anniversary, 3 Other kinds; custom kinds
-- belong to one user. Expand-only: kind_id defaults to 1 so the previous app version's INSERT (no kind_id) keeps
-- working and existing dates read as Birthday. Rollback past this release is forward-fix only, like 00002: Down drops
-- the column and table and loses every custom kind and assignment.
-- The kind_id foreign key is NO ACTION on purpose (never CASCADE): a kind delete can never leave a date kindless.
CREATE TABLE kinds (
  id bigserial PRIMARY KEY,
  user_id bigint NULL REFERENCES users(id) ON DELETE CASCADE,
  name varchar(50) NOT NULL CONSTRAINT kinds_name_check CHECK (name = btrim(name) AND name <> ''),
  tint smallint NOT NULL DEFAULT 0 CONSTRAINT kinds_tint_check CHECK (tint BETWEEN 0 AND 5),
  gift_ideas boolean NOT NULL DEFAULT false,
  notes boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX kinds_user_name_idx ON kinds (user_id, lower(name)) WHERE user_id IS NOT NULL;
CREATE UNIQUE INDEX kinds_builtin_name_idx ON kinds (lower(name)) WHERE user_id IS NULL;

INSERT INTO kinds (id, user_id, name, tint, gift_ideas, notes) VALUES
  (1, NULL, 'Birthday', 0, true, true),
  (2, NULL, 'Anniversary', 1, true, true),
  (3, NULL, 'Other kinds', 2, true, true);
SELECT setval(pg_get_serial_sequence('kinds', 'id'), 3);

ALTER TABLE birthdays ADD COLUMN kind_id bigint NOT NULL DEFAULT 1 REFERENCES kinds(id);
CREATE INDEX birthdays_kind_idx ON birthdays(kind_id);

-- +goose Down
-- Forward-fix only: the platform never runs Down on rollback.
DROP INDEX birthdays_kind_idx;
ALTER TABLE birthdays DROP COLUMN kind_id;
DROP TABLE kinds;
