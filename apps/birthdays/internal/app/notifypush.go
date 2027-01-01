package app

import (
	"context"
	"errors"
	"log/slog"
	"net/http"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
	"github.com/jackc/pgx/v5/pgtype"

	"github.com/gpropersi/apps/apps/birthdays/internal/app/db"
	"github.com/gpropersi/apps/apps/birthdays/internal/platform"
)

// errWebPushRowGone: the row a register meant to update vanished (or stopped being webpush) under the lock, or a
// Remove deleted it between the in-transaction lookup and the update.
var errWebPushRowGone = errors.New("webpush row gone")

// pgUniqueViolation is the SQLSTATE of a unique index violation.
const pgUniqueViolation = "23505"

// markSentTimeout bounds the last-sent write, which runs detached from the request's cancellation.
const markSentTimeout = 5 * time.Second

// handleWebPushKey relays whether the hub has browser push on. It always answers 200 with exactly one state: only the
// hub's own disabled answer and a missing Notifier are "disabled"; any failure to learn the state (5xx, timeout,
// unconfigured client, unreadable answer) is "unavailable", so the web can retry instead of hiding the feature.
func (s *Server) handleWebPushKey(w http.ResponseWriter, r *http.Request) {
	if _, ok := s.ensureUser(w, r); !ok {
		return
	}
	if s.Notifs == nil {
		writeJSON(w, http.StatusOK, map[string]string{"state": "disabled"})
		return
	}
	key, err := s.Notifs.WebPushKey(r.Context())
	switch {
	case err == nil && key.State == platform.WebPushKeyEnabled:
		writeJSON(w, http.StatusOK, map[string]string{"state": "enabled", "public_key": key.PublicKey})
	case err == nil && key.State == platform.WebPushKeyDisabled:
		writeJSON(w, http.StatusOK, map[string]string{"state": "disabled"})
	default: // an error, or any state that is not explicitly enabled or disabled, fails closed to unavailable
		attrs := []any{"method", r.Method, "path", r.URL.Path, "step", "webpush_key"}
		var ne *platform.NotifsError
		switch {
		case errors.As(err, &ne):
			attrs = append(attrs, "status", ne.Status)
		case errors.Is(err, platform.ErrNotifsUnconfigured):
			attrs = append(attrs, "class", "unconfigured")
		case errors.Is(err, platform.ErrNotifsRetryable):
			attrs = append(attrs, "class", "retryable")
		default:
			attrs = append(attrs, "class", "unavailable")
		}
		s.Logger.Error("notify failed", attrs...)
		writeJSON(w, http.StatusOK, map[string]string{"state": "unavailable"})
	}
}

// cleanupHubDestination deletes a just-created hub destination best effort: a failure is warn-logged with the step and
// status only and never changes the answer.
func (s *Server) cleanupHubDestination(ctx context.Context, email string, notifsID int64, step string) {
	cctx, cancel := context.WithTimeout(context.WithoutCancel(ctx), cleanupTimeout)
	defer cancel()
	if err := s.Notifs.DeletePersonalDestination(cctx, email, notifsID); err != nil {
		s.Logger.Warn("notify cleanup failed", "step", step, "status", platform.NotifsStatus(err))
	}
}

// handleRegisterWebPush registers a browser as a webpush destination, or updates the same device in place (same
// fingerprint) or the device named by `replaces`, keeping the local id so routing rules keep pointing at it. The hub
// create runs before the transaction and only local writes run inside it, like handlePostDestination. The endpoint and
// keys go to the hub and are never stored, logged or echoed: the local row keeps only the fingerprint.
func (s *Server) handleRegisterWebPush(w http.ResponseWriter, r *http.Request) {
	v, ok := s.ensureUser(w, r)
	if !ok {
		return
	}
	var body struct {
		Subscription *struct {
			Endpoint string `json:"endpoint"`
			Keys     struct {
				P256DH string `json:"p256dh"`
				Auth   string `json:"auth"`
			} `json:"keys"`
		} `json:"subscription"`
		Device     string `json:"device"`
		Replaces   *int64 `json:"replaces"`
		Standalone *bool  `json:"standalone"` // absent: unknown, so an update keeps the stored value
	}
	if ok, handled := decodeBody(w, r, &body); !ok {
		if !handled {
			writeError(w, http.StatusBadRequest, "invalid_subscription")
		}
		return
	}
	sub := body.Subscription
	if sub == nil || sub.Endpoint == "" || sub.Keys.P256DH == "" || sub.Keys.Auth == "" {
		writeError(w, http.StatusBadRequest, "invalid_subscription")
		return
	}
	label, err := platform.CleanDeviceLabel(body.Device)
	if err != nil {
		writeError(w, http.StatusBadRequest, "invalid_label")
		return
	}
	wsub := platform.WebPushSubscription{Endpoint: sub.Endpoint, P256DH: sub.Keys.P256DH, Auth: sub.Keys.Auth}
	if err := platform.ValidWebPushSubscription(wsub); err != nil {
		writeError(w, http.StatusBadRequest, "invalid_endpoint")
		return
	}
	ctx := r.Context()
	fp := platform.EndpointFingerprint(sub.Endpoint)
	if body.Replaces != nil {
		if *body.Replaces < 1 {
			writeError(w, http.StatusNotFound, "not_found")
			return
		}
		a, err := s.Store.GetOwnDestination(ctx, db.GetOwnDestinationParams{DestinationID: *body.Replaces, UserID: v.user.ID})
		if errors.Is(err, pgx.ErrNoRows) {
			writeError(w, http.StatusNotFound, "not_found")
			return
		}
		if err != nil {
			s.internal(w, r, "get destination", err)
			return
		}
		if a.Kind != "webpush" {
			writeError(w, http.StatusConflict, "not_webpush")
			return
		}
	} else {
		// Unlocked pre-check: the authoritative lookup runs under LockUser in the transaction.
		_, err := s.Store.GetOwnWebPushByFingerprint(ctx, db.GetOwnWebPushByFingerprintParams{UserID: v.user.ID, Fingerprint: fp})
		switch {
		case err == nil: // the device is already registered: an in-place update, which the cap does not block
		case !errors.Is(err, pgx.ErrNoRows):
			s.internal(w, r, "get webpush by fingerprint", err)
			return
		default:
			n, cerr := s.Store.CountDestinations(ctx, v.user.ID)
			if cerr != nil {
				s.internal(w, r, "count destinations", cerr)
				return
			}
			if n >= maxDestinations {
				writeError(w, http.StatusConflict, "too_many_destinations")
				return
			}
		}
	}
	if s.Notifs == nil {
		writeError(w, http.StatusConflict, "webpush_disabled")
		return
	}

	notifsID, err := s.Notifs.CreatePersonalDestination(ctx, v.email, platform.WebPushInput(label, wsub))
	if err != nil {
		attrs := []any{"method", r.Method, "path", r.URL.Path, "step", "create webpush destination"}
		if st := platform.NotifsStatus(err); st != 0 {
			attrs = append(attrs, "status", st)
		}
		class := platform.ClassifyWebPushRegister(err)
		attrs = append(attrs, "class", class.String())
		s.Logger.Error("notify failed", attrs...)
		switch class {
		case platform.WebPushRegisterDisabled:
			writeError(w, http.StatusConflict, "webpush_disabled")
		case platform.WebPushRegisterInvalidEndpoint:
			writeError(w, http.StatusBadRequest, "invalid_endpoint")
		case platform.WebPushRegisterLimit:
			writeError(w, http.StatusConflict, "webpush_limit")
		default:
			writeError(w, http.StatusFailedDependency, "webpush_unavailable")
		}
		return
	}

	var standalone pgtype.Bool
	if body.Standalone != nil {
		standalone = pgtype.Bool{Bool: *body.Standalone, Valid: true}
	}
	var row destRow
	var oldNotifsID int64
	inserted, full := false, false
	err = s.Tx.InTx(ctx, func(q db.Querier) error {
		inserted, full, oldNotifsID = false, false, 0
		if _, err := q.LockUser(ctx, v.user.ID); err != nil {
			return err
		}
		var target int64
		b, err := q.GetOwnWebPushByFingerprint(ctx, db.GetOwnWebPushByFingerprintParams{UserID: v.user.ID, Fingerprint: fp})
		switch {
		case err == nil: // the fingerprint match wins over `replaces`
			target, oldNotifsID = b.ID, b.NotifsID
		case !errors.Is(err, pgx.ErrNoRows):
			return err
		case body.Replaces != nil:
			a, err := q.GetOwnDestination(ctx, db.GetOwnDestinationParams{DestinationID: *body.Replaces, UserID: v.user.ID})
			if errors.Is(err, pgx.ErrNoRows) {
				return errWebPushRowGone
			}
			if err != nil {
				return err
			}
			if a.Kind != "webpush" {
				return errWebPushRowGone
			}
			target, oldNotifsID = a.ID, a.NotifsID
		}
		if target != 0 {
			u, err := q.UpdateOwnWebPushDestination(ctx, db.UpdateOwnWebPushDestinationParams{NotifsID: notifsID,
				Fingerprint: fp, Hint: fp[:4], Standalone: standalone, DestinationID: target, UserID: v.user.ID})
			if errors.Is(err, pgx.ErrNoRows) {
				return errWebPushRowGone // a Remove deleted the row after the lookup
			}
			if err != nil {
				return err
			}
			row = destRow(u)
			return nil
		}
		n, err := q.CountDestinations(ctx, v.user.ID)
		if err != nil {
			return err
		}
		if n >= maxDestinations {
			full = true
			return nil
		}
		i, err := q.InsertDestination(ctx, db.InsertDestinationParams{UserID: v.user.ID, NotifsID: notifsID, Kind: "webpush",
			Label: DefaultDeviceName(label), Hint: fp[:4], Fingerprint: pgtype.Text{String: fp, Valid: true},
			DeviceType: pgtype.Text{String: label, Valid: true}, Standalone: standalone})
		if err != nil {
			return err
		}
		row = destRow(i)
		inserted = true
		return nil
	})
	if err != nil || full {
		s.cleanupHubDestination(ctx, v.email, notifsID, "delete orphan destination")
	}
	switch {
	case err == nil && !full:
		// committed
	case err == nil && full:
		writeError(w, http.StatusConflict, "too_many_destinations")
		return
	case errors.Is(err, errWebPushRowGone):
		writeError(w, http.StatusNotFound, "not_found")
		return
	default:
		var pgErr *pgconn.PgError
		if !errors.As(err, &pgErr) || pgErr.Code != pgUniqueViolation {
			s.internal(w, r, "store webpush destination", err)
			return
		}
		// A concurrent register won the unique index (not reachable under LockUser, handled defensively): answer with the
		// winner's row. The re-read uses the store, outside the rolled-back transaction.
		b, rerr := s.Store.GetOwnWebPushByFingerprint(ctx, db.GetOwnWebPushByFingerprintParams{UserID: v.user.ID, Fingerprint: fp})
		if errors.Is(rerr, pgx.ErrNoRows) {
			writeError(w, http.StatusNotFound, "not_found")
			return
		}
		if rerr != nil {
			s.internal(w, r, "reread webpush by fingerprint", rerr)
			return
		}
		row, oldNotifsID = destRow(b), 0
	}
	if oldNotifsID != 0 && oldNotifsID != notifsID {
		s.cleanupHubDestination(ctx, v.email, oldNotifsID, "delete replaced destination")
	}
	set, err := s.settingsFor(ctx, v.user)
	if err != nil {
		s.internal(w, r, "settings", err)
		return
	}
	status := http.StatusOK
	if inserted {
		status = http.StatusCreated
	}
	writeJSON(w, status, map[string]any{"destination": destJSON(row), "settings": set})
}

// handleRenameDestination renames one of the caller's push devices. Only `label` changes: the type, the added date and the
// last-sent date stay. Discord and webhook rows are not renamed (409), and nothing is sent to the hub.
func (s *Server) handleRenameDestination(w http.ResponseWriter, r *http.Request) {
	v, ok := s.ensureUser(w, r)
	if !ok {
		return
	}
	id, ok := pathID(r)
	if !ok {
		writeError(w, http.StatusNotFound, "not_found")
		return
	}
	var body struct {
		Label string `json:"label"`
	}
	if ok, handled := decodeBody(w, r, &body); !ok {
		if !handled {
			writeError(w, http.StatusBadRequest, "invalid_label")
		}
		return
	}
	label, err := platform.CleanDeviceLabel(body.Label)
	if err != nil {
		writeError(w, http.StatusBadRequest, "invalid_label")
		return
	}
	ctx := r.Context()
	d, err := s.Store.GetOwnDestination(ctx, db.GetOwnDestinationParams{DestinationID: id, UserID: v.user.ID})
	if errors.Is(err, pgx.ErrNoRows) {
		writeError(w, http.StatusNotFound, "not_found")
		return
	}
	if err != nil {
		s.internal(w, r, "get destination", err)
		return
	}
	if d.Kind != "webpush" {
		writeError(w, http.StatusConflict, "not_webpush")
		return
	}
	row, err := s.Store.RenameOwnWebPushDestination(ctx, db.RenameOwnWebPushDestinationParams{Label: label, DestinationID: id, UserID: v.user.ID})
	if errors.Is(err, pgx.ErrNoRows) {
		writeError(w, http.StatusNotFound, "not_found") // removed after the lookup
		return
	}
	if err != nil {
		s.internal(w, r, "rename destination", err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"destination": destJSON(destRow(row))})
}

// markWebPushSent records last_sent_at for the push devices among notifsIDs after the hub accepted a send. A failed
// write is a warning (user id and count) and never changes the answer or the job result.
func markWebPushSent(ctx context.Context, store db.Querier, log *slog.Logger, userID int64, notifsIDs []int64) {
	if len(notifsIDs) == 0 {
		return
	}
	writeCtx, cancel := context.WithTimeout(context.WithoutCancel(ctx), markSentTimeout)
	defer cancel()
	if _, err := store.MarkWebPushSent(writeCtx, db.MarkWebPushSentParams{UserID: userID, NotifsIds: notifsIDs}); err != nil {
		log.Warn("mark webpush sent failed", "user_id", userID, "count", len(notifsIDs), "err", err)
	}
}

// markSent is Server's owner of the last-sent write.
func (s *Server) markSent(ctx context.Context, userID int64, notifsIDs []int64) {
	markWebPushSent(ctx, s.Store, s.Logger, userID, notifsIDs)
}

// markSent is Jobs' owner of the last-sent write.
func (j *Jobs) markSent(ctx context.Context, userID int64, notifsIDs []int64) {
	markWebPushSent(ctx, j.Store, j.log(), userID, notifsIDs)
}
