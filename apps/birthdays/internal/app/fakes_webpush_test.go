package app

import (
	"context"
	"errors"
	"slices"
	"sync/atomic"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
	"github.com/jackc/pgx/v5/pgtype"

	"github.com/gpropersi/apps/apps/birthdays/internal/app/db"
)

// oneShot is a failure knob that fires once. The pointer is shared by reference with every transaction copy
// (fakeStore.InTx), so consumption survives the copy and a failed transaction, which discards the copy's own fields.
type oneShot struct{ fired atomic.Bool }

// take reports whether the knob fires now (true the first time only).
func (o *oneShot) take() bool { return o != nil && o.fired.CompareAndSwap(false, true) }

// sameIDZeroKnob makes the compare-and-set stale and delete queries report 0 rows while leaving the row unchanged (the
// existing deleteReportsZero deletes the row, which produces the no-row case, not this one). seen is set when the knob
// reported zero rows, which is what arms getDestErr.
type sameIDZeroKnob struct{ seen atomic.Bool }

// errDestReread is what the getDestErr knob returns: any error other than pgx.ErrNoRows.
var errDestReread = errors.New("reread failed")

// webpushKnobs are the hooks and one-shot knobs the web push tests use. Every pointer is copied by reference into the
// fakeStore.InTx copy literal.
type webpushKnobs struct {
	// afterGetDest is a one-shot lockHook run in GetOwnDestination after it read the row: fn edits s.dests (rewrite a
	// notifs id) between a reader's get and its write. It fires on the outer store only.
	afterGetDest *lockHook
	// onLockUser is a one-shot lockHook run in LockUser on the transaction copy: fn is called with the copy and edits
	// its dests (delete or mutate a row). It never closes over the outer store, whose dests the copy replaces on commit.
	onLockUser *lockHook
	// fpMiss: GetOwnWebPushByFingerprint finds no row once, on the transaction copy only (the unlocked pre-hub lookup
	// never consumes it).
	fpMiss *oneShot
	// updateNoRows: UpdateOwnWebPushDestination returns pgx.ErrNoRows once (the row was removed after the lookup), tx copy only.
	updateNoRows *oneShot
	// insert23505NoRow: InsertDestination returns a 23505 once with no row present, tx copy only.
	insert23505NoRow *oneShot
	// getDestErr: GetOwnDestination returns errDestReread once, but only after sameIDZero reported zero rows.
	getDestErr *oneShot
	// sameIDZero: see sameIDZeroKnob.
	sameIDZero *sameIDZeroKnob
}

func uniqueViolation() error {
	return &pgconn.PgError{Code: "23505", ConstraintName: "destinations_user_fingerprint_idx"}
}

func textOf(s string) pgtype.Text { return pgtype.Text{String: s, Valid: s != ""} }

// fireHook runs a one-shot lockHook against the given store.
func fireHook(h *lockHook, s *fakeStore, id int64) {
	if h == nil || h.fired || h.fn == nil {
		return
	}
	h.fired = true
	h.fn(s, id)
}

// rewriteNotifsID changes a row's notifs id, as a committed replace would.
func (s *fakeStore) rewriteNotifsID(id, notifsID int64) {
	for i := range s.dests {
		if s.dests[i].ID == id {
			s.dests[i].NotifsID = notifsID
		}
	}
}

func (s *fakeStore) GetOwnWebPushByFingerprint(_ context.Context, a db.GetOwnWebPushByFingerprintParams) (db.GetOwnWebPushByFingerprintRow, error) {
	if s.inTx && s.fpMiss.take() {
		return db.GetOwnWebPushByFingerprintRow{}, pgx.ErrNoRows
	}
	if !s.inTx { // the pre-hub lookup of one request races another request's InTx commit swapping dests
		s.mu.Lock()
		defer s.mu.Unlock()
	}
	for _, d := range s.dests {
		if d.UserID == a.UserID && d.Kind == "webpush" && d.Fingerprint == a.Fingerprint {
			return db.GetOwnWebPushByFingerprintRow(d.dRow()), nil
		}
	}
	return db.GetOwnWebPushByFingerprintRow{}, pgx.ErrNoRows
}

func (s *fakeStore) UpdateOwnWebPushDestination(_ context.Context, a db.UpdateOwnWebPushDestinationParams) (db.UpdateOwnWebPushDestinationRow, error) {
	if s.inTx && s.updateNoRows.take() {
		return db.UpdateOwnWebPushDestinationRow{}, pgx.ErrNoRows
	}
	for i, d := range s.dests {
		if d.ID == a.DestinationID && d.UserID == a.UserID && d.Kind == "webpush" {
			s.dests[i].NotifsID, s.dests[i].Fingerprint, s.dests[i].Hint, s.dests[i].Stale =
				a.NotifsID, a.Fingerprint, a.Hint, false
			if a.Standalone.Valid { // COALESCE(new, standalone)
				s.dests[i].Standalone = a.Standalone
			}
			return db.UpdateOwnWebPushDestinationRow(s.dests[i].dRow()), nil
		}
	}
	return db.UpdateOwnWebPushDestinationRow{}, pgx.ErrNoRows
}

// fakeAddedAt is the created_at the fake store gives every inserted row; fakeSentAt is what MarkWebPushSent writes.
var (
	fakeAddedAt = time.Date(2026, 12, 1, 8, 0, 0, 0, time.UTC)
	fakeSentAt  = time.Date(2026, 12, 20, 9, 30, 0, 0, time.UTC)
)

func (s *fakeStore) RenameOwnWebPushDestination(_ context.Context, a db.RenameOwnWebPushDestinationParams) (db.RenameOwnWebPushDestinationRow, error) {
	if s.failRenameDest != nil {
		return db.RenameOwnWebPushDestinationRow{}, s.failRenameDest
	}
	for i, d := range s.dests {
		if d.ID == a.DestinationID && d.UserID == a.UserID && d.Kind == "webpush" {
			s.dests[i].Label = a.Label
			return db.RenameOwnWebPushDestinationRow(s.dests[i].dRow()), nil
		}
	}
	return db.RenameOwnWebPushDestinationRow{}, pgx.ErrNoRows
}

func (s *fakeStore) MarkWebPushSent(_ context.Context, a db.MarkWebPushSentParams) (int64, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.markSentCalls = append(s.markSentCalls, slices.Clone(a.NotifsIds))
	if s.failMarkSent != nil {
		return 0, s.failMarkSent
	}
	var n int64
	for i, d := range s.dests {
		if d.UserID == a.UserID && d.Kind == "webpush" && slices.Contains(a.NotifsIds, d.NotifsID) {
			s.dests[i].LastSentAt = pgtype.Timestamptz{Time: fakeSentAt, Valid: true}
			n++
		}
	}
	return n, nil
}

// casZero reports whether the same-id zero-rows knob is on (and records that it fired).
func (s *fakeStore) casZero() bool {
	if s.sameIDZero == nil {
		return false
	}
	s.sameIDZero.seen.Store(true)
	return true
}
