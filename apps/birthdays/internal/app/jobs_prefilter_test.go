package app

import (
	"context"
	"encoding/json"
	"fmt"
	"slices"
	"strings"
	"testing"

	"github.com/jackc/pgx/v5/pgtype"

	"github.com/gpropersi/apps/apps/birthdays/internal/app/db"
	"github.com/gpropersi/apps/apps/birthdays/internal/platform"
)

// The scan pre-filter: a viewer who can receive nothing and holds no rule that applies to the date is not enqueued.
// Today in LA is 2026-11-20; every date is on Nov 21 with offset 1.

const patID = int64(2)

// withPat shares birthday 1 (owned by Sam, who has an ntfy id) with Pat (id 2), who has no ntfy id and no destination,
// and gives Pat the same reminder.
func withPat(t *testing.T) *scanFx {
	t.Helper()
	f := newScanFx(t, 2026, 11, 20, 7)
	f.add(11, 21, 1)
	f.store.users["pat@example.test"] = db.User{ID: patID, Email: "pat@example.test"}
	f.store.shares = append(f.store.shares, fShare{BirthdayID: 1, Email: "pat@example.test"})
	f.store.reminders = append(f.store.reminders, fReminder{BirthdayID: 1, UserID: patID, Offsets: []int16{1}})
	return f
}

// queued lists the enqueued sends as "<birthday>:<user>", sorted.
func (f *scanFx) queued(t *testing.T) string {
	t.Helper()
	var out []string
	for _, c := range f.q.calls {
		raw, _ := json.Marshal(c.payload)
		var p reminderPayload
		if err := json.Unmarshal(raw, &p); err != nil {
			t.Fatal(err)
		}
		out = append(out, fmt.Sprintf("%d:%d", p.BirthdayID, p.UserID))
	}
	slices.Sort(out)
	return strings.Join(out, ",")
}

// sendQueued runs the send job for every enqueued call, as the queue would.
func (f *scanFx) sendQueued(t *testing.T) {
	t.Helper()
	for i, c := range f.q.calls {
		raw, _ := json.Marshal(c.payload)
		qid := fmt.Sprintf("01QUEUE%019d", i+1)
		if err := f.j.SendReminder(context.Background(), platform.JobRequest{RunID: fmt.Sprintf("R%d", i+1), Job: "send-reminder", Trigger: "queue", QueueID: &qid, Payload: raw}); err != nil {
			t.Fatalf("send: %v", err)
		}
	}
}

func (f *scanFx) outcomesFor(userID int64) []string {
	var out []string
	for _, r := range f.store.remSent {
		if r.UserID == userID {
			out = append(out, r.Outcome)
		}
	}
	return out
}

func TestScanPreFilterDropsAnUnroutableViewer(t *testing.T) {
	tests := []struct {
		name  string
		setup func(f *scanFx)
		want  string
	}{
		{"no destination, no ntfy id, no rule", nil, "1:1"},
		{"only a stale destination", func(f *scanFx) {
			f.store.dests = append(f.store.dests, fDest{ID: 100, UserID: patID, NotifsID: 601, Stale: true})
		}, "1:1"},
		{"an empty-string ntfy id is not an id", func(f *scanFx) {
			f.store.users["pat@example.test"] = db.User{ID: patID, Email: "pat@example.test", NtfyUserID: pgtype.Text{Valid: true}}
		}, "1:1"},
		{"a destination keeps the viewer", func(f *scanFx) {
			f.store.dests = append(f.store.dests, fDest{ID: 100, UserID: patID, NotifsID: 601})
		}, "1:1,1:2"},
		{"an ntfy id keeps the viewer", func(f *scanFx) {
			f.store.users["pat@example.test"] = db.User{ID: patID, Email: "pat@example.test", NtfyUserID: pgtype.Text{String: "nu2", Valid: true}}
		}, "1:1,1:2"},
		{"a date rule for this birthday keeps the viewer", func(f *scanFx) {
			f.store.dateRoutes = append(f.store.dateRoutes, fDateRoute{UserID: patID, BirthdayID: 1, Ntfy: "off"})
		}, "1:1,1:2"},
		{"a kind rule for the effective kind keeps the viewer", func(f *scanFx) {
			f.store.kindRoutes = append(f.store.kindRoutes, fKindRoute{UserID: patID, KindID: kindBirthdayID, Ntfy: "own"})
		}, "1:1,1:2"},
		{"a kind rule for another kind does not", func(f *scanFx) {
			f.store.kindRoutes = append(f.store.kindRoutes, fKindRoute{UserID: patID, KindID: kindAnniversaryID, Ntfy: "off"})
		}, "1:1"},
		{"an Other kinds rule is not a catch-all for a Birthday", func(f *scanFx) {
			f.store.kindRoutes = append(f.store.kindRoutes, fKindRoute{UserID: patID, KindID: kindOtherID, Ntfy: "off"})
		}, "1:1"},
		{"a date rule for a different birthday does not", func(f *scanFx) {
			f.store.dateRoutes = append(f.store.dateRoutes, fDateRoute{UserID: patID, BirthdayID: 99, Ntfy: "off"})
		}, "1:1"},
		{"a re-file away from the owner's kind: the owner's kind rule does not keep the viewer", func(f *scanFx) {
			f.store.overrides = append(f.store.overrides, fOverride{UserID: patID, BirthdayID: 1, KindID: kindAnniversaryID})
			f.store.kindRoutes = append(f.store.kindRoutes, fKindRoute{UserID: patID, KindID: kindBirthdayID, Ntfy: "off"})
		}, "1:1"},
		{"a re-file: the rule for the re-filed kind keeps the viewer", func(f *scanFx) {
			f.store.overrides = append(f.store.overrides, fOverride{UserID: patID, BirthdayID: 1, KindID: kindAnniversaryID})
			f.store.kindRoutes = append(f.store.kindRoutes, fKindRoute{UserID: patID, KindID: kindAnniversaryID, Ntfy: "off"})
		}, "1:1,1:2"},
		{"a name-match: the owner's custom kind rule does not keep the viewer", func(f *scanFx) {
			f.store.kinds = append(f.store.kinds, fKind{ID: 4, UserID: 1, Name: "Gym day"}, fKind{ID: 5, UserID: patID, Name: "gym DAY"})
			f.store.birthdays[0].KindID = 4
			f.store.kindRoutes = append(f.store.kindRoutes, fKindRoute{UserID: patID, KindID: 4, Ntfy: "off"})
		}, "1:1"},
		{"a name-match: the viewer's own same-name kind rule keeps the viewer", func(f *scanFx) {
			f.store.kinds = append(f.store.kinds, fKind{ID: 4, UserID: 1, Name: "Gym day"}, fKind{ID: 5, UserID: patID, Name: "gym DAY"})
			f.store.birthdays[0].KindID = 4
			f.store.kindRoutes = append(f.store.kindRoutes, fKindRoute{UserID: patID, KindID: 5, Ntfy: "off"})
		}, "1:1,1:2"},
		{"no name-match: a kind 3 rule keeps the viewer, the owner's kind rule does not", func(f *scanFx) {
			f.store.kinds = append(f.store.kinds, fKind{ID: 4, UserID: 1, Name: "Gym day"})
			f.store.birthdays[0].KindID = 4
			f.store.kindRoutes = append(f.store.kindRoutes, fKindRoute{UserID: patID, KindID: 4, Ntfy: "off"}, fKindRoute{UserID: patID, KindID: kindOtherID, Ntfy: "off"})
		}, "1:1,1:2"},
	}
	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			f := withPat(t)
			if tc.setup != nil {
				tc.setup(f)
			}
			f.scan(t)
			if got := f.queued(t); got != tc.want {
				t.Fatalf("queued = %q, want %q", got, tc.want)
			}
		})
	}
}

func TestScanPreFilterOneViewersRuleDoesNotKeepAnother(t *testing.T) {
	f := withPat(t)
	f.store.users["lee@example.test"] = db.User{ID: 3, Email: "lee@example.test"}
	f.store.shares = append(f.store.shares, fShare{BirthdayID: 1, Email: "lee@example.test"})
	f.store.reminders = append(f.store.reminders, fReminder{BirthdayID: 1, UserID: 3, Offsets: []int16{1}})
	f.store.dateRoutes = append(f.store.dateRoutes, fDateRoute{UserID: patID, BirthdayID: 1, Ntfy: "off"})
	f.scan(t)
	if got := f.queued(t); got != "1:1,1:2" {
		t.Fatalf("queued = %q, want Sam and Pat only", got)
	}
}

func TestScanCatchUpSendsOnceADestinationExists(t *testing.T) {
	f := withPat(t)
	f.scan(t)
	if got := f.queued(t); got != "1:1" {
		t.Fatalf("queued = %q before any destination", got)
	}
	f.store.dests = append(f.store.dests, fDest{ID: 100, UserID: patID, NotifsID: 601, Kind: "discord", Label: "d", Hint: "abc"})
	f.scan(t)
	if got := f.queued(t); got != "1:1,1:2" {
		t.Fatalf("queued = %q after a destination", got)
	}
	f.sendQueued(t)
	if got := f.outcomesFor(patID); len(got) != 1 || got[0] != "sent" {
		t.Fatalf("pat outcomes = %v, want one sent", got)
	}
}

func TestScanCatchUpSendsOnceAnNtfyIdExists(t *testing.T) {
	f := withPat(t)
	f.scan(t)
	f.store.users["pat@example.test"] = db.User{ID: patID, Email: "pat@example.test", NtfyUserID: pgtype.Text{String: "nu2", Valid: true}}
	f.scan(t)
	if got := f.queued(t); got != "1:1,1:2" {
		t.Fatalf("queued = %q after an ntfy id", got)
	}
	f.sendQueued(t)
	if got := f.outcomesFor(patID); len(got) != 1 || got[0] != "sent" {
		t.Fatalf("pat outcomes = %v, want one sent", got)
	}
}

func TestScanRuleOnlyViewerIsSkippedOnceAndNotRequeued(t *testing.T) {
	tests := []struct {
		name string
		rule fKindRoute
	}{
		{"off rule, row 2", fKindRoute{UserID: patID, KindID: kindBirthdayID, Ntfy: "off"}},
		{"own rule with no ntfy id, row 10", fKindRoute{UserID: patID, KindID: kindBirthdayID, Ntfy: "own"}},
	}
	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			f := withPat(t)
			f.store.kindRoutes = append(f.store.kindRoutes, tc.rule)
			f.scan(t)
			if got := f.queued(t); got != "1:1,1:2" {
				t.Fatalf("queued = %q", got)
			}
			f.sendQueued(t)
			if got := f.outcomesFor(patID); len(got) != 1 || got[0] != "skipped" {
				t.Fatalf("pat outcomes = %v, want one skipped", got)
			}
			f.q = &fakeQueue{}
			f.j.Queue = f.q
			f.scan(t)
			if got := f.queued(t); got != "" {
				t.Fatalf("queued after the skip = %q, want nothing (Sam was sent, Pat skipped)", got)
			}
		})
	}
}
