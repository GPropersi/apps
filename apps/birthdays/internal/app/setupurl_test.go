package app

import (
	"fmt"
	"net/url"
	"slices"
	"strings"
	"testing"

	"github.com/jackc/pgx/v5/pgtype"
)

func TestBuildSetupURLGolden(t *testing.T) {
	got := buildSetupURL("apps_birthdays", "u_v4sf4e5teivpe3zi", "Dates", "https://dates.4irl.app/",
		[]ownTopic{{12, "Anniversary"}, {3, "Other kinds"}})
	const want = "https://notifs-setup.4irl.app/?app=apps_birthdays&channel=k12%3AAnniversary&channel=k3%3AOther+kinds&name=Dates&return=https%3A%2F%2Fdates.4irl.app%2F&user=u_v4sf4e5teivpe3zi"
	if got != want {
		t.Fatalf("got  %s\nwant %s", got, want)
	}
}

func TestBuildSetupURLOmitsEmptyParts(t *testing.T) {
	got := buildSetupURL("a", "u", "Dates", "", nil)
	if strings.Contains(got, "channel=") || strings.Contains(got, "return=") {
		t.Fatalf("got %s", got)
	}
}

func TestTopicLabel(t *testing.T) {
	long := strings.Repeat("é", 50)
	if got := topicLabel(5, long); got != strings.Repeat("é", 32) {
		t.Errorf("long label = %q", got)
	}
	if got := topicLabel(5, "Pe\x00ts​\n"); got != "Pets" {
		t.Errorf("control/format label = %q", got)
	}
	if got := topicLabel(7, " ​\x07 "); got != "k7" {
		t.Errorf("empty label = %q", got)
	}
	if got := topicLabel(5, strings.Repeat("a", 31)+" b"); got != strings.Repeat("a", 31) {
		t.Errorf("trim after cut = %q", got)
	}
}

func TestOwnTopicsCapAndOrder(t *testing.T) {
	hn := newHarness(t)
	uid := hn.seedUser(alice)
	for i := 0; i < 22; i++ {
		k := hn.mkKind(alice, fmt.Sprintf("kind%02d", i), 1)
		hn.wantStatus(hn.as(alice, "PUT", kindRoutingPath(k.ID), ruleBodyJSON("own")), 200, "")
	}
	hn.wantStatus(hn.as(alice, "PUT", kindRoutingPath(kindOtherID), ruleBodyJSON("own")), 200, "")
	got, err := ownTopics(t.Context(), hn.store, uid, alice)
	if err != nil {
		t.Fatal(err)
	}
	if len(got) != 20 {
		t.Fatalf("len = %d, want 20", len(got))
	}
	if got[0].Label != "kind00" || got[19].Label != "kind19" {
		t.Errorf("first/last = %q %q", got[0].Label, got[19].Label)
	}
}

func TestOwnTopicsOtherKindsLabelAndNone(t *testing.T) {
	hn := newHarness(t)
	uid := hn.seedUser(alice)
	got, err := ownTopics(t.Context(), hn.store, uid, alice)
	if err != nil || len(got) != 0 {
		t.Fatalf("no rules: %v %v", got, err)
	}
	hn.wantStatus(hn.as(alice, "PUT", kindRoutingPath(kindOtherID), ruleBodyJSON("own")), 200, "")
	got, err = ownTopics(t.Context(), hn.store, uid, alice)
	if err != nil || len(got) != 1 || got[0].Label != "Other kinds" || got[0].KindID != kindOtherID {
		t.Fatalf("other kinds: %v %v", got, err)
	}
}

func channels(t *testing.T, raw string) []string {
	t.Helper()
	u, err := url.Parse(raw)
	if err != nil {
		t.Fatal(err)
	}
	return u.Query()["channel"]
}

func TestSetupURLCarriesOwnTopicsEverywhere(t *testing.T) {
	hn := newHarness(t)
	d := hn.create(alice, sam)
	pets := hn.mkKind(alice, "Pets", 3)
	hn.wantStatus(hn.as(alice, "PUT", kindPath(d.ID), fmt.Sprintf(`{"kind_id":%d}`, pets.ID)), 200, "")
	hn.wantStatus(hn.as(alice, "PUT", kindRoutingPath(kindAnniversaryID), ruleBodyJSON("own")), 200, "")
	hn.wantStatus(hn.as(alice, "PUT", dateRoutingPath(d.ID), ruleBodyJSON("own")), 200, "")
	want := []string{fmt.Sprintf("k%d:Anniversary", kindAnniversaryID), fmt.Sprintf("k%d:Pets", pets.ID)}

	rec := hn.as(alice, "POST", "/api/notify/ntfy", `{}`)
	hn.wantStatus(rec, 200, "")
	var first ntfyResp
	decode(t, rec.Body.String(), &first)
	if got := channels(t, first.SetupURL); !slices.Equal(got, want) {
		t.Errorf("provision channels = %v, want %v", got, want)
	}
	// The already-provisioned path reads topics too.
	rec = hn.as(alice, "POST", "/api/notify/ntfy", `{}`)
	hn.wantStatus(rec, 200, "")
	var again ntfyResp
	decode(t, rec.Body.String(), &again)
	if got := channels(t, again.SetupURL); !slices.Equal(got, want) {
		t.Errorf("repeat channels = %v, want %v", got, want)
	}
	rec = hn.as(alice, "POST", "/api/notify/ntfy/reset", `{}`)
	hn.wantStatus(rec, 200, "")
	var reset ntfyResp
	decode(t, rec.Body.String(), &reset)
	if got := channels(t, reset.SetupURL); !slices.Equal(got, want) {
		t.Errorf("reset channels = %v, want %v", got, want)
	}
	v := hn.routing(alice)
	if v.SetupURL == nil || !slices.Equal(channels(t, *v.SetupURL), want) {
		t.Errorf("routing setup_url = %v, want channels %v", v.SetupURL, want)
	}
	if v.SetupURL != nil && *v.SetupURL != first.SetupURL {
		t.Errorf("routing link %q differs from ntfy link %q", *v.SetupURL, first.SetupURL)
	}
}

func TestOwnTopicsReadFailureIs500BeforeAnyPassword(t *testing.T) {
	t.Run("provision", func(t *testing.T) {
		hn := newHarness(t)
		hn.seedUser(alice)
		hn.store.failListOwnTopics = errBoom
		hn.wantStatus(hn.as(alice, "POST", "/api/notify/ntfy", `{}`), 500, "internal")
		if hn.notifs.provisions != 0 {
			t.Errorf("Provision called %d times", hn.notifs.provisions)
		}
		if u := hn.store.users[alice]; u.NtfyUserID.Valid {
			t.Error("an ntfy id was stored")
		}
	})
	t.Run("already provisioned", func(t *testing.T) {
		hn := newHarness(t)
		hn.seedUser(alice)
		u := hn.store.users[alice]
		u.NtfyUserID = pgtype.Text{String: "nu1", Valid: true}
		hn.store.users[alice] = u
		hn.store.failListOwnTopics = errBoom
		hn.wantStatus(hn.as(alice, "POST", "/api/notify/ntfy", `{}`), 500, "internal")
	})
	t.Run("reset", func(t *testing.T) {
		hn := newHarness(t)
		hn.wantStatus(hn.as(alice, "POST", "/api/notify/ntfy", `{}`), 200, "")
		hn.store.failListOwnTopics = errBoom
		hn.wantStatus(hn.as(alice, "POST", "/api/notify/ntfy/reset", `{}`), 500, "internal")
		if hn.notifs.resets != 0 {
			t.Errorf("ResetPassword called %d times", hn.notifs.resets)
		}
	})
	t.Run("routing get", func(t *testing.T) {
		hn := newHarness(t)
		hn.wantStatus(hn.as(alice, "POST", "/api/notify/ntfy", `{}`), 200, "")
		hn.store.failListOwnTopics = errBoom
		hn.wantStatus(hn.as(alice, "GET", "/api/routing", ""), 500, "internal")
	})
}

func TestOwnTopicsGuardOrder(t *testing.T) {
	t.Run("reset without an ntfy id is still 409", func(t *testing.T) {
		hn := newHarness(t)
		hn.seedUser(alice)
		hn.store.failListOwnTopics = errBoom
		hn.wantStatus(hn.as(alice, "POST", "/api/notify/ntfy/reset", `{}`), 409, "ntfy_not_set_up")
	})
	t.Run("a nil client is still notify_unavailable", func(t *testing.T) {
		hn := newHarnessWith(t, func(s *Server) { s.Notifs = nil })
		hn.seedUser(alice)
		u := hn.store.users[alice]
		u.NtfyUserID = pgtype.Text{String: "nu1", Valid: true}
		hn.store.users[alice] = u
		hn.store.failListOwnTopics = errBoom
		hn.wantStatus(hn.as(alice, "POST", "/api/notify/ntfy", `{}`), 500, "notify_unavailable")
		hn.wantStatus(hn.as(alice, "POST", "/api/notify/ntfy/reset", `{}`), 500, "notify_unavailable")
	})
}
