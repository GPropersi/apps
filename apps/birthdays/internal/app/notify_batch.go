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

	rt := resolveReminderRoute(nil, bc.DefaultNtfy)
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
	d := delivery{Route: rt, HasNtfy: hasNtfy, Email: bc.RecipientEmail, UserID: bc.RecipientID, Key: key, Title: title,
		Body: "Open Dates to review them.", LocalByNotifs: localByNotifs, KindByNotifs: kindByNotifs, Logf: logf}
	out, err := j.deliver(ctx, d, env)
	if err != nil {
		return err
	}
	switch out.Kind {
	case deliverSent:
		logf("sent")
	case deliverSkipped:
		logf("skipped", "reason", out.Skip, "removed", out.Removed, "staled", out.Staled)
	default:
		logf("failed", "status", platform.NotifsStatus(out.Err))
	}
	return nil
}
