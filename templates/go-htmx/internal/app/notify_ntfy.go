package app

import (
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"math"
	"net/http"
	"strconv"
	"time"

	"github.com/a-h/templ"
	"github.com/jackc/pgx/v5"

	"github.com/gpropersi/apps/apps/tmplgohtmx/internal/app/db"
	"github.com/gpropersi/apps/apps/tmplgohtmx/internal/app/views"
	"github.com/gpropersi/apps/apps/tmplgohtmx/internal/platform"
)

const testBody = "Notifications will reach you here."

// errNtfyNotSetUp is storedNtfyUser's answer for a person with no notifs_users row.
var errNtfyNotSetUp = errors.New("ntfy not set up")

// testTitle is the title of a test notification: the app name from app.yaml, verbatim.
func (s *Server) testTitle() string { return s.NotifsName + " test notification" }

// emailDigest is the bounded, non-identifying token that stands for an email in an idempotency key.
func emailDigest(email string) string {
	sum := sha256.Sum256([]byte(email))
	return hex.EncodeToString(sum[:])[:16]
}

// testRateLimited answers the local test cooldown: 429 in #test-status with Retry-After (whole seconds, at least 1).
func (s *Server) testRateLimited(w http.ResponseWriter, r *http.Request, retryAfter time.Duration) {
	w.Header().Set("Retry-After", strconv.Itoa(max(int(math.Ceil(retryAfter.Seconds())), 1)))
	s.testFail(w, r, http.StatusTooManyRequests, views.RateLimitedText)
}

// phoneEmail is the identity of a phone write; the 401 is unreachable behind Auth but fails closed.
func (s *Server) phoneEmail(w http.ResponseWriter, r *http.Request) (string, bool) {
	email, ok := s.memberViewer(r)
	if !ok {
		plain(w, http.StatusUnauthorized, "unauthenticated")
	}
	return email, ok
}

// handleNtfy sets the person up for phone push, or returns the existing setup (no new password, so no panel).
//
// Provision runs inside one transaction under a per-person advisory lock: a concurrent first call waits, then sees the
// stored id and never provisions again (a second provision would issue a fresh password and invalidate the first). It
// holds one pooled connection for one bounded notifs call; the pool is 2 connections against a role limit of 3, so do
// not raise it. Inside the closure every query uses q, never s.Store.
//
// If Provision succeeds but the local write (or the commit) then fails, the answer is 500 internal and the one-time
// password is lost (never logged or returned). A client disconnect does not cause this: the section runs on a context
// detached from the request (detached). Recovery: tap Set up again (the repeat provision returns no password and
// writes the missing row), then Generate for a new password.
func (s *Server) handleNtfy(w http.ResponseWriter, r *http.Request) {
	email, ok := s.phoneEmail(w, r)
	if !ok {
		return
	}
	if s.Notifs == nil || s.Tx == nil {
		s.notifyUnavailable(w, r, "ntfy", nil)
		return
	}
	var userID, password string
	// Detached from the request: a client that disconnects after Provision returned must not roll back the local write
	// and lose the one-time password. Bounded so a hang still ends.
	ctx, cancel := s.detached(r)
	defer cancel()
	err := s.Tx.InTx(ctx, func(q db.Querier) error {
		if err := q.LockNotifsEmail(ctx, email); err != nil {
			return err
		}
		cur, err := q.GetNtfyUserID(ctx, email)
		if err == nil && cur != "" {
			userID = cur
			return nil
		}
		if err != nil && !errors.Is(err, pgx.ErrNoRows) {
			return err
		}
		p, err := s.Notifs.Provision(ctx, email)
		if err != nil {
			return err
		}
		if p.UserID == "" {
			return platform.ErrNotifsRetryable
		}
		if err := q.SetNtfyUserID(ctx, db.SetNtfyUserIDParams{Email: email, NtfyUserID: p.UserID}); err != nil {
			return err
		}
		userID, password = p.UserID, p.Password
		return nil
	})
	if err != nil {
		if platform.IsNotifsErr(err) {
			s.notifyUnavailable(w, r, "ntfy provision", err)
			return
		}
		s.internal(w, r, "ntfy provision store", err)
		return
	}
	var secret templ.Component // stays nil (not a typed nil) when no password was issued
	if password != "" {
		secret = views.NtfySecretPanel(views.NtfySecret{Password: password, SetupURL: s.setupURL(userID)})
	}
	s.phoneMutated(w, r, email, "ntfy", phoneMutation{secret: secret})
}

// storedNtfyUser reads the person's ntfy id; errNtfyNotSetUp means they are not set up, any other error is a store
// failure.
func (s *Server) storedNtfyUser(r *http.Request, email string) (string, error) {
	id, err := s.Store.GetNtfyUserID(r.Context(), email)
	switch {
	case errors.Is(err, pgx.ErrNoRows), err == nil && id == "":
		return "", errNtfyNotSetUp
	case err != nil:
		return "", err
	}
	return id, nil
}

// handleNtfyResetConfirm answers GET /notify/ntfy/reset-confirm: the confirm fragment for #confirm-slot, 409 before
// setup.
func (s *Server) handleNtfyResetConfirm(w http.ResponseWriter, r *http.Request) {
	email, ok := s.phoneEmail(w, r)
	if !ok {
		return
	}
	if _, err := s.storedNtfyUser(r, email); err != nil {
		if errors.Is(err, errNtfyNotSetUp) {
			s.phoneFail(w, r, http.StatusConflict, views.NtfyNotSetUpText)
			return
		}
		s.internal(w, r, "ntfy reset-confirm user", err)
		return
	}
	s.fragment(w, r, views.NtfyResetConfirm())
}

// handleNtfyReset issues a new password. Not serialised per person (setup is): the confirm step and the client-side
// aria-disabled guard prevent a double issue from one page; two tabs can still race, as in go-react.
func (s *Server) handleNtfyReset(w http.ResponseWriter, r *http.Request) {
	email, ok := s.phoneEmail(w, r)
	if !ok {
		return
	}
	stored, err := s.storedNtfyUser(r, email)
	if err != nil {
		if errors.Is(err, errNtfyNotSetUp) {
			s.phoneFail(w, r, http.StatusConflict, views.NtfyNotSetUpText)
			return
		}
		s.internal(w, r, "ntfy reset user", err)
		return
	}
	if s.Notifs == nil {
		s.notifyUnavailable(w, r, "ntfy reset", nil)
		return
	}
	// Detached like setup: once ResetPassword succeeds the old password is dead and the response is the only carrier of
	// the new one, so a client disconnect must not cancel the call or the follow-up read.
	ctx, cancel := s.detached(r)
	defer cancel()
	res, err := s.Notifs.ResetPassword(ctx, email)
	if err != nil {
		switch platform.NotifsStatus(err) {
		case http.StatusNotFound:
			s.phoneFail(w, r, http.StatusConflict, views.NtfyNotSetUpText)
		case http.StatusTooManyRequests:
			s.phoneFail(w, r, http.StatusTooManyRequests, views.RateLimitedText)
		default:
			s.notifyUnavailable(w, r, "ntfy reset", err)
		}
		return
	}
	if res.Password == "" {
		// The old password is already invalid: never show the person a blank one.
		s.notifyUnavailable(w, r, "ntfy reset", platform.ErrNotifsRetryable)
		return
	}
	userID := res.UserID
	if userID == "" {
		userID = stored
	}
	panel := views.NtfySecretPanel(views.NtfySecret{Password: res.Password, SetupURL: s.setupURL(userID)})
	s.phoneMutated(w, r, email, "ntfy reset", phoneMutation{secret: panel, clearConfirm: true})
}

// handleNtfyTest sends a test notification. The not-set-up check (409) comes before the no-key check (500), so a person
// who is not set up gets the more specific 409 even with no notifier configured.
func (s *Server) handleNtfyTest(w http.ResponseWriter, r *http.Request) {
	email, ok := s.phoneEmail(w, r)
	if !ok {
		return
	}
	// Preconditions come before the limiter so they never start the cooldown.
	if _, err := s.storedNtfyUser(r, email); err != nil {
		if errors.Is(err, errNtfyNotSetUp) {
			s.testFail(w, r, http.StatusConflict, views.NtfyNotSetUpText)
			return
		}
		s.internal(w, r, "ntfy test user", err)
		return
	}
	if s.Notifs == nil {
		s.notifyUnavailable(w, r, "ntfy test", nil)
		return
	}
	// The cooldown starts before the send and is deliberately kept when the send fails (as in go-react): a failing
	// notifier is not hammered by retries.
	if wait, ok := s.testLimiter().Allow(email + "|ntfy"); !ok {
		s.testRateLimited(w, r, wait)
		return
	}
	m := platform.TestMessage(s.testTitle(), testBody, email, "ntfy", "ntfy-"+emailDigest(email), nil, s.now())
	if _, err := platform.SendWithPublisher(r.Context(), s.Notifs, m); err != nil {
		switch {
		case platform.IsNotifsMsg(err, platform.MsgNoDestMatched):
			s.testFail(w, r, http.StatusConflict, views.NtfyNotSetUpText)
		case platform.NotifsStatus(err) == http.StatusTooManyRequests:
			s.testFail(w, r, http.StatusTooManyRequests, views.RateLimitedText)
		default:
			s.notifyUnavailable(w, r, "ntfy test", err)
		}
		return
	}
	s.fragment(w, r, views.TestStatusOOB(s.statusText(views.TestSentPhoneText)))
}
