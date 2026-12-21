package main

import (
	"fmt"
	"io"
	"io/fs"
	"net/http"
	"net/url"
	"regexp"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/gpropersi/apps/platform/access/internal/adminset"
	"github.com/gpropersi/apps/platform/access/internal/cftest"
	"github.com/gpropersi/apps/platform/access/internal/hostfs"
)

const (
	daveEmail   = "dave@example.test"
	bobEmail    = "bob@example.test"
	sentenceNC  = "Nothing was changed."
	sentenceRev = "Review the change again from the list."
)

var (
	// bothAdmins is the admins group the review tests use: the signed-in admin and one more.
	bothAdmins = adminGroup(emailRule(adminEmail)+","+emailRule(secondAdmin), "", "")
	// fourMembers: two admins, alice and bob (sorted: admin, alice, bob, second).
	fourMembers = adminGroup(emailRule(adminEmail)+","+emailRule(nonAdminEmail)+","+emailRule(bobEmail)+","+emailRule(secondAdmin), "", "")
	noRedirect  = &http.Client{Timeout: 3 * wait, CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}
)

type reviewEnv struct {
	g    *rig
	f    *cftest.Fake
	sign func(email, aud string) string
}

// newReviewEnv serves the admins group (bothAdmins) and the member group (members) from one fake behind a direct Server.
func newReviewEnv(t *testing.T, members string, mutate func(*Server), aopts ...adminset.Option) *reviewEnv {
	t.Helper()
	return newReviewEnvBudget(t, members, 0, mutate, aopts...)
}

// newReviewEnvBudget is newReviewEnv with a request budget (0 selects the default).
func newReviewEnvBudget(t *testing.T, members string, budget time.Duration, mutate func(*Server), aopts ...adminset.Option) *reviewEnv {
	t.Helper()
	opts, sign := jwksAndSigner(t, nil)
	f := newAdminFake(t, bothAdmins)
	f.SetStoredFor(gid, members)
	return &reviewEnv{directRig(t, opts, f, budget, mutate, aopts...), f, sign}
}

// send makes one request without following redirects. as == "" sends no JWT; hdr overrides the same-origin form
// headers (an empty value removes one).
func (e *reviewEnv) send(t *testing.T, method, path, as string, form url.Values, hdr map[string]string) resp {
	t.Helper()
	var body io.Reader
	if form != nil {
		body = strings.NewReader(form.Encode())
	}
	req, err := http.NewRequest(method, e.g.srv.URL+path, body)
	if err != nil {
		t.Fatal(err)
	}
	if as != "" {
		req.Header.Set("Cf-Access-Jwt-Assertion", e.sign(as, wantAud))
	}
	if method == http.MethodPost {
		for k, v := range formHeaders(map[string]string{"Origin": testOrigin}) {
			req.Header.Set(k, v)
		}
		for k, v := range hdr {
			if v == "" {
				req.Header.Del(k)
			} else {
				req.Header.Set(k, v)
			}
		}
	}
	r, err := noRedirect.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	defer r.Body.Close()
	b, _ := io.ReadAll(r.Body)
	return resp{r.StatusCode, r.Header, string(b)}
}

// fourBefore is the reviewed list of fourMembers, as the confirm page's hidden fields carry it.
var fourBefore = []string{adminEmail, nonAdminEmail, bobEmail, secondAdmin}

// post sends the review form; on a confirm path it also carries the matching n and before fields of fourMembers.
func (e *reviewEnv) post(t *testing.T, path, as, email string) resp {
	t.Helper()
	form := url.Values{"email": {email}}
	if strings.HasSuffix(path, "/confirm") {
		form.Set("n", strconv.Itoa(len(fourBefore)))
		form["before"] = fourBefore
	}
	return e.send(t, http.MethodPost, path, as, form, nil)
}

// resultOf reads the signed result a 303 carries.
func resultOf(t *testing.T, r resp) result {
	t.Helper()
	if r.status != http.StatusSeeOther || r.header.Get("Cache-Control") != "no-store" {
		t.Fatalf("want a no-store 303, got %d %v", r.status, r.header)
	}
	loc := r.header.Get("Location")
	tok, ok := strings.CutPrefix(loc, "/?r=")
	if !ok {
		t.Fatalf("Location %q is not /?r=<token>", loc)
	}
	res, ok := readResult(testKey, tok, time.Now())
	if !ok {
		t.Fatalf("Location %q carries an invalid token", loc)
	}
	return res
}

// reqs counts the fake's requests whose path ends with group.
func (e *reviewEnv) reqs(group string) int {
	n := 0
	for _, q := range e.f.Requests() {
		if strings.HasSuffix(q.Path, "/"+group) {
			n++
		}
	}
	return n
}

// wantNoWrite fails when any request to the fake was not a GET.
func (e *reviewEnv) wantNoWrite(t *testing.T) {
	t.Helper()
	noMemberWrites(t, e.f)
}

func wantAudit(t *testing.T, e *reviewEnv, n int) []string {
	t.Helper()
	lines := e.g.auditLines(t)
	if len(lines) != n {
		t.Fatalf("audit has %d lines, want %d: %q", len(lines), n, lines)
	}
	return lines
}

func contains(t *testing.T, name, body string, wants ...string) {
	t.Helper()
	for _, w := range wants {
		if !strings.Contains(body, w) {
			t.Fatalf("%s: missing %q in %q", name, w, body)
		}
	}
}

func absent(t *testing.T, name, body string, nots ...string) {
	t.Helper()
	for _, w := range nots {
		if strings.Contains(body, w) {
			t.Fatalf("%s: unexpected %q in %q", name, w, body)
		}
	}
}

func TestReviewAddShowsTheConfirmPageAndWritesNothing(t *testing.T) {
	e := newReviewEnv(t, fourMembers, nil)
	r := e.post(t, "/add", adminEmail, "  Dave@Example.TEST ")
	if r.status != 200 {
		t.Fatalf("status %d: %s", r.status, r.body)
	}
	noInline(t, "confirm-add", r.body)
	checkHeaders(t, r.header)
	contains(t, "confirm-add", r.body,
		`<title>Confirm: add a person - Admin portal</title>`,
		`<h1 tabindex="-1" data-focus>Confirm: add a person</h1>`,
		`<h2 id="h-c">This change</h2>`,
		`<span class="plus"><span aria-hidden="true">+</span> <span class="sr-only">Add: </span>`+daveEmail+`</span>`,
		"Members go from 4 to 5.",
		`<form class="actions" method="post" action="/add/confirm">`,
		`<input type="hidden" name="email" value="`+daveEmail+`">`,
		`<input type="hidden" name="n" value="4">`,
		`<button class="primary">Add `+daveEmail+`</button>`,
		`<a class="button" href="/">Cancel</a>`)
	absent(t, "confirm-add", r.body, "Status page")
	var got []string
	for _, m := range regexp.MustCompile(`name="before" value="([^"]*)"`).FindAllStringSubmatch(r.body, -1) {
		got = append(got, m[1])
	}
	if want := []string{adminEmail, nonAdminEmail, bobEmail, secondAdmin}; strings.Join(got, ",") != strings.Join(want, ",") {
		t.Fatalf("before fields %v, want %v", got, want)
	}
	e.wantNoWrite(t)
	wantAudit(t, e, 0)
}

func TestReviewRmShowsTheConfirmPageWithTheSessionNote(t *testing.T) {
	e := newReviewEnv(t, fourMembers, nil)
	r := e.post(t, "/rm", adminEmail, bobEmail)
	if r.status != 200 {
		t.Fatalf("status %d: %s", r.status, r.body)
	}
	contains(t, "confirm-rm", r.body,
		`<h1 tabindex="-1" data-focus>Confirm: remove a person</h1>`,
		`<span class="minus"><span aria-hidden="true">&minus;</span> <span class="sr-only">Remove: </span>`+bobEmail+`</span>`,
		"Members go from 4 to 3.",
		`<div class="banner warn"><strong>Access does not end immediately.</strong> `+bobEmail+` keeps access until their current sign-in expires.`,
		`Revoke user session`,
		`<form class="actions" method="post" action="/rm/confirm">`,
		`<input type="hidden" name="n" value="4">`,
		`<button class="danger">Remove `+bobEmail+`</button>`)
	absent(t, "confirm-rm", r.body, "Status page")
	e.wantNoWrite(t)
	wantAudit(t, e, 0)
}

func TestReviewInvalidAddEmailIs422WithTheFieldTied(t *testing.T) {
	for name, in := range map[string]string{
		"empty":       "",
		"whitespace":  "   ",
		"no domain":   "dave@example",
		"two":         "a@example.test, b@example.test",
		"too long":    strings.Repeat("a", 1100) + "@example.test",
		"angle forms": "Dave <dave@example.test>",
	} {
		t.Run(name, func(t *testing.T) {
			e := newReviewEnv(t, fourMembers, nil)
			r := e.post(t, "/add", adminEmail, in)
			if r.status != 422 {
				t.Fatalf("status %d: %s", r.status, r.body)
			}
			contains(t, name, r.body,
				`aria-invalid="true"`, `aria-describedby="email-err email-hint"`, ` autofocus data-focus`,
				`<p class="fielderr" id="email-err">Enter one full email address, like name@example.com.</p>`,
				`<h2 id="h-mem">Members (4)</h2>`)
			if in != "" && len(in) < 100 && strings.TrimSpace(in) != "" {
				contains(t, name, r.body, `value="`+strings.NewReplacer("<", "&lt;", ">", "&gt;").Replace(in)+`"`)
			}
			absent(t, name, r.body, "Confirm:")
			e.wantNoWrite(t)
			wantAudit(t, e, 0)
		})
	}
}

func TestReviewInvalidRmEmailIsARejectedRedirect(t *testing.T) {
	for _, in := range []string{"", "   ", "not an email", "a@b.c, d@e.f"} {
		e := newReviewEnv(t, fourMembers, nil)
		r := e.post(t, "/rm", adminEmail, in)
		if res := resultOf(t, r); res.Code != codeRejected {
			t.Fatalf("%q: code %q", in, res.Code)
		}
		if e.reqs(gid) != 0 {
			t.Fatalf("%q: member group was read", in)
		}
		e.wantNoWrite(t)
		wantAudit(t, e, 0)
	}
}

func TestReviewRefusalsAreAuditedOnceAndWinOverNoops(t *testing.T) {
	cases := map[string]struct {
		as      string
		members string
		target  string
		code    string
		email   string
	}{
		"self, mixed-case JWT": {"Admin@Example.Test", fourMembers, adminEmail, codeRefusedSelf, adminEmail},
		"self not a member":    {adminEmail, adminGroup(emailRule(bobEmail), "", ""), adminEmail, codeRefusedSelf, adminEmail},
		"another admin":        {adminEmail, fourMembers, secondAdmin, codeRefusedAdmin, secondAdmin},
		"admin not a member":   {adminEmail, adminGroup(emailRule(bobEmail), "", ""), secondAdmin, codeRefusedAdmin, secondAdmin},
		"last member":          {adminEmail, adminGroup(emailRule(bobEmail), "", ""), bobEmail, codeRefusedLast, bobEmail},
	}
	for name, c := range cases {
		t.Run(name, func(t *testing.T) {
			e := newReviewEnv(t, c.members, nil)
			r := e.post(t, "/rm", c.as, c.target)
			res := resultOf(t, r)
			if res.Code != c.code || res.Email != c.email {
				t.Fatalf("result %+v, want code %s email %q", res, c.code, c.email)
			}
			lines := wantAudit(t, e, 1)
			contains(t, name, lines[0], `"actor":"portal:`+strings.ToLower(c.as)+`"`, `"action":"rm"`, `"result":"refused"`)
			e.wantNoWrite(t)
		})
	}
}

func TestReviewRefusalAuditCarriesTheMemberCount(t *testing.T) {
	e := newReviewEnv(t, fourMembers, nil)
	resultOf(t, e.post(t, "/rm", adminEmail, secondAdmin))
	contains(t, "audit", wantAudit(t, e, 1)[0], `"before":4`, `"after":4`)
}

func TestReviewNoopsAreRedirectsWithoutAudit(t *testing.T) {
	e := newReviewEnv(t, fourMembers, nil)
	if res := resultOf(t, e.post(t, "/add", adminEmail, "BOB@example.test")); res.Code != codeNoopAdd || res.Email != bobEmail {
		t.Fatalf("add: %+v", res)
	}
	if res := resultOf(t, e.post(t, "/rm", adminEmail, daveEmail)); res.Code != codeNoopRm || res.Email != daveEmail {
		t.Fatalf("rm: %+v", res)
	}
	e.wantNoWrite(t)
	wantAudit(t, e, 0)
}

func TestReviewTooBigIsARedirect(t *testing.T) {
	var rules []string
	for i := 0; i < 150; i++ {
		rules = append(rules, emailRule(fmt.Sprintf("user%04d@example.test", i)))
	}
	e := newReviewEnv(t, adminGroup(strings.Join(rules, ","), "", ""), nil)
	if res := resultOf(t, e.post(t, "/add", adminEmail, daveEmail)); res.Code != codeTooBig {
		t.Fatalf("code %q", res.Code)
	}
	if res := resultOf(t, e.post(t, "/rm", adminEmail, "user0001@example.test")); res.Code != codeTooBig {
		t.Fatalf("rm code %q", res.Code)
	}
	e.wantNoWrite(t)
}

func TestReviewNBoundaryJustUnderTheLimit(t *testing.T) {
	// 100 members is well under 3584 bytes once encoded, so the confirm page is shown.
	var rules []string
	for i := 0; i < 100; i++ {
		rules = append(rules, emailRule(fmt.Sprintf("user%04d@example.test", i)))
	}
	e := newReviewEnv(t, adminGroup(strings.Join(rules, ","), "", ""), nil)
	r := e.post(t, "/add", adminEmail, daveEmail)
	if r.status != 200 || !strings.Contains(r.body, `name="n" value="100"`) {
		t.Fatalf("status %d", r.status)
	}
}

func TestReviewCrossOriginIs403WithOnlyTheAdminCheck(t *testing.T) {
	e := newReviewEnv(t, fourMembers, nil)
	paths := []string{"/add", "/rm", "/add/confirm", "/rm/confirm"}
	for _, path := range paths {
		r := e.send(t, http.MethodPost, path, adminEmail, url.Values{"email": {daveEmail}}, map[string]string{"Origin": "https://evil.example", "Sec-Fetch-Site": "cross-site"})
		if r.status != 403 || r.body != "forbidden" {
			t.Fatalf("%s: %d %q", path, r.status, r.body)
		}
	}
	if e.reqs(gid) != 0 || e.reqs(adminGID) != len(paths) {
		t.Fatalf("requests: member %d admin %d, want 0 and %d (one fresh admin read per POST)", e.reqs(gid), e.reqs(adminGID), len(paths))
	}
	e.wantNoWrite(t)
	wantAudit(t, e, 0)
}

func TestReviewNonAdminIs403AndAdminCheckErrorIs503WithTheSentence(t *testing.T) {
	for _, path := range []string{"/add", "/rm", "/add/confirm", "/rm/confirm"} {
		confirm := strings.HasSuffix(path, "/confirm")
		t.Run("403 "+path, func(t *testing.T) {
			e := newReviewEnv(t, fourMembers, nil)
			r := e.post(t, path, nonAdminEmail, daveEmail)
			if r.status != 403 {
				t.Fatalf("status %d", r.status)
			}
			first := strings.Index(r.body, sentenceNC)
			nothing := strings.Index(r.body, "Nothing here is available to you")
			if first < 0 || nothing < 0 || first > nothing || !strings.Contains(r.body[:first], `<h2 id="h-f">`) || strings.Contains(r.body[strings.Index(r.body, `<h2 id="h-f">`):first], "<p>You are signed in") {
				t.Fatalf("sentence is not the first paragraph: %q", r.body)
			}
			if got := strings.Contains(r.body, sentenceRev); got != confirm {
				t.Fatalf("review sentence present=%v, want %v", got, confirm)
			}
			if e.reqs(gid) != 0 || e.reqs(adminGID) != 1 {
				t.Fatalf("requests: member %d admin %d", e.reqs(gid), e.reqs(adminGID))
			}
			wantAudit(t, e, 0)
		})
		t.Run("503 "+path, func(t *testing.T) {
			e := newReviewEnv(t, fourMembers, nil)
			e.f.SetIntercept(func(q cftest.Request) *cftest.Reply {
				if strings.HasSuffix(q.Path, "/"+adminGID) {
					return &cftest.Reply{Status: 500, Body: fail500}
				}
				return nil
			})
			r := e.post(t, path, adminEmail, daveEmail)
			if r.status != 503 {
				t.Fatalf("status %d", r.status)
			}
			alert := r.body[strings.Index(r.body, `role="alert"`):]
			alert = alert[:strings.Index(alert, "</div>")]
			contains(t, "alert", alert, sentenceNC)
			if got := strings.Contains(alert, sentenceRev); got != confirm {
				t.Fatalf("review sentence present=%v, want %v", got, confirm)
			}
			if e.reqs(gid) != 0 {
				t.Fatal("member group was read")
			}
			wantAudit(t, e, 0)
		})
	}
}

func TestGetDenialPagesCarryNeitherSentence(t *testing.T) {
	e := newReviewEnv(t, fourMembers, nil)
	r := e.send(t, http.MethodGet, "/", nonAdminEmail, nil, nil)
	if r.status != 403 {
		t.Fatalf("status %d", r.status)
	}
	absent(t, "GET 403", r.body, sentenceNC, sentenceRev)
	e2 := newReviewEnv(t, fourMembers, nil)
	e2.f.SetIntercept(func(cftest.Request) *cftest.Reply { return &cftest.Reply{Status: 500, Body: fail500} })
	r = e2.send(t, http.MethodGet, "/", adminEmail, nil, nil)
	if r.status != 503 {
		t.Fatalf("status %d", r.status)
	}
	absent(t, "GET 503", r.body, sentenceNC, sentenceRev)
}

// fakeClock is an injected adminset clock the test advances by hand.
type fakeClock struct {
	mu sync.Mutex
	t  time.Time
}

func (c *fakeClock) now() time.Time {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.t
}

func (c *fakeClock) advance(d time.Duration) {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.t = c.t.Add(d)
}

func TestReviewAdminReadFailingAfterTheFreshCheckIs503WithTheSentence(t *testing.T) {
	// /rm/confirm re-checks the refusals through the same Admins() read; the add routes never read the admins group again.
	for _, path := range []string{"/rm", "/rm/confirm"} {
		t.Run(path, func(t *testing.T) {
			clk := &fakeClock{t: time.Date(2026, 1, 2, 3, 4, 5, 0, time.UTC)}
			e := newReviewEnv(t, fourMembers, nil, adminset.WithClock(clk.now))
			var mu sync.Mutex
			n := 0
			// The first admins GET is the fresh check; the cache then expires, so the handler's Admins call refetches (500).
			e.f.SetIntercept(func(q cftest.Request) *cftest.Reply {
				if !strings.HasSuffix(q.Path, "/"+adminGID) {
					return nil
				}
				mu.Lock()
				n++
				k := n
				mu.Unlock()
				if k == 1 {
					clk.advance(adminset.MaxTTL + time.Second)
					return nil
				}
				return &cftest.Reply{Status: 500, Body: fail500}
			})
			r := e.post(t, path, adminEmail, bobEmail)
			if r.status != 503 {
				t.Fatalf("status %d: %s", r.status, r.body)
			}
			alert := r.body[strings.Index(r.body, `role="alert"`):]
			alert = alert[:strings.Index(alert, "</div>")]
			contains(t, "alert", alert, sentenceNC)
			if e.reqs(adminGID) != 2 {
				t.Fatalf("admins-group GETs = %d, want 2", e.reqs(adminGID))
			}
			e.wantNoWrite(t)
			wantAudit(t, e, 0)
		})
	}
}

func TestEveryPostRunsTheFreshAdminCheck(t *testing.T) {
	e := newReviewEnv(t, fourMembers, nil)
	if r := e.send(t, http.MethodGet, "/", adminEmail, nil, nil); r.status != 200 {
		t.Fatalf("list: %d", r.status)
	}
	// secondAdmin is removed from the admins group inside the 60 s cache window.
	e.f.SetStored(adminGroup(emailRule(adminEmail), "", ""))
	if r := e.send(t, http.MethodGet, "/", secondAdmin, nil, nil); r.status != 200 {
		t.Fatalf("cached GET should still allow: %d", r.status)
	}
	for _, path := range []string{"/add", "/rm", "/add/confirm", "/rm/confirm"} {
		if r := e.post(t, path, secondAdmin, daveEmail); r.status != 403 {
			t.Fatalf("%s: status %d", path, r.status)
		}
	}
	e.wantNoWrite(t)
	wantAudit(t, e, 0)
}

func TestAnUnauthenticatedReviewPostIsTheHTML401(t *testing.T) {
	e := newReviewEnv(t, fourMembers, nil)
	for _, path := range []string{"/add", "/rm", "/add/confirm", "/rm/confirm"} {
		r := e.post(t, path, "", daveEmail)
		if r.status != 401 || !strings.Contains(r.body, "Your sign-in expired") {
			t.Fatalf("%s: %d %q", path, r.status, r.body)
		}
	}
	if n := len(e.f.Requests()); n != 0 {
		t.Fatalf("%d Cloudflare requests", n)
	}
	wantAudit(t, e, 0)
}

func TestGetOnReviewRoutesIsTheExpiredLanding(t *testing.T) {
	e := newReviewEnv(t, fourMembers, nil)
	for _, path := range []string{"/add", "/rm", "/add/confirm", "/rm/confirm"} {
		r := e.send(t, http.MethodGet, path, adminEmail, nil, nil)
		if res := resultOf(t, r); res.Code != codeExpired {
			t.Fatalf("%s: %+v", path, res)
		}
	}
	if e.reqs(gid) != 0 {
		t.Fatal("member group was read")
	}
	e.wantNoWrite(t)
	wantAudit(t, e, 0)
}

// loosenToken makes the token file group-writable so hostfs.LoadPortalConfig refuses it.
func loosenToken(s *Server) {
	f := s.fs.(*fakeFS)
	f.nodes[hostfs.TokenFile] = hostfs.Info{Mode: fs.FileMode(0o666), UID: 0, GID: hostfs.AccessGID}
}

func TestLooseTokenIsTheListKind503AndWinsOverEveryTypo(t *testing.T) {
	for _, path := range []string{"/add", "/rm", "/add/confirm", "/rm/confirm"} {
		for name, in := range map[string]string{"valid": daveEmail, "invalid": "nope", "empty": ""} {
			t.Run(path+" "+name, func(t *testing.T) {
				e := newReviewEnv(t, fourMembers, loosenToken)
				r := e.post(t, path, adminEmail, in)
				if r.status != 503 {
					t.Fatalf("status %d: %s", r.status, r.body)
				}
				contains(t, "token 503", r.body, `<div role="status" id="result"></div>`+"\n"+`  <div class="alert" role="alert"><strong>The portal&#39;s Cloudflare token is missing or has loose permissions.</strong> Nothing was changed.`,
					`<h2 id="h-mem">Members (4)</h2>`)
				absent(t, "token 503", r.body, "data-focus", "aria-invalid")
				if strings.HasPrefix(path, "/add") && in != "" {
					contains(t, "token 503", r.body, `value="`+in+`"`)
				} else {
					contains(t, "token 503", r.body, `autocomplete="off" aria-describedby="email-hint">`)
				}
				e.wantNoWrite(t)
				wantAudit(t, e, 0)
			})
		}
	}
}

func TestLooseTokenWithAnUnreadableMemberGroupIsThe502Page(t *testing.T) {
	e := newReviewEnv(t, fourMembers, loosenToken)
	e.f.SetIntercept(func(q cftest.Request) *cftest.Reply {
		if strings.HasSuffix(q.Path, "/"+gid) {
			return &cftest.Reply{Status: 500, Body: fail500}
		}
		return nil
	})
	r := e.post(t, "/add", adminEmail, daveEmail)
	if r.status != 502 {
		t.Fatalf("status %d", r.status)
	}
	contains(t, "502", r.body, "Couldn&#39;t reach Cloudflare.", `value="`+daveEmail+`"`)
	absent(t, "502", r.body, "loose permissions", "aria-invalid", "fielderr")
}

func TestReadFailureOnReviewIs502AndKeepsTheEmailOnAddOnly(t *testing.T) {
	cases := []struct {
		path, in string
		keeps    bool
	}{
		{"/add", daveEmail, true},
		{"/rm", bobEmail, false},
		{"/add", "not an email", true}, // the 422 re-render's own read fails
	}
	for _, c := range cases {
		e := newReviewEnv(t, fourMembers, nil)
		e.f.SetIntercept(func(q cftest.Request) *cftest.Reply {
			if strings.HasSuffix(q.Path, "/"+gid) {
				return &cftest.Reply{Status: 500, Body: fail500}
			}
			return nil
		})
		r := e.post(t, c.path, adminEmail, c.in)
		if r.status != 502 {
			t.Fatalf("%s %q: status %d", c.path, c.in, r.status)
		}
		contains(t, "502", r.body, "Couldn&#39;t reach Cloudflare.", "The member list was left unchanged.", "The member list could not be loaded.")
		absent(t, "502", r.body, "data-focus", "aria-invalid", "fielderr")
		if got := strings.Contains(r.body, `value="`+c.in+`"`); got != c.keeps {
			t.Fatalf("%s %q: email kept=%v, want %v", c.path, c.in, got, c.keeps)
		}
		e.wantNoWrite(t)
		wantAudit(t, e, 0)
	}
}

func TestInvalidEmailFillsTheAddInputOnlyOnTheAddRoute(t *testing.T) {
	e := newReviewEnv(t, fourMembers, nil)
	r := e.post(t, "/add", adminEmail, "dave@example")
	contains(t, "422 add", r.body, `value="dave@example"`)
	// /rm with the same text is a redirect, so there is no page to carry it.
	if res := resultOf(t, e.post(t, "/rm", adminEmail, "dave@example")); res.Code != codeRejected {
		t.Fatalf("%+v", res)
	}
}

func TestReviewNeverSendsAWriteAndAuditHoldsOnlyRefusals(t *testing.T) {
	e := newReviewEnv(t, fourMembers, nil)
	e.post(t, "/add", adminEmail, daveEmail)
	e.post(t, "/rm", adminEmail, bobEmail)
	e.post(t, "/add", adminEmail, bobEmail)
	e.post(t, "/rm", adminEmail, adminEmail)
	e.wantNoWrite(t)
	for _, l := range wantAudit(t, e, 1) {
		contains(t, "audit", l, `"result":"refused"`)
	}
}
