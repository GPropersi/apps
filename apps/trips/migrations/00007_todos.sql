-- +goose Up
-- To-dos (things to book or buy, optionally tied to a plan, with who does them and a done box), their assignees and the
-- record of every tick. Migration 00007 of Trips (expand-only): 00006 is choices and marks. Rolling back to the previous
-- image is safe: it never reads these tables, and an older image that deletes a plan leaves the to-do behind with its
-- item_id cleared by the foreign key's SET NULL.

CREATE TABLE todos (
    id         bigserial PRIMARY KEY,
    trip_id    bigint NOT NULL REFERENCES trips (id) ON DELETE CASCADE,
    -- The linked plan; only item_id is cleared when the plan is deleted (trip_id stays NOT NULL).
    item_id    bigint NULL,
    title      varchar(120) NOT NULL CONSTRAINT todos_title_check CHECK (length(title) BETWEEN 1 AND 120),
    start_date date NOT NULL,
    due_date   date NULL,
    -- Stored and sent, but not yet displayed.
    cadence    text NOT NULL DEFAULT 'daily' CONSTRAINT todos_cadence_check CHECK (cadence IN ('daily', 'every_few_days', 'weekly')),
    done       boolean NOT NULL DEFAULT false,
    -- The last applied tick (null when never ticked), whether it set done or not done. A lowercase email.
    done_by    text NULL,
    done_at    timestamptz NULL,
    version    bigint NOT NULL DEFAULT 1 CONSTRAINT todos_version_check CHECK (version >= 1),
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now(),
    CONSTRAINT todos_item_fkey FOREIGN KEY (item_id, trip_id) REFERENCES items (id, trip_id) ON DELETE SET NULL (item_id),
    CONSTRAINT todos_due_check CHECK (due_date IS NULL OR due_date >= start_date),
    CONSTRAINT todos_done_pair_check CHECK ((done_by IS NULL) = (done_at IS NULL)),
    CONSTRAINT todos_id_trip_key UNIQUE (id, trip_id)
);

CREATE INDEX todos_trip_idx ON todos (trip_id);
CREATE INDEX todos_item_idx ON todos (item_id);

-- No foreign key to trip_members: every read joins it, so an older image that removes a member leaves rows behind that
-- are never shown.
CREATE TABLE todo_assignees (
    todo_id bigint NOT NULL,
    trip_id bigint NOT NULL,
    -- Cleared by deleteMemberData when the person is removed from the trip.
    email   text NOT NULL CONSTRAINT todo_assignees_email_check CHECK (email = lower(email) AND email <> ''),
    CONSTRAINT todo_assignees_pkey PRIMARY KEY (todo_id, email),
    CONSTRAINT todo_assignees_todo_fkey FOREIGN KEY (todo_id, trip_id) REFERENCES todos (id, trip_id) ON DELETE CASCADE
);

CREATE INDEX todo_assignees_trip_email_idx ON todo_assignees (trip_id, email);

-- History and replay record of every tick, kept as long as the to-do. The ticker's email stays (shown as "former
-- member" once they leave the trip).
CREATE TABLE todo_ticks (
    id        bigserial PRIMARY KEY,
    trip_id   bigint NOT NULL,
    todo_id   bigint NOT NULL,
    email     text NOT NULL,
    op_id     text NOT NULL CONSTRAINT todo_ticks_op_id_check CHECK (length(op_id) BETWEEN 1 AND 64),
    want_done boolean NOT NULL,
    at        timestamptz NOT NULL,
    applied   boolean NOT NULL,
    done      boolean NOT NULL,
    done_by   text NULL,
    done_at   timestamptz NULL,
    prev_done boolean NOT NULL,
    prev_by   text NULL,
    prev_at   timestamptz NULL,
    CONSTRAINT todo_ticks_todo_fkey FOREIGN KEY (todo_id, trip_id) REFERENCES todos (id, trip_id) ON DELETE CASCADE,
    CONSTRAINT todo_ticks_key UNIQUE (todo_id, email, op_id)
);

-- +goose Down
DROP TABLE todo_ticks;
DROP TABLE todo_assignees;
DROP TABLE todos;
