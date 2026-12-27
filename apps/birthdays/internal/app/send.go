package app

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"slices"
	"strconv"
	"time"

	"github.com/go-chi/chi/v5"
	"github.com/jackc/pgx/v5"

	"github.com/gpropersi/apps/apps/birthdays/internal/app/db"
	"github.com/gpropersi/apps/apps/birthdays/internal/platform"
)

const (
	maxPendingPerPair   = 5  // pending batches one sender may hold for one recipient
	maxPendingPerSender = 20 // pending batches one sender may hold in all
	sendCopiesLimit     = 10 // sends per viewer per window
	sendCopiesWindow    = time.Minute
)

// Result codes of sendCopies; "" is success.
const (
	sendEmpty            = "empty"
	sendTooManyIDs       = "too_many_ids"
	sendInvalidEmail     = "invalid_email"
	sendSelf             = "self_send"
	sendNotOwned         = "not_owned"
	sendNotFound         = "not_found"
	sendUnknownRecipient = "unknown_recipient"
	sendPendingPair      = "too_many_pending_pair"
	sendPendingTotal     = "too_many_pending"
	sendRateLimited      = "rate_limited"
)

// sendResult is the outcome of sendCopies. code == "" is success: batchID != 0 means a batch was created (201), else
// every date was skipped (200).
type sendResult struct {
	code    string
	retry   time.Duration // set with rate_limited
	batchID int64
	created int
	skipped int
}

// sendStatus maps a result to its HTTP status. An unknown code is 500 (fail closed, never a 2xx).
func sendStatus(res sendResult) int {
	switch res.code {
	case "":
		if res.batchID != 0 {
			return http.StatusCreated
		}
		return http.StatusOK
	case sendEmpty, sendTooManyIDs, sendInvalidEmail, sendSelf, sendNotOwned:
		return http.StatusBadRequest
	case sendNotFound, sendUnknownRecipient:
		return http.StatusNotFound
	case sendPendingPair, sendPendingTotal:
		return http.StatusConflict
	case sendRateLimited:
		return http.StatusTooManyRequests
	}
	return http.StatusInternalServerError
}

// errSendRolledBack makes the send transaction roll back; the result's code says why.
var errSendRolledBack = errors.New("send copies rolled back")

// sendLimit is the per-viewer send limiter, created on first use with a late-bound clock (independent of memberLimit).
func (s *Server) sendLimit() *platform.WindowLimiter {
	s.sendLimiterOnce.Do(func() {
		s.sendLimiter = platform.NewWindowLimiter(sendCopiesLimit, sendCopiesWindow, func() time.Time { return s.now() })
	})
	return s.sendLimiter
}

// sendCopies snapshots the viewer's dates into one pending batch for the recipient. Check order (each stops at the
// first failure; checks 1-5 spend no budget): body shape, id count, email, self-send, visibility and ownership, the
// send limiter, the recipient lookup, then one transaction that locks both users (ascending id) before any date, and
// re-checks, applies the link skip, the pending caps and the writes. Any refusal leaves nothing behind.
func (s *Server) sendCopies(ctx context.Context, v viewer, raw []byte) (sendResult, error) {
	var in struct {
		IDs   json.RawMessage `json:"ids"`
		Email *string         `json:"email"`
		Link  *bool           `json:"link"`
	}
	if err := json.Unmarshal(raw, &in); err != nil || in.Email == nil || in.Link == nil {
		return sendResult{code: sendEmpty}, nil
	}
	ids, ok := interpretIDs(in.IDs)
	if !ok {
		return sendResult{code: sendEmpty}, nil
	}
	if len(ids) > maxBulkIDs {
		return sendResult{code: sendTooManyIDs}, nil
	}
	email, ok := shareEmail(*in.Email)
	if !ok {
		return sendResult{code: sendInvalidEmail}, nil
	}
	if email == v.email {
		return sendResult{code: sendSelf}, nil
	}
	link := *in.Link
	slices.Sort(ids)
	ids = slices.Compact(ids)
	_, shared, missing, err := classifyBulkIDs(ctx, s.Store, v, ids)
	if err != nil {
		return sendResult{}, err
	}
	if len(missing) > 0 {
		return sendResult{code: sendNotFound}, nil
	}
	if len(shared) > 0 {
		return sendResult{code: sendNotOwned}, nil
	}
	if retry, allowed := s.sendLimit().Allow(v.email); !allowed {
		return sendResult{code: sendRateLimited, retry: retry}, nil
	}
	recipientID, err := s.Store.GetUserIDByEmail(ctx, email)
	if errors.Is(err, pgx.ErrNoRows) {
		return sendResult{code: sendUnknownRecipient}, nil
	}
	if err != nil {
		return sendResult{}, err
	}
	if recipientID == v.user.ID {
		return sendResult{code: sendSelf}, nil
	}

	var res sendResult
	fail := func(code string) error {
		res = sendResult{code: code}
		return errSendRolledBack
	}
	err = s.Tx.InTx(ctx, func(q db.Querier) error {
		// Both user rows, ascending id, before any date row (the global lock order).
		for _, uid := range []int64{min(v.user.ID, recipientID), max(v.user.ID, recipientID)} {
			if _, err := q.LockUserNoKey(ctx, uid); err != nil {
				if !errors.Is(err, pgx.ErrNoRows) {
					return err
				}
				if uid == recipientID {
					return fail(sendUnknownRecipient)
				}
				return fail(sendNotFound)
			}
		}
		rows, err := q.LockOwnedBirthdaysForSend(ctx, db.LockOwnedBirthdaysForSendParams{OwnerID: v.user.ID, Ids: ids})
		if err != nil {
			return err
		}
		_, shared, missing, err := classifyBulkIDs(ctx, q, v, ids)
		if err != nil {
			return err
		}
		switch {
		case len(missing) > 0:
			return fail(sendNotFound)
		case len(shared) > 0:
			return fail(sendNotOwned)
		case len(rows) != len(ids):
			return fail(sendNotFound)
		}

		// Link skip: only after both user locks, so a concurrent accept by the recipient cannot slip in.
		skip := map[int64]bool{}
		if link {
			var groups []int64
			for _, r := range rows {
				if r.LinkGroupID.Valid {
					groups = append(groups, r.LinkGroupID.Int64)
				}
			}
			if len(groups) > 0 {
				held, err := q.ListUserLinkGroups(ctx, db.ListUserLinkGroupsParams{UserID: recipientID, Groups: groups})
				if err != nil {
					return err
				}
				for _, r := range rows {
					if r.LinkGroupID.Valid && slices.Contains(held, r.LinkGroupID.Int64) {
						skip[r.ID] = true
					}
				}
			}
		}
		var copyIDs []int64
		var ungrouped []int64
		for _, r := range rows {
			if skip[r.ID] {
				continue
			}
			copyIDs = append(copyIDs, r.ID)
			if !r.LinkGroupID.Valid {
				ungrouped = append(ungrouped, r.ID)
			}
		}
		res.skipped = len(skip)
		if len(copyIDs) == 0 {
			return nil // all skipped: nothing written, no cap check, no group
		}

		counts, err := q.CountPendingSent(ctx, db.CountPendingSentParams{SenderID: v.user.ID, RecipientID: recipientID})
		if err != nil {
			return err
		}
		if counts.Pair >= maxPendingPerPair {
			return fail(sendPendingPair)
		}
		if counts.Total >= maxPendingPerSender {
			return fail(sendPendingTotal)
		}

		if link {
			for _, id := range ungrouped {
				g, err := q.InsertLinkGroup(ctx)
				if err != nil {
					return err
				}
				n, err := q.SetBirthdayLinkGroup(ctx, db.SetBirthdayLinkGroupParams{LinkGroupID: g, BirthdayID: id, OwnerID: v.user.ID})
				if err != nil {
					return err
				}
				if n != 1 {
					return fail(sendNotFound)
				}
			}
		}
		batchID, err := q.InsertSendBatch(ctx, db.InsertSendBatchParams{SenderID: v.user.ID, RecipientID: recipientID, Link: link})
		if err != nil {
			return err
		}
		n, err := q.InsertSendBatchItems(ctx, db.InsertSendBatchItemsParams{BatchID: batchID, Link: link, OwnerID: v.user.ID, Ids: copyIDs})
		if err != nil {
			return err
		}
		if n != int64(len(copyIDs)) {
			return fail(sendNotFound)
		}
		res.batchID, res.created = batchID, len(copyIDs)
		return nil
	})
	switch {
	case errors.Is(err, errSendRolledBack):
		if res.code == "" { // fail closed: a rollback without a code is the not-found answer
			res.code = sendNotFound
		}
		return sendResult{code: res.code}, nil
	case err != nil:
		return sendResult{}, err
	}
	if res.batchID != 0 {
		s.enqueueBatchNotify(ctx, res.batchID)
	}
	return res, nil
}

// notifyBatchEnqueueTimeout bounds the post-commit enqueue, so a hung Redis holds the response at most this long.
const notifyBatchEnqueueTimeout = 3 * time.Second

// enqueueBatchNotify queues the batch's one notification after the send committed. It never changes the send's
// outcome: a missing queue, a full queue or any other error is a log line. It runs on a context detached from the
// request, so a client disconnect after the commit cannot drop the notification.
func (s *Server) enqueueBatchNotify(ctx context.Context, batchID int64) {
	if s.Queue == nil {
		s.Logger.Warn("notify batch: no queue", "batch_id", batchID)
		return
	}
	enqCtx, cancel := context.WithTimeout(context.WithoutCancel(ctx), notifyBatchEnqueueTimeout)
	defer cancel()
	if _, _, err := s.Queue.EnqueueUnique(enqCtx, jobNotifyBatch, batchNotifyKey(batchID),
		notifyBatchPayload{BatchID: batchID}, notifyBatchDedupeTTL); err != nil {
		s.Logger.Error("notify batch: enqueue failed", "batch_id", batchID, "error_class", fmt.Sprintf("%T", err),
			"full", errors.Is(err, platform.ErrQueueFull))
	}
}

// sendHTTPStatus is sendStatus plus the log line for an unknown result code (never a 2xx; the code is a fixed enum
// string, no user data).
func (s *Server) sendHTTPStatus(res sendResult) int {
	status := sendStatus(res)
	if status == http.StatusInternalServerError {
		s.Logger.Error("send copies: unknown result code", "code", res.code)
	}
	return status
}

// handleSendCopies sends the viewer's dates to a recipient as one pending batch. One INFO line records the outcome
// (code or ok, counts, link) and never the email or ids.
func (s *Server) handleSendCopies(w http.ResponseWriter, r *http.Request) {
	v, ok := s.ensureUser(w, r)
	if !ok {
		return
	}
	raw, tooLarge := readBody(r)
	if tooLarge {
		writeError(w, http.StatusRequestEntityTooLarge, "too_large")
		return
	}
	res, err := s.sendCopies(r.Context(), v, raw)
	if err != nil {
		s.Logger.Error("send copies: failed", "error_class", fmt.Sprintf("%T", err))
		s.internal(w, r, "send copies", err)
		return
	}
	code := res.code
	if code == "" {
		code = "ok"
	}
	s.Logger.Info("send copies", "code", code, "created", res.created, "skipped", res.skipped, "link", sendLinkRequested(raw))
	s.writeSendResult(w, res)
}

// sendLinkRequested reads the body's link flag for the outcome log; an unreadable body is false.
func sendLinkRequested(raw []byte) bool {
	var in struct {
		Link *bool `json:"link"`
	}
	if json.Unmarshal(raw, &in) != nil || in.Link == nil {
		return false
	}
	return *in.Link
}

// writeSendResult writes the answer for a sendResult. An unknown code is 500 {"error":"internal"}, never the raw code.
func (s *Server) writeSendResult(w http.ResponseWriter, res sendResult) {
	status := s.sendHTTPStatus(res)
	switch {
	case res.code == sendRateLimited:
		w.Header().Set("Retry-After", strconv.Itoa(platform.RetryAfterSeconds(res.retry)))
		writeError(w, status, sendRateLimited)
	case status == http.StatusInternalServerError:
		writeError(w, status, "internal")
	case res.code != "":
		writeError(w, status, res.code)
	case status == http.StatusCreated:
		writeJSON(w, status, map[string]any{"batch_id": res.batchID, "created": res.created, "skipped": res.skipped})
	default:
		writeJSON(w, status, map[string]any{"created": 0, "skipped": res.skipped})
	}
}

type sentBatchJSON struct {
	ID        int64  `json:"id"`
	Email     string `json:"email"`
	Link      bool   `json:"link"`
	CreatedAt string `json:"created_at"`
	Count     int64  `json:"count"`
}

// handleListSent lists the viewer's unanswered sends, newest first.
func (s *Server) handleListSent(w http.ResponseWriter, r *http.Request) {
	v, ok := s.ensureUser(w, r)
	if !ok {
		return
	}
	rows, err := s.Store.ListSentBatches(r.Context(), v.user.ID)
	if err != nil {
		s.internal(w, r, "list sent", err)
		return
	}
	out := make([]sentBatchJSON, 0, len(rows))
	for _, b := range rows {
		out = append(out, sentBatchJSON{ID: b.ID, Email: b.RecipientEmail, Link: b.Link,
			CreatedAt: b.CreatedAt.Time.UTC().Format(time.RFC3339), Count: b.ItemCount})
	}
	writeJSON(w, http.StatusOK, map[string][]sentBatchJSON{"batches": out})
}

// batchPathID parses the {batch_id} path value: digits only (no "+5"), at least 1, and no overflow.
func batchPathID(r *http.Request) (int64, bool) {
	raw := chi.URLParam(r, "batch_id")
	id, err := strconv.ParseInt(raw, 10, 64)
	if err != nil || id < 1 || strconv.FormatInt(id, 10) != raw {
		return 0, false
	}
	return id, true
}

// handleCancelSent deletes one of the viewer's unanswered batches (its items cascade). Anything else is 404.
func (s *Server) handleCancelSent(w http.ResponseWriter, r *http.Request) {
	v, ok := s.ensureUser(w, r)
	if !ok {
		return
	}
	id, ok := batchPathID(r)
	if !ok {
		writeError(w, http.StatusNotFound, "batch_not_found")
		return
	}
	n, err := s.Store.DeleteSentBatch(r.Context(), db.DeleteSentBatchParams{BatchID: id, SenderID: v.user.ID})
	if err != nil {
		s.internal(w, r, "cancel sent", err)
		return
	}
	if n != 1 {
		writeError(w, http.StatusNotFound, "batch_not_found")
		return
	}
	w.WriteHeader(http.StatusNoContent)
}
