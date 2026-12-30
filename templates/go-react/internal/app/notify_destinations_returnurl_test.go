package app

import (
	"context"
	"fmt"
	"strings"
	"testing"

	"github.com/gpropersi/apps/apps/tmplgoreact/internal/platform"
)

func TestDestinationTestCarriesTheReturnURLOnlyWhenSet(t *testing.T) {
	const base = "https://demo.example.test/"
	for _, value := range []string{base, ""} {
		t.Run("return="+value, func(t *testing.T) {
			e := newNotifsEnv(t, "demo")
			e.srv.NotifsReturnURL = value
			id := e.addDest(t, "discord")
			if rec := e.do(ntfyPost(destPath(id, "/test"))); rec.Code != 200 {
				t.Fatalf("test = %d %s", rec.Code, rec.Body.String())
			}
			if e.n.sendCount() != 1 || e.n.sends[0].URL != value {
				t.Fatalf("sends = %d, url = %q, want %q", e.n.sendCount(), e.n.sends[0].URL, value)
			}
		})
	}
}

func TestDestinationTestHubRefusalsAreLoggedWithoutTheirTextAndNeverStale(t *testing.T) {
	cases := []struct {
		name    string
		status  int
		want    int
		code    string
		refused bool
	}{
		{"401", 401, 500, "notify_unavailable", true},
		{"403", 403, 500, "notify_unavailable", true},
		{"413", 413, 500, "notify_unavailable", true},
		{"429", 429, 429, "rate_limited", false},
		{"503", 503, 500, "notify_unavailable", false},
		{"409", 409, 500, "notify_unavailable", false},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			e := newNotifsEnv(t, "demo")
			e.srv.NotifsReturnURL = "https://demo.example.test/"
			id := e.addDest(t, "discord")
			e.n.sendErrs = []error{&platform.NotifsError{Status: c.status, Message: "secret-endpoint"}}
			rec := e.do(ntfyPost(destPath(id, "/test")))
			wantError(t, rec.Code, rec.Body.String(), c.code, rec)
			if rec.Code != c.want {
				t.Fatalf("status = %d, want %d", rec.Code, c.want)
			}
			logs := e.logs.String()
			if got := strings.Contains(logs, "destination test refused"); got != c.refused {
				t.Fatalf("refused line present=%v, want %v:\n%s", got, c.refused, logs)
			}
			if c.refused && (!strings.Contains(logs, fmt.Sprintf("destination_id=%d", id)) || !strings.Contains(logs, fmt.Sprintf("status=%d", c.status))) {
				t.Fatalf("refused line lacks the id or status:\n%s", logs)
			}
			if strings.Contains(logs, "secret-endpoint") || strings.Contains(logs, "demo.example.test") {
				t.Fatalf("log leaks the hub text or the URL:\n%s", logs)
			}
			rows, err := e.store.ListDestinations(context.Background(), testEmail)
			if err != nil || len(rows) != 1 || rows[0].Stale {
				t.Fatalf("rows=%v err=%v, want one row, not stale", rows, err)
			}
		})
	}
}
