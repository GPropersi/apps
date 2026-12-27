package app

import (
	"encoding/json"
	"errors"
	"net/http"
	"slices"
	"time"

	"github.com/jackc/pgx/v5"

	"github.com/gpropersi/apps/apps/birthdays/internal/app/db"
)

// errBatchGone rolls a recipient-side transaction back when the batch is not the viewer's pending one.
var errBatchGone = errors.New("incoming batch not found")

type incomingItemJSON struct {
	ID       int64  `json:"id"`
	Name     string `json:"name"`
	Month    int16  `json:"month"`
	Day      int16  `json:"day"`
	Year     *int16 `json:"year"`
	Yearly   bool   `json:"yearly"`
	KindName string `json:"kind_name"`
}

type incomingBatchJSON struct {
	ID          int64              `json:"id"`
	SenderEmail string             `json:"sender_email"`
	Link        bool               `json:"link"`
	CreatedAt   string             `json:"created_at"`
	Items       []incomingItemJSON `json:"items"`
}

// handleListIncoming lists the viewer's pending batches, newest first. The two reads share no snapshot, so a batch
// that has no items at the second read (answered or cancelled in between) is left out.
func (s *Server) handleListIncoming(w http.ResponseWriter, r *http.Request) {
	v, ok := s.ensureUser(w, r)
	if !ok {
		return
	}
	batches, err := s.Store.ListIncomingBatches(r.Context(), v.user.ID)
	if err != nil {
		s.internal(w, r, "list incoming batches", err)
		return
	}
	items, err := s.Store.ListIncomingItems(r.Context(), v.user.ID)
	if err != nil {
		s.internal(w, r, "list incoming items", err)
		return
	}
	byBatch := make(map[int64][]incomingItemJSON, len(batches))
	for _, it := range items {
		byBatch[it.BatchID] = append(byBatch[it.BatchID], incomingItemJSON{ID: it.ID, Name: it.Name, Month: it.Month,
			Day: it.Day, Year: yearPtr(it.Year), Yearly: it.Yearly, KindName: it.KindName})
	}
	out := make([]incomingBatchJSON, 0, len(batches))
	for _, b := range batches {
		its := byBatch[b.ID]
		if len(its) == 0 {
			continue
		}
		out = append(out, incomingBatchJSON{ID: b.ID, SenderEmail: b.SenderEmail, Link: b.Link,
			CreatedAt: b.CreatedAt.Time.UTC().Format(time.RFC3339), Items: its})
	}
	writeJSON(w, http.StatusOK, map[string][]incomingBatchJSON{"batches": out})
}

// handleDeclineIncoming deletes one of the viewer's pending incoming batches (its items cascade). The batch row is
// locked first so a concurrent accept or cancel is serialized; anything that is not the viewer's pending batch is 404.
func (s *Server) handleDeclineIncoming(w http.ResponseWriter, r *http.Request) {
	v, ok := s.ensureUser(w, r)
	if !ok {
		return
	}
	id, ok := batchPathID(r)
	if !ok {
		writeError(w, http.StatusNotFound, "batch_not_found")
		return
	}
	err := s.Tx.InTx(r.Context(), func(q db.Querier) error {
		if _, err := q.LockIncomingBatch(r.Context(), db.LockIncomingBatchParams{BatchID: id, RecipientID: v.user.ID}); err != nil {
			if errors.Is(err, pgx.ErrNoRows) {
				return errBatchGone
			}
			return err
		}
		n, err := q.DeleteIncomingBatch(r.Context(), db.DeleteIncomingBatchParams{BatchID: id, RecipientID: v.user.ID})
		if err != nil {
			return err
		}
		if n != 1 {
			return errBatchGone
		}
		return nil
	})
	if errors.Is(err, errBatchGone) {
		writeError(w, http.StatusNotFound, "batch_not_found")
		return
	}
	if err != nil {
		s.internal(w, r, "decline incoming", err)
		return
	}
	w.WriteHeader(http.StatusNoContent)
}

// Result codes of an accept that was refused under the locks; anything not listed answers 404 (fail closed).
const (
	acceptNotFound = "batch_not_found"
	acceptTooMany  = "too_many_birthdays"
)

// errAcceptRolledBack makes the accept transaction roll back; acceptResult.code says why.
var errAcceptRolledBack = errors.New("accept incoming rolled back")

// acceptResult is what an accept transaction decided. room is only meaningful for acceptTooMany.
type acceptResult struct {
	code     string
	room     int64
	created  int
	unlinked int
}

// acceptStatus maps a refusal code to its HTTP status and error string; an unknown code is 404 batch_not_found.
func acceptStatus(code string) (int, string) {
	if code == acceptTooMany {
		return http.StatusConflict, acceptTooMany
	}
	return http.StatusNotFound, acceptNotFound
}

// handleAcceptIncoming turns the ticked items of the viewer's pending batch into owned copies and deletes the batch
// (unticked items go with it). Check order: batch id, body size, body shape (all before any DB read), distinct id
// count; then one transaction: the batch row, then the user rows ascending (the sender's only for a linked batch),
// item membership, the 500-date cap, the copies, their reminders and the batch delete. Any refusal rolls everything back.
func (s *Server) handleAcceptIncoming(w http.ResponseWriter, r *http.Request) {
	v, ok := s.ensureUser(w, r)
	if !ok {
		return
	}
	batchID, ok := batchPathID(r)
	if !ok {
		writeError(w, http.StatusNotFound, acceptNotFound)
		return
	}
	raw, tooLarge := readBody(r)
	if tooLarge {
		writeError(w, http.StatusRequestEntityTooLarge, "too_large")
		return
	}
	var in struct {
		ItemIDs json.RawMessage `json:"item_ids"`
	}
	if err := json.Unmarshal(raw, &in); err != nil {
		writeError(w, http.StatusBadRequest, "empty")
		return
	}
	ids, ok := interpretIDs(in.ItemIDs)
	if !ok {
		writeError(w, http.StatusBadRequest, "empty")
		return
	}
	slices.Sort(ids)
	ids = slices.Compact(ids)
	if len(ids) > maxBulkIDs { // a batch holds at most 500 items, so some id is foreign
		writeError(w, http.StatusNotFound, acceptNotFound)
		return
	}

	ctx := r.Context()
	var res acceptResult
	fail := func(code string) error {
		res = acceptResult{code: code}
		return errAcceptRolledBack
	}
	err := s.Tx.InTx(ctx, func(q db.Querier) error {
		batch, err := q.LockIncomingBatch(ctx, db.LockIncomingBatchParams{BatchID: batchID, RecipientID: v.user.ID})
		if errors.Is(err, pgx.ErrNoRows) {
			return fail(acceptNotFound)
		}
		if err != nil {
			return err
		}
		lockIDs := []int64{v.user.ID}
		if batch.Link {
			lockIDs = append(lockIDs, batch.SenderID)
		}
		slices.Sort(lockIDs)
		lockIDs = slices.Compact(lockIDs)
		for _, uid := range lockIDs {
			if _, err := q.LockUserNoKey(ctx, uid); err != nil {
				if errors.Is(err, pgx.ErrNoRows) {
					return fail(acceptNotFound)
				}
				return err
			}
		}
		items, err := q.ListBatchItems(ctx, batchID)
		if err != nil {
			return err
		}
		groupOf := make(map[int64]int64, len(items))
		for _, it := range items {
			groupOf[it.ID] = it.LinkGroupID.Int64 // 0 = NULL
		}
		var groups []int64
		for _, id := range ids {
			g, ok := groupOf[id]
			if !ok {
				return fail(acceptNotFound)
			}
			if g != 0 && !slices.Contains(groups, g) {
				groups = append(groups, g)
			}
		}
		owned, err := q.CountOwnedBirthdays(ctx, v.user.ID)
		if err != nil {
			return err
		}
		if owned+int64(len(ids)) > maxOwnedBirthdays {
			res = acceptResult{code: acceptTooMany, room: max(0, maxOwnedBirthdays-owned)}
			return errAcceptRolledBack
		}
		joinable := []int64{}
		if batch.Link && len(groups) > 0 {
			if joinable, err = q.ListUserLinkGroups(ctx, db.ListUserLinkGroupsParams{UserID: batch.SenderID, Groups: groups}); err != nil {
				return err
			}
		}
		created, err := q.InsertBirthdayCopies(ctx, db.InsertBirthdayCopiesParams{OwnerID: v.user.ID, Joinable: joinable,
			BatchID: batchID, ItemIds: ids})
		if err != nil {
			return err
		}
		if len(created) != len(ids) {
			return fail(acceptNotFound)
		}
		if v.user.AutoRemind {
			n, err := q.InsertCopyReminders(ctx, db.InsertCopyRemindersParams{UserID: v.user.ID,
				Offsets: slices.Clone(v.user.DefaultOffsets), Ids: created})
			if err != nil {
				return err
			}
			if n != int64(len(ids)) {
				return fail(acceptNotFound)
			}
		}
		n, err := q.DeleteIncomingBatch(ctx, db.DeleteIncomingBatchParams{BatchID: batchID, RecipientID: v.user.ID})
		if err != nil {
			return err
		}
		if n != 1 {
			return fail(acceptNotFound)
		}
		res = acceptResult{created: len(ids)}
		if batch.Link {
			for _, id := range ids {
				if g := groupOf[id]; g == 0 || !slices.Contains(joinable, g) {
					res.unlinked++
				}
			}
		}
		return nil
	})
	switch {
	case errors.Is(err, errAcceptRolledBack):
		status, code := acceptStatus(res.code)
		if status == http.StatusConflict {
			writeJSON(w, status, map[string]any{"error": code, "room": res.room})
			return
		}
		writeError(w, status, code)
	case err != nil:
		s.internal(w, r, "accept incoming", err)
	default:
		writeJSON(w, http.StatusOK, map[string]int{"created": res.created, "unlinked": res.unlinked})
	}
}
