-- +goose Up
-- Daily logs and the record of already-applied writes. Additive (new tables nothing reads yet), so it is compatible
-- with the previous binary. A day is done exactly when count > 0; a note-only row is count = 0 with a note.
CREATE TABLE logs (
    item_id    bigint      NOT NULL REFERENCES items (id) ON DELETE CASCADE,
    email      text        NOT NULL,
    day        date        NOT NULL,
    count      integer     NOT NULL DEFAULT 0,
    note       text        NULL,
    logged_at  timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (item_id, email, day),
    CONSTRAINT logs_email_check CHECK (email = lower(email)),
    CONSTRAINT logs_count_check CHECK (count BETWEEN 0 AND 999),
    CONSTRAINT logs_note_check CHECK (note <> '' AND octet_length(note) <= 1000),
    CONSTRAINT logs_content_check CHECK (count > 0 OR note IS NOT NULL)
);

CREATE TABLE applied_ops (
    item_id      bigint      NOT NULL REFERENCES items (id) ON DELETE CASCADE,
    email        text        NOT NULL,
    op_id        text        NOT NULL,
    payload_hash bytea       NOT NULL,
    result       jsonb       NOT NULL,
    created_at   timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (item_id, email, op_id),
    CONSTRAINT applied_ops_email_check CHECK (email = lower(email)),
    CONSTRAINT applied_ops_op_id_check CHECK (char_length(op_id) BETWEEN 1 AND 64),
    CONSTRAINT applied_ops_payload_hash_check CHECK (octet_length(payload_hash) = 32)
);

CREATE INDEX applied_ops_created_at_idx ON applied_ops (created_at);

-- +goose Down
DROP TABLE applied_ops;
DROP TABLE logs;
