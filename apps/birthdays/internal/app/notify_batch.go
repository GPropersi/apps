package app

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"strconv"
	"time"

	"github.com/jackc/pgx/v5"

	"github.com/gpropersi/apps/apps/birthdays/internal/platform"
)

// NotifyBatch is the queued job that tells a recipient one batch of dates is waiting: one message per batch through
// the recipient's default route, keyed batch-<id> so a retry never notifies twice (the hub dedupes by key). A permanent
// failure or a skip is a log line and nil; a retryable failure returns the error so the runner retries.
func (j *Jobs) NotifyBatch(ctx context.Context, req platform.JobRequest) error {
	started := time.Now()
	log := j.log()
	var p notifyBatchPayload
	if err := json.Unmarshal(req.Payload, &p); err != nil || p.BatchID < 1 {
		log.Error("notify batch: unreadable payload, dropped", "run_id", req.RunID)
		return nil
	}
	if j.Notifs == nil {
		return platform.ErrNotifsUnconfigured
	}
	key := batchNotifyKey(p.BatchID)
	log.Info("notify batch: start", "key", key, "batch_id", p.BatchID, "attempt", req.Attempt, "run_id", req.RunID)
	logf := func(outcome string, attrs ...any) {
		log.Info("notify batch: end", append([]any{"key", key, "outcome", outcome, "duration_ms", time.Since(started).Milliseconds()}, attrs...)...)
	}

	bc, err := j.Store.GetNotifyBatchContext(ctx, p.BatchID)
	if errors.Is(err, pgx.ErrNoRows) {
		logf("gone")
		return nil
	}
	if err != nil {
		return fmt.Errorf("read notify batch context: %w", err)
	}

	rt := resolveReminderRoute(nil)
	dests, err := j.Store.ListDestinations(ctx, bc.RecipientID)
	if err != nil {
		return fmt.Errorf("list destinations: %w", err)
	}
	hasNtfy := bc.NtfyUserID.Valid && bc.NtfyUserID.String != ""
	ids, localByNotifs, kindByNotifs := routeTargets(rt, dests)
	env, skip := planEnvelope(rt, 0, ids, hasNtfy)
	if skip != "" {
		logf("skipped", "reason", skip)
		return nil
	}

	title := bc.SenderEmail + " sent you " + strconv.FormatInt(bc.ItemCount, 10) + " dates"
	if bc.ItemCount == 1 {
		title = bc.SenderEmail + " sent you 1 date"
	}
	body := "Open Dates to review them."
	send := func(e envelope) error {
		m := platform.Message{Channel: e.Channel, IdempotencyKey: key, Recipient: bc.RecipientEmail, Title: title, Body: body, Via: e.Via}
		if len(e.IDs) > 0 {
			m.PersonalDestinationIDs = e.IDs
		}
		_, err := j.Notifs.Send(ctx, m)
		return err
	}
	// failed is a rejection a retry cannot fix: logged, never retried.
	failed := func(err error) error {
		logf("failed", "status", platform.NotifsStatus(err))
		return nil
	}

	err = send(env)
	if err == nil {
		logf("sent")
		return nil
	}
	switch {
	case platform.IsNotifsMsg(err, platform.MsgNoPublisher):
		if perr := j.Notifs.EnsurePublisher(ctx); perr != nil {
			logf("error", "step", "ensure_publisher", "status", platform.NotifsStatus(perr))
			return perr
		}
		err = send(env)
		if err == nil {
			logf("sent")
			return nil
		}
		if platform.IsNotifsMsg(err, platform.MsgNoPersonalDst) {
			// No retry after a mint. Settle the staling, then error for the runner's retry.
			if len(env.IDs) > 0 {
				if _, lerr := j.staleUndeliverable(ctx, bc.RecipientEmail, bc.RecipientID, env.IDs, localByNotifs); lerr != nil {
					return lerr
				}
			}
			logf("error", "step", "resend_after_mint", "status", platform.NotifsStatus(err))
			return err
		}
		return j.classify(err, failed, logf)
	case platform.IsNotifsMsg(err, platform.MsgNoPersonalDst):
		if len(env.IDs) == 0 {
			return failed(err) // nothing of ours to stale, the 422 is unexplained
		}
		res, lerr := j.staleUndeliverable(ctx, bc.RecipientEmail, bc.RecipientID, env.IDs, localByNotifs)
		if lerr != nil {
			return lerr
		}
		if len(res.Removed)+len(res.Staled) == 0 {
			return failed(err) // unexplained
		}
		env, skip = planEnvelope(rt, 0, res.Survivors, hasNtfy)
		if skip != "" {
			logf("skipped", "reason", skip, "removed", len(res.Removed), "staled", len(res.Staled))
			return nil
		}
		if len(res.Survivors) == 0 && env.Via == "ntfy" {
			body += "\n" + fallbackWarning(res.Removed, res.Staled, kindByNotifs)
		}
		err = send(env)
		switch {
		case err == nil:
			logf("sent")
			return nil
		case platform.IsNotifsMsg(err, platform.MsgNoPersonalDst):
			return failed(err)
		}
		return j.classify(err, failed, logf)
	}
	return j.classify(err, failed, logf)
}
