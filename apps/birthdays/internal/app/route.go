package app

import (
	"slices"
	"strconv"

	"github.com/gpropersi/apps/apps/birthdays/internal/app/db"
)

// Pure reminder routing: no I/O and no server state. SendReminder resolves a rule, filters the viewer's destinations
// through it and plans the envelope here.

// reminderRoute is the rule that applies to one viewer and one date.
type reminderRoute struct {
	Source   string  // "date", "kind" or "default"
	Ntfy     string  // "off", "main" or "own"
	DestIDs  []int64 // local destinations.id values (explicit rules only; may dangle)
	Explicit bool    // false only for the default
}

// resolveReminderRoute picks the date rule, else the kind rule, else the stored default (defaultNtfy "main":
// main topic plus every destination; "off": every destination only).
func resolveReminderRoute(rules []db.ListReminderRulesRow, defaultNtfy string) reminderRoute {
	var kind *db.ListReminderRulesRow
	for i := range rules {
		switch rules[i].Source {
		case "date":
			return reminderRoute{Source: "date", Ntfy: rules[i].Ntfy, DestIDs: slices.Clone(rules[i].DestinationIds), Explicit: true}
		case "kind":
			kind = &rules[i]
		default:
			// Impossible under the query; fail closed (empty mode plans to no_route) rather than send everywhere.
			return reminderRoute{Source: "invalid", Explicit: true}
		}
	}
	if kind != nil {
		return reminderRoute{Source: "kind", Ntfy: kind.Ntfy, DestIDs: slices.Clone(kind.DestinationIds), Explicit: true}
	}
	switch defaultNtfy {
	case "main", "off":
		return reminderRoute{Source: "default", Ntfy: defaultNtfy}
	default:
		// An unknown stored default fails closed (plans to no_route) rather than sending.
		return reminderRoute{Source: "invalid", Explicit: true}
	}
}

// routeTargets returns the notifs ids a rule reaches, in dests order, with the maps staleUndeliverable and
// fallbackWarning need (covering only the ids returned). An explicit rule keeps only its ids that match a non-stale
// destination; the default keeps every non-stale destination.
func routeTargets(rt reminderRoute, dests []db.ListDestinationsRow) (ids []int64, localByNotifs map[int64]int64, kindByNotifs map[int64]string) {
	localByNotifs = map[int64]int64{}
	kindByNotifs = map[int64]string{}
	for _, d := range dests {
		if d.Stale {
			continue
		}
		if rt.Explicit && !slices.Contains(rt.DestIDs, d.ID) {
			continue
		}
		ids = append(ids, d.NotifsID)
		localByNotifs[d.NotifsID] = d.ID
		kindByNotifs[d.NotifsID] = d.Kind
	}
	return ids, localByNotifs, kindByNotifs
}

// envelope is the delivery shape of one reminder.
type envelope struct {
	Via     string // "ntfy", "personal" or "both"
	Channel string
	IDs     []int64
}

// planEnvelope applies the routing table. skip is "" when env is to be sent, else "routed_off", "no_route" or
// "nowhere_to_send" (the last is the default rule with nothing to reach, never recorded). An unknown mode fails closed.
func planEnvelope(rt reminderRoute, kindID int64, ids []int64, hasNtfy bool) (env envelope, skip string) {
	some := len(ids) > 0
	var channel string
	switch rt.Ntfy {
	case "off":
		if !some {
			return envelope{}, "routed_off"
		}
		return envelope{Via: "personal", Channel: "all", IDs: ids}, ""
	case "main":
		channel = "all"
	case "own":
		channel = "k" + strconv.FormatInt(kindID, 10)
	default:
		return envelope{}, "no_route"
	}
	switch {
	case some && hasNtfy:
		return envelope{Via: "both", Channel: channel, IDs: ids}, ""
	case some:
		return envelope{Via: "personal", Channel: channel, IDs: ids}, ""
	case hasNtfy:
		return envelope{Via: "ntfy", Channel: channel}, ""
	case rt.Ntfy == "main" && !rt.Explicit:
		return envelope{}, "nowhere_to_send"
	default:
		return envelope{}, "no_route"
	}
}
