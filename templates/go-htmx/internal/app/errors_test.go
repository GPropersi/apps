package app

import (
	"strings"
	"testing"
)

// errorRows is one request per error response the server writes. retarget is the HX-Retarget the response must carry;
// an empty retarget means a refusal that is not a server-written fragment (no X-App-Fragment, no HX-Retarget).
var errorRows = map[string]struct {
	r        req
	status   int
	retarget string
}{
	// Server-written fragment errors: X-App-Fragment, HX-Retarget and HX-Reswap innerHTML.
	"422 note":                    {formPost("text=", formHeaders(map[string]string{"HX-Request": "true"})), 422, "#add-alert"},
	"404 dest":                    {notifyPost("/notify/destinations/99/check", seedPhone), 404, "#phone-alert"},
	"404 dest confirm":            {req{method: "GET", path: "/notify/destinations/99/remove-confirm", notifs: true, header: map[string]string{"HX-Request": "true"}, prep: seedPhone}, 404, "#phone-alert"},
	"422 dest fields":             {notifyPostBody("/notify/destinations", "kind=webhook&label=&url=nope", seedPhone), 422, "#phone-alert"},
	"409 dest limit":              {notifyPostBody("/notify/destinations", discordForm, func(hn *harness) { seedPhone(hn); seedDests(hn, maxDestinations, false) }), 409, "#phone-alert"},
	"409 dest test stale":         {notifyPost("/notify/destinations/1/test", func(hn *harness) { seedPhone(hn); seedDests(hn, 1, true) }), 409, "#test-status"},
	"409 reset not set up":        {notifyPost("/notify/ntfy/reset", nil), 409, "#phone-alert"},
	"409 test not set up":         {notifyPost("/notify/ntfy/test", nil), 409, "#test-status"},
	"429 ntfy test":               {notifyPost("/notify/ntfy/test", func(hn *harness) { seedPhone(hn); hn.do(hx("/notify/ntfy/test")) }), 429, "#test-status"},
	"429 dest test":               {notifyPost("/notify/destinations/1/test", func(hn *harness) { seedPhone(hn); seedDests(hn, 1, false); hn.do(hx("/notify/destinations/1/test")) }), 429, "#test-status"},
	"500 ntfy unavailable":        {notifyPost("/notify/ntfy", func(hn *harness) { hn.srv.Notifs = nil }), 500, "#phone-alert"},
	"500 ntfy internal":           {notifyPost("/notify/ntfy/reset", func(hn *harness) { seedPhone(hn); hn.store.failPhone = errBoom }), 500, "#phone-alert"},
	"500 dest unavailable":        {notifyPostBody("/notify/destinations", discordForm, func(hn *harness) { seedPhone(hn); hn.srv.Notifs = nil }), 500, "#phone-alert"},
	"500 dest check unavailable":  {notifyPost("/notify/destinations/1/check", func(hn *harness) { seedPhone(hn); seedDests(hn, 1, true); hn.srv.Notifs = nil }), 500, "#phone-alert"},
	"500 dest remove unavailable": {notifyPost("/notify/destinations/1/remove", func(hn *harness) { seedPhone(hn); seedDests(hn, 1, false); hn.srv.Notifs = nil }), 500, "#phone-alert"},
	"404 dest test":               {notifyPost("/notify/destinations/99/test", seedPhone), 404, "#phone-alert"},
	"404 dest remove":             {notifyPost("/notify/destinations/99/remove", seedPhone), 404, "#phone-alert"},
	"500 dest test unavailable":   {notifyPost("/notify/destinations/1/test", func(hn *harness) { seedPhone(hn); seedDests(hn, 1, false); hn.srv.Notifs = nil }), 500, "#phone-alert"},
	"500 dest test internal":      {notifyPost("/notify/destinations/1/test", seedBrokenLookup), 500, "#phone-alert"},
	"500 dest check internal":     {notifyPost("/notify/destinations/1/check", seedBrokenLookup), 500, "#phone-alert"},
	"500 dest remove lookup":      {notifyPost("/notify/destinations/1/remove", seedBrokenLookup), 500, "#phone-alert"},
	"500 dest confirm internal":   {req{method: "GET", path: "/notify/destinations/1/remove-confirm", notifs: true, header: map[string]string{"HX-Request": "true"}, prep: seedBrokenLookup}, 500, "#phone-alert"},
	"500 dest create internal":    {notifyPostBody("/notify/destinations", discordForm, func(hn *harness) { seedPhone(hn); hn.store.failInsert = errBoom }), 500, "#phone-alert"},
	"500 dest remove internal": {notifyPost("/notify/destinations/1/remove", func(hn *harness) {
		seedPhone(hn)
		seedDests(hn, 1, false)
		hn.store.failDelete = errBoom
	}), 500, "#phone-alert"},
}

// seedBrokenLookup seeds a viewer with one destination whose row lookup (GetOwnDestination) fails with a store error.
func seedBrokenLookup(hn *harness) {
	seedPhone(hn)
	seedDests(hn, 1, false)
	hn.store.failGetOwn = errBoom
}

// refusalRows are plain-text refusals: never a fragment.
var refusalRows = map[string]struct {
	r      req
	status int
}{
	"400 guard body":        {formPost("text=%zz", formHeaders(nil)), 400},
	"403 guard":             {formPost("text=hi", formHeaders(map[string]string{"Origin": "https://evil.example"})), 403},
	"413 guard":             {formPost("text="+strings.Repeat("a", maxFormBody), formHeaders(nil)), 413},
	"415 guard":             {formPost("{}", formHeaders(map[string]string{"Content-Type": "application/json"})), 415},
	"404 route":             {req{method: "GET", path: "/nope"}, 404},
	"404 static":            {req{method: "GET", path: "/static/missing.js"}, 404},
	"405 notes":             {req{method: "DELETE", path: "/notes"}, 405},
	"400 notify no-JS":      {req{method: "POST", path: "/notify/ntfy", notifs: true, header: formHeaders(nil)}, 400},
	"400 dest create no-JS": {req{method: "POST", path: "/notify/destinations", notifs: true, body: discordForm, header: formHeaders(nil)}, 400},
	"400 dest check no-JS":  {req{method: "POST", path: "/notify/destinations/1/check", notifs: true, header: formHeaders(nil)}, 400},
	"400 dest test no-JS":   {req{method: "POST", path: "/notify/destinations/1/test", notifs: true, header: formHeaders(nil)}, 400},
	"400 dest remove no-JS": {req{method: "POST", path: "/notify/destinations/1/remove", notifs: true, header: formHeaders(nil)}, 400},
	"403 dest cross-site":   {req{method: "POST", path: "/notify/destinations/1/remove", notifs: true, header: formHeaders(map[string]string{"HX-Request": "true", "Origin": "https://evil.example"})}, 403},
	"413 dest chunked": {req{method: "POST", path: "/notify/destinations", notifs: true, chunk: true,
		body: "kind=discord&label=a&url=" + strings.Repeat("a", maxFormBody), header: formHeaders(map[string]string{"HX-Request": "true"})}, 413},
}

func TestEveryErrorRowCarriesTheFragmentHeaders(t *testing.T) {
	for name, c := range errorRows {
		hn := newTableHarness(t, true)
		rec := hn.doKind(c.r)
		if rec.Code != c.status {
			t.Errorf("%s = %d, want %d: %s", name, rec.Code, c.status, rec.Body.String())
			continue
		}
		h := rec.Header()
		if h.Get("X-App-Fragment") != "1" || h.Get("HX-Retarget") != c.retarget || h.Get("HX-Reswap") != "innerHTML" {
			t.Errorf("%s headers = %v, want X-App-Fragment 1, HX-Retarget %s, HX-Reswap innerHTML", name, h, c.retarget)
		}
		if h.Get("Cache-Control") != "no-store" {
			t.Errorf("%s Cache-Control = %q", name, h.Get("Cache-Control"))
		}
	}
}

func TestEveryRefusalRowIsPlainTextWithoutFragmentHeaders(t *testing.T) {
	for name, c := range refusalRows {
		hn := newTableHarness(t, c.r.notifs)
		rec := hn.doKind(c.r)
		if rec.Code != c.status {
			t.Errorf("%s = %d, want %d", name, rec.Code, c.status)
			continue
		}
		h := rec.Header()
		if h.Get("X-App-Fragment") != "" || h.Get("HX-Retarget") != "" || h.Get("HX-Reswap") != "" {
			t.Errorf("%s carries fragment headers: %v", name, h)
		}
		if !strings.HasPrefix(h.Get("Content-Type"), "text/plain") {
			t.Errorf("%s Content-Type = %q, want text/plain", name, h.Get("Content-Type"))
		}
		if strings.HasPrefix(name, "400 ") && strings.HasSuffix(name, "no-JS") && strings.TrimSpace(rec.Body.String()) != "JavaScript required" {
			t.Errorf("%s body = %q", name, rec.Body.String())
		}
	}
}
