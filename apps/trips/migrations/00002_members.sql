-- +goose Up
-- Everyone who has signed in to this app, recorded by the recordMember middleware on each authenticated request. It
-- backs the member search suggestions (GET /api/members). Migration 00002 of Trips: 00001 is the phone notifications
-- tables, and later migrations number on from here.
CREATE TABLE members (
    email         text PRIMARY KEY CHECK (email = lower(email)),
    first_seen_at timestamptz NOT NULL DEFAULT now()
);

-- text_pattern_ops serves the prefix range (~>=~ / ~<~) under any collation; the default btree on the key does not.
CREATE INDEX members_email_prefix_idx ON members (email text_pattern_ops);

-- +goose Down
DROP TABLE members;
