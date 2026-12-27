package app

import (
	"context"
	"slices"
	"strconv"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgtype"

	"github.com/gpropersi/apps/apps/birthdays/internal/app/db"
)

// Fake rows and queries for the send-copies tables (migration 00009).

// fSendBatch is one send_batches row.
type fSendBatch struct {
	ID, SenderID, RecipientID int64
	Link                      bool
}

// fSendItem is one send_batch_items row; SourceBirthdayID 0 = NULL (the source date was deleted).
type fSendItem struct {
	ID, BatchID, SourceBirthdayID, LinkGroupID int64
	Name                                       string
	Month, Day                                 int16
	Year                                       int16 // 0 = NULL
	Yearly                                     bool
	KindName                                   string
}

// fLinkCut is one link_cuts row.
type fLinkCut struct {
	GroupID, CutterID, TargetID int64
}

// userHook is a one-shot hook for LockUserNoKey: the first lock of user id runs fn against the in-transaction store
// (before the existence check), then the hook is spent. The pointer is shared by the transaction copies.
type userHook struct {
	id    int64
	fn    func(tx *fakeStore)
	fired bool
}

func (s *fakeStore) LockUserNoKey(_ context.Context, id int64) (int64, error) {
	s.logLock("lock-user-nokey:" + strconv.FormatInt(id, 10))
	if h := s.onLockUserNoKey; h != nil && !h.fired && h.id == id && h.fn != nil {
		h.fired = true
		h.fn(s)
	}
	if _, ok := s.userByID(id); !ok {
		return 0, pgx.ErrNoRows
	}
	return id, nil
}

func (s *fakeStore) GetUserIDByEmail(_ context.Context, email string) (int64, error) {
	if !s.inTx { // a plain read races with another request's InTx state swap otherwise (the concurrent send tests)
		s.mu.Lock()
		defer s.mu.Unlock()
	}
	if s.forceRecipientID != 0 {
		return s.forceRecipientID, nil
	}
	if u, ok := s.users[email]; ok {
		return u.ID, nil
	}
	return 0, pgx.ErrNoRows
}

func (s *fakeStore) LockOwnedBirthdaysForSend(_ context.Context, a db.LockOwnedBirthdaysForSendParams) ([]db.LockOwnedBirthdaysForSendRow, error) {
	if h := s.onLockOwned; h != nil && !h.fired && h.fn != nil {
		h.fired = true
		h.fn(s, a.OwnerID)
	}
	var out []db.LockOwnedBirthdaysForSendRow
	for _, b := range s.birthdays {
		if b.OwnerID == a.OwnerID && slices.Contains(a.Ids, b.ID) {
			out = append(out, db.LockOwnedBirthdaysForSendRow{ID: b.ID, LinkGroupID: pgtype.Int8{Int64: b.LinkGroupID, Valid: b.LinkGroupID != 0}})
		}
	}
	slices.SortFunc(out, func(x, y db.LockOwnedBirthdaysForSendRow) int { return int(x.ID - y.ID) })
	for _, r := range out {
		s.logLock("lock-owned:" + strconv.FormatInt(r.ID, 10))
	}
	return out, nil
}

func (s *fakeStore) ListUserLinkGroups(_ context.Context, a db.ListUserLinkGroupsParams) ([]int64, error) {
	var out []int64
	for _, b := range s.birthdays {
		if b.OwnerID == a.UserID && b.LinkGroupID != 0 && slices.Contains(a.Groups, b.LinkGroupID) && !slices.Contains(out, b.LinkGroupID) {
			out = append(out, b.LinkGroupID)
		}
	}
	slices.Sort(out)
	return out, nil
}

func (s *fakeStore) InsertLinkGroup(_ context.Context) (int64, error) {
	id := int64(1)
	if len(s.linkGroups) > 0 {
		id = slices.Max(s.linkGroups) + 1
	}
	s.linkGroups = append(s.linkGroups, id)
	return id, nil
}

func (s *fakeStore) SetBirthdayLinkGroup(_ context.Context, a db.SetBirthdayLinkGroupParams) (int64, error) {
	var n int64
	for i, b := range s.birthdays {
		if b.ID == a.BirthdayID && b.OwnerID == a.OwnerID && b.LinkGroupID == 0 {
			s.birthdays[i].LinkGroupID = a.LinkGroupID
			n++
		}
	}
	if s.failLinkGroupShort && n > 0 {
		n--
	}
	return n, nil
}

func (s *fakeStore) CountPendingSent(_ context.Context, a db.CountPendingSentParams) (db.CountPendingSentRow, error) {
	var row db.CountPendingSentRow
	for _, b := range s.sendBatches {
		if b.SenderID == a.SenderID {
			row.Total++
			if b.RecipientID == a.RecipientID {
				row.Pair++
			}
		}
	}
	return row, nil
}

func (s *fakeStore) InsertSendBatch(_ context.Context, a db.InsertSendBatchParams) (int64, error) {
	if s.failInsertSendBatch != nil {
		return 0, s.failInsertSendBatch
	}
	id := int64(1)
	for _, b := range s.sendBatches {
		id = max(id, b.ID+1)
	}
	s.sendBatches = append(s.sendBatches, fSendBatch{ID: id, SenderID: a.SenderID, RecipientID: a.RecipientID, Link: a.Link})
	return id, nil
}

// InsertSendBatchItems snapshots the owner's dates (kind name through the fake kinds; kind 0 reads as Birthday).
func (s *fakeStore) InsertSendBatchItems(_ context.Context, a db.InsertSendBatchItemsParams) (int64, error) {
	var n int64
	for _, b := range s.birthdays {
		if b.OwnerID != a.OwnerID || !slices.Contains(a.Ids, b.ID) {
			continue
		}
		kindID := b.KindID
		if kindID == 0 {
			kindID = kindBirthdayID
		}
		var kindName string
		for _, k := range s.kinds {
			if k.ID == kindID {
				kindName = k.Name
			}
		}
		item := fSendItem{ID: int64(len(s.sendItems)) + 1, BatchID: a.BatchID, SourceBirthdayID: b.ID, Name: b.Name,
			Month: b.Month, Day: b.Day, Yearly: !b.OneOff, KindName: kindName}
		if b.Year.Valid {
			item.Year = b.Year.Int16
		}
		if a.Link {
			item.LinkGroupID = b.LinkGroupID
		}
		s.sendItems = append(s.sendItems, item)
		n++
	}
	if s.failInsertSendItems != nil {
		return 0, s.failInsertSendItems
	}
	if s.failSendItemsShort && n > 0 {
		n--
	}
	return n, nil
}
