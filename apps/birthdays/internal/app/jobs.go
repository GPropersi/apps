package app

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"net/http"
	"slices"
	"strconv"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgtype"

	"github.com/gpropersi/apps/apps/birthdays/internal/app/db"
	"github.com/gpropersi/apps/apps/birthdays/internal/platform"
)

const (
	scanWindowDays  = 2               // a reminder missed this many days ago is still sent
	maxScanEnqueues = 900             // one scan queues at most this many sends
	jobSendReminder = "send-reminder" // the queued job's name in app.yaml
	jobNotifyBatch  = "notify-batch"  // the queued job that tells a recipient about a new batch
)

// notifyBatchDedupeTTL keeps the queue's dedupe key for a batch for a day, so a repeated enqueue never double-queues.
const notifyBatchDedupeTTL = 24 * time.Hour

// notifyBatchPayload is what a committed send queues: the batch id only, no personal data in Redis.
type notifyBatchPayload struct {
	BatchID int64 `json:"batch_id"`
}

// batchNotifyKey is both the queue dedupe key and the delivery idempotency key of a batch's notification.
func batchNotifyKey(id int64) string { return fmt.Sprintf("batch-%d", id) }

// scanDedupeTTL is shorter than the hourly scan period (60 min) minus the scan timeout (55s), so the next hourly scan
// can re-enqueue a reminder that was queued but not recorded (not_yet, an exhausted send, a dropped enqueue). Duplicate
// sends are prevented by alreadyRecorded, the reminders_sent primary key and the notifs idempotency key, never by this
// TTL. reminderKey is unchanged because it is the notifs IdempotencyKey.
const scanDedupeTTL = 50 * time.Minute

// Transactor runs fn inside one database transaction: commit when fn returns nil, roll back otherwise.
type Transactor interface {
	InTx(ctx context.Context, fn func(db.Querier) error) error
}

// ReminderNotifier is the part of the 4irl-notifs client the reminder jobs use; *platform.NotifsClient satisfies it and
// tests fake it.
type ReminderNotifier interface {
	Configured() error
	Send(ctx context.Context, m platform.Message) (platform.Result, error)
	EnsurePublisher(ctx context.Context) error
	LookupPersonalDestinations(ctx context.Context, email string, ids []int64) (map[int64]platform.DestinationState, error)
}

// Jobs holds the handlers for the jobs declared in app.yaml. Store, Tx, Queue and Notifs are set by Run before the
// listener opens, so the scheduled scan can hand work to the queued sender through Queue.
type Jobs struct {
	Store  db.Querier
	Tx     Transactor
	Queue  Enqueuer
	Notifs ReminderNotifier
	Logger *slog.Logger
	Clock  platform.Clock // the clock behind every "today"; platform.JobClock when nil
}

// Funcs maps each job name to its handler; platform.VerifyJobs checks the keys against app.yaml `jobs[]`.
func (j *Jobs) Funcs() map[string]platform.JobFunc {
	return map[string]platform.JobFunc{
		"reminder-scan": j.ReminderScan,
		"send-reminder": j.SendReminder,
		jobNotifyBatch:  j.NotifyBatch,
	}
}

func (j *Jobs) now(ctx context.Context) time.Time {
	if j.Clock != nil {
		return j.Clock.Now(ctx)
	}
	return platform.JobClock{}.Now(ctx)
}

func (j *Jobs) log() *slog.Logger {
	if j.Logger != nil {
		return j.Logger
	}
	return slog.Default()
}

// reminderPayload is what the scan queues: ids and the occurrence only, no personal data in Redis.
type reminderPayload struct {
	BirthdayID int64  `json:"birthday_id"`
	UserID     int64  `json:"user_id"`
	Occurrence string `json:"occurrence"`
	OffsetDays int16  `json:"offset_days"`
}

// reminderKey is both the queue dedupe key and the delivery idempotency key.
func reminderKey(birthdayID, userID int64, occurrence string, offset int16) string {
	return fmt.Sprintf("rem-%d-%d-%s-%d", birthdayID, userID, occurrence, offset)
}

func pgDate(d Date) pgtype.Date {
	return pgtype.Date{Time: time.Date(d.Year, time.Month(d.Month), d.Day, 0, 0, 0, 0, time.UTC), Valid: true}
}

func fromPgDate(d pgtype.Date) Date { return DateOf(d.Time) }

type sentKey struct {
	birthday, user int64
	occurrence     Date
	offset         int16
}

// ReminderScan is the hourly scheduled job (each reminder goes out at the first run at or after the viewer's local
// send hour): it finds every reminder due today (or missed inside the catch-up window) that has no outcome yet and
// queues one send-reminder job per birthday and viewer (the nearest offset when several are due). Its only database
// write is the skipped row for each older offset it supersedes.
func (j *Jobs) ReminderScan(ctx context.Context, _ platform.JobRequest) error {
	started := time.Now()
	log := j.log()
	if j.Notifs == nil {
		return platform.ErrNotifsUnconfigured
	}
	if err := j.Notifs.Configured(); err != nil {
		log.Error("reminder scan: notifs not configured, nothing queued", "error", err)
		return err
	}
	now := j.now(ctx)
	pacificToday, err := scheduleToday(now)
	if err != nil {
		return err
	}
	cands, err := j.Store.ListReminderCandidates(ctx)
	if err != nil {
		return fmt.Errorf("list reminder candidates: %w", err)
	}
	// Each viewer's local date and hour. The sent-row bound is the earliest local today (no margin: a candidate's
	// occurrence is never before its own local today), or the Pacific today when there are no candidates.
	zones := newZoneCache(log)
	type clock struct {
		today Date
		hour  int
	}
	clocks := make([]clock, len(cands))
	since := pacificToday
	for i, c := range cands {
		loc, err := zones.get(c.UserID, c.TimeZone)
		if err != nil {
			return err
		}
		clocks[i].today, clocks[i].hour = viewerClock(now, loc)
		if i == 0 || clocks[i].today.Before(since) {
			since = clocks[i].today
		}
	}
	sentRows, err := j.Store.ListRemindersSentSince(ctx, pgDate(since))
	if err != nil {
		return fmt.Errorf("list reminders sent: %w", err)
	}
	sent := make(map[sentKey]bool, len(sentRows))
	for _, r := range sentRows {
		sent[sentKey{r.BirthdayID, r.UserID, fromPgDate(r.Occurrence), r.OffsetDays}] = true
	}

	var due []reminderPayload
	superseded, notYet := 0, 0
	for i, c := range cands {
		today, hour := clocks[i].today, clocks[i].hour
		occ, upcoming := NextOccurrence(c.Month, c.Day, yearPtr(c.Year), c.Yearly, today)
		if !upcoming {
			if !c.Yearly && !c.Year.Valid {
				log.Warn("reminder scan: one-off without a year skipped", "birthday_id", c.BirthdayID)
			}
			continue
		}
		offsets := slices.Clone(c.Offsets)
		slices.Sort(offsets)
		offsets = slices.Compact(offsets)
		var candDue []int16
		for _, off := range offsets {
			remindOn := occ.AddDays(-int(off))
			if remindOn.Before(today.AddDays(-scanWindowDays)) || today.Before(remindOn) {
				continue
			}
			if sent[sentKey{c.BirthdayID, c.UserID, occ, off}] {
				continue
			}
			candDue = append(candDue, off)
		}
		if len(candDue) == 0 {
			continue
		}
		// Several offsets due in one scan (a date added or edited close to its day, or an outage) would send the same
		// date twice; only the nearest (smallest offset, sorted first) goes out. Each older one is recorded as skipped
		// before anything is queued, so no later scan sends it, even if this one crashes after the record.
		for _, off := range candDue[1:] {
			if _, err := j.Store.InsertReminderSent(ctx, db.InsertReminderSentParams{BirthdayID: c.BirthdayID, UserID: c.UserID,
				Occurrence: pgDate(occ), OffsetDays: off, Outcome: "skipped"}); err != nil {
				return fmt.Errorf("record superseded reminder: %w", err)
			}
			superseded++
			log.Info("reminder scan: superseded", "birthday_id", c.BirthdayID, "user_id", c.UserID, "occurrence", occ.String(),
				"offset", off, "kept_offset", candDue[0])
		}
		// The keeper is the nearest unsent in-window offset even when its hour has not come: nothing is sent now and
		// nothing is recorded for it, so a date yields at most one reminder per viewer.
		if !reminderDue(occ.AddDays(-int(candDue[0])), today, hour, int(c.SendHour)) {
			notYet++
			continue
		}
		due = append(due, reminderPayload{BirthdayID: c.BirthdayID, UserID: c.UserID, Occurrence: occ.String(), OffsetDays: candDue[0]})
	}

	enqueued, dupes := 0, 0
	for i, p := range due {
		if enqueued >= maxScanEnqueues {
			log.Warn("reminder scan: enqueue cap reached", "enqueued", enqueued, "remaining", len(due)-i)
			break
		}
		_, ok, err := j.Queue.EnqueueUnique(ctx, jobSendReminder, reminderKey(p.BirthdayID, p.UserID, p.Occurrence, p.OffsetDays), p, scanDedupeTTL)
		if errors.Is(err, platform.ErrQueueFull) {
			log.Warn("reminder scan: queue full", "enqueued", enqueued, "remaining", len(due)-i)
			break
		}
		if err != nil {
			return fmt.Errorf("enqueue reminder: %w", err)
		}
		if ok {
			enqueued++
		} else {
			dupes++
		}
	}
	log.Info("reminder scan done", "now", now.UTC().Format(time.RFC3339), "today", pacificToday.String(), "due", len(due), "not_yet", notYet, "zone_fallbacks", zones.fallbacks,
		"superseded", superseded, "enqueued", enqueued, "duplicates", dupes,
		"duration_ms", time.Since(started).Milliseconds())
	return nil
}

// SendReminder is the queued job that sends one reminder; see the outcome table in the plan's Contracts -> Jobs.
// reminders_sent is the record of outcome, so a reminder is never sent twice. Every notifs call happens before the
// recording transaction.
func (j *Jobs) SendReminder(ctx context.Context, req platform.JobRequest) error {
	started := time.Now()
	log := j.log()
	var p reminderPayload
	if err := json.Unmarshal(req.Payload, &p); err != nil || p.BirthdayID == 0 || p.UserID == 0 {
		log.Error("send-reminder: unreadable payload, dropped", "run_id", req.RunID)
		return nil
	}
	occ, err := ParseDate(p.Occurrence)
	if err != nil {
		log.Error("send-reminder: bad occurrence, dropped", "run_id", req.RunID)
		return nil
	}
	if j.Notifs == nil {
		return platform.ErrNotifsUnconfigured
	}
	now := j.now(ctx)
	key := reminderKey(p.BirthdayID, p.UserID, p.Occurrence, p.OffsetDays)
	logf := func(outcome string, attrs ...any) {
		log.Info("send-reminder", append([]any{"key", key, "outcome", outcome, "duration_ms", time.Since(started).Milliseconds()}, attrs...)...)
	}

	rc, err := j.Store.GetReminderContext(ctx, db.GetReminderContextParams{UserID: p.UserID, BirthdayID: p.BirthdayID})
	if errors.Is(err, pgx.ErrNoRows) {
		logf("gone")
		return nil
	}
	if err != nil {
		return fmt.Errorf("read reminder context: %w", err)
	}
	already, err := j.alreadyRecorded(ctx, p, occ)
	if err != nil {
		return err
	}
	if already {
		logf("already_recorded")
		return nil
	}

	// Zone and effective hour come from the database now, never from the payload.
	zones := newZoneCache(log)
	loc, err := zones.get(p.UserID, rc.TimeZone)
	if err != nil {
		return err
	}
	today, hour := viewerClock(now, loc)

	switch {
	case !rc.HasAccess:
		return j.record(ctx, req, p, occ, "skipped", "no_access", logf)
	case !slices.Contains(rc.Offsets, p.OffsetDays):
		return j.record(ctx, req, p, occ, "skipped", "offset_off", logf)
	}
	// Not-yet gate: the viewer's local date or hour has not arrived (an hour or zone change after enqueue). Nothing is
	// recorded; a later scan re-enqueues it.
	remindOn := occ.AddDays(-int(p.OffsetDays))
	if today.Before(remindOn) || (remindOn == today && hour < int(rc.SendHour)) {
		logf("not_yet", "zone", loc.String(), "local_today", today.String(), "local_hour", hour, "send_hour", int(rc.SendHour))
		return nil
	}
	if occ.Before(today) {
		reason := "past"
		if occ == today.AddDays(-1) {
			reason = "past_after_midnight"
			log.Warn("send-reminder: skipped after local midnight", "key", key, "zone", loc.String(), "local_today", today.String())
		}
		return j.record(ctx, req, p, occ, "skipped", reason, logf)
	}
	if want, _ := NextOccurrence(rc.Month, rc.Day, yearPtr(rc.Year), rc.Yearly, occ); want != occ {
		return j.record(ctx, req, p, occ, "skipped", "date_changed", logf)
	}

	rules, err := j.Store.ListReminderRules(ctx, db.ListReminderRulesParams{UserID: p.UserID, BirthdayID: p.BirthdayID, KindID: rc.KindID})
	if err != nil {
		return fmt.Errorf("list reminder rules: %w", err)
	}
	rt := resolveReminderRoute(rules)
	baseLogf := logf
	logf = func(outcome string, attrs ...any) {
		baseLogf(outcome, append(attrs, "rule", rt.Source, "ntfy", rt.Ntfy)...)
	}
	switch rt.Ntfy {
	case "off", "main", "own":
	default:
		// Impossible under the DB CHECK; planEnvelope fails closed to no_route. Keep this list equal to planEnvelope's modes.
		log.Error("send-reminder: unknown ntfy mode", "key", key, "rule", rt.Source, "ntfy", rt.Ntfy)
	}
	dests, err := j.Store.ListDestinations(ctx, p.UserID)
	if err != nil {
		return fmt.Errorf("list destinations: %w", err)
	}
	hasNtfy := rc.NtfyUserID.Valid && rc.NtfyUserID.String != ""
	ids, localByNotifs, kindByNotifs := routeTargets(rt, dests)
	env, skip := planEnvelope(rt, rc.KindID, ids, hasNtfy)
	if skip == "nowhere_to_send" {
		logf("nowhere_to_send")
		return nil
	}
	if skip != "" {
		return j.record(ctx, req, p, occ, "skipped", skip, logf)
	}

	days := DaysUntil(today, occ)
	title, body := reminderWording(rc.Name, rc.KindID, rc.KindName, reminderCount(yearPtr(rc.Year), rc.Yearly, occ), occ, days)
	send := func(e envelope) error {
		m := platform.Message{Channel: e.Channel, IdempotencyKey: key, Recipient: rc.Email, Title: title, Body: body, Via: e.Via}
		if len(e.IDs) > 0 {
			m.PersonalDestinationIDs = e.IDs
		}
		_, err := j.Notifs.Send(ctx, m)
		return err
	}
	// failed records a rejection a retry cannot fix.
	failed := func(err error) error {
		return j.record(ctx, req, p, occ, "failed", "status_"+strconv.Itoa(platform.NotifsStatus(err)), logf)
	}

	err = send(env)
	if err == nil {
		return j.record(ctx, req, p, occ, "sent", "", logf)
	}
	switch {
	case platform.IsNotifsMsg(err, platform.MsgNoPublisher):
		if perr := j.Notifs.EnsurePublisher(ctx); perr != nil {
			logf("error", "step", "ensure_publisher", "status", platform.NotifsStatus(perr))
			return perr
		}
		err = send(env)
		if err == nil {
			return j.record(ctx, req, p, occ, "sent", "", logf)
		}
		if platform.IsNotifsMsg(err, platform.MsgNoPersonalDst) {
			// Call four is the lookup; no retry after a mint. Settle the staling, then error for the runner's retry.
			if len(env.IDs) > 0 {
				if _, lerr := j.staleUndeliverable(ctx, rc.Email, p.UserID, env.IDs, localByNotifs); lerr != nil {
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
		res, lerr := j.staleUndeliverable(ctx, rc.Email, p.UserID, env.IDs, localByNotifs)
		if lerr != nil {
			return lerr
		}
		if len(res.Removed)+len(res.Staled) == 0 {
			return failed(err) // the 422 is unexplained
		}
		// Re-plan from the same rule with the survivors.
		env, skip = planEnvelope(rt, rc.KindID, res.Survivors, hasNtfy)
		if skip == "nowhere_to_send" {
			logf("nowhere_to_send", "removed", len(res.Removed), "staled", len(res.Staled))
			return nil
		}
		if skip != "" {
			return j.record(ctx, req, p, occ, "skipped", skip, logf)
		}
		if len(res.Survivors) == 0 && env.Via == "ntfy" {
			body += "\n" + fallbackWarning(res.Removed, res.Staled, kindByNotifs)
		}
		err = send(env)
		switch {
		case err == nil:
			return j.record(ctx, req, p, occ, "sent", "", logf)
		case platform.IsNotifsMsg(err, platform.MsgNoPersonalDst):
			return failed(err)
		}
		return j.classify(err, failed, logf)
	}
	return j.classify(err, failed, logf)
}

// classify maps a send error that needs no special handling: a rejection a retry cannot fix is recorded failed (nil),
// everything else (network, 5xx, 408, 425, 429, 401, 403, unconfigured, a publisher 422 with no mint left) is an error so the
// runner retries and nothing is recorded.
func (j *Jobs) classify(err error, failed func(error) error, logf func(string, ...any)) error {
	var ne *platform.NotifsError
	if errors.As(err, &ne) && ne.Status >= 400 && ne.Status < 500 &&
		ne.Status != http.StatusUnauthorized && ne.Status != http.StatusForbidden && ne.Status != http.StatusTooManyRequests &&
		ne.Status != http.StatusRequestTimeout && ne.Status != http.StatusTooEarly &&
		!strings.Contains(ne.Message, platform.MsgNoPublisher) {
		return failed(err)
	}
	logf("error", "status", platform.NotifsStatus(err))
	return err
}

// ordinal is the English ordinal of n (1st, 2nd, 3rd, 4th, 11th-13th, 21st, 101st, 111th).
func ordinal(n int) string {
	s := strconv.Itoa(n)
	if m := n % 100; m >= 11 && m <= 13 {
		return s + "th"
	}
	switch n % 10 {
	case 1:
		return s + "st"
	case 2:
		return s + "nd"
	case 3:
		return s + "rd"
	}
	return s + "th"
}

// reminderWording builds the title and body for the date's viewer-effective kind (the receiving person's own kind).
// count is nil for one-offs, dates without a year and ages below 1. An unknown kind id is treated as a custom kind named kindName.
func reminderWording(name string, kindID int64, kindName string, count *int, occ Date, days int) (string, string) {
	body := time.Date(occ.Year, time.Month(occ.Month), occ.Day, 0, 0, 0, 0, time.UTC).Format("Monday, January 2")
	when := whenText(days)
	label := ""
	switch kindID {
	case kindBirthdayID:
		if count != nil {
			body += " - turns " + strconv.Itoa(*count)
		}
		return name + "'s birthday is " + when, body
	case kindOtherID:
		return name + " is " + when, body
	case kindAnniversaryID:
		label = "anniversary"
	default:
		label = kindName
	}
	if count != nil {
		label = ordinal(*count) + " " + label
	}
	return name + "'s " + label + " is " + when, body
}

// whenText is the actual wording for the days until the occurrence (never the offset).
func whenText(days int) string {
	switch days {
	case 0:
		return "today"
	case 1:
		return "tomorrow"
	default:
		return "in " + strconv.Itoa(days) + " days"
	}
}

// staleResult is the outcome of staleUndeliverable, all as notifs destination ids.
type staleResult struct {
	Removed   []int64 // no longer listed by notifs: local row deleted
	Staled    []int64 // exist but not deliverable: local row marked stale
	Survivors []int64 // still deliverable
}

// staleUndeliverable looks up the person's destinations and, in one transaction, deletes the local row of each id
// among ids that notifs no longer lists (DestGone) and marks stale those that exist but are not deliverable. A failed
// lookup is an error and changes nothing.
func (j *Jobs) staleUndeliverable(ctx context.Context, email string, userID int64, ids []int64, local map[int64]int64) (staleResult, error) {
	var res staleResult
	states, err := j.Notifs.LookupPersonalDestinations(ctx, email, ids)
	if err != nil {
		j.log().Error("send-reminder: destination lookup failed", "status", platform.NotifsStatus(err))
		return res, err
	}
	for _, id := range ids {
		switch states[id] {
		case platform.DestDeliverable:
			res.Survivors = append(res.Survivors, id)
		case platform.DestGone:
			res.Removed = append(res.Removed, id)
		default: // DestUndeliverable and anything unknown fail closed: stale, never delete
			res.Staled = append(res.Staled, id)
		}
	}
	removed, staled := res.Removed, res.Staled
	if len(removed) == 0 && len(staled) == 0 {
		return res, nil
	}
	err = j.Tx.InTx(ctx, func(q db.Querier) error {
		for _, id := range removed {
			// 0 rows affected (the user removed the row first) is not an error: the destination is gone either way.
			if _, err := q.DeleteOwnDestination(ctx, db.DeleteOwnDestinationParams{DestinationID: local[id], UserID: userID}); err != nil {
				return err
			}
		}
		for _, id := range staled {
			if _, err := q.SetOwnDestinationStale(ctx, db.SetOwnDestinationStaleParams{DestinationID: local[id], UserID: userID, Stale: true}); err != nil {
				return err
			}
		}
		return nil
	})
	if err != nil {
		return staleResult{}, fmt.Errorf("reconcile destinations: %w", err)
	}
	if len(removed) > 0 {
		j.log().Info("send-reminder: destinations removed", "count", len(removed), "requested", len(ids))
	}
	if len(staled) > 0 {
		j.log().Info("send-reminder: destinations staled", "count", len(staled))
	}
	return res, nil
}

// uniformKind is the kind shared by every id, or "" when the kinds differ or there are no ids.
func uniformKind(ids []int64, kindByNotifs map[int64]string) string {
	if len(ids) == 0 {
		return ""
	}
	kind := kindByNotifs[ids[0]]
	for _, id := range ids[1:] {
		if kindByNotifs[id] != kind {
			return ""
		}
	}
	return kind
}

// fallbackWarning is the extra push line for a reminder that fell back to ntfy only because destinations were removed
// or staled in this run. It names only the kind, never a label, address or id.
func fallbackWarning(removed, staled []int64, kindByNotifs map[int64]string) string {
	name := "Destination"
	switch uniformKind(slices.Concat(removed, staled), kindByNotifs) {
	case "discord":
		name = "Discord"
	case "webhook":
		name = "Webhook"
	}
	switch {
	case len(staled) == 0:
		return name + " not delivered, re-add it in Settings."
	case len(removed) == 0:
		return name + " not delivered, check it in Settings."
	}
	return name + " not delivered, check Settings."
}

// alreadyRecorded reports whether reminders_sent already holds an outcome for this reminder.
func (j *Jobs) alreadyRecorded(ctx context.Context, p reminderPayload, occ Date) (bool, error) {
	rows, err := j.Store.ListRemindersSentSince(ctx, pgDate(occ))
	if err != nil {
		return false, fmt.Errorf("read reminders sent: %w", err)
	}
	for _, r := range rows {
		if r.BirthdayID == p.BirthdayID && r.UserID == p.UserID && fromPgDate(r.Occurrence) == occ && r.OffsetDays == p.OffsetDays {
			return true, nil
		}
	}
	return false, nil
}

// record writes the outcome and the job_runs row in one transaction. An error means nothing was recorded and the
// runner retries with the same idempotency key.
func (j *Jobs) record(ctx context.Context, req platform.JobRequest, p reminderPayload, occ Date, outcome, reason string, logf func(string, ...any)) error {
	var inserted int64
	err := j.Tx.InTx(ctx, func(q db.Querier) error {
		if _, err := q.InsertJobRun(ctx, db.InsertJobRunParams{IdempotencyKey: req.IdempotencyKey(), Job: jobSendReminder}); err != nil {
			return err
		}
		n, err := q.InsertReminderSent(ctx, db.InsertReminderSentParams{BirthdayID: p.BirthdayID, UserID: p.UserID,
			Occurrence: pgDate(occ), OffsetDays: p.OffsetDays, Outcome: outcome})
		inserted = n
		return err
	})
	if err != nil {
		logf("record_failed", "wanted", outcome)
		return fmt.Errorf("record %s: %w", outcome, err)
	}
	if inserted == 0 {
		// An outcome already exists (e.g. the scan recorded this offset as superseded while this job was mid-send), so
		// the wanted outcome was not stored.
		j.log().Warn("send-reminder: outcome already recorded, wanted outcome not stored",
			"key", reminderKey(p.BirthdayID, p.UserID, p.Occurrence, p.OffsetDays), "wanted", outcome)
	}
	logf(outcome, "reason", reason)
	return nil
}
