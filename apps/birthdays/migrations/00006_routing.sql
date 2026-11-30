-- +goose Up
-- Per-viewer settings: a re-file of a shared date into the viewer's own kind (kind_overrides), a routing rule per kind
-- (kind_routes) and a routing rule per date (date_routes). Expand-only: new tables only, no existing table changes, so
-- the previous app version keeps working. Rollback past this release is forward-fix only, like 00004 and 00005: Down
-- drops the three tables and loses every re-file and rule. Reverting to the previous binary after this migration makes
-- a kind delete fail at the NO ACTION kind foreign keys below for any kind referenced by kind_overrides or kind_routes;
-- if a revert is unavoidable, purge those rows first.
-- destination_ids hold local destinations.id values with no foreign key on purpose: a destination deleted or marked
-- stale later leaves a dangling id that the send path drops (a cascading join table would silently change a rule, and a
-- non-cascading one would block a destination delete).
CREATE TABLE kind_overrides (
  user_id bigint NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  birthday_id bigint NOT NULL REFERENCES birthdays(id) ON DELETE CASCADE,
  kind_id bigint NOT NULL REFERENCES kinds(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, birthday_id)
);
CREATE INDEX kind_overrides_kind_idx ON kind_overrides(kind_id);

CREATE TABLE kind_routes (
  user_id bigint NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  kind_id bigint NOT NULL REFERENCES kinds(id),
  ntfy text NOT NULL CONSTRAINT kind_routes_ntfy_check CHECK (ntfy IN ('off', 'main', 'own')),
  destination_ids bigint[] NOT NULL DEFAULT '{}'
    CONSTRAINT kind_routes_destinations_check CHECK (cardinality(destination_ids) <= 10),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, kind_id)
);

CREATE TABLE date_routes (
  user_id bigint NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  birthday_id bigint NOT NULL REFERENCES birthdays(id) ON DELETE CASCADE,
  ntfy text NOT NULL CONSTRAINT date_routes_ntfy_check CHECK (ntfy IN ('off', 'main', 'own')),
  destination_ids bigint[] NOT NULL DEFAULT '{}'
    CONSTRAINT date_routes_destinations_check CHECK (cardinality(destination_ids) <= 10),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, birthday_id)
);

-- +goose Down
-- Forward-fix only: the platform never runs Down on rollback.
DROP TABLE date_routes;
DROP TABLE kind_routes;
DROP INDEX kind_overrides_kind_idx;
DROP TABLE kind_overrides;
