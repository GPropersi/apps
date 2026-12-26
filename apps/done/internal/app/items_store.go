package app

import (
	"context"
	"errors"

	"github.com/jackc/pgx/v5"

	"github.com/gpropersi/apps/apps/done/internal/app/db"
)

// errItemNotFound is returned for a missing item and for an item the caller is not a member of, so handlers map both
// to the same 404 and never reveal which items exist.
var errItemNotFound = errors.New("item not found")

// lockItemForMember locks the item row, then checks that email is a member of it. It must run inside the caller's
// transaction (q is the transaction's querier) so the lock is held until commit.
//
// Lock order, which every write path in Steps 3-6 must follow: the item row lock (LockItem) FIRST, then any membership
// or other read. Reading membership before the lock lets two writers interleave (a count-then-insert can overshoot
// maxMembersPerItem) and invites deadlocks.
//
// The first production caller is applyItemUpdate (items.go). The rule master Steps 4-6 (leave, logging, stats) rely
// on: the item lock is taken before any membership or logs read, so a logs row committed by a transaction that held
// the lock is always seen by the next lock holder (the mode lock depends on it).
//
// The per-person move (items_position.go) is outside this order on purpose: it locks one person's membership rows in
// a fixed item_id order and never an item lock, so it cannot form a cycle with a writer that takes the item lock and
// then that item's membership rows (master Step 4's leave).
//
// A missing item and a non-member both return errItemNotFound. Any other error (a database failure) is returned
// unchanged so it surfaces as a 500, not a 404.
func lockItemForMember(ctx context.Context, q db.Querier, itemID int64, email string) error {
	if _, err := q.LockItem(ctx, itemID); err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			return errItemNotFound
		}
		return err
	}
	member, err := q.IsItemMember(ctx, db.IsItemMemberParams{ItemID: itemID, Email: email})
	if err != nil {
		return err
	}
	if !member {
		return errItemNotFound
	}
	return nil
}
