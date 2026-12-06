package app

import (
	"context"
	"crypto/rand"
	"encoding/base64"
	"errors"
	"net/http"
	"strconv"
	"strings"
	"time"

	"github.com/go-chi/chi/v5"
	"github.com/jackc/pgx/v5"

	"github.com/gpropersi/apps/apps/tmplgohtmx/internal/app/db"
	"github.com/gpropersi/apps/apps/tmplgohtmx/internal/app/views"
	"github.com/gpropersi/apps/apps/tmplgohtmx/internal/platform"
)

const (
	maxDestinations  = 10
	cleanupTimeout   = 5 * time.Second
	signingSecretLen = 32
)

// errTooManyDestinations is the in-transaction signal that the cap was reached (answered 409, nothing created).
var errTooManyDestinations = errors.New("too many destinations")

// pathID is the numeric {id} of a destination route.
func pathID(r *http.Request) (int64, bool) {
	id, err := strconv.ParseInt(chi.URLParam(r, "id"), 10, 64)
	if err != nil || id < 1 {
		return 0, false
	}
	return id, true
}

// destNotFound answers 404 for a destination that is missing, foreign or gone: the message in #phone-alert, the
// out-of-band delete of its row (only for a numeric id; a no-op when the row is not on the page) and the focus marker.
func (s *Server) destNotFound(w http.ResponseWriter, r *http.Request, id int64, hasID bool) {
	s.fragmentError(w, r, http.StatusNotFound, "#phone-alert", views.DestGoneFragment(views.DestNotFoundText, id, hasID))
}

// ownDestination is the start of every route that names a destination: the normalised identity, the numeric id and the
// row, scoped to the caller's email. Anything missing, non-numeric or another person's is 404.
func (s *Server) ownDestination(w http.ResponseWriter, r *http.Request) (string, db.GetOwnDestinationRow, bool) {
	email, ok := s.phoneEmail(w, r)
	if !ok {
		return "", db.GetOwnDestinationRow{}, false
	}
	id, ok := pathID(r)
	if !ok {
		s.destNotFound(w, r, 0, false)
		return "", db.GetOwnDestinationRow{}, false
	}
	d, err := s.Store.GetOwnDestination(r.Context(), db.GetOwnDestinationParams{DestinationID: id, Email: email})
	switch {
	case errors.Is(err, pgx.ErrNoRows):
		s.destNotFound(w, r, id, true)
		return "", db.GetOwnDestinationRow{}, false
	case err != nil:
		s.internal(w, r, "get destination", err)
		return "", db.GetOwnDestinationRow{}, false
	}
	return email, d, true
}

// goodURL is a valid address per kind, used to check the label on its own.
var goodURL = map[string]string{"discord": "https://discord.com/api/webhooks/1/x", "webhook": "https://example.com/hook"}

// destinationErrors checks the label and the address independently, so both field errors can show at once. An unknown
// kind is an address error (fail closed).
func destinationErrors(kind, label, rawURL string) (labelErr, urlErr string) {
	probe := kind
	if kind != "discord" && kind != "webhook" {
		probe, urlErr = "webhook", views.DestURLInvalidText
	}
	if _, err := platform.ValidDestination(probe, label, goodURL[probe]); err != nil {
		labelErr = views.DestLabelErrText
	}
	if urlErr == "" {
		if _, err := platform.ValidDestination(probe, "x", rawURL); err != nil {
			urlErr = views.DestURLInvalidText
		}
	}
	return labelErr, urlErr
}

// destFieldErrors answers a destination field-error 422: only out-of-band elements, so the alert region stays empty.
func (s *Server) destFieldErrors(w http.ResponseWriter, r *http.Request, kind, label, rawURL, labelErr, urlErr string) {
	s.fragmentError(w, r, http.StatusUnprocessableEntity, "#phone-alert", views.DestFieldErrorFragment(label, rawURL, kind, labelErr, urlErr))
}

// handleDestinationCreate adds a Discord or webhook destination.
//
// The count check, the remote create and the insert run in one transaction under the per-person advisory lock, so
// concurrent adds cannot pass the cap together. The transaction runs on a context detached from the request (bounded):
// a webhook's signing secret exists only in this response, and a client that disconnects must not roll back a remote
// destination whose secret was just issued. If the remote destination was created but the local insert or the commit
// fails, the remote one is deleted again (best effort, on a detached context bounded by cleanupTimeout).
//
// Known limits. (1) The transaction holds one pooled DB connection across the remote create (up to notifyWriteTimeout);
// with the small pool (see handleNtfy) a stalled delivery-api can starve other requests, so keep the pool and the
// timeout in mind when changing either. (2) An ambiguous remote create (timeout or lost response after delivery-api
// created the destination) leaves notifsID 0, so no cleanup runs and the remote destination is orphaned; that needs an
// idempotency key from delivery-api. Likewise a commit whose ack is lost deletes the remote destination while the local
// row exists; Check then reports it gone and removes the row.
//
// A webhook's signing secret is generated here, sent to delivery-api and shown once in the response; it is never stored
// or logged, and neither is any address.
func (s *Server) handleDestinationCreate(w http.ResponseWriter, r *http.Request) {
	email, ok := s.phoneEmail(w, r)
	if !ok {
		return
	}
	kind, rawLabel, rawURL := r.PostForm.Get("kind"), r.PostForm.Get("label"), r.PostForm.Get("url")
	if labelErr, urlErr := destinationErrors(kind, rawLabel, rawURL); labelErr != "" || urlErr != "" {
		s.destFieldErrors(w, r, kind, rawLabel, rawURL, labelErr, urlErr)
		return
	}
	label, err := platform.ValidDestination(kind, rawLabel, rawURL)
	if err != nil { // unreachable after destinationErrors; fail closed anyway
		s.destFieldErrors(w, r, kind, rawLabel, rawURL, "", views.DestURLInvalidText)
		return
	}
	if s.Notifs == nil || s.Tx == nil {
		s.notifyUnavailable(w, r, "create destination", nil)
		return
	}

	in := platform.PersonalDestinationInput{Label: label, Type: kind}
	signingSecret := ""
	if kind == "discord" {
		in.Secrets = map[string]string{"webhook_url": rawURL}
	} else {
		raw := make([]byte, signingSecretLen)
		if _, err := rand.Read(raw); err != nil {
			s.internal(w, r, "signing secret", errors.New("random source failed"))
			return
		}
		signingSecret = base64.RawURLEncoding.EncodeToString(raw)
		in.Secrets = map[string]string{"url": rawURL, "signing_secret": signingSecret}
	}

	ctx, cancel := s.detached(r)
	defer cancel()
	var row db.InsertDestinationRow
	var notifsID int64
	var createErr error
	err = s.Tx.InTx(ctx, func(q db.Querier) error {
		if err := q.LockNotifsEmail(ctx, email); err != nil {
			return err
		}
		n, err := q.CountDestinations(ctx, email)
		if err != nil {
			return err
		}
		if n >= maxDestinations {
			return errTooManyDestinations
		}
		id, err := s.Notifs.CreatePersonalDestination(ctx, email, in)
		if err != nil {
			createErr = err
			return err
		}
		notifsID = id
		row, err = q.InsertDestination(ctx, db.InsertDestinationParams{Email: email, NotifsID: id, Kind: kind,
			Label: label, Hint: platform.DestinationHint(rawURL)})
		return err
	})
	switch {
	case err == nil:
	case errors.Is(err, errTooManyDestinations):
		s.phoneFail(w, r, http.StatusConflict, views.DestLimitText)
		return
	case createErr != nil:
		s.createFailed(w, r, kind, rawLabel, rawURL, createErr)
		return
	default:
		if notifsID != 0 {
			// The remote destination exists but was not stored: remove it so it is not orphaned.
			cctx, ccancel := context.WithTimeout(context.WithoutCancel(ctx), cleanupTimeout)
			defer ccancel()
			if derr := s.Notifs.DeletePersonalDestination(cctx, email, notifsID); derr != nil {
				// notifs_id is not a secret: it is what an operator needs to delete the orphan by hand.
				s.Logger.Warn("notify cleanup failed", "step", "delete orphan destination", "notifs_id", notifsID, "status", platform.NotifsStatus(derr))
			}
		}
		s.internal(w, r, "store destination", err)
		return
	}

	m := phoneMutation{status: views.DestAddedText}
	if signingSecret != "" {
		m.secret = views.WebhookSecretPanel(views.WebhookSecret{Label: row.Label, Secret: signingSecret})
	} else {
		m.focusLabel = true // a Discord create has no secret panel, so the label input takes focus (a webhook's only target is the secret heading)
	}
	s.phoneMutated(w, r, email, "create destination", m)
}

// createFailed answers a failed remote create: a delivery-api 400 is the person's address (public-address rule or not,
// a field error), anything else is notify_unavailable.
func (s *Server) createFailed(w http.ResponseWriter, r *http.Request, kind, label, rawURL string, err error) {
	var ne *platform.NotifsError
	if errors.As(err, &ne) && ne.Status == http.StatusBadRequest {
		msg := views.DestURLInvalidText
		if strings.Contains(ne.Message, "must resolve to public addresses") {
			msg = views.DestURLNotPublicText
		}
		s.destFieldErrors(w, r, kind, label, rawURL, "", msg)
		return
	}
	s.notifyUnavailable(w, r, "create destination", err)
}

// handleDestinationRemoveConfirm answers GET .../remove-confirm: the confirm fragment for #confirm-slot.
func (s *Server) handleDestinationRemoveConfirm(w http.ResponseWriter, r *http.Request) {
	_, d, ok := s.ownDestination(w, r)
	if !ok {
		return
	}
	s.fragment(w, r, views.DestRemoveConfirm(d.ID, d.Label))
}

// handleDestinationCheck re-checks a stale destination: a deliverable one is un-staled. Only a stale row asks the
// notifier; a non-stale row answers unchanged with no remote call. It never answers 409 (go-react semantics): cleared,
// still stale and gone are all 200.
func (s *Server) handleDestinationCheck(w http.ResponseWriter, r *http.Request) {
	email, d, ok := s.ownDestination(w, r)
	if !ok {
		return
	}
	if !d.Stale {
		s.phoneMutated(w, r, email, "check destination", phoneMutation{status: views.DestAlreadyWorkingText, focusDest: d.ID})
		return
	}
	if s.Notifs == nil {
		s.notifyUnavailable(w, r, "check destination", nil)
		return
	}
	found, err := s.Notifs.LookupPersonalDestinations(r.Context(), email, []int64{d.NotifsID})
	if err != nil {
		s.notifyUnavailable(w, r, "check destination", err)
		return
	}
	// The local writes after the remote lookup run detached, so a client that disconnects cannot leave them half done.
	wctx, wcancel := s.detached(r)
	defer wcancel()
	switch found[d.NotifsID] {
	case platform.DestGone:
		// Deleted in notifications: drop the local row. Nothing is called on notifs.
		n, err := s.Store.DeleteOwnDestination(wctx, db.DeleteOwnDestinationParams{DestinationID: d.ID, Email: email})
		if err != nil {
			s.internal(w, r, "delete gone destination", err)
			return
		}
		if n == 0 { // deleted concurrently
			s.destNotFound(w, r, d.ID, true)
			return
		}
		s.phoneMutated(w, r, email, "check destination", phoneMutation{status: views.DestRemovedText, focusHeading: true})
	case platform.DestDeliverable:
		n, err := s.Store.SetOwnDestinationStale(wctx, db.SetOwnDestinationStaleParams{Stale: false, DestinationID: d.ID, Email: email})
		if err != nil {
			s.internal(w, r, "clear stale", err)
			return
		}
		if n == 0 { // deleted concurrently
			s.destNotFound(w, r, d.ID, true)
			return
		}
		s.phoneMutated(w, r, email, "check destination", phoneMutation{status: views.DestWorkingText, focusDest: d.ID})
	default:
		// Undeliverable (and anything unforeseen, fail closed): the row stays stale and the answer is still 200.
		s.phoneMutated(w, r, email, "check destination", phoneMutation{status: views.DestStillStaleText, focusDest: d.ID})
	}
}

// handleDestinationDelete removes the remote destination first and then the local row. A failed remote delete answers
// 500 notify_unavailable and keeps the row so the person can retry; a remote 404 counts as already gone, so if the local
// delete then fails (500) the retry succeeds. destinations.notifs_id has no foreign key and no UNIQUE on purpose: the
// remote id is owned by delivery-api.
func (s *Server) handleDestinationDelete(w http.ResponseWriter, r *http.Request) {
	email, d, ok := s.ownDestination(w, r)
	if !ok {
		return
	}
	if s.Notifs == nil {
		s.notifyUnavailable(w, r, "delete destination", nil)
		return
	}
	// Both steps run detached: a disconnect between the remote delete and the local one would leave a row for a destination
	// that no longer exists.
	ctx, cancel := s.detached(r)
	defer cancel()
	if err := s.Notifs.DeletePersonalDestination(ctx, email, d.NotifsID); err != nil && platform.NotifsStatus(err) != http.StatusNotFound {
		s.notifyUnavailable(w, r, "delete destination", err)
		return
	}
	if _, err := s.Store.DeleteOwnDestination(ctx, db.DeleteOwnDestinationParams{DestinationID: d.ID, Email: email}); err != nil {
		s.internal(w, r, "delete destination row", err)
		return
	}
	s.phoneMutated(w, r, email, "delete destination", phoneMutation{clearConfirm: true, focusHeading: true})
}

// handleDestinationTest sends a test to one destination.
func (s *Server) handleDestinationTest(w http.ResponseWriter, r *http.Request) {
	email, d, ok := s.ownDestination(w, r)
	if !ok {
		return
	}
	// Preconditions come before the limiter so they never start the cooldown.
	if d.Stale {
		s.destStale(w, r, d)
		return
	}
	if s.Notifs == nil {
		s.notifyUnavailable(w, r, "destination test", nil)
		return
	}
	target := "dst-" + strconv.FormatInt(d.ID, 10)
	if wait, ok := s.testLimiter().Allow(email + "|" + target); !ok {
		s.testRateLimited(w, r, wait)
		return
	}
	m := platform.TestMessage(s.testTitle(), testBody, email, "personal", target+"-"+emailDigest(email), []int64{d.NotifsID}, s.now())
	if _, err := s.Notifs.Send(r.Context(), m); err != nil {
		switch {
		case platform.IsNotifsMsg(err, platform.MsgNoPersonalDst):
			s.staleAfterRejectedTest(w, r, email, d)
		case platform.NotifsStatus(err) == http.StatusTooManyRequests:
			s.testFail(w, r, http.StatusTooManyRequests, views.RateLimitedText)
		default:
			// Any other 422 and every 409 land here: a delivery-api config problem must not stale a good destination.
			s.notifyUnavailable(w, r, "destination test", err)
		}
		return
	}
	s.fragment(w, r, views.TestStatusOOB(s.statusText(views.DestTestSentText(d.Label))))
}

// destStale answers the 409 destination_stale: the message in #test-status and the out-of-band stale rendering of that
// one row (Check again carries data-focus).
func (s *Server) destStale(w http.ResponseWriter, r *http.Request, d db.GetOwnDestinationRow) {
	row := destinationView(d.ID, d.Kind, d.Label, d.Hint, true)
	s.fragmentError(w, r, http.StatusConflict, "#test-status", views.DestStaleFragment(s.statusText(views.DestStaleText), row))
}

// staleAfterRejectedTest marks the destination stale only when the lookup confirms it is not deliverable.
func (s *Server) staleAfterRejectedTest(w http.ResponseWriter, r *http.Request, email string, d db.GetOwnDestinationRow) {
	found, err := s.Notifs.LookupPersonalDestinations(r.Context(), email, []int64{d.NotifsID})
	if err != nil {
		s.notifyUnavailable(w, r, "destination test lookup", err)
		return
	}
	wctx, wcancel := s.detached(r) // the local writes after the lookup must not be cut short by a disconnect
	defer wcancel()
	switch found[d.NotifsID] {
	case platform.DestDeliverable:
		s.notifyUnavailable(w, r, "destination test", errors.New("rejected but deliverable"))
		return
	case platform.DestGone:
		// Deleted in notifications: drop the local row; the page deletes the row on the 404.
		if _, err := s.Store.DeleteOwnDestination(wctx, db.DeleteOwnDestinationParams{DestinationID: d.ID, Email: email}); err != nil {
			s.internal(w, r, "delete gone destination", err)
			return
		}
		s.destNotFound(w, r, d.ID, true)
		return
	}
	n, err := s.Store.SetOwnDestinationStale(wctx, db.SetOwnDestinationStaleParams{Stale: true, DestinationID: d.ID, Email: email})
	if err != nil {
		s.internal(w, r, "stale destination", err)
		return
	}
	if n == 0 { // deleted concurrently
		s.destNotFound(w, r, d.ID, true)
		return
	}
	s.destStale(w, r, d)
}
