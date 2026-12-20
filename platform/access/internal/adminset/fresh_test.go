package adminset

import (
	"context"
	"testing"
	"time"

	"github.com/gpropersi/apps/platform/access/internal/cftest"
)

const (
	fail500Body = `{"success":false,"errors":[],"result":null}`
	adminA      = "admin@example.test"
	memberB     = "b@example.test"
)

// replyFor is a canned successful read of an admins group holding exactly these emails.
func replyFor(emails ...string) *cftest.Reply {
	inc := ""
	for i, e := range emails {
		if i > 0 {
			inc += ","
		}
		inc += emailRule(e)
	}
	return &cftest.Reply{Body: `{"success":true,"errors":[],"result":{"id":"` + gid + `","name":"admins","include":[` + inc + `],"exclude":[],"require":[]}}`}
}

func mustFresh(t *testing.T, s *Set, email string, want bool) {
	t.Helper()
	got, err := s.IsAdminFresh(context.Background(), email)
	if err != nil || got != want {
		t.Fatalf("IsAdminFresh(%q) = %v, %v; want %v, nil", email, got, err, want)
	}
}

func TestFreshDeniesARemovalInsideTheCacheWindow(t *testing.T) {
	r := newRig(t, okGroup)
	ctx := context.Background()
	mustAdmin(t, r.set, ctx, memberB, true)
	r.fake.SetStored(group(emailRule(adminA), "", ""))
	mustAdmin(t, r.set, ctx, memberB, true) // the cached answer still allows
	mustFresh(t, r.set, memberB, false)
	mustAdmin(t, r.set, ctx, memberB, false) // the fresh read refreshed the cache
}

func TestFreshAllowsAnAdditionAtOnce(t *testing.T) {
	r := newRig(t, group(emailRule(adminA), "", ""))
	ctx := context.Background()
	mustAdmin(t, r.set, ctx, memberB, false)
	r.fake.SetStored(okGroup)
	mustFresh(t, r.set, memberB, true)
	mustAdmin(t, r.set, ctx, memberB, true)
	if n := len(r.fake.Requests()); n != 2 {
		t.Fatalf("requests = %d, want 2", n)
	}
}

func TestFreshInvalidEmailDeniesWithoutARead(t *testing.T) {
	r := newRig(t, okGroup)
	mustFresh(t, r.set, "not an email", false)
	if n := len(r.fake.Requests()); n != 0 {
		t.Fatalf("requests = %d, want 0", n)
	}
}

func TestFreshReadFailuresDeny(t *testing.T) {
	cases := map[string]struct {
		reply  *cftest.Reply
		stored string
		class  string
	}{
		"500":          {reply: &cftest.Reply{Status: 500, Body: fail500Body}, class: ClassReadFailed},
		"empty":        {stored: group("", "", ""), class: ClassNoAdmins},
		"exclude rule": {stored: group(emailRule(adminA), `{"geo":{"country_code":"US"}}`, ""), class: ClassUnsupportedRules},
		"require rule": {stored: group(emailRule(adminA), "", `{"geo":{"country_code":"US"}}`), class: ClassUnsupportedRules},
		"timeout":      {reply: &cftest.Reply{Delay: 3 * time.Second}, class: ClassTimeout},
	}
	for name, c := range cases {
		t.Run(name, func(t *testing.T) {
			stored := c.stored
			if stored == "" {
				stored = okGroup
			}
			r := newRig(t, stored, WithFetchTimeout(100*time.Millisecond))
			if c.reply != nil {
				rep := c.reply
				r.fake.SetIntercept(func(cftest.Request) *cftest.Reply { return rep })
			}
			got, err := r.set.IsAdminFresh(context.Background(), adminA)
			if got || err == nil {
				t.Fatalf("IsAdminFresh = %v, %v; want deny with error", got, err)
			}
			if cl := class(t, err); cl != c.class {
				t.Fatalf("class = %s, want %s", cl, c.class)
			}
		})
	}
}

func TestFreshBudgetSpentMakesNoRequest(t *testing.T) {
	r := newRig(t, okGroup)
	ctx, cancel := context.WithTimeout(context.Background(), 500*time.Millisecond) // inside the 1 s margin
	defer cancel()
	got, err := r.set.IsAdminFresh(ctx, adminA)
	if got || err == nil || class(t, err) != ClassTimeout {
		t.Fatalf("IsAdminFresh = %v, %v; want deny timeout", got, err)
	}
	if n := len(r.fake.Requests()); n != 0 {
		t.Fatalf("requests = %d, want 0", n)
	}
}

func TestFreshNeverUsesTheCacheOrSharesAFetch(t *testing.T) {
	r := newRig(t, okGroup)
	mustAdmin(t, r.set, context.Background(), adminA, true)
	mustFresh(t, r.set, adminA, true)
	mustFresh(t, r.set, adminA, true)
	if n := len(r.fake.Requests()); n != 3 {
		t.Fatalf("requests = %d, want 3 (one cached fetch, two fresh)", n)
	}
}

// gateFirst holds the first request until release is called, signals entered when it arrives, and then answers it with
// first (nil serves the stored group). Every later request is answered with later.
func gateFirst(t *testing.T, f *cftest.Fake, first, later *cftest.Reply) (entered chan struct{}, release func()) {
	t.Helper()
	entered = make(chan struct{})
	gate := make(chan struct{})
	release = func() {
		select {
		case <-gate:
		default:
			close(gate)
		}
	}
	t.Cleanup(release)
	f.SetIntercept(func(q cftest.Request) *cftest.Reply {
		if q.MethodSeq == 1 {
			close(entered)
			<-gate
			return first
		}
		return later
	})
	return entered, release
}

func waitClosed(t *testing.T, ch chan struct{}, what string) {
	t.Helper()
	select {
	case <-ch:
	case <-time.After(5 * time.Second):
		t.Fatalf("timed out waiting for %s", what)
	}
}

func TestFailedFreshLeavesCacheNegativeCacheAndInflightAlone(t *testing.T) {
	r := newRig(t, okGroup)
	entered, release := gateFirst(t, r.fake, nil, &cftest.Reply{Status: 500, Body: fail500Body})
	type res struct {
		ok  bool
		err error
	}
	done := make(chan res, 1)
	go func() {
		ok, err := r.set.IsAdmin(context.Background(), adminA)
		done <- res{ok, err}
	}()
	waitClosed(t, entered, "the normal fetch to reach the fake")

	got, err := r.set.IsAdminFresh(context.Background(), adminA)
	if got || err == nil || class(t, err) != ClassReadFailed {
		t.Fatalf("IsAdminFresh = %v, %v; want deny read_failed", got, err)
	}
	r.set.mu.Lock()
	negErr, hasCache, inflight := r.set.negErr, r.set.hasCache, r.set.inflight
	r.set.mu.Unlock()
	if negErr != nil || hasCache || inflight == nil {
		t.Fatalf("after a failed fresh read: negErr=%v hasCache=%v inflight=%v; want nil, false, set", negErr, hasCache, inflight)
	}

	release()
	waitRes := <-done
	if !waitRes.ok || waitRes.err != nil {
		t.Fatalf("the in-flight fetch served its waiter %v, %v; want true, nil", waitRes.ok, waitRes.err)
	}
	mustAdmin(t, r.set, context.Background(), memberB, true)
	if n := len(r.fake.Requests()); n != 2 {
		t.Fatalf("requests = %d, want 2", n)
	}
}

// olderFetchRace runs the channel-gated sequence from the plan: fetch A starts at T0 and is held; the clock moves to
// T1; a fresh read succeeds with L2; A is released with first; the cache must still hold L2.
func olderFetchRace(t *testing.T, first *cftest.Reply) *rig {
	t.Helper()
	r := newRig(t, okGroup) // A would read L1 = {admin, b} if it were served from the store
	entered, release := gateFirst(t, r.fake, first, nil)
	done := make(chan struct{})
	go func() {
		defer close(done)
		_, _ = r.set.IsAdmin(context.Background(), adminA) // (1) A starts at T0
	}()
	waitClosed(t, entered, "fetch A to reach the fake")
	r.clk.advance(time.Second)                                   // (2) T1 > T0
	r.fake.SetStored(group(emailRule("c@example.test"), "", "")) // L2
	mustFresh(t, r.set, "c@example.test", true)                  // (3)
	release()                                                    // (4)
	waitClosed(t, done, "IsAdmin to return")
	return r
}

func TestOlderSuccessfulFetchNeverOverwritesANewerFreshResult(t *testing.T) {
	r := olderFetchRace(t, replyFor(adminA, memberB)) // A reports L1
	mustAdmin(t, r.set, context.Background(), "c@example.test", true)
	mustAdmin(t, r.set, context.Background(), memberB, false)
	if n := len(r.fake.Requests()); n != 2 {
		t.Fatalf("requests = %d, want 2 (the cache served L2)", n)
	}
}

func TestOlderFailedFetchNeverClearsANewerFreshResult(t *testing.T) {
	r := olderFetchRace(t, &cftest.Reply{Status: 500, Body: fail500Body})
	r.set.mu.Lock()
	negErr, hasCache := r.set.negErr, r.set.hasCache
	r.set.mu.Unlock()
	if negErr != nil || !hasCache {
		t.Fatalf("negErr=%v hasCache=%v; want nil, true", negErr, hasCache)
	}
	mustAdmin(t, r.set, context.Background(), "c@example.test", true)
	if n := len(r.fake.Requests()); n != 2 {
		t.Fatalf("requests = %d, want 2 (the cache served L2)", n)
	}
}

// With the clock frozen a read whose start equals fetchedAt is not older, so it still writes (pins the non-strict
// direction of the newer-start rule).
func TestEqualStartFreshStillRefreshesTheCache(t *testing.T) {
	r := newRig(t, okGroup)
	mustAdmin(t, r.set, context.Background(), adminA, true)
	r.fake.SetStored(group(emailRule("c@example.test"), "", ""))
	mustFresh(t, r.set, "c@example.test", true) // same instant as the cached fetch
	mustAdmin(t, r.set, context.Background(), memberB, false)
	if n := len(r.fake.Requests()); n != 2 {
		t.Fatalf("requests = %d, want 2 (the cache holds the fresh list)", n)
	}
}

func TestEqualStartFetchStillWrites(t *testing.T) {
	r := newRig(t, okGroup)
	mustFresh(t, r.set, adminA, true) // fetchedAt = T0, hasCache set by IsAdminFresh
	r.fake.SetStored(group(emailRule("d@example.test"), "", ""))
	c := &call{done: make(chan struct{})}
	r.set.mu.Lock()
	r.set.inflight = c
	r.set.mu.Unlock()
	r.set.fetch(c, time.Second, true) // started == fetchedAt
	r.set.mu.Lock()
	_, hasD := r.set.admins["d@example.test"]
	r.set.mu.Unlock()
	if !hasD {
		t.Fatal("a fetch whose start equals fetchedAt did not write its result")
	}
}
