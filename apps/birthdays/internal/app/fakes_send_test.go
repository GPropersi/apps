package app

import (
	"context"
	"slices"
	"strconv"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgtype"

	"github.com/gpropersi/apps/apps/birthdays/internal/app/db"
)

// Fake rows and queries for the send-copies tables (migration 00009).

// fSendBatch is one send_batches row.
type fSendBatch struct {
	ID, SenderID, RecipientID int64
	Link                      bool
	CreatedAt                 time.Time // deterministic: sentBase plus one minute per id
}

// sentBase is the fake batches' epoch; batch n is created n minutes after it.
var sentBase = time.Date(2026, 3, 4, 5, 0, 0, 0, time.UTC)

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

// batchHook is a one-shot hook: fn runs once against the store the hooked call executes on, then it is spent. The
// pointer is shared by the transaction copies.
type batchHook struct {
	fn    func(st *fakeStore)
	fired bool
}

func (h *batchHook) fire(st *fakeStore) {
	if h != nil && !h.fired && h.fn != nil {
		h.fired = true
		h.fn(st)
	}
}

// removeBatch deletes a batch and its items (the ON DELETE CASCADE).
func (s *fakeStore) removeBatch(id int64) {
	s.sendBatches = slices.DeleteFunc(s.sendBatches, func(b fSendBatch) bool { return b.ID == id })
	s.sendItems = slices.DeleteFunc(s.sendItems, func(it fSendItem) bool { return it.BatchID == id })
}

// ListIncomingBatches mirrors the SQL: the recipient's batches, newest first (created_at, then id).
func (s *fakeStore) ListIncomingBatches(_ context.Context, recipientID int64) ([]db.ListIncomingBatchesRow, error) {
	if !s.inTx {
		s.mu.Lock()
		defer s.mu.Unlock()
	}
	if s.failListIncoming != nil {
		return nil, s.failListIncoming
	}
	var out []db.ListIncomingBatchesRow
	for _, b := range s.sendBatches {
		if b.RecipientID == recipientID {
			out = append(out, db.ListIncomingBatchesRow{ID: b.ID, SenderEmail: s.emailOf(b.SenderID), Link: b.Link,
				CreatedAt: pgtype.Timestamptz{Time: b.CreatedAt, Valid: true}})
		}
	}
	slices.SortFunc(out, func(x, y db.ListIncomingBatchesRow) int {
		if c := y.CreatedAt.Time.Compare(x.CreatedAt.Time); c != 0 {
			return c
		}
		return int(y.ID - x.ID)
	})
	s.afterListIncomingBatches.fire(s) // under s.mu: the hook mutates the store directly
	return out, nil
}

// ListIncomingItems mirrors the SQL: every item of the recipient's batches, by batch then id.
func (s *fakeStore) ListIncomingItems(_ context.Context, recipientID int64) ([]db.ListIncomingItemsRow, error) {
	if !s.inTx {
		s.mu.Lock()
		defer s.mu.Unlock()
	}
	if s.failListIncoming != nil {
		return nil, s.failListIncoming
	}
	if s.failListIncomingItems != nil {
		return nil, s.failListIncomingItems
	}
	var out []db.ListIncomingItemsRow
	for _, it := range s.sendItems {
		for _, b := range s.sendBatches {
			if b.ID == it.BatchID && b.RecipientID == recipientID {
				out = append(out, db.ListIncomingItemsRow{ID: it.ID, BatchID: it.BatchID, Name: it.Name, Month: it.Month,
					Day: it.Day, Year: pgtype.Int2{Int16: it.Year, Valid: it.Year != 0}, Yearly: it.Yearly, KindName: it.KindName})
			}
		}
	}
	slices.SortFunc(out, func(x, y db.ListIncomingItemsRow) int {
		if x.BatchID != y.BatchID {
			return int(x.BatchID - y.BatchID)
		}
		return int(x.ID - y.ID)
	})
	return out, nil
}

// LockIncomingBatch logs the lock, fires the one-shot hook before the existence check, then finds the recipient's batch.
func (s *fakeStore) LockIncomingBatch(_ context.Context, a db.LockIncomingBatchParams) (db.LockIncomingBatchRow, error) {
	s.logLock("lock-batch:" + strconv.FormatInt(a.BatchID, 10))
	if s.failAcceptQuery == "LockIncomingBatch" {
		return db.LockIncomingBatchRow{}, errBoom
	}
	s.onLockBatch.fire(s)
	for _, b := range s.sendBatches {
		if b.ID == a.BatchID && b.RecipientID == a.RecipientID {
			return db.LockIncomingBatchRow{ID: b.ID, SenderID: b.SenderID, Link: b.Link}, nil
		}
	}
	return db.LockIncomingBatchRow{}, pgx.ErrNoRows
}

// DeleteIncomingBatch removes the recipient's batch and its items (the ON DELETE CASCADE).
func (s *fakeStore) DeleteIncomingBatch(_ context.Context, a db.DeleteIncomingBatchParams) (int64, error) {
	if !s.inTx {
		s.mu.Lock()
		defer s.mu.Unlock()
	}
	if s.failDeleteIncoming != nil {
		return 0, s.failDeleteIncoming
	}
	for _, b := range s.sendBatches {
		if b.ID == a.BatchID && b.RecipientID == a.RecipientID {
			s.removeBatch(a.BatchID)
			return 1, nil
		}
	}
	return 0, nil
}

func (s *fakeStore) LockUserNoKey(_ context.Context, id int64) (int64, error) {
	s.logLock("lock-user-nokey:" + strconv.FormatInt(id, 10))
	if s.failAcceptQuery == "LockUserNoKey" {
		return 0, errBoom
	}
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
	if s.failLinked("GetUserIDByEmail") {
		return 0, errBoom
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
	if s.failLinked("ListUserLinkGroups") {
		return nil, errBoom
	}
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
	s.sendBatches = append(s.sendBatches, fSendBatch{ID: id, SenderID: a.SenderID, RecipientID: a.RecipientID, Link: a.Link,
		CreatedAt: sentBase.Add(time.Duration(id) * time.Minute)})
	return id, nil
}

func (s *fakeStore) emailOf(id int64) string {
	for e, u := range s.users {
		if u.ID == id {
			return e
		}
	}
	return ""
}

// ListSentBatches mirrors the SQL: the sender's batches, newest first (created_at, then id), with the item count.
func (s *fakeStore) ListSentBatches(_ context.Context, senderID int64) ([]db.ListSentBatchesRow, error) {
	if !s.inTx {
		s.mu.Lock()
		defer s.mu.Unlock()
	}
	if s.failListSent != nil {
		return nil, s.failListSent
	}
	var out []db.ListSentBatchesRow
	for _, b := range s.sendBatches {
		if b.SenderID != senderID {
			continue
		}
		var n int64
		for _, it := range s.sendItems {
			if it.BatchID == b.ID {
				n++
			}
		}
		out = append(out, db.ListSentBatchesRow{ID: b.ID, RecipientEmail: s.emailOf(b.RecipientID), Link: b.Link,
			CreatedAt: pgtype.Timestamptz{Time: b.CreatedAt, Valid: true}, ItemCount: n})
	}
	slices.SortFunc(out, func(x, y db.ListSentBatchesRow) int {
		if c := y.CreatedAt.Time.Compare(x.CreatedAt.Time); c != 0 {
			return c
		}
		return int(y.ID - x.ID)
	})
	return out, nil
}

// DeleteSentBatch removes the sender's batch and its items (the ON DELETE CASCADE).
func (s *fakeStore) DeleteSentBatch(_ context.Context, a db.DeleteSentBatchParams) (int64, error) {
	if !s.inTx {
		s.mu.Lock()
		defer s.mu.Unlock()
	}
	if s.failDeleteSent != nil {
		return 0, s.failDeleteSent
	}
	for i, b := range s.sendBatches {
		if b.ID == a.BatchID && b.SenderID == a.SenderID {
			s.sendBatches = slices.Delete(s.sendBatches, i, i+1)
			s.sendItems = slices.DeleteFunc(s.sendItems, func(it fSendItem) bool { return it.BatchID == a.BatchID })
			return 1, nil
		}
	}
	return 0, nil
}

// DeleteExpiredSendBatches removes every batch created at or before the cutoff, with its items; link groups and
// birthdays are never touched. The fake has no lock state, so the SKIP LOCKED behaviour is proven only in test_image.sh.
func (s *fakeStore) DeleteExpiredSendBatches(_ context.Context, cutoff pgtype.Timestamptz) (int64, error) {
	if !s.inTx {
		s.mu.Lock()
		defer s.mu.Unlock()
	}
	if s.failExpire != nil {
		return 0, s.failExpire
	}
	var ids []int64
	for _, b := range s.sendBatches {
		if !b.CreatedAt.After(cutoff.Time) {
			ids = append(ids, b.ID)
		}
	}
	for _, id := range ids {
		s.removeBatch(id)
	}
	return int64(len(ids)), nil
}

// SearchRecipientsByEmailPrefix mirrors the SQL: a byte-order prefix range over the users, only the viewer excluded.
func (s *fakeStore) SearchRecipientsByEmailPrefix(_ context.Context, a db.SearchRecipientsByEmailPrefixParams) ([]string, error) {
	if !s.inTx {
		s.mu.Lock()
		defer s.mu.Unlock()
	}
	s.searchRecipientCalls++
	if s.failSearchRecipients != nil {
		return nil, s.failSearchRecipients
	}
	var out []string
	for email, u := range s.users {
		if email >= a.Prefix && email < a.Upper && u.ID != a.ViewerID {
			out = append(out, email)
		}
	}
	slices.Sort(out)
	if int32(len(out)) > a.MaxRows {
		out = out[:a.MaxRows]
	}
	return out, nil
}

// recipientSearchCalls is the number of SearchRecipientsByEmailPrefix calls so far.
func (s *fakeStore) recipientSearchCalls() int {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.searchRecipientCalls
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
