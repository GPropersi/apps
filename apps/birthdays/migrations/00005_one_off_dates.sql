-- +goose Up
-- A date can happen once instead of every year. Expand-only: yearly defaults to true so the previous app version's
-- INSERT (no yearly) keeps working and existing dates stay yearly. Rollback past this release is forward-fix only, like
-- 00004: Down drops the constraint and the column and loses every one-off flag. An old binary's PUT that clears a
-- one-off's year fails birthdays_one_off_needs_year; that is accepted.
ALTER TABLE birthdays ADD COLUMN yearly boolean NOT NULL DEFAULT true;
ALTER TABLE birthdays ADD CONSTRAINT birthdays_one_off_needs_year CHECK (yearly OR year IS NOT NULL);

-- +goose Down
-- Forward-fix only: the platform never runs Down on rollback.
ALTER TABLE birthdays DROP CONSTRAINT birthdays_one_off_needs_year;
ALTER TABLE birthdays DROP COLUMN yearly;
