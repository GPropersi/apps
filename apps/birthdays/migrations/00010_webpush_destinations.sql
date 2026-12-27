-- +goose Up
-- Browser (web push) destinations. Expand-only: the kind CHECK is widened, and one nullable column with no default is
-- added, so the previous app version's 5-column INSERT INTO destinations still works (fingerprint stays NULL). Existing
-- discord/webhook rows keep their data. Rollback past this release is forward-fix only, like 00004-00008: Down deletes
-- every webpush row before it restores the two-kind CHECK, so a rollback loses them.
-- The bare DROP CONSTRAINT (no IF EXISTS) is deliberate: a wrong constraint name must fail the startup migration loudly.
-- The inline kind CHECK of 00001 is unnamed, so Postgres named it destinations_kind_check.
ALTER TABLE destinations DROP CONSTRAINT destinations_kind_check;
ALTER TABLE destinations ADD CONSTRAINT destinations_kind_check CHECK (kind IN ('discord','webhook','webpush'));
ALTER TABLE destinations ADD COLUMN fingerprint text;
ALTER TABLE destinations ADD CONSTRAINT destinations_fingerprint_check
  CHECK (fingerprint IS NULL OR fingerprint ~ '^[0-9a-f]{32}$');
ALTER TABLE destinations ADD CONSTRAINT destinations_webpush_fingerprint_check
  CHECK ((kind = 'webpush') = (fingerprint IS NOT NULL));
CREATE UNIQUE INDEX destinations_user_fingerprint_idx ON destinations (user_id, fingerprint) WHERE kind = 'webpush';

-- +goose Down
-- Forward-fix only: the platform never runs Down on rollback. This loses every webpush row.
DROP INDEX destinations_user_fingerprint_idx;
DELETE FROM destinations WHERE kind = 'webpush';
ALTER TABLE destinations DROP CONSTRAINT destinations_webpush_fingerprint_check;
ALTER TABLE destinations DROP CONSTRAINT destinations_fingerprint_check;
ALTER TABLE destinations DROP COLUMN fingerprint;
ALTER TABLE destinations DROP CONSTRAINT destinations_kind_check;
ALTER TABLE destinations ADD CONSTRAINT destinations_kind_check CHECK (kind IN ('discord','webhook'));
