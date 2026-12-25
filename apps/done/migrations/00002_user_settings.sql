-- +goose Up
-- Per-person Done settings. Additive (a new table nothing reads yet), so it is compatible with the previous binary.
-- No foreign key to members: recordMember is fail-open, so a settings row may exist before its members row.
CREATE TABLE user_settings (
    email       text PRIMARY KEY,
    time_zone   text        NOT NULL DEFAULT 'America/Los_Angeles',
    day_ends_at smallint    NOT NULL DEFAULT 3,
    week_start  text        NOT NULL DEFAULT 'monday',
    tap_mode    text        NOT NULL DEFAULT 'tap',
    celebration text        NOT NULL DEFAULT 'goals',
    haptics     boolean     NOT NULL DEFAULT true,
    tile_look   text        NOT NULL DEFAULT 'tint',
    scheme      text        NOT NULL DEFAULT 'confetti',
    updated_at  timestamptz NOT NULL DEFAULT now(),
    CONSTRAINT user_settings_email_check CHECK (email = lower(email)),
    CONSTRAINT user_settings_time_zone_check CHECK (char_length(time_zone) BETWEEN 1 AND 64),
    CONSTRAINT user_settings_day_ends_at_check CHECK (day_ends_at BETWEEN 0 AND 6),
    CONSTRAINT user_settings_week_start_check CHECK (week_start IN ('monday', 'sunday')),
    CONSTRAINT user_settings_tap_mode_check CHECK (tap_mode IN ('tap', 'hold')),
    CONSTRAINT user_settings_celebration_check CHECK (celebration IN ('always', 'goals', 'off')),
    CONSTRAINT user_settings_tile_look_check CHECK (tile_look IN ('tint', 'strong')),
    CONSTRAINT user_settings_scheme_check CHECK (scheme IN ('confetti', 'frosting', 'candle'))
);

-- +goose Down
DROP TABLE user_settings;
