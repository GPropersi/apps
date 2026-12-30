package app

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
	"github.com/jackc/pgx/v5/pgtype"

	"github.com/gpropersi/apps/apps/tmplgoreact/internal/app/db"
	"github.com/gpropersi/apps/apps/tmplgoreact/internal/platform"
)

// Notifier is the part of the 4irl-notifs client the notification routes use; *platform.NotifsClient satisfies it and
// tests fake it. A nil Notifier answers every notify call 500 notify_unavailable (the web push routes have their own
// codes).
//
// It is app-local rather than a widening of platform.Notifier: that interface is copied byte-identically into several
// directories, and *platform.NotifsClient already has WebPushKey, so only the test fake changes.
type Notifier interface {
	platform.Notifier
	WebPushKey(ctx context.Context) (platform.WebPushKey, error)
}

var _ Notifier = (*platform.NotifsClient)(nil)

// errWebPushRowGone: the row a register meant to update vanished (or stopped being webpush) under the lock, or a
// Remove deleted it between the in-transaction lookup and the update. Remove does not take the lock.
var errWebPushRowGone = errors.New("webpush row gone")

// pgUniqueViolation is the SQLSTATE of a unique index violation.
const pgUniqueViolation = "23505"

// handleWebPushKey relays whether the hub has browser push on. It always answers 200 with exactly one state: only the
// hub's own disabled answer and a missing Notifier are "disabled"; any failure to learn the state (5xx, timeout,
// unconfigured client, unreadable answer) is "unavailable", so the web can retry instead of hiding the feature.
func (s *Server) handleWebPushKey(w http.ResponseWriter, r *http.Request) {
	if _, ok := s.notifyEmail(w, r); !ok {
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

// webPushRow is the destination columns a register answers with, whichever query produced them.
type webPushRow struct {
	ID          int64
	NotifsID    int64
	Kind, Label string
	Hint        string
	Stale       bool
	Fingerprint pgtype.Text
}

// cleanupHubDestination deletes a hub destination best effort: a failure is warn-logged with the step and status only
// (the hub's message can repeat the push endpoint) and never changes the answer.
func (s *Server) cleanupHubDestination(ctx context.Context, email string, notifsID int64, step string) {
	cctx, cancel := context.WithTimeout(context.WithoutCancel(ctx), cleanupTimeout)
	defer cancel()
	if err := s.Notifs.DeletePersonalDestination(cctx, email, notifsID); err != nil {
		s.Logger.Warn("notify cleanup failed", "step", step, "status", platform.NotifsStatus(err))
	}
}

// webPushBody is the POST /api/notify/webpush request.
type webPushBody struct {
	Subscription *struct {
		Endpoint string `json:"endpoint"`
		Keys     struct {
			P256DH string `json:"p256dh"`
			Auth   string `json:"auth"`
		} `json:"keys"`
	} `json:"subscription"`
	Device   string `json:"device"`
	Replaces *int64 `json:"replaces"`
}

// webPushRequest is a register request that passed every check that needs no hub call and no lock.
type webPushRequest struct {
	email    string
	label    string
	sub      platform.WebPushSubscription
	fp       string
	replaces *int64
}

// webPushRegisterOutcome is how the locked section of a register ended.
type webPushRegisterOutcome struct {
	row         webPushRow
	oldNotifsID int64 // the replaced row's old hub destination, 0 when there is none
	inserted    bool
	full        bool
}

// parseWebPush decodes and validates a register request in the documented order (the first failing check answers). It
// answers the 4xx itself and returns false.
func (s *Server) parseWebPush(w http.ResponseWriter, r *http.Request) (webPushRequest, bool) {
	email, payload, ok := s.notifyPreambleBody(w, r)
	if !ok {
		return webPushRequest{}, false
	}
	var body webPushBody
	if err := json.Unmarshal(payload, &body); err != nil {
		writeError(w, http.StatusBadRequest, "invalid_subscription")
		return webPushRequest{}, false
	}
	sub := body.Subscription
	if sub == nil || sub.Endpoint == "" || sub.Keys.P256DH == "" || sub.Keys.Auth == "" {
		writeError(w, http.StatusBadRequest, "invalid_subscription")
		return webPushRequest{}, false
	}
	label, err := platform.CleanDeviceLabel(body.Device)
	if err != nil {
		writeError(w, http.StatusBadRequest, "invalid_label")
		return webPushRequest{}, false
	}
	wsub := platform.WebPushSubscription{Endpoint: sub.Endpoint, P256DH: sub.Keys.P256DH, Auth: sub.Keys.Auth}
	if err := platform.ValidWebPushSubscription(wsub); err != nil {
		writeError(w, http.StatusBadRequest, "invalid_endpoint")
		return webPushRequest{}, false
	}
	return webPushRequest{email: email, label: label, sub: wsub, fp: platform.EndpointFingerprint(sub.Endpoint), replaces: body.Replaces}, true
}

// preCheckWebPush runs the refusals that need the store but no hub call: the `replaces` row must be the caller's own
// webpush row, and a new device must fit under the cap. It answers the refusal itself and returns false.
func (s *Server) preCheckWebPush(w http.ResponseWriter, r *http.Request, in webPushRequest) bool {
	ctx := r.Context()
	if in.replaces != nil {
		if *in.replaces < 1 {
			writeError(w, http.StatusNotFound, "not_found")
			return false
		}
		a, err := s.Store.GetOwnDestination(ctx, db.GetOwnDestinationParams{DestinationID: *in.replaces, Email: in.email})
		if errors.Is(err, pgx.ErrNoRows) {
			writeError(w, http.StatusNotFound, "not_found")
			return false
		}
		if err != nil {
			s.internal(w, r, "get destination", err)
			return false
		}
		if a.Kind != "webpush" {
			writeError(w, http.StatusConflict, "not_webpush")
			return false
		}
		return true
	}
	// Unlocked pre-check: the authoritative lookup runs under the email lock in the transaction.
	_, err := s.Store.GetOwnWebPushByFingerprint(ctx, db.GetOwnWebPushByFingerprintParams{Email: in.email, Fingerprint: in.fp})
	switch {
	case err == nil: // the device is already registered: an in-place update, which the cap does not block
	case !errors.Is(err, pgx.ErrNoRows):
		s.internal(w, r, "get webpush by fingerprint", err)
		return false
	default:
		n, cerr := s.Store.CountDestinations(ctx, in.email)
		if cerr != nil {
			s.internal(w, r, "count destinations", cerr)
			return false
		}
		if n >= maxDestinations {
			writeError(w, http.StatusConflict, "too_many_destinations")
			return false
		}
	}
	return true
}

// webPushCreateFailed answers a failed hub create from its class. The log carries the step, status and class only.
func (s *Server) webPushCreateFailed(w http.ResponseWriter, r *http.Request, err error) {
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
}

// storeWebPush is the locked section of a register: the same-fingerprint row wins over `replaces` and is updated in
// place; else the `replaces` row is; else a new row is inserted under the cap. It runs inside the transaction and uses
// only q.
func storeWebPush(ctx context.Context, q db.Querier, in webPushRequest, notifsID int64) (webPushRegisterOutcome, error) {
	var out webPushRegisterOutcome
	if err := q.LockNotifsEmail(ctx, in.email); err != nil {
		return out, err
	}
	var target int64
	b, err := q.GetOwnWebPushByFingerprint(ctx, db.GetOwnWebPushByFingerprintParams{Email: in.email, Fingerprint: in.fp})
	switch {
	case err == nil: // the fingerprint match wins over `replaces`
		target, out.oldNotifsID = b.ID, b.NotifsID
	case !errors.Is(err, pgx.ErrNoRows):
		return out, err
	case in.replaces != nil:
		a, err := q.GetOwnDestination(ctx, db.GetOwnDestinationParams{DestinationID: *in.replaces, Email: in.email})
		if errors.Is(err, pgx.ErrNoRows) {
			return out, errWebPushRowGone
		}
		if err != nil {
			return out, err
		}
		if a.Kind != "webpush" {
			return out, errWebPushRowGone
		}
		target, out.oldNotifsID = a.ID, a.NotifsID
	}
	if target != 0 {
		u, err := q.UpdateOwnWebPushDestination(ctx, db.UpdateOwnWebPushDestinationParams{NotifsID: notifsID, Label: in.label,
			Fingerprint: in.fp, Hint: in.fp[:4], DestinationID: target, Email: in.email})
		if errors.Is(err, pgx.ErrNoRows) {
			return out, errWebPushRowGone // a Remove deleted the row after the lookup
		}
		if err != nil {
			return out, err
		}
		out.row = webPushRow{u.ID, u.NotifsID, u.Kind, u.Label, u.Hint, u.Stale, u.Fingerprint}
		return out, nil
	}
	n, err := q.CountDestinations(ctx, in.email)
	if err != nil {
		return out, err
	}
	if n >= maxDestinations {
		out.full = true
		return out, nil
	}
	i, err := q.InsertDestination(ctx, db.InsertDestinationParams{Email: in.email, NotifsID: notifsID, Kind: "webpush",
		Label: in.label, Hint: in.fp[:4], Fingerprint: pgtype.Text{String: in.fp, Valid: true}})
	if err != nil {
		return out, err
	}
	out.row = webPushRow{i.ID, i.NotifsID, i.Kind, i.Label, i.Hint, i.Stale, i.Fingerprint}
	out.inserted = true
	return out, nil
}

// handleRegisterWebPush registers a browser as a webpush destination, or updates the same device in place (same
// fingerprint) or the device named by `replaces`, keeping the local id so routing rules keep pointing at it. The hub
// create runs before the transaction (no remote call while holding one of the two pooled connections) and only local
// writes run inside it. The endpoint and keys go to the hub and are never stored, logged or echoed: the local row keeps
// only the fingerprint.
func (s *Server) handleRegisterWebPush(w http.ResponseWriter, r *http.Request) {
	in, ok := s.parseWebPush(w, r)
	if !ok || !s.preCheckWebPush(w, r, in) {
		return
	}
	if s.Notifs == nil || s.Tx == nil {
		writeError(w, http.StatusConflict, "webpush_disabled")
		return
	}
	ctx := r.Context()
	notifsID, err := s.Notifs.CreatePersonalDestination(ctx, in.email, platform.WebPushInput(in.label, in.sub))
	if err != nil {
		s.webPushCreateFailed(w, r, err)
		return
	}

	var out webPushRegisterOutcome
	err = s.Tx.InTx(ctx, func(q db.Querier) error {
		var err error
		out, err = storeWebPush(ctx, q, in, notifsID)
		return err
	})
	// An ambiguous commit error can leave a committed row whose hub destination was just deleted here; the next Send test marks it stale (accepted, same as Dates).
	if err != nil || out.full {
		s.cleanupHubDestination(ctx, in.email, notifsID, "delete orphan destination")
	}
	switch {
	case err == nil && !out.full:
		// committed
	case err == nil && out.full:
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
		// A concurrent register won the unique index (not reachable under the email lock, handled defensively): answer
		// with the winner's row, unchanged. The re-read uses the store, outside the rolled-back transaction.
		b, rerr := s.Store.GetOwnWebPushByFingerprint(ctx, db.GetOwnWebPushByFingerprintParams{Email: in.email, Fingerprint: in.fp})
		if errors.Is(rerr, pgx.ErrNoRows) {
			writeError(w, http.StatusNotFound, "not_found")
			return
		}
		if rerr != nil {
			s.internal(w, r, "reread webpush by fingerprint", rerr)
			return
		}
		out = webPushRegisterOutcome{row: webPushRow{b.ID, b.NotifsID, b.Kind, b.Label, b.Hint, b.Stale, b.Fingerprint}}
	}
	if out.oldNotifsID != 0 && out.oldNotifsID != notifsID {
		s.cleanupHubDestination(ctx, in.email, out.oldNotifsID, "delete replaced destination")
	}
	status := http.StatusOK
	if out.inserted {
		status = http.StatusCreated
	}
	resp := map[string]any{"destination": destJSON(out.row.ID, out.row.Kind, out.row.Label, out.row.Hint, out.row.Stale, out.row.Fingerprint)}
	s.addPhone(resp, r, in.email, "register webpush")
	writeJSON(w, status, resp)
}
