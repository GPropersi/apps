package app

import (
	"errors"
	"sync/atomic"

	"github.com/jackc/pgx/v5/pgconn"
)

// oneShot is a failure knob that fires once. The pointer is shared by every view of the store.
type oneShot struct{ fired atomic.Bool }

// take reports whether the knob fires now (true the first time only).
func (o *oneShot) take() bool { return o != nil && o.fired.CompareAndSwap(false, true) }

// sameIDZeroKnob makes the compare-and-set stale and delete queries report 0 rows while leaving the row unchanged (the
// no-row case is a plain missing row). seen is set when the knob reported zero rows, which is what arms getDestErr.
type sameIDZeroKnob struct{ seen atomic.Bool }

// errDestReread is what the getDestErr knob returns: any error other than pgx.ErrNoRows.
var errDestReread = errors.New("reread failed")

// emailLockHook is a one-shot hook run on the transaction view right after it takes the email lock: fn edits the store
// (delete or mutate a row) the way a concurrent request would between the register's lookup and its write.
type emailLockHook struct {
	fired atomic.Bool
	fn    func(s *fakeStore)
}

func (h *emailLockHook) fire(s *fakeStore) {
	if h == nil || !h.fired.CompareAndSwap(false, true) {
		return
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	h.fn(s)
}

// uniqueViolation is the error a duplicate (email, fingerprint) insert returns.
func uniqueViolation() error {
	return &pgconn.PgError{Code: "23505", ConstraintName: "destinations_email_fingerprint_idx"}
}

// rewriteNotifsID changes a row's notifs id, as a committed replace would.
func (s *fakeStore) rewriteNotifsID(id, notifsID int64) {
	s.mu.Lock()
	defer s.mu.Unlock()
	for i := range s.dests {
		if s.dests[i].id == id {
			s.dests[i].notifsID = notifsID
		}
	}
}

// notifsIDOf is the current notifs id of a row (0 when it is gone), for tests that call the compare-and-set queries.
func (s *fakeStore) notifsIDOf(id int64) int64 {
	s.mu.Lock()
	defer s.mu.Unlock()
	for _, d := range s.dests {
		if d.id == id {
			return d.notifsID
		}
	}
	return 0
}

// casZero reports whether the same-id zero-rows knob is on (and records that it fired). The caller holds s.mu.
func (s *fakeStore) casZero() bool {
	if s.sameIDZero == nil {
		return false
	}
	s.sameIDZero.seen.Store(true)
	return true
}
