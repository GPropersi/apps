-- +goose Up
-- Done items and who has each one. Additive (new tables nothing reads yet), so it is compatible with the previous
-- binary. Pending membership is derived (no members row for the email), never stored; no foreign key to members.
CREATE TABLE items (
    id           bigserial PRIMARY KEY,
    name         text        NOT NULL,
    emoji        text        NOT NULL DEFAULT '✅',
    color        smallint    NOT NULL DEFAULT 0,
    mode         text        NOT NULL DEFAULT 'once',
    target_kind  text        NOT NULL DEFAULT 'none',
    target_value integer     NULL,
    daily_goal   integer     NULL,
    sharing_mode text        NOT NULL DEFAULT 'each',
    created_at   timestamptz NOT NULL DEFAULT now(),
    updated_at   timestamptz NOT NULL DEFAULT now(),
    CONSTRAINT items_name_check CHECK (name = btrim(name) AND char_length(name) BETWEEN 1 AND 60),
    CONSTRAINT items_emoji_check CHECK (octet_length(emoji) BETWEEN 1 AND 32),
    CONSTRAINT items_color_check CHECK (color BETWEEN 0 AND 5),
    CONSTRAINT items_mode_check CHECK (mode IN ('once', 'counts')),
    CONSTRAINT items_target_kind_check CHECK (target_kind IN ('none', 'total', 'days')),
    CONSTRAINT items_sharing_mode_check CHECK (sharing_mode IN ('each', 'together')),
    CONSTRAINT items_target_check CHECK (
        (target_kind = 'none' AND target_value IS NULL AND daily_goal IS NULL)
        OR (target_kind = 'total' AND mode = 'counts' AND target_value IS NOT NULL
            AND target_value BETWEEN 1 AND 10000 AND daily_goal IS NULL)
        OR (target_kind = 'days' AND target_value IS NOT NULL AND target_value BETWEEN 1 AND 7
            AND ((mode = 'once' AND daily_goal IS NULL)
                 OR (mode = 'counts' AND daily_goal IS NOT NULL AND daily_goal BETWEEN 1 AND 999)))
    )
);

CREATE TABLE item_members (
    item_id     bigint      NOT NULL REFERENCES items (id) ON DELETE CASCADE,
    email       text        NOT NULL,
    position    bigint      NOT NULL DEFAULT 0,
    archived_at timestamptz NULL,
    joined_at   timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (item_id, email),
    CONSTRAINT item_members_email_check CHECK (email = lower(email))
);

CREATE INDEX item_members_email_idx ON item_members (email);

-- +goose Down
DROP TABLE item_members;
DROP TABLE items;
