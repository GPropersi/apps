package main

import (
	"context"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/gpropersi/apps/platform/access/internal/audit"
	"github.com/gpropersi/apps/platform/access/internal/cfgroup"
	"github.com/gpropersi/apps/platform/access/internal/cftest"
	"github.com/gpropersi/apps/platform/access/internal/membership"
	"github.com/gpropersi/apps/platform/access/internal/platform"
)

// confirmForm is the form a review page emits: the email, the count of the reviewed list and the list itself.
func confirmForm(email string, before []string) url.Values {
	return url.Values{"email": {email}, "n": {strconv.Itoa(len(before))}, "before": before}
}

// confirmPost sends a confirm form as the signed-in admin.
func (e *reviewEnv) confirmPost(t *testing.T, path string, form url.Values) resp {
	t.Helper()
	return e.send(t, http.MethodPost, path, adminEmail, form, nil)
}

// puts counts the PUTs the fake saw for group.
func (e *reviewEnv) puts(group string) int {
	n := 0
	for _, q := range e.f.Requests() {
		if q.Method == http.MethodPut && strings.HasSuffix(q.Path, "/"+group) {
			n++
		}
	}
	return n
}

// stored is the member group's include rules as stored in the fake.
func (e *reviewEnv) stored() string { return string(e.f.StoredFor(gid)["include"]) }

// wantNoMemberCall fails when the member group was touched at all.
func (e *reviewEnv) wantNoMemberCall(t *testing.T) {
	t.Helper()
	if e.reqs(gid) != 0 {
		t.Fatalf("member group was called %d times", e.reqs(gid))
	}
}

// lockPathOf captures the mutator's lock path when the env is built.
func lockPathOf(dst *string) func(*Server) {
	return func(s *Server) { *dst = s.mut.LockPath }
}

func TestConfirmAddWritesOnlyTheMemberGroupWithOneAuditLine(t *testing.T) {
	e := newReviewEnv(t, fourMembers, nil)
	res := resultOf(t, e.confirmPost(t, "/add/confirm", confirmForm("Dave@Example.TEST", fourBefore)))
	if res.Code != codeAdded || res.Email != daveEmail || res.Count != 5 {
		t.Fatalf("result %+v", res)
	}
	if e.puts(gid) != 1 || e.puts(adminGID) != 0 {
		t.Fatalf("PUTs: member %d admin %d", e.puts(gid), e.puts(adminGID))
	}
	if !strings.Contains(e.stored(), daveEmail) {
		t.Fatalf("group not updated: %s", e.stored())
	}
	contains(t, "audit", wantAudit(t, e, 1)[0], `"actor":"portal:`+adminEmail+`"`, `"action":"add"`, `"email":"`+daveEmail+`"`, `"result":"ok"`)
	v := viewOf(res)
	if v.Banner == nil || !strings.Contains(v.Banner.Title, "Added "+daveEmail) || !strings.Contains(v.Banner.Body, "5 members.") {
		t.Fatalf("banner %+v", v.Banner)
	}
}

func TestConfirmRmWritesOnlyTheMemberGroupAndNamesTheSessionExpiry(t *testing.T) {
	e := newReviewEnv(t, fourMembers, nil)
	res := resultOf(t, e.confirmPost(t, "/rm/confirm", confirmForm(bobEmail, fourBefore)))
	if res.Code != codeRemoved || res.Email != bobEmail || res.Count != 3 {
		t.Fatalf("result %+v", res)
	}
	if e.puts(gid) != 1 || e.puts(adminGID) != 0 || strings.Contains(e.stored(), bobEmail) {
		t.Fatalf("PUTs: member %d admin %d, stored %s", e.puts(gid), e.puts(adminGID), e.stored())
	}
	contains(t, "audit", wantAudit(t, e, 1)[0], `"actor":"portal:`+adminEmail+`"`, `"action":"rm"`, `"result":"ok"`)
	v := viewOf(res)
	if v.Banner == nil {
		t.Fatal("no banner")
	}
	contains(t, "banner", v.Banner.Title+v.Banner.Body, "Removed "+bobEmail, "3 members.", "current sign-in expires", "Revoke user session")
}

func TestConfirmStaleBeforeIsStaleWithNoPut(t *testing.T) {
	cases := map[string][]string{
		"tampered":  {adminEmail, nonAdminEmail, "evil@example.test", secondAdmin},
		"shortened": {adminEmail, nonAdminEmail, bobEmail},
		"extended":  {adminEmail, nonAdminEmail, bobEmail, secondAdmin, "extra@example.test"},
	}
	for name, before := range cases {
		t.Run(name, func(t *testing.T) {
			e := newReviewEnv(t, fourMembers, nil)
			if res := resultOf(t, e.confirmPost(t, "/add/confirm", confirmForm(daveEmail, before))); res.Code != codeStale {
				t.Fatalf("code %q", res.Code)
			}
			if e.puts(gid) != 0 || strings.Contains(e.stored(), daveEmail) {
				t.Fatal("the group was written")
			}
		})
	}
	t.Run("changed after review", func(t *testing.T) {
		e := newReviewEnv(t, fourMembers, nil)
		e.f.SetStoredFor(gid, adminGroup(emailRule(adminEmail)+","+emailRule(nonAdminEmail)+","+emailRule(bobEmail)+","+emailRule(secondAdmin)+","+emailRule("late@example.test"), "", ""))
		if res := resultOf(t, e.confirmPost(t, "/rm/confirm", confirmForm(bobEmail, fourBefore))); res.Code != codeStale {
			t.Fatalf("code %q", res.Code)
		}
		if e.puts(gid) != 0 {
			t.Fatal("the group was written")
		}
	})
}

func TestConfirmWithNoBeforeFieldsIsNeverAWriteThatSkipsTheStaleCheck(t *testing.T) {
	// n=0 with no before fields must still be compared with the live group (a non-nil empty list), not skipped.
	e := newReviewEnv(t, fourMembers, nil)
	form := url.Values{"email": {daveEmail}, "n": {"0"}}
	if res := resultOf(t, e.confirmPost(t, "/add/confirm", form)); res.Code != codeStale {
		t.Fatalf("code %q", res.Code)
	}
	if e.puts(gid) != 0 {
		t.Fatal("the group was written")
	}
}

func TestConfirmMalformedFormIs400WithNoMemberCall(t *testing.T) {
	bad := map[string]url.Values{
		"missing n":     {"email": {daveEmail}, "before": fourBefore},
		"n not numeric": {"email": {daveEmail}, "n": {"four"}, "before": fourBefore},
		"n too small":   {"email": {daveEmail}, "n": {"3"}, "before": fourBefore},
		"n too large":   {"email": {daveEmail}, "n": {"5"}, "before": fourBefore},
		"n negative":    {"email": {daveEmail}, "n": {"-1"}, "before": fourBefore},
		"empty email":   confirmForm("", fourBefore),
		"not an email":  confirmForm("dave@example", fourBefore),
		"two emails":    confirmForm("a@example.test, b@example.test", fourBefore),
		"too long":      confirmForm(strings.Repeat("a", 1100)+"@example.test", fourBefore),
	}
	for name, form := range bad {
		for _, path := range []string{"/add/confirm", "/rm/confirm"} {
			t.Run(name+" "+path, func(t *testing.T) {
				e := newReviewEnv(t, fourMembers, nil)
				r := e.confirmPost(t, path, form)
				if r.status != 400 || r.body != "bad request" {
					t.Fatalf("%d %q", r.status, r.body)
				}
				e.wantNoMemberCall(t)
				e.wantNoWrite(t)
				wantAudit(t, e, 0)
			})
		}
	}
}

func TestConfirmDoubleSubmitAppliesOnce(t *testing.T) {
	for _, c := range []struct{ path, email, first, second string }{
		{"/add/confirm", daveEmail, codeAdded, codeNoopAdd},
		{"/rm/confirm", bobEmail, codeRemoved, codeNoopRm},
	} {
		t.Run(c.path, func(t *testing.T) {
			e := newReviewEnv(t, fourMembers, nil)
			form := confirmForm(c.email, fourBefore)
			if res := resultOf(t, e.confirmPost(t, c.path, form)); res.Code != c.first {
				t.Fatalf("first %q", res.Code)
			}
			if res := resultOf(t, e.confirmPost(t, c.path, form)); res.Code != c.second {
				t.Fatalf("second %q", res.Code)
			}
			if e.puts(gid) != 1 {
				t.Fatalf("PUTs %d, want 1", e.puts(gid))
			}
		})
	}
}

func TestConfirmHeldLockIsBusyWithinTheLockWaitAndRefillsAddOnly(t *testing.T) {
	for _, c := range []struct {
		path, code string
		refill     bool
	}{{"/add/confirm", codeBusyAdd, true}, {"/rm/confirm", codeBusyRm, false}} {
		t.Run(c.path, func(t *testing.T) {
			var lock string
			e := newReviewEnv(t, fourMembers, lockPathOf(&lock))
			unlock, err := audit.Lock(lock, time.Second)
			if err != nil {
				t.Fatal(err)
			}
			defer unlock()
			email := daveEmail
			if !c.refill {
				email = bobEmail
			}
			start := time.Now()
			res := resultOf(t, e.confirmPost(t, c.path, confirmForm(email, fourBefore)))
			if took := time.Since(start); took > portalLockWait+2*time.Second {
				t.Fatalf("busy answer took %v", took)
			}
			if res.Code != c.code {
				t.Fatalf("code %q", res.Code)
			}
			if got := viewOf(res).AddEmail; (got == email) != c.refill || (!c.refill && got != "") {
				t.Fatalf("AddEmail %q (refill %v)", got, c.refill)
			}
			if e.puts(gid) != 0 || e.stored() != string(mustInclude(t, fourMembers)) {
				t.Fatal("the group changed")
			}
			wantAudit(t, e, 0)
		})
	}
}

// mustInclude is the include rules of a member-group JSON as the fake stores them.
func mustInclude(t *testing.T, group string) []byte {
	t.Helper()
	f := cftest.New(t, sentinel, acct, "tmp-group", group)
	return f.Stored()["include"]
}

func TestConfirmFailingPutIsErrorAndLeavesTheGroup(t *testing.T) {
	for _, c := range []struct{ path, email, code string }{
		{"/add/confirm", daveEmail, codeErrorAdd},
		{"/rm/confirm", bobEmail, codeErrorRm},
	} {
		t.Run(c.path, func(t *testing.T) {
			e := newReviewEnv(t, fourMembers, nil)
			e.f.SetIntercept(func(q cftest.Request) *cftest.Reply {
				if q.Method == http.MethodPut {
					return &cftest.Reply{Status: 500, Body: fail500}
				}
				return nil
			})
			if res := resultOf(t, e.confirmPost(t, c.path, confirmForm(c.email, fourBefore))); res.Code != c.code {
				t.Fatalf("code %q", res.Code)
			}
			if e.stored() != string(mustInclude(t, fourMembers)) {
				t.Fatal("the group changed")
			}
		})
	}
}

func TestConfirmUnwritableAuditIsAuditFailedAfterTheChange(t *testing.T) {
	for _, c := range []struct{ path, email, code string }{
		{"/add/confirm", daveEmail, codeAuditFailedAdd},
		{"/rm/confirm", bobEmail, codeAuditFailedRm},
	} {
		t.Run(c.path, func(t *testing.T) {
			e := newReviewEnv(t, fourMembers, func(s *Server) { s.mut.AuditPath = t.TempDir() })
			if res := resultOf(t, e.confirmPost(t, c.path, confirmForm(c.email, fourBefore))); res.Code != c.code {
				t.Fatalf("code %q", res.Code)
			}
			if e.puts(gid) != 1 {
				t.Fatalf("PUTs %d", e.puts(gid))
			}
		})
	}
}

func TestConfirmLooseTokenIs503WithNoWrite(t *testing.T) {
	for _, path := range []string{"/add/confirm", "/rm/confirm"} {
		e := newReviewEnv(t, fourMembers, loosenToken)
		r := e.confirmPost(t, path, confirmForm(daveEmail, fourBefore))
		if r.status != 503 {
			t.Fatalf("%s: %d", path, r.status)
		}
		contains(t, path, r.body, "The portal&#39;s Cloudflare token is missing or has loose permissions.")
		e.wantNoWrite(t)
		wantAudit(t, e, 0)
	}
}

func TestConfirmRefusalsAreAuditedOnceWithNoPut(t *testing.T) {
	cases := map[string]struct {
		as      string
		members string
		before  []string
		target  string
		code    string
	}{
		"self, mixed-case JWT": {"Admin@Example.Test", fourMembers, fourBefore, adminEmail, codeRefusedSelf},
		"another admin":        {adminEmail, fourMembers, fourBefore, secondAdmin, codeRefusedAdmin},
		"last member":          {adminEmail, adminGroup(emailRule(bobEmail), "", ""), []string{bobEmail}, bobEmail, codeRefusedLast},
	}
	for name, c := range cases {
		t.Run(name, func(t *testing.T) {
			e := newReviewEnv(t, c.members, nil)
			r := e.send(t, http.MethodPost, "/rm/confirm", c.as, confirmForm(c.target, c.before), nil)
			if res := resultOf(t, r); res.Code != c.code || res.Email != c.target {
				t.Fatalf("result %+v", res)
			}
			contains(t, name, wantAudit(t, e, 1)[0], `"actor":"portal:`+strings.ToLower(c.as)+`"`, `"action":"rm"`, `"result":"refused"`)
			e.wantNoWrite(t)
		})
	}
}

func TestConfirmLockFailureIsErrorLockWithTheFixedCopy(t *testing.T) {
	for _, c := range []struct{ path, email, code string }{
		{"/add/confirm", daveEmail, codeErrorLockAdd},
		{"/rm/confirm", bobEmail, codeErrorLockRm},
	} {
		for name, mutate := range map[string]func(*Server){
			"lock path is a directory": func(s *Server) { s.mut.LockPath = t.TempDir() },
			"state dir is missing":     func(s *Server) { s.mut.LockPath = filepath.Join(t.TempDir(), "missing", "lock") },
		} {
			t.Run(c.path+" "+name, func(t *testing.T) {
				e := newReviewEnv(t, fourMembers, mutate)
				res := resultOf(t, e.confirmPost(t, c.path, confirmForm(c.email, fourBefore)))
				if res.Code != c.code {
					t.Fatalf("code %q", res.Code)
				}
				v := viewOf(res)
				contains(t, "copy", v.AlertTitle+" "+v.AlertBody, "Nothing was changed. Tell the platform operator", `make host-access-user ARGS="--check"`)
				e.wantNoWrite(t)
			})
		}
	}
}

func TestConfirmBudgetFloorRefusesBeforeTheLock(t *testing.T) {
	for _, c := range []struct{ path, email, code string }{
		{"/add/confirm", daveEmail, codeErrorAdd},
		{"/rm/confirm", bobEmail, codeErrorRm},
	} {
		t.Run(c.path, func(t *testing.T) {
			var lock string
			e := newReviewEnvBudget(t, fourMembers, 2*time.Second, func(s *Server) {
				s.mut.budgetFloor = 5 * time.Second
				lock = s.mut.LockPath
			})
			unlock, err := audit.Lock(lock, time.Second)
			if err != nil {
				t.Fatal(err)
			}
			defer unlock()
			if res := resultOf(t, e.confirmPost(t, c.path, confirmForm(c.email, fourBefore))); res.Code != c.code {
				t.Fatalf("code %q (busy-* would mean the lock was tried)", res.Code)
			}
			e.wantNoWrite(t)
			if n := len(e.f.Requests()); n != 1 || e.reqs(adminGID) != 1 || e.reqs(gid) != 0 {
				t.Fatalf("requests %d (admin %d, member %d), want exactly the fresh admins read", n, e.reqs(adminGID), e.reqs(gid))
			}
			wantAudit(t, e, 0)
		})
	}
}

func TestConfirmWithNoRequestDeadlineRefusesBeforeTheLock(t *testing.T) {
	for _, c := range []struct {
		op    membership.Op
		email string
		code  string
	}{
		{membership.OpAdd, daveEmail, codeErrorAdd},
		{membership.OpRm, bobEmail, codeErrorRm},
	} {
		t.Run(string(c.op), func(t *testing.T) {
			var srv *Server
			e := newReviewEnv(t, fourMembers, func(s *Server) { srv = s })
			// WithoutCancel drops the deadline the handler chain set, keeping the identity RequireAccess stored.
			h := platform.RequireAccess(srv.verifier, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				r = r.WithContext(context.WithoutCancel(r.Context()))
				if err := r.ParseForm(); err != nil {
					t.Error(err)
				}
				srv.confirm(w, r, c.op)
			}))
			req := httptest.NewRequest(http.MethodPost, "/confirm", strings.NewReader(confirmForm(c.email, fourBefore).Encode()))
			req.Header.Set("Content-Type", "application/x-www-form-urlencoded")
			req.Header.Set("Cf-Access-Jwt-Assertion", e.sign(adminEmail, wantAud))
			rec := httptest.NewRecorder()
			h.ServeHTTP(rec, req)
			if _, hasDL := req.Context().Deadline(); hasDL {
				t.Fatal("test request unexpectedly has a deadline")
			}
			res := resultOf(t, resp{rec.Code, rec.Header(), rec.Body.String()})
			if res.Code != c.code {
				t.Fatalf("code %q, want %q", res.Code, c.code)
			}
			e.wantNoWrite(t)
			if e.reqs(gid) != 0 {
				t.Fatalf("member group was called %d times", e.reqs(gid))
			}
			if _, err := os.Stat(srv.mut.LockPath); !os.IsNotExist(err) {
				t.Fatalf("lock file touched (stat err %v)", err)
			}
			wantAudit(t, e, 0)
		})
	}
}

func TestReviewAndConfirmFailClosedWithoutFSOrMutator(t *testing.T) {
	for _, path := range []string{"/add", "/add/confirm"} {
		t.Run("fs=nil "+path, func(t *testing.T) {
			e := newReviewEnv(t, fourMembers, func(s *Server) { s.fs = nil })
			r := e.post(t, path, adminEmail, daveEmail)
			if r.status != http.StatusServiceUnavailable {
				t.Fatalf("status %d, want 503", r.status)
			}
			contains(t, "token page", r.body, "Cloudflare token is missing or has loose permissions.")
			e.wantNoWrite(t) // the token page may read the list, but never writes
			wantAudit(t, e, 0)
		})
		t.Run("mut=nil "+path, func(t *testing.T) {
			e := newReviewEnv(t, fourMembers, func(s *Server) { s.mut = nil })
			r := e.post(t, path, adminEmail, daveEmail)
			if r.status != http.StatusInternalServerError {
				t.Fatalf("status %d, want 500", r.status)
			}
			e.wantNoWrite(t)
			e.wantNoMemberCall(t)
		})
	}
}

func TestConfirmBudgetExpiringMidWriteIsUnknown(t *testing.T) {
	e := newReviewEnvBudget(t, fourMembers, 2*time.Second, func(s *Server) { s.mut.budgetFloor = 10 * time.Millisecond })
	received := make(chan struct{}, 1)
	release := make(chan struct{})
	t.Cleanup(func() {
		select {
		case <-release:
		default:
			close(release)
		}
	})
	e.f.SetIntercept(func(q cftest.Request) *cftest.Reply {
		if q.Method == http.MethodPut && strings.HasSuffix(q.Path, "/"+gid) {
			received <- struct{}{}
			<-release // the portal gives up at its deadline; the test releases the fake after the answer
		}
		return nil
	})
	res := resultOf(t, e.confirmPost(t, "/add/confirm", confirmForm(daveEmail, fourBefore)))
	select {
	case <-received:
	default:
		t.Fatal("the PUT never arrived, so the expiry did not land mid-write")
	}
	close(release)
	if res.Code != codeUnknown {
		t.Fatalf("code %q, want unknown", res.Code)
	}
}

func TestOutcomeCode(t *testing.T) {
	ctxErr := errors.New("context deadline exceeded")
	lock := membership.Result{Code: membership.CodeError, Detail: "lock failed: boom"}
	type tc struct {
		name  string
		res   membership.Result
		err   error
		ctx   error
		add   string
		rm    string
		count int
	}
	r := func(c membership.ResultCode) membership.Result { return membership.Result{Code: c, After: 7} }
	cases := []tc{
		{"busy", membership.Result{}, membership.ErrBusy, nil, codeBusyAdd, codeBusyRm, 0},
		{"busy with ctxErr", membership.Result{}, membership.ErrBusy, ctxErr, codeBusyAdd, codeBusyRm, 0},
		{"wrapped busy", membership.Result{}, fmt.Errorf("x: %w", membership.ErrBusy), nil, codeBusyAdd, codeBusyRm, 0},
		{"other error, ok code", r(membership.CodeOK), errors.New("boom"), nil, codeUnknown, codeUnknown, 0},
		{"other error, empty", membership.Result{}, errors.New("boom"), ctxErr, codeUnknown, codeUnknown, 0},
		{"lock failed", lock, nil, nil, codeErrorLockAdd, codeErrorLockRm, 0},
		{"lock failed with ctxErr", lock, nil, ctxErr, codeErrorLockAdd, codeErrorLockRm, 0},
		{"error with ctxErr", r(membership.CodeError), nil, ctxErr, codeUnknown, codeUnknown, 0},
		{"mismatch with ctxErr", r(membership.CodeMismatch), nil, ctxErr, codeUnknown, codeUnknown, 0},
		{"ok", r(membership.CodeOK), nil, nil, codeAdded, codeRemoved, 7},
		{"ok with ctxErr", r(membership.CodeOK), nil, ctxErr, codeAdded, codeRemoved, 7},
		{"noop", r(membership.CodeNoop), nil, nil, codeNoopAdd, codeNoopRm, 0},
		{"noop with ctxErr", r(membership.CodeNoop), nil, ctxErr, codeNoopAdd, codeNoopRm, 0},
		{"stale", r(membership.CodeStale), nil, nil, codeStale, codeStale, 0},
		{"stale with ctxErr", r(membership.CodeStale), nil, ctxErr, codeStale, codeStale, 0},
		{"refused", r(membership.CodeRefused), nil, nil, codeRefusedLast, codeRefusedLast, 0},
		{"refused with ctxErr", r(membership.CodeRefused), nil, ctxErr, codeRefusedLast, codeRefusedLast, 0},
		{"error", membership.Result{Code: membership.CodeError, Detail: "write failed"}, nil, nil, codeErrorAdd, codeErrorRm, 0},
		{"error, odd detail", membership.Result{Code: membership.CodeError, Detail: "a lock failed: x"}, nil, nil, codeErrorAdd, codeErrorRm, 0},
		{"mismatch", r(membership.CodeMismatch), nil, nil, codeUnknown, codeUnknown, 0},
		{"audit failed", r(membership.CodeAuditFailed), nil, nil, codeAuditFailedAdd, codeAuditFailedRm, 0},
		{"audit failed with ctxErr", r(membership.CodeAuditFailed), nil, ctxErr, codeAuditFailedAdd, codeAuditFailedRm, 0},
		{"bogus code", membership.Result{Code: "bogus"}, nil, nil, codeUnknown, codeUnknown, 0},
		{"bogus code with ctxErr", membership.Result{Code: "bogus"}, nil, ctxErr, codeUnknown, codeUnknown, 0},
		{"empty result", membership.Result{}, nil, nil, codeUnknown, codeUnknown, 0},
	}
	for _, c := range cases {
		for _, op := range []membership.Op{membership.OpAdd, membership.OpRm} {
			want := c.add
			if op == membership.OpRm {
				want = c.rm
			}
			code, count := outcomeCode(op, c.res, c.err, c.ctx)
			if code != want || count != c.count {
				t.Errorf("%s (%s): got %q,%d want %q,%d", c.name, op, code, count, want, c.count)
			}
			if !resultCodes[code] {
				t.Errorf("%s (%s): %q is not in the result allowlist", c.name, op, code)
			}
		}
	}
}

func TestConfirmShutdownDrainFinishesAnInFlightChange(t *testing.T) {
	opts, sign := jwksAndSigner(t, nil)
	f := newAdminFake(t, bothAdmins)
	f.SetStoredFor(gid, fourMembers)
	received := make(chan struct{}, 1)
	release := make(chan struct{})
	t.Cleanup(func() {
		select {
		case <-release:
		default:
			close(release)
		}
	})
	f.SetIntercept(func(q cftest.Request) *cftest.Reply {
		if q.Method == http.MethodPut && strings.HasSuffix(q.Path, "/"+gid) {
			received <- struct{}{}
			<-release
		}
		return nil
	})
	dir := t.TempDir()
	auditPath := filepath.Join(dir, "audit.log")
	base, stop, done := start(t, deps{AccessOptions: opts, CFOptions: []cfgroup.Option{cfgroup.WithBaseURL(f.URL())}, LockPath: filepath.Join(dir, "lock"), AuditPath: auditPath})

	type answer struct {
		r   resp
		err error
	}
	ans := make(chan answer, 1)
	go func() {
		req, err := http.NewRequest(http.MethodPost, base+"/add/confirm", strings.NewReader(confirmForm(daveEmail, fourBefore).Encode()))
		if err != nil {
			ans <- answer{err: err}
			return
		}
		req.Header.Set("Cf-Access-Jwt-Assertion", sign(adminEmail, wantAud))
		for k, v := range formHeaders(nil) {
			req.Header.Set(k, v)
		}
		rs, err := noRedirect.Do(req)
		if err != nil {
			ans <- answer{err: err}
			return
		}
		defer rs.Body.Close()
		ans <- answer{r: resp{status: rs.StatusCode, header: rs.Header}}
	}()
	select {
	case <-received:
	case <-time.After(wait):
		t.Fatal("the PUT never arrived")
	}
	stop()
	select {
	case err := <-done:
		t.Fatalf("RunServe returned with a change in flight: %v", err)
	case <-time.After(300 * time.Millisecond):
	}
	close(release)
	var a answer
	select {
	case a = <-ans:
	case <-time.After(wait):
		t.Fatal("no answer after the release")
	}
	if a.err != nil {
		t.Fatal(a.err)
	}
	// RunServe signs with its own random key, so read the unsigned payload: code, email, count, time.
	loc := a.r.header.Get("Location")
	tok, ok := strings.CutPrefix(loc, "/?r=")
	payload, _, _ := strings.Cut(tok, ".")
	raw, derr := tokenEnc.DecodeString(payload)
	if a.r.status != http.StatusSeeOther || !ok || derr != nil || !strings.HasPrefix(string(raw), "added\n"+daveEmail+"\n5\n") {
		t.Fatalf("answer %d %q (%q, %v)", a.r.status, loc, raw, derr)
	}
	if err := waitDone(t, done, "RunServe return"); err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(string(f.StoredFor(gid)["include"]), daveEmail) {
		t.Fatal("the member group was not updated")
	}
	b, err := os.ReadFile(auditPath)
	if err != nil || strings.Count(strings.TrimSpace(string(b)), "\n") != 0 || !strings.Contains(string(b), `"result":"ok"`) {
		t.Fatalf("audit %q err %v", b, err)
	}
}
