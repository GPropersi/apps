-- +goose Up
-- Everyone who has signed in to this app, recorded by the recordMember middleware on each authenticated request. It
-- backs the member search suggestions (GET /api/members). Additive only: an older app version ignores the table.
-- Rolling the app back to an older version leaves the table in place (the older code ignores it); people who signed in
-- before this version appear after their next visit.
CREATE TABLE members (
    email         text PRIMARY KEY CHECK (email = lower(email)),
    first_seen_at timestamptz NOT NULL DEFAULT now()
);

-- text_pattern_ops serves the prefix range (~>=~ / ~<~) under any collation; the default btree on the key does not.
CREATE INDEX members_email_prefix_idx ON members (email text_pattern_ops);

-- +goose Down
DROP TABLE members;
