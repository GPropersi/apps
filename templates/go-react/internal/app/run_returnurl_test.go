package app

import (
	"io"
	"log/slog"
	"net/http"
	"regexp"
	"strings"
	"testing"
)

var notifsKeyLine = regexp.MustCompile(`(?m)^notifs:.*\n?`)

func TestProductionDepsReadsTheReturnURL(t *testing.T) {
	t.Setenv("NOTIFS_RETURN_URL", "https://demo.example.test/")
	d, err := ProductionDeps("test", slog.New(slog.NewTextHandler(io.Discard, nil)))
	if err != nil {
		t.Fatal(err)
	}
	if d.NotifsReturnURL != "https://demo.example.test/" || d.NotifsReturnURLReason != "" {
		t.Fatalf("return url = (%q, %q), want the env value and no reason", d.NotifsReturnURL, d.NotifsReturnURLReason)
	}
	t.Setenv("NOTIFS_RETURN_URL", "http://demo.example.test/")
	d, err = ProductionDeps("test", slog.New(slog.NewTextHandler(io.Discard, nil)))
	if err != nil {
		t.Fatal(err)
	}
	if d.NotifsReturnURL != "" || d.NotifsReturnURLReason != "not_https" {
		t.Fatalf("return url = (%q, %q), want empty and not_https", d.NotifsReturnURL, d.NotifsReturnURLReason)
	}
}

func TestRunLogsTheReturnURL(t *testing.T) {
	for _, c := range []struct {
		name, value, reason string
		wantLog             []string
	}{
		{"set", "https://demo.example.test/", "", []string{"return_url=https://demo.example.test/", `return_url_reason=""`}},
		{"empty", "", "", []string{"return_url=unset", `return_url_reason=""`}},
		{"rejected", "", "port", []string{"return_url=unset", "return_url_reason=port"}},
	} {
		t.Run(c.name, func(t *testing.T) {
			d, _ := fakeDeps(t, &fakeBackend{fakeStore: newFakeStore()}, true)
			logs := &syncBuffer{}
			d.Logger = slog.New(slog.NewTextHandler(logs, nil))
			d.NotifsReturnURL = c.value
			d.NotifsReturnURLReason = c.reason
			startRun(t, d, func(string) {})
			out := logs.String()
			for _, w := range c.wantLog {
				if !strings.Contains(out, w) {
					t.Fatalf("log lacks %q:\n%s", w, out)
				}
			}
		})
	}
}

// The base set on Deps reaches the destination Send test message through Run, and no base leaves the url off.
func TestRunCarriesTheReturnURLIntoTheSendTest(t *testing.T) {
	for _, value := range []string{"https://demo.example.test/", ""} {
		t.Run("return="+value, func(t *testing.T) {
			store := newFakeStore()
			store.dests = []destRow{{id: 1, notifsID: 101, email: testEmail, kind: "discord", label: "n"}}
			d, _ := fakeDeps(t, &fakeBackend{fakeStore: store}, true)
			// Drop any existing top-level notifs key (a notifs scaffold has one), then enable it once.
			d.AppYAML = append(notifsKeyLine.ReplaceAll(appYAMLForTest, nil), []byte("\nnotifs: true\n")...)
			notifs := newFakeNotifs()
			d.Notifs = notifs
			d.NotifsReturnURL = value
			startRun(t, d, func(base string) {
				rq, err := http.NewRequest("POST", base+"/api/notify/destinations/1/test", strings.NewReader(`{}`))
				if err != nil {
					t.Fatal(err)
				}
				rq.Header.Set("X-Test-Email", testEmail)
				rq.Header.Set("Content-Type", "application/json")
				resp, err := http.DefaultClient.Do(rq)
				if err != nil {
					t.Fatal(err)
				}
				_ = resp.Body.Close()
				if resp.StatusCode != 200 {
					t.Fatalf("send test = %d", resp.StatusCode)
				}
			})
			if notifs.sendCount() != 1 || notifs.sends[0].URL != value {
				t.Fatalf("sends = %d, want one carrying url %q", notifs.sendCount(), value)
			}
		})
	}
}
