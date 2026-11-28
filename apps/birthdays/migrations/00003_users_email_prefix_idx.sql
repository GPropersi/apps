-- +goose Up
-- Backs the share-suggestion prefix search (GET /api/members). text_pattern_ops serves the prefix range
-- (~>=~ / ~<~) under any collation; the default btree on users.email does not.
-- Additive and safe for the previous app version: an extra index changes no query result or constraint, so a
-- rolled-back image keeps working with it in place.
CREATE INDEX users_email_prefix_idx ON users (email text_pattern_ops);

-- +goose Down
DROP INDEX users_email_prefix_idx;
