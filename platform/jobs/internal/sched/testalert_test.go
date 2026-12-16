package sched

import (
	"context"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/gpropersi/apps/platform/jobs/internal/dispatch"
)

// A failing scheduled run, an invalid config and an unusable jobs-secret for a `-test` app never alert; the same
// events for a real app do. The run record is still written.
func TestTestInstanceAlertsAreSuppressed(t *testing.T) {
	apps := map[string]string{
		"foo":      appYAML("foo", jobYAML("j", "* * * * *", "10m", false)),
		"foo-test": appYAML("foo-test", jobYAML("j", "* * * * *", "10m", false)),
	}
	e := newEnv(t, laTime(6, 59, 0), goodWindow, apps)
	e.fc.fn = func(ctx context.Context, r dispatch.Request) dispatch.Result {
		return dispatch.Result{Class: dispatch.ClassPermanent, HTTPStatus: 500, Err: "boom"}
	}
	e.run()
	e.advTo(laTime(7, 2, 0))
	e.waitRun("foo", "j", "failed")
	e.waitRun("foo-test", "j", "failed")
	waitFor(t, "real app alert sent", func() bool { return len(e.notif.runAlerts()) >= 1 })
	waitFor(t, "test alert suppressed", func() bool {
		return strings.Contains(e.logs.String(), "suppressed (test instance) scheduled job foo-test/j failed")
	})
	for _, a := range e.notif.runAlerts() {
		if strings.HasPrefix(a, "foo-test/") {
			t.Fatalf("a test instance run alert was sent: %v", e.notif.runAlerts())
		}
	}
	if a := e.notif.runAlerts(); len(a) == 0 || !strings.HasPrefix(a[0], "foo/j/failed") {
		t.Fatalf("the real app still alerts: %v", a)
	}

	// invalid config
	e.writeApp("bb-test", "schema_version: 1\nname: b\nbogus: yes\n")
	e.adv(ReloadEvery)
	waitFor(t, "invalid alert suppressed", func() bool {
		return strings.Contains(e.logs.String(), "suppressed (test instance) app bb-test is disabled")
	})
	if m := e.notif.messages(); len(m) != 0 {
		t.Fatalf("an invalid test instance config alerted: %q", m)
	}
	e.writeApp("bb", "schema_version: 1\nname: b\nbogus: yes\n")
	e.adv(ReloadEvery)
	waitFor(t, "real app invalid alert", func() bool { return len(e.notif.messages()) == 1 })
	if m := e.notif.messages(); !strings.Contains(m[0], "app bb is disabled") {
		t.Fatalf("alerts = %q", m)
	}
	// recovery of the test app's config is silent too
	e.removeApp("bb-test")
	e.adv(ReloadEvery)
	waitFor(t, "removal reloaded", func() bool {
		return strings.Contains(e.logs.String(), "suppressed (test instance) app bb-test config is valid again")
	})
	if m := e.notif.messages(); len(m) != 1 {
		t.Fatalf("alerts = %q", m)
	}
}

func TestTestInstanceMissingSecretDoesNotAlert(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {}))
	defer srv.Close()
	apps := map[string]string{"aa-test": appYAML("aa-test", jobYAML("j", "* * * * *", "10m", false))}
	e := newEnv(t, laTime(6, 59, 0), goodWindow, apps)
	realDispatcher(e, srv, t.TempDir())
	e.run()
	e.advTo(laTime(7, 3, 0))
	waitFor(t, "skipped_no_secret record", func() bool { return len(e.runsWhere("aa-test", "j", "skipped_no_secret")) >= 1 })
	e.waitJobState("aa-test", "j", "disabled_no_secret")
	if m := e.notif.messages(); len(m) != 0 {
		t.Fatalf("a test instance jobs-secret alert was sent: %q", m)
	}
	if !strings.Contains(e.logs.String(), "suppressed (test instance) job aa-test/j is disabled: its jobs-secret") {
		t.Fatal("the suppressed alert is still logged")
	}
}
