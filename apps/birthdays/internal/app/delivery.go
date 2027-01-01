package app

import (
	"context"
	"errors"
	"net/http"
	"strings"

	"github.com/gpropersi/apps/apps/birthdays/internal/platform"
)

// delivery is one message to send through the shared ladder (SendReminder and NotifyBatch): the send, the
// no-publisher mint, the no-personal-destination stale-and-replan, and the permanent-versus-retry split.
type delivery struct {
	Route         reminderRoute
	KindID        int64
	HasNtfy       bool
	Email         string
	UserID        int64
	Key           string
	Title         string
	Body          string
	URL           string // the click link; "" sends none
	LocalByNotifs map[int64]int64
	KindByNotifs  map[int64]string
	Logf          func(outcome string, attrs ...any) // logs the retryable "error" lines
}

// Delivery outcome kinds.
const (
	deliverSent    = "sent"
	deliverFailed  = "failed"  // a rejection a retry cannot fix (Err holds it)
	deliverSkipped = "skipped" // the re-plan after staling left nothing to send (Skip holds why)
)

// deliveryOutcome is the result of a delivery that needs no retry; the caller does its own bookkeeping.
type deliveryOutcome struct {
	Kind    string
	Skip    string // deliverSkipped: planEnvelope's reason, possibly "nowhere_to_send"
	Err     error  // deliverFailed: the rejection
	Removed int    // destinations removed while staling
	Staled  int    // destinations staled while staling
}

// reminderMessage is the hub message for one delivery sent through envelope e. PersonalDestinationIDs is set only for a
// non-empty list. Shared by the job ladder and the single-device test.
func reminderMessage(d delivery, e envelope) platform.Message {
	m := platform.Message{Channel: e.Channel, IdempotencyKey: d.Key, Recipient: d.Email, Title: d.Title, Body: d.Body, Via: e.Via,
		URL: d.URL}
	if len(e.IDs) > 0 {
		m.PersonalDestinationIDs = e.IDs
	}
	return m
}

// deliver sends env and walks the ladder. A non-nil error is a retryable failure (already logged through d.Logf)
// and the caller records nothing; a nil error carries the outcome.
func (j *Jobs) deliver(ctx context.Context, d delivery, env envelope) (deliveryOutcome, error) {
	send := func(e envelope) error {
		_, err := j.Notifs.Send(ctx, reminderMessage(d, e))
		if err == nil {
			j.markSent(ctx, d.UserID, e.IDs) // the envelope the hub accepted, so a re-plan marks only the survivors
		}
		return err
	}
	failed := func(err error) (deliveryOutcome, error) { return deliveryOutcome{Kind: deliverFailed, Err: err}, nil }
	// classify: a permanent rejection is a failed outcome, everything else is returned for the runner's retry.
	classify := func(err error) (deliveryOutcome, error) {
		if permanentReject(err) {
			return failed(err)
		}
		d.Logf("error", "status", platform.NotifsStatus(err))
		return deliveryOutcome{}, err
	}

	err := send(env)
	if err == nil {
		return deliveryOutcome{Kind: deliverSent}, nil
	}
	switch {
	case platform.IsNotifsMsg(err, platform.MsgNoPublisher):
		if perr := j.Notifs.EnsurePublisher(ctx); perr != nil {
			d.Logf("error", "step", "ensure_publisher", "status", platform.NotifsStatus(perr))
			return deliveryOutcome{}, perr
		}
		err = send(env)
		if err == nil {
			return deliveryOutcome{Kind: deliverSent}, nil
		}
		if platform.IsNotifsMsg(err, platform.MsgNoPersonalDst) {
			// No retry after a mint. Settle the staling, then error for the runner's retry.
			if len(env.IDs) > 0 {
				if _, lerr := j.staleUndeliverable(ctx, d.Email, d.UserID, env.IDs, d.LocalByNotifs); lerr != nil {
					return deliveryOutcome{}, lerr
				}
			}
			d.Logf("error", "step", "resend_after_mint", "status", platform.NotifsStatus(err))
			return deliveryOutcome{}, err
		}
		return classify(err)
	case platform.IsNotifsMsg(err, platform.MsgNoPersonalDst):
		if len(env.IDs) == 0 {
			return failed(err) // nothing of ours to stale, the 422 is unexplained
		}
		res, lerr := j.staleUndeliverable(ctx, d.Email, d.UserID, env.IDs, d.LocalByNotifs)
		if lerr != nil {
			return deliveryOutcome{}, lerr
		}
		if len(res.Removed)+len(res.Staled) == 0 {
			return failed(err) // unexplained
		}
		// Re-plan from the same rule with the survivors.
		env, skip := planEnvelope(d.Route, d.KindID, res.Survivors, d.HasNtfy)
		if skip != "" {
			return deliveryOutcome{Kind: deliverSkipped, Skip: skip, Removed: len(res.Removed), Staled: len(res.Staled)}, nil
		}
		if len(res.Survivors) == 0 && env.Via == "ntfy" {
			d.Body += "\n" + fallbackWarning(res.Removed, res.Staled, d.KindByNotifs)
		}
		err = send(env)
		switch {
		case err == nil:
			return deliveryOutcome{Kind: deliverSent}, nil
		case platform.IsNotifsMsg(err, platform.MsgNoPersonalDst):
			return failed(err)
		}
		return classify(err)
	}
	return classify(err)
}

// permanentReject reports a send error a retry cannot fix: a 4xx other than 401, 403, 408, 425, 429 or a publisher
// 422 with no mint left. Everything else (network, 5xx, those statuses, unconfigured) is retried.
func permanentReject(err error) bool {
	var ne *platform.NotifsError
	return errors.As(err, &ne) && ne.Status >= 400 && ne.Status < 500 &&
		ne.Status != http.StatusUnauthorized && ne.Status != http.StatusForbidden && ne.Status != http.StatusTooManyRequests &&
		ne.Status != http.StatusRequestTimeout && ne.Status != http.StatusTooEarly &&
		!strings.Contains(ne.Message, platform.MsgNoPublisher)
}
