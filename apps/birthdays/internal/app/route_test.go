package app

import (
	"slices"
	"testing"

	"github.com/gpropersi/apps/apps/birthdays/internal/app/db"
)

func TestPlanEnvelopeRows(t *testing.T) {
	some := []int64{501, 502}
	cases := []struct {
		name     string
		ntfy     string
		explicit bool
		ids      []int64
		hasNtfy  bool
		via, ch  string
		skip     string
	}{
		{"row 01 off/empty/ntfy", "off", true, nil, true, "", "", "routed_off"},
		{"row 02 off/empty/no-ntfy", "off", true, nil, false, "", "", "routed_off"},
		{"row 03 off/some/ntfy", "off", true, some, true, "personal", "all", ""},
		{"row 04 off/some/no-ntfy", "off", true, some, false, "personal", "all", ""},
		{"row 05 main/empty/ntfy", "main", true, nil, true, "ntfy", "all", ""},
		{"row 06 main/empty/no-ntfy default", "main", false, nil, false, "", "", "nowhere_to_send"},
		{"row 06 main/empty/no-ntfy explicit", "main", true, nil, false, "", "", "no_route"},
		{"row 07 main/some/ntfy", "main", true, some, true, "both", "all", ""},
		{"row 08 main/some/no-ntfy", "main", true, some, false, "personal", "all", ""},
		{"row 09 own/empty/ntfy", "own", true, nil, true, "ntfy", "k7", ""},
		{"row 10 own/empty/no-ntfy", "own", true, nil, false, "", "", "no_route"},
		{"row 11 own/some/ntfy", "own", true, some, true, "both", "k7", ""},
		{"row 12 own/some/no-ntfy", "own", true, some, false, "personal", "k7", ""},
		{"unknown mode with ids fails closed", "loud", true, some, true, "", "", "no_route"},
		{"unknown mode empty fails closed", "", false, nil, true, "", "", "no_route"},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			env, skip := planEnvelope(reminderRoute{Ntfy: c.ntfy, Explicit: c.explicit}, 7, c.ids, c.hasNtfy)
			if skip != c.skip || env.Via != c.via || env.Channel != c.ch {
				t.Fatalf("got via=%q channel=%q skip=%q, want via=%q channel=%q skip=%q", env.Via, env.Channel, skip, c.via, c.ch, c.skip)
			}
			switch env.Via {
			case "ntfy", "":
				if len(env.IDs) != 0 {
					t.Fatalf("via %q carries ids %v", env.Via, env.IDs)
				}
			default:
				if !slices.Equal(env.IDs, c.ids) {
					t.Fatalf("ids %v, want %v", env.IDs, c.ids)
				}
			}
		})
	}
}

func TestResolveReminderRoutePrecedence(t *testing.T) {
	date := db.ListReminderRulesRow{Source: "date", Ntfy: "own", DestinationIds: []int64{1}}
	kind := db.ListReminderRulesRow{Source: "kind", Ntfy: "off", DestinationIds: []int64{2}}
	for _, c := range []struct {
		name  string
		rules []db.ListReminderRulesRow
		def   string
		src   string
		ntfy  string
		expl  bool
		ids   []int64
	}{
		{"date over kind", []db.ListReminderRulesRow{kind, date}, "main", "date", "own", true, []int64{1}},
		{"kind alone", []db.ListReminderRulesRow{kind}, "main", "kind", "off", true, []int64{2}},
		{"unknown source fails closed", []db.ListReminderRulesRow{{Source: "bogus", Ntfy: "main"}}, "main", "invalid", "", true, nil},
		{"neither is the default main", nil, "main", "default", "main", false, nil},
		{"neither is the default off", nil, "off", "default", "off", false, nil},
		{"invalid default fails closed", nil, "own", "invalid", "", true, nil},
		{"empty default fails closed", nil, "", "invalid", "", true, nil},
		{"date rule ignores default off", []db.ListReminderRulesRow{date}, "off", "date", "own", true, []int64{1}},
		{"kind rule ignores default off", []db.ListReminderRulesRow{kind}, "off", "kind", "off", true, []int64{2}},
		{"date rule ignores invalid default", []db.ListReminderRulesRow{date}, "bogus", "date", "own", true, []int64{1}},
	} {
		t.Run(c.name, func(t *testing.T) {
			rt := resolveReminderRoute(c.rules, c.def)
			if rt.Source != c.src || rt.Ntfy != c.ntfy || rt.Explicit != c.expl || !slices.Equal(rt.DestIDs, c.ids) {
				t.Fatalf("got %+v", rt)
			}
		})
	}
}

func TestRouteTargets(t *testing.T) {
	dests := []db.ListDestinationsRow{
		{ID: 10, NotifsID: 501, Kind: "email"},
		{ID: 11, NotifsID: 502, Kind: "telegram", Stale: true},
		{ID: 12, NotifsID: 503, Kind: "email"},
	}
	t.Run("explicit drops stale, deleted and foreign ids", func(t *testing.T) {
		// 11 is stale, 99 dangles (deleted or another user's).
		ids, local, kinds := routeTargets(reminderRoute{Explicit: true, DestIDs: []int64{99, 12, 11, 10}}, dests)
		if !slices.Equal(ids, []int64{501, 503}) {
			t.Fatalf("ids %v", ids)
		}
		if len(local) != 2 || local[501] != 10 || local[503] != 12 || len(kinds) != 2 || kinds[501] != "email" {
			t.Fatalf("maps %v %v", local, kinds)
		}
	})
	t.Run("explicit with nothing matching", func(t *testing.T) {
		ids, local, kinds := routeTargets(reminderRoute{Explicit: true, DestIDs: []int64{99}}, dests)
		if len(ids) != 0 || len(local) != 0 || len(kinds) != 0 {
			t.Fatalf("got %v %v %v", ids, local, kinds)
		}
	})
	t.Run("default takes every non-stale destination", func(t *testing.T) {
		ids, local, kinds := routeTargets(reminderRoute{Source: "default", Ntfy: "main"}, dests)
		if !slices.Equal(ids, []int64{501, 503}) || len(local) != 2 || len(kinds) != 2 {
			t.Fatalf("got %v %v %v", ids, local, kinds)
		}
	})
}
