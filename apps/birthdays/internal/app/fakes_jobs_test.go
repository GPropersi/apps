package app

import (
	"context"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgtype"

	"github.com/gpropersi/apps/apps/birthdays/internal/app/db"
	"github.com/gpropersi/apps/apps/birthdays/internal/platform"
)

// The reminder-job queries of fakeStore, mirroring sql/queries.sql; test_image.sh runs the real SQL.

type fSent struct {
	BirthdayID, UserID int64
	Occurrence         Date
	OffsetDays         int16
	Outcome            string
}

func (s *fakeStore) ListReminderCandidates(context.Context) ([]db.ListReminderCandidatesRow, error) {
	var out []db.ListReminderCandidatesRow
	for _, r := range s.reminders {
		b, ok := s.birthdayByID(r.BirthdayID)
		if !ok {
			continue
		}
		if !s.candidateReachable(b, r.UserID) {
			continue
		}
		u, _ := s.userByID(r.UserID)
		out = append(out, db.ListReminderCandidatesRow{BirthdayID: r.BirthdayID, UserID: r.UserID, Offsets: r.Offsets,
			Month: b.Month, Day: b.Day, Year: b.Year, Yearly: !b.OneOff,
			TimeZone: u.TimeZone, SendHour: s.effectiveSendHour(u, b.ID)})
	}
	return out, nil
}

// candidateReachable mirrors the ListReminderCandidates WHERE: the viewer has a non-stale destination or an ntfy id, or
// holds a rule that applies to this very date (its date rule, or the kind rule for the viewer-effective kind).
func (s *fakeStore) candidateReachable(b fBirthday, userID int64) bool {
	if u, ok := s.userByID(userID); ok && u.NtfyUserID.Valid && u.NtfyUserID.String != "" {
		return true
	}
	for _, d := range s.dests {
		if d.UserID == userID && !d.Stale {
			return true
		}
	}
	for _, dr := range s.dateRoutes {
		if dr.UserID == userID && dr.BirthdayID == b.ID {
			return true
		}
	}
	ek := s.effectiveKind(b, userID)
	for _, kr := range s.kindRoutes {
		if kr.UserID == userID && kr.KindID == ek.ID {
			return true
		}
	}
	return false
}

func (s *fakeStore) ListRemindersSentSince(_ context.Context, since pgtype.Date) ([]db.ListRemindersSentSinceRow, error) {
	from := fromPgDate(since)
	var out []db.ListRemindersSentSinceRow
	for _, r := range s.remSent {
		if !r.Occurrence.Before(from) {
			out = append(out, db.ListRemindersSentSinceRow{BirthdayID: r.BirthdayID, UserID: r.UserID,
				Occurrence: pgDate(r.Occurrence), OffsetDays: r.OffsetDays})
		}
	}
	return out, nil
}

func (s *fakeStore) GetReminderContext(_ context.Context, a db.GetReminderContextParams) (db.GetReminderContextRow, error) {
	if s.failGetReminderCtx != nil {
		return db.GetReminderContextRow{}, s.failGetReminderCtx
	}
	b, ok := s.birthdayByID(a.BirthdayID)
	u, uok := s.userByID(a.UserID)
	if !ok || !uok {
		return db.GetReminderContextRow{}, pgx.ErrNoRows
	}
	offsets := s.offsetsOf(b.ID, u.ID)
	if offsets == nil {
		offsets = []int16{}
	}
	ek := s.effectiveKind(b, u.ID)
	return db.GetReminderContextRow{Name: b.Name, Month: b.Month, Day: b.Day, Year: b.Year, Yearly: !b.OneOff,
		KindID: ek.ID, KindName: ek.Name, Email: u.Email,
		NtfyUserID: u.NtfyUserID, Offsets: offsets, HasAccess: s.canSee(b, u.ID, u.Email),
		TimeZone: u.TimeZone, SendHour: s.effectiveSendHour(u, b.ID), DefaultNtfy: u.DefaultNtfy}, nil
}

// GetNotifyBatchContext mirrors the SQL: pgx.ErrNoRows once the batch is gone, else the recipient, sender and item count.
func (s *fakeStore) GetNotifyBatchContext(_ context.Context, batchID int64) (db.GetNotifyBatchContextRow, error) {
	for _, b := range s.sendBatches {
		if b.ID != batchID {
			continue
		}
		ru, rok := s.userByID(b.RecipientID)
		su, sok := s.userByID(b.SenderID)
		if !rok || !sok {
			return db.GetNotifyBatchContextRow{}, pgx.ErrNoRows
		}
		var n int64
		for _, it := range s.sendItems {
			if it.BatchID == b.ID {
				n++
			}
		}
		return db.GetNotifyBatchContextRow{RecipientID: ru.ID, RecipientEmail: ru.Email, NtfyUserID: ru.NtfyUserID, DefaultNtfy: ru.DefaultNtfy,
			SenderEmail: su.Email, ItemCount: n}, nil
	}
	return db.GetNotifyBatchContextRow{}, pgx.ErrNoRows
}

func (s *fakeStore) InsertReminderSent(_ context.Context, a db.InsertReminderSentParams) (int64, error) {
	if s.failRemSent != nil {
		return 0, s.failRemSent
	}
	occ := fromPgDate(a.Occurrence)
	for _, r := range s.remSent {
		if r.BirthdayID == a.BirthdayID && r.UserID == a.UserID && r.Occurrence == occ && r.OffsetDays == a.OffsetDays {
			return 0, nil
		}
	}
	s.remSent = append(s.remSent, fSent{a.BirthdayID, a.UserID, occ, a.OffsetDays, a.Outcome})
	return 1, nil
}

// fakeSender is the ReminderNotifier the job tests drive. sendResults scripts each Send call in order (nil = 202; once
// exhausted, 202); calls records every notifs call by name.
type fakeSender struct {
	configErr   error
	sendResults []error
	publisher   error
	lookupErr   error
	state       map[int64]platform.DestinationState // an id with no entry is DestGone
	calls       []string
	sent        []platform.Message
	onLookup    func() // one-shot: runs inside LookupPersonalDestinations, then is cleared (a replace commits after the job's read)
	dupNext     bool   // the next Send is accepted with Duplicate: true (the hub already had that idempotency key); cleared after use
}

func (f *fakeSender) Configured() error { return f.configErr }

func (f *fakeSender) Send(_ context.Context, m platform.Message) (platform.Result, error) {
	f.calls = append(f.calls, "send")
	f.sent = append(f.sent, m)
	if f.dupNext {
		f.dupNext = false
		return platform.Result{Status: 202, Duplicate: true}, nil
	}
	if len(f.sendResults) == 0 {
		return platform.Result{Status: 202}, nil
	}
	err := f.sendResults[0]
	f.sendResults = f.sendResults[1:]
	if err != nil {
		return platform.Result{}, err
	}
	return platform.Result{Status: 202}, nil
}

func (f *fakeSender) EnsurePublisher(context.Context) error {
	f.calls = append(f.calls, "mint")
	return f.publisher
}

func (f *fakeSender) LookupPersonalDestinations(_ context.Context, _ string, ids []int64) (map[int64]platform.DestinationState, error) {
	f.calls = append(f.calls, "lookup")
	if hook := f.onLookup; hook != nil {
		f.onLookup = nil
		hook()
	}
	if f.lookupErr != nil {
		return nil, f.lookupErr
	}
	out := map[int64]platform.DestinationState{}
	for _, id := range ids {
		st, ok := f.state[id]
		if !ok {
			st = platform.DestGone
		}
		out[id] = st
	}
	return out, nil
}

func fixedClock(t time.Time) platform.ClockFunc {
	return func(context.Context) time.Time { return t }
}
