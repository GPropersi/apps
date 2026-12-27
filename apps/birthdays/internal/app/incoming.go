package app

import (
	"errors"
	"net/http"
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
