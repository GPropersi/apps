package queue

import (
	"strings"
	"testing"

	"github.com/gpropersi/apps/platform/jobs/internal/dispatch"
)

func TestIsTestApp(t *testing.T) {
	for name, want := range map[string]bool{"foo": false, "foo-test": true, "test": false, "foo-testing": false, "": false} {
		if got := IsTestApp(name); got != want {
			t.Errorf("IsTestApp(%q) = %v, want %v", name, got, want)
		}
	}
}

// A failing queued run for a test instance is recorded but alerts nothing; the same failure for a real app alerts.
func TestFailedRunAlertSuppressedForTestApp(t *testing.T) {
	h := newHarness(t)
	h.addApp("foo", "j")
	h.addApp("foo-test", "j")
	h.caller.fn = func(r dispatch.Request) dispatch.Result {
		return dispatch.Result{Class: dispatch.ClassPermanent, HTTPStatus: 400, Err: "bad"}
	}
	h.put("foo-test", env("j", "1"))
	h.settle(func() bool { return len(h.reg.results()) >= 1 })
	h.settle(func() bool { return strings.Contains(h.logbuf.String(), "suppressed (test instance)") })
	if st, al := h.notes.counts(); st != 0 || al != 0 {
		t.Fatalf("test instance failure alerted: state=%v alerts=%v", h.notes.state, h.notes.alerts)
	}
	if got := h.reg.results(); len(got) != 1 || got[0] != "dead_lettered" {
		t.Fatalf("the history row is still written: %v", got)
	}
	h.put("foo", env("j", "2"))
	h.settle(func() bool { _, al := h.notes.counts(); return al == 1 })
}

// State-change alerts (park, unpark) for a test instance send nothing; for a real app they do.
func TestParkAlertSuppressedForTestApp(t *testing.T) {
	h := newHarness(t)
	h.addApp("foo-test", "j")
	h.caller.fn = func(r dispatch.Request) dispatch.Result {
		return dispatch.Result{Class: dispatch.ClassPermanent, HTTPStatus: 400, Err: "bad"}
	}
	h.st.setString("foo-test:jobs:dead", "oops")
	h.put("foo-test", env("j", "1"))
	h.settle(func() bool { return len(h.proc("foo-test")) == 1 })
	h.quiet(3)
	if !strings.Contains(h.logbuf.String(), "suppressed (test instance) app foo-test is parked") {
		t.Fatalf("positive control: the app never parked; log:\n%s", h.logbuf.String())
	}
	h.clk.Advance(ProbeEvery)
	h.st.clearString("foo-test:jobs:dead")
	h.clk.Advance(ProbeEvery)
	h.settle(func() bool { return len(h.dead("foo-test")) == 1 })
	h.settle(func() bool {
		return strings.Contains(h.logbuf.String(), "suppressed (test instance) app foo-test is served again")
	})
	if st, al := h.notes.counts(); st != 0 || al != 0 {
		t.Fatalf("test instance park/unpark alerted: state=%v alerts=%v", h.notes.state, h.notes.alerts)
	}
}

// A test instance's OOM is silent and never masks a real app's OOM alert or its recovery.
func TestOOMAlertsIgnoreTestApp(t *testing.T) {
	h := newHarness(t)
	h.c.noteOOM("foo-test", "LPUSH", 1, 0)
	h.c.wroteOK("foo-test")
	if st, _ := h.notes.counts(); st != 0 {
		t.Fatalf("test instance OOM alerted: %v", h.notes.state)
	}
	h.c.noteOOM("foo-test", "LPUSH", 1, 0)
	h.c.noteOOM("foo", "LPUSH", 1, 0)
	// a test app's successful write must not clear the OOM state while a real app's writes still fail
	h.c.wroteOK("foo-test")
	if st, _ := h.notes.counts(); st != 1 || !h.c.oomActive {
		t.Fatalf("test app write cleared OOM: active=%v %v", h.c.oomActive, h.notes.state)
	}
	h.c.wroteOK("foo")
	if st, _ := h.notes.counts(); st != 2 {
		t.Fatalf("real app OOM and recovery must alert once each: %v", h.notes.state)
	}
}

func TestNotifyDirect(t *testing.T) {
	h := newHarness(t)
	h.c.notify("foo-test", "x")
	h.c.alertRun("foo-test", "j", "failed", "x")
	if st, al := h.notes.counts(); st != 0 || al != 0 {
		t.Fatalf("test app alerted: %d %d", st, al)
	}
	h.c.notify("foo", "x")
	h.c.notify("", "host-wide")
	h.c.alertRun("foo", "j", "failed", "x")
	if st, al := h.notes.counts(); st != 2 || al != 1 {
		t.Fatalf("real app and host-wide alerts must fire: %d %d", st, al)
	}
}
