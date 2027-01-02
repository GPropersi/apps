-- +goose Up
-- Repeating to-do reminders: a day count for "every few days", each person's own snooze of a to-do, and the record of
-- every reminder sent. Migration 00009 of Trips (expand-only): the previous image never reads the new column or tables,
-- and its inserts and updates name no cadence_days, so NULL keeps them valid. A rolled-back image that writes
-- every_few_days without a count stays valid (code reads NULL with every_few_days as 3).
ALTER TABLE todos
    ADD COLUMN cadence_days smallint NULL CONSTRAINT todos_cadence_days_check CHECK (cadence_days IS NULL OR cadence_days BETWEEN 2 AND 6);

UPDATE todos SET cadence_days = 3 WHERE cadence = 'every_few_days' AND cadence_days IS NULL;

-- A person's own snooze of one to-do: reminders come back ON until. Cleared when they are unassigned or removed.
CREATE TABLE todo_snoozes (
    todo_id    bigint NOT NULL,
    trip_id    bigint NOT NULL,
    -- Deleted by deleteMemberData when the person is removed from the trip.
    email      text NOT NULL CONSTRAINT todo_snoozes_email_check CHECK (email = lower(email)),
    until      date NOT NULL,
    updated_at timestamptz NOT NULL DEFAULT now(),
    CONSTRAINT todo_snoozes_pkey PRIMARY KEY (todo_id, email),
    CONSTRAINT todo_snoozes_todo_fkey FOREIGN KEY (todo_id, trip_id) REFERENCES todos (id, trip_id) ON DELETE CASCADE
);

CREATE INDEX todo_snoozes_trip_email_idx ON todo_snoozes (trip_id, email);

-- One row per reminder decided for a person on a local day: the durable dedupe record. It references todos, never
-- todo_assignees, because replaceAssignees rewrites assignee rows on every edit.
CREATE TABLE todo_reminders (
    todo_id    bigint NOT NULL,
    trip_id    bigint NOT NULL,
    -- Deleted by deleteMemberData when the person is removed from the trip.
    email      text NOT NULL CONSTRAINT todo_reminders_email_check CHECK (email = lower(email)),
    local_date date NOT NULL,
    outcome    text NOT NULL CONSTRAINT todo_reminders_outcome_check CHECK (outcome IN ('sent', 'failed')),
    at         timestamptz NOT NULL,
    CONSTRAINT todo_reminders_pkey PRIMARY KEY (todo_id, email, local_date),
    CONSTRAINT todo_reminders_todo_fkey FOREIGN KEY (todo_id, trip_id) REFERENCES todos (id, trip_id) ON DELETE CASCADE
);

CREATE INDEX todo_reminders_trip_email_idx ON todo_reminders (trip_id, email);

-- +goose Down
DROP TABLE todo_reminders;
DROP TABLE todo_snoozes;
ALTER TABLE todos DROP COLUMN cadence_days;
