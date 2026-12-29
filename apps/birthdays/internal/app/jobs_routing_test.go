package app

import (
	"context"
	"encoding/json"
	"fmt"
	"log/slog"
	"slices"
	"strings"
	"testing"

	"github.com/jackc/pgx/v5/pgtype"

	"github.com/gpropersi/apps/apps/birthdays/internal/platform"
)

// Send-level tests of reminder routing: every envelope row, the stale retry, precedence, per-viewer isolation.

func (f *sendFx) captureLogs() *strings.Builder {
	var b strings.Builder
	f.j.Logger = slog.New(slog.NewTextHandler(&b, nil))
	return &b
}

// setKindRouteFor stores a kind rule for a user (local destination ids).
func (f *sendFx) setKindRouteFor(userID, kindID int64, ntfy string, localIDs ...int64) {
	f.store.kindRoutes = append(f.store.kindRoutes, fKindRoute{UserID: userID, KindID: kindID, Ntfy: ntfy, DestIDs: localIDs})
}

// setKindRoute stores a kind rule for the user the payload is for.
func (f *sendFx) setKindRoute(kindID int64, ntfy string, localIDs ...int64) {
	f.setKindRouteFor(f.p.UserID, kindID, ntfy, localIDs...)
}

// setDateRoute stores a date rule for the payload's user and birthday. The mode string is stored as given, so a test can
// store one the API would reject (the fake does not enforce the DB CHECK).
func (f *sendFx) setDateRoute(ntfy string, localIDs ...int64) {
	f.setDateRouteFor(f.p.UserID, ntfy, localIDs...)
}

// setDateRouteFor stores a date rule for userID and the payload's birthday.
func (f *sendFx) setDateRouteFor(userID int64, ntfy string, localIDs ...int64) {
	f.store.dateRoutes = append(f.store.dateRoutes, fDateRoute{UserID: userID, BirthdayID: f.p.BirthdayID, Ntfy: ntfy, DestIDs: localIDs})
}

// refile files birthday 1 under kindID for the user.
func (f *sendFx) refile(userID, kindID int64) {
	f.store.overrides = append(f.store.overrides, fOverride{UserID: userID, BirthdayID: 1, KindID: kindID})
}

// addViewer shares birthday 1 with a second user (id 2) who has their own reminder, ntfy id and destination 601, and
// switches the payload to that user.
func (f *sendFx) addViewer() {
	f.store.users["pat@example.test"] = testUserNtfy(2, "pat@example.test", "nu2")
	f.store.shares = append(f.store.shares, fShare{BirthdayID: 1, Email: "pat@example.test"})
	f.store.reminders = append(f.store.reminders, fReminder{BirthdayID: 1, UserID: 2, Offsets: []int16{1}})
	f.store.dests = append(f.store.dests, fDest{ID: 900, UserID: 2, NotifsID: 601, Kind: "discord", Label: "v", Hint: "abc"})
	f.p.UserID = 2
}

// wantEnvelope asserts the i-th notifs send and the delivery contract (no ids with ntfy, ids with personal and both).
func (f *sendFx) wantEnvelope(i int, via, channel string, ids []int64) {
	f.t.Helper()
	if i >= len(f.n.sent) {
		f.t.Fatalf("sends = %d, want index %d", len(f.n.sent), i)
	}
	m := f.n.sent[i]
	if m.Via != via || m.Channel != channel || fmt.Sprint(m.PersonalDestinationIDs) != fmt.Sprint(ids) {
		f.t.Fatalf("send %d = via %q channel %q ids %v, want %q %q %v", i, m.Via, m.Channel, m.PersonalDestinationIDs, via, channel, ids)
	}
	if (via == "ntfy") != (len(m.PersonalDestinationIDs) == 0) {
		f.t.Fatalf("send %d: via %q with ids %v breaks the delivery contract", i, via, m.PersonalDestinationIDs)
	}
}

func wantLog(t *testing.T, logs *strings.Builder, parts ...string) {
	t.Helper()
	for _, p := range parts {
		if !strings.Contains(logs.String(), p) {
			t.Fatalf("log = %q, want %q", logs.String(), p)
		}
	}
}

// TestSendRouteRows: one subtest per row of the envelope table, driven by an explicit date rule.
func TestSendRouteRows(t *testing.T) {
	rows := []struct {
		n       int
		mode    string
		some    bool
		ntfyID  bool
		via     string
		channel string
		skip    string // recorded skip reason, else the envelope is sent
	}{
		{1, "off", false, true, "", "", "routed_off"},
		{2, "off", false, false, "", "", "routed_off"},
		{3, "off", true, true, "personal", "all", ""},
		{4, "off", true, false, "personal", "all", ""},
		{5, "main", false, true, "ntfy", "all", ""},
		{6, "main", false, false, "", "", "no_route"},
		{7, "main", true, true, "both", "all", ""},
		{8, "main", true, false, "personal", "all", ""},
		{9, "own", false, true, "ntfy", "k1", ""},
		{10, "own", false, false, "", "", "no_route"},
		{11, "own", true, true, "both", "k1", ""},
		{12, "own", true, false, "personal", "k1", ""},
	}
	for _, r := range rows {
		t.Run(fmt.Sprintf("row %d %s some=%v ntfy=%v", r.n, r.mode, r.some, r.ntfyID), func(t *testing.T) {
			f := newSendFx(t)
			logs := f.captureLogs()
			f.setNtfy(r.ntfyID)
			var ids, want []int64
			if r.some {
				ids = []int64{f.addDest(501, false)}
				want = []int64{501}
			}
			f.setDateRoute(r.mode, ids...)
			f.mustRun()
			wantLog(t, logs, "rule=date", "ntfy="+r.mode)
			if r.skip != "" {
				f.wantCalls()
				f.wantRows("skipped")
				wantLog(t, logs, "reason="+r.skip)
				// A second run of a skipped row is a no-op.
				f.qid = "01QUEUE000000000000000002"
				f.mustRun()
				f.wantCalls()
				f.wantRows("skipped")
				wantLog(t, logs, "already_recorded")
				return
			}
			f.wantCalls("send")
			f.wantRows("sent")
			f.wantEnvelope(0, r.via, r.channel, want)
		})
	}
	t.Run("row 6 default: nowhere to send stays unrecorded", func(t *testing.T) {
		f := newSendFx(t)
		logs := f.captureLogs()
		f.setNtfy(false)
		f.mustRun()
		f.wantCalls()
		f.wantRows()
		wantLog(t, logs, "nowhere_to_send", "rule=default", "ntfy=main")
	})
}

// setDefaultNtfy stores users.default_ntfy for the payload's user (as given, so a test can store an invalid one).
func (f *sendFx) setDefaultNtfy(mode string) {
	for email, u := range f.store.users {
		if u.ID == f.p.UserID {
			u.DefaultNtfy = mode
			f.store.users[email] = u
		}
	}
}

// TestSendRouteDefaultOff: the stored default applies only when no date or kind rule does.
func TestSendRouteDefaultOff(t *testing.T) {
	t.Run("one live destination goes personal only", func(t *testing.T) {
		f := newSendFx(t)
		logs := f.captureLogs()
		f.setNtfy(true)
		f.setDefaultNtfy("off")
		f.addDest(501, false)
		f.mustRun()
		f.wantCalls("send")
		f.wantEnvelope(0, "personal", "all", []int64{501})
		wantLog(t, logs, "rule=default", "ntfy=off")
	})
	t.Run("only a stale destination is routed_off", func(t *testing.T) {
		f := newSendFx(t)
		logs := f.captureLogs()
		f.setNtfy(true)
		f.setDefaultNtfy("off")
		f.addDest(501, true)
		f.mustRun()
		f.wantCalls()
		wantLog(t, logs, "rule=default", "ntfy=off", "reason=routed_off")
	})
	t.Run("an invalid default plans to no_route", func(t *testing.T) {
		f := newSendFx(t)
		logs := f.captureLogs()
		f.setNtfy(true)
		f.setDefaultNtfy("loud")
		f.addDest(501, false)
		f.mustRun()
		f.wantCalls()
		wantLog(t, logs, "rule=invalid", "reason=no_route")
	})
	t.Run("a date rule beats default off", func(t *testing.T) {
		f := newSendFx(t)
		f.setNtfy(true)
		f.setDefaultNtfy("off")
		f.setDateRoute("main", f.addDest(501, false))
		f.mustRun()
		f.wantEnvelope(0, "both", "all", []int64{501})
	})
}

// TestSendRouteNoRulesIsTodaysEnvelope: a viewer with no rules gets via, channel all and every non-stale destination.
func TestSendRouteNoRulesIsTodaysEnvelope(t *testing.T) {
	f := newSendFx(t)
	logs := f.captureLogs()
	f.addDest(501, false)
	f.addDest(502, true)
	f.addDest(503, false)
	f.mustRun()
	f.wantEnvelope(0, "both", "all", []int64{501, 503})
	wantLog(t, logs, "rule=default", "ntfy=main")
}

func TestSendRouteStaleRetry(t *testing.T) {
	cases := []struct {
		name     string
		mode     string
		ntfyID   bool
		explicit bool
	}{
		{"row 3", "off", true, true},
		{"row 4", "off", false, true},
		{"row 7", "main", true, true},
		{"row 8 explicit", "main", false, true},
		{"row 8 default", "main", false, false},
		{"row 7 default", "main", true, false},
		{"row 11", "own", true, true},
		{"row 12", "own", false, true},
	}
	viaWith := func(mode string, ntfyID bool) string {
		if mode != "off" && ntfyID {
			return "both"
		}
		return "personal"
	}
	chanOf := func(mode string) string {
		if mode == "own" {
			return "k1"
		}
		return "all"
	}
	setup := func(t *testing.T, mode string, ntfyID, explicit bool, dests int) (*sendFx, *strings.Builder) {
		f := newSendFx(t)
		logs := f.captureLogs()
		f.setNtfy(ntfyID)
		var ids []int64
		for i := 0; i < dests; i++ {
			ids = append(ids, f.addDest(int64(501+i), false))
		}
		if explicit {
			f.setDateRoute(mode, ids...)
		}
		return f, logs
	}
	for _, c := range cases {
		t.Run(c.name+" one stale, one survivor", func(t *testing.T) {
			f, _ := setup(t, c.mode, c.ntfyID, c.explicit, 2)
			f.n.sendResults = []error{errNoPersonalDst, nil}
			f.n.state = map[int64]platform.DestinationState{501: platform.DestUndeliverable, 502: platform.DestDeliverable}
			f.mustRun()
			f.wantCalls("send", "lookup", "send")
			f.wantRows("sent")
			via := viaWith(c.mode, c.ntfyID)
			f.wantEnvelope(0, via, chanOf(c.mode), []int64{501, 502})
			f.wantEnvelope(1, via, chanOf(c.mode), []int64{502})
			if f.n.sent[0].IdempotencyKey != f.n.sent[1].IdempotencyKey {
				t.Fatalf("the retry changed the idempotency key")
			}
		})
		t.Run(c.name+" no survivors", func(t *testing.T) {
			f, logs := setup(t, c.mode, c.ntfyID, c.explicit, 1)
			f.n.sendResults = []error{errNoPersonalDst, nil}
			f.n.state = map[int64]platform.DestinationState{501: platform.DestUndeliverable}
			f.mustRun()
			ch := chanOf(c.mode)
			switch {
			case c.mode == "off":
				f.wantCalls("send", "lookup")
				f.wantRows("skipped")
				wantLog(t, logs, "reason=routed_off")
			case c.ntfyID:
				f.wantCalls("send", "lookup", "send")
				f.wantRows("sent")
				f.wantEnvelope(1, "ntfy", ch, nil)
				if !strings.Contains(f.n.sent[1].Body, "Discord not delivered") {
					t.Fatalf("retry body = %q, want the fallback line", f.n.sent[1].Body)
				}
				return
			case c.explicit:
				f.wantCalls("send", "lookup")
				f.wantRows("skipped")
				wantLog(t, logs, "reason=no_route")
			default:
				f.wantCalls("send", "lookup")
				f.wantRows()
				wantLog(t, logs, "nowhere_to_send")
			}
			if len(f.n.sent) != 1 || strings.Contains(f.n.sent[0].Body, "not delivered") {
				t.Fatalf("sends = %+v, want only the first", f.n.sent)
			}
		})
	}
}

func TestSendRoutePrecedence(t *testing.T) {
	t.Run("a date rule beats a kind rule", func(t *testing.T) {
		f := newSendFx(t)
		f.setKindRoute(kindBirthdayID, "off")
		f.setDateRoute("own")
		f.mustRun()
		f.wantEnvelope(0, "ntfy", "k1", nil)
	})
	t.Run("a kind rule beats the default", func(t *testing.T) {
		f := newSendFx(t)
		local := f.addDest(501, false)
		f.addDest(502, false) // not in the rule
		f.setKindRoute(kindBirthdayID, "own", local)
		f.mustRun()
		f.wantCalls("send")
		f.wantEnvelope(0, "both", "k1", []int64{501})
	})
	t.Run("a kind rule applies only to its own kind", func(t *testing.T) {
		f := newSendFx(t)
		f.setKindRoute(kindAnniversaryID, "off")
		f.mustRun()
		f.wantEnvelope(0, "ntfy", "all", nil)
	})
	t.Run("the Other kinds rule is not a catch-all for a Birthday", func(t *testing.T) {
		f := newSendFx(t)
		f.setKindRoute(kindOtherID, "off")
		f.mustRun()
		f.wantEnvelope(0, "ntfy", "all", nil)
	})
	t.Run("the Other kinds rule applies to a date whose effective kind is Other kinds", func(t *testing.T) {
		f := newSendFx(t)
		logs := f.captureLogs()
		f.store.birthdays[0].KindID = kindOtherID
		f.setKindRoute(kindOtherID, "off")
		f.mustRun()
		f.wantCalls()
		f.wantRows("skipped")
		wantLog(t, logs, "reason=routed_off", "rule=kind")
	})
	t.Run("the Other kinds rule uses channel k3", func(t *testing.T) {
		f := newSendFx(t)
		f.store.birthdays[0].KindID = kindOtherID
		f.setKindRoute(kindOtherID, "own")
		f.mustRun()
		f.wantEnvelope(0, "ntfy", "k3", nil)
	})
}

func TestSendRouteSharedDatePerViewer(t *testing.T) {
	gym := func(f *sendFx) {
		f.store.kinds = append(f.store.kinds, fKind{ID: 4, UserID: 1, Name: "Gym day"}, fKind{ID: 5, UserID: 2, Name: "gym DAY"})
		f.store.birthdays[0].KindID = 4
	}
	t.Run("a name-matching kind uses the recipient's rule for it", func(t *testing.T) {
		f := newSendFx(t)
		gym(f)
		f.addViewer()
		f.setKindRoute(5, "own", 900)
		f.mustRun()
		f.wantEnvelope(0, "both", "k5", []int64{601})
	})
	t.Run("a re-file beats the name-match", func(t *testing.T) {
		f := newSendFx(t)
		gym(f)
		f.addViewer()
		f.setKindRoute(5, "off")
		f.setKindRoute(kindAnniversaryID, "own", 900)
		f.refile(2, kindAnniversaryID)
		f.mustRun()
		f.wantEnvelope(0, "both", "k2", []int64{601})
	})
	t.Run("the owner's rule never affects the recipient and vice versa", func(t *testing.T) {
		f := newSendFx(t)
		gym(f)
		f.addViewer()
		f.setKindRouteFor(1, 4, "off")
		f.setDateRouteFor(1, "off")
		f.mustRun() // the recipient has no rule: the default
		f.wantEnvelope(0, "both", "all", []int64{601})
		// Now only the recipient has a rule (off): the owner has none and still sends by the default.
		f.store.kindRoutes, f.store.dateRoutes = nil, nil
		f.setKindRouteFor(2, 5, "off")
		f.p.UserID = 1
		f.qid = "01QUEUE000000000000000002"
		f.mustRun()
		f.wantEnvelope(1, "ntfy", "all", nil)
	})
}

func TestSendRouteStaleAndDeletedIDs(t *testing.T) {
	t.Run("a stale and a dangling id are dropped, the live one is sent", func(t *testing.T) {
		f := newSendFx(t)
		stale := f.addDest(501, true)
		live := f.addDest(502, false)
		f.setDateRoute("main", stale, live, 9999)
		f.mustRun()
		f.wantCalls("send")
		f.wantEnvelope(0, "both", "all", []int64{502})
	})
	t.Run("a rule whose ids are all dropped is that mode's empty row", func(t *testing.T) {
		for _, c := range []struct {
			mode, via, channel, skip string
		}{{"main", "ntfy", "all", ""}, {"own", "ntfy", "k1", ""}, {"off", "", "", "routed_off"}} {
			f := newSendFx(t)
			logs := f.captureLogs()
			stale := f.addDest(501, true)
			f.addDest(502, false) // live but not in the rule
			f.setDateRoute(c.mode, stale, 9999)
			f.mustRun()
			if c.skip != "" {
				f.wantCalls()
				f.wantRows("skipped")
				wantLog(t, logs, "reason="+c.skip)
				continue
			}
			f.wantEnvelope(0, c.via, c.channel, nil)
		}
	})
}

func TestSendRouteMintPathKeepsTheChannel(t *testing.T) {
	f := newSendFx(t)
	local := f.addDest(501, false)
	f.setDateRoute("own", local)
	f.n.sendResults = []error{errNoPublisher, nil}
	f.mustRun()
	f.wantCalls("send", "mint", "send")
	f.wantRows("sent")
	f.wantEnvelope(0, "both", "k1", []int64{501})
	f.wantEnvelope(1, "both", "k1", []int64{501})
}

func TestSendRouteRuleReadFailure(t *testing.T) {
	f := newSendFx(t)
	f.store.failListReminderRules = errBoom
	if err := f.run(); err == nil {
		t.Fatal("want an error")
	}
	f.wantCalls()
	f.wantRows()
}

func TestSendRouteUnknownModeFailsClosed(t *testing.T) {
	f := newSendFx(t)
	logs := f.captureLogs()
	f.addDest(501, false)
	f.setDateRoute("bogus", 100)
	f.mustRun()
	f.wantCalls()
	f.wantRows("skipped")
	wantLog(t, logs, "reason=no_route", "level=ERROR", "unknown ntfy mode")
}

// TestSendRouteAfterKindDelete: deleting a kind through the API removes its rule and repoints the dates, which then
// follow the new effective kind's rule or the default, with no failed send.
func TestSendRouteAfterKindDelete(t *testing.T) {
	for _, withRule := range []bool{false, true} {
		t.Run(fmt.Sprintf("target kind rule %v", withRule), func(t *testing.T) {
			hn := newHarness(t)
			uid := hn.seedUser(alice)
			u := hn.store.users[alice]
			u.NtfyUserID = pgtype.Text{String: "nu1", Valid: true}
			hn.store.users[alice] = u
			hn.store.dests = append(hn.store.dests, fDest{ID: 101, UserID: uid, NotifsID: 501, Kind: "discord", Label: "a", Hint: "abc"})
			k := hn.mkKind(alice, "Gym day", 0)
			bid := int64(len(hn.store.birthdays) + 1)
			hn.store.birthdays = append(hn.store.birthdays, fBirthday{ID: bid, OwnerID: uid, Name: "Sam Rivera", Month: 11, Day: 21,
				Year: pgtype.Int2{Int16: 1995, Valid: true}, KindID: k.ID})
			hn.store.reminders = append(hn.store.reminders, fReminder{BirthdayID: bid, UserID: uid, Offsets: []int16{1}})
			hn.wantStatus(hn.as(alice, "PUT", kindRoutingPath(k.ID), ruleBodyJSON("off")), 200, "")
			if withRule {
				hn.wantStatus(hn.as(alice, "PUT", kindRoutingPath(kindAnniversaryID), ruleBodyJSON("own", 101)), 200, "")
			}
			hn.wantStatus(hn.as(alice, "DELETE", fmt.Sprintf("/api/kinds/%d", k.ID), fmt.Sprintf(`{"target_kind_id":%d}`, kindAnniversaryID)), 204, "")

			jobs := newJobs(hn.store)
			sender := &fakeSender{}
			jobs.Notifs, jobs.Clock = sender, laClock(t, 2026, 11, 20, 8)
			var logs strings.Builder
			jobs.Logger = slog.New(slog.NewTextHandler(&logs, nil))
			qid := "01QUEUE000000000000000001"
			raw, _ := json.Marshal(reminderPayload{BirthdayID: bid, UserID: uid, Occurrence: "2026-11-21", OffsetDays: 1})
			req := platform.JobRequest{RunID: "R1", Job: "send-reminder", Trigger: "queue", QueueID: &qid, Payload: raw}
			if err := jobs.SendReminder(context.Background(), req); err != nil {
				t.Fatal(err)
			}
			if len(hn.store.remSent) != 1 || len(sender.sent) != 1 {
				t.Fatalf("rows = %+v, sent = %+v", hn.store.remSent, sender.sent)
			}
			m := sender.sent[0]
			wantChannel := "all"
			if withRule {
				wantChannel = "k2"
			}
			if hn.store.remSent[0].Outcome != "sent" || m.Channel != wantChannel || m.Via != "both" || !slices.Equal(m.PersonalDestinationIDs, []int64{501}) {
				t.Fatalf("rows = %+v, message = %+v", hn.store.remSent, m)
			}
		})
	}
}
