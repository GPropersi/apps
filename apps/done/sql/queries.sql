-- name: RecordMember :exec
-- Records everyone who has signed in (one row per lowercase email); a repeat sign-in is a no-op.
INSERT INTO members (email) VALUES (sqlc.arg(email))
ON CONFLICT (email) DO NOTHING;

-- name: SearchMembers :many
-- Prefix search as a range (the ~>=~ / ~<~ operators use the text_pattern_ops index under any collation; there is no
-- LIKE, so no escaping). COLLATE "C" keeps that index in the plan and gives byte order.
SELECT email FROM members
WHERE email ~>=~ sqlc.arg(prefix)::text
  AND email ~<~ sqlc.arg(upper)::text
  AND email <> sqlc.arg(viewer_email)::text
ORDER BY email COLLATE "C"
LIMIT sqlc.arg(max_rows);
