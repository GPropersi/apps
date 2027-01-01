-- +goose Up
-- Device naming for web push destinations. Expand-only: three nullable columns with no default are added, so the previous
-- app version's INSERT and UPDATE (which name none of them) still work. `label` becomes the user's own name for the device;
-- `device_type` keeps the automatic text ("Safari on iPhone"), `standalone` says whether the page ran as an installed app
-- (NULL: unknown) and `last_sent_at` is when the notification service last accepted a send for the device.
-- Rollback past this release is forward-fix only, like 00004-00010: Down drops the columns.
ALTER TABLE destinations ADD COLUMN device_type text;
ALTER TABLE destinations ADD COLUMN standalone boolean;
ALTER TABLE destinations ADD COLUMN last_sent_at timestamptz;
ALTER TABLE destinations ADD CONSTRAINT destinations_device_type_check
  CHECK (device_type IS NULL OR char_length(device_type) BETWEEN 1 AND 32);

-- Backfill, web push rows only: the automatic label becomes the type, and a label that ends in " on <system>" (the systems
-- of osName in web/src/webpush-util.ts) becomes the system name. Discord and webhook rows are never touched.
UPDATE destinations SET device_type = label WHERE kind = 'webpush';
UPDATE destinations SET label = regexp_replace(label, '^.* on ', '')
WHERE kind = 'webpush' AND label ~ '^.* on (iPhone|iPad|Android|Windows|macOS|ChromeOS|Linux)$';

-- +goose Down
-- Forward-fix only: the platform never runs Down on rollback. The chosen names stay in `label`.
ALTER TABLE destinations DROP CONSTRAINT destinations_device_type_check;
ALTER TABLE destinations DROP COLUMN last_sent_at;
ALTER TABLE destinations DROP COLUMN standalone;
ALTER TABLE destinations DROP COLUMN device_type;
