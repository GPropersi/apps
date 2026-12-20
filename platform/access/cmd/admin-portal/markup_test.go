package main

import (
	"net/http"
	"net/url"
	"strings"
	"testing"
	"time"

	"github.com/gpropersi/apps/platform/access/internal/cftest"
)

const scriptTag = `<script src="/assets/portal.js" defer></script>`

// markup is what one rendered page must give portal.js: wantFocus is the number of data-focus attributes (0 or 1) and
// focusIn the tag that must carry it ("" for none).
type markup struct {
	name      string
	body      string
	wantFocus int
	focusIn   string
}

// checkMarkup asserts the contract portal.js relies on, against the real rendered HTML (the fake DOM cannot).
func checkMarkup(t *testing.T, m markup) {
	t.Helper()
	b := m.body
	if strings.Count(b, `<h1 tabindex="-1"`) != 1 {
		t.Errorf("%s: want exactly one h1[tabindex=-1]", m.name)
	}
	if strings.Count(b, "<script") != 1 || !strings.Contains(b, scriptTag) {
		t.Errorf("%s: want exactly the one %s", m.name, scriptTag)
	}
	if strings.Count(b, "data-focus") != m.wantFocus {
		t.Errorf("%s: data-focus count %d, want %d", m.name, strings.Count(b, "data-focus"), m.wantFocus)
	}
	if m.wantFocus == 1 {
		i := strings.Index(b, "data-focus")
		open := strings.LastIndex(b[:i], "<")
		if !strings.HasPrefix(b[open:], "<"+m.focusIn) {
			t.Errorf("%s: data-focus is not on a <%s>: %q", m.name, m.focusIn, b[open:i+10])
		}
	}
	// #result: exactly one, role=status, with the alerts only after it.
	const open = `<div role="status" id="result"`
	if strings.Count(b, open) != 1 {
		t.Fatalf("%s: want exactly one #result[role=status]", m.name)
	}
	i := strings.Index(b, open)
	gt := strings.Index(b[i:], ">")
	end := i + gt + 1
	rest := b[end:]
	if strings.HasPrefix(rest, "</div>") {
		end += len("</div>")
	} else if k := strings.Index(rest, "</div></div>"); strings.HasPrefix(rest, `<div class="banner`) && k >= 0 {
		end += k + len("</div></div>")
	} else {
		t.Fatalf("%s: #result is neither empty nor a lone banner: %q", m.name, rest)
	}
	for j := strings.Index(b, `role="alert"`); j >= 0; {
		if j < end {
			t.Errorf("%s: role=alert inside or before #result", m.name)
		}
		next := strings.Index(b[j+1:], `role="alert"`)
		if next < 0 {
			break
		}
		j += 1 + next
	}
	// Every submit button sits inside a form.
	for off := 0; ; {
		k := strings.Index(b[off:], "<button")
		if k < 0 {
			break
		}
		k += off
		if strings.LastIndex(b[:k], "<form") <= strings.LastIndex(b[:k], "</form>") {
			t.Errorf("%s: a <button> outside a form at %d", m.name, k)
		}
		off = k + 1
	}
}

// TestMarkupMatchesWhatPortalJSExpects renders every page kind and checks the focus, live-region and script contract.
func TestMarkupMatchesWhatPortalJSExpects(t *testing.T) {
	get := func(e *reviewEnv, path string) resp {
		return e.send(t, http.MethodGet, path, adminEmail, nil, nil)
	}
	token := func(r result) string {
		return "/?r=" + url.QueryEscape(signResult(testKey, r, time.Now()))
	}
	failMembers := func(e *reviewEnv) {
		e.f.SetIntercept(func(q cftest.Request) *cftest.Reply {
			if strings.HasSuffix(q.Path, "/"+gid) {
				return &cftest.Reply{Status: 500, Body: fail500}
			}
			return nil
		})
	}

	type page struct {
		name      string
		status    int
		run       func(e *reviewEnv) resp
		pre       func(e *reviewEnv)
		loose     bool
		wantFocus int
		focusIn   string
		clear     string // "" no check, "yes" attribute present, "no" absent
	}
	pages := []page{
		{name: "list", status: 200, run: func(e *reviewEnv) resp { return get(e, "/") }, clear: "no"},
		{name: "list with banner", status: 200, run: func(e *reviewEnv) resp { return get(e, token(result{Code: codeAdded, Email: daveEmail, Count: 5})) }, clear: "yes"},
		{name: "list with alert", status: 200, run: func(e *reviewEnv) resp { return get(e, token(result{Code: codeUnknown, Email: bobEmail})) }, clear: "no"},
		{name: "invalid token", status: 200, run: func(e *reviewEnv) resp { return get(e, "/?r=garbage") }, clear: "no"},
		{name: "invalid email 422", status: 422, run: func(e *reviewEnv) resp { return e.post(t, "/add", adminEmail, "nope") }, wantFocus: 1, focusIn: "input"},
		{name: "502 read failure", status: 502, pre: failMembers, run: func(e *reviewEnv) resp { return e.post(t, "/add", adminEmail, daveEmail) }},
		{name: "list 502", status: 502, pre: failMembers, run: func(e *reviewEnv) resp { return get(e, "/") }},
		{name: "token 503", status: 503, loose: true, run: func(e *reviewEnv) resp { return e.post(t, "/add", adminEmail, daveEmail) }},
		{name: "unavailable 503", status: 503, pre: func(e *reviewEnv) {
			e.f.SetIntercept(func(q cftest.Request) *cftest.Reply {
				if strings.HasSuffix(q.Path, "/"+adminGID) {
					return &cftest.Reply{Status: 500, Body: fail500}
				}
				return nil
			})
		}, run: func(e *reviewEnv) resp { return get(e, "/") }},
		{name: "forbidden 403", status: 403, run: func(e *reviewEnv) resp { return e.send(t, http.MethodGet, "/", nonAdminEmail, nil, nil) }},
		{name: "confirm add", status: 200, run: func(e *reviewEnv) resp { return e.post(t, "/add", adminEmail, daveEmail) }, wantFocus: 1, focusIn: "h1"},
		{name: "confirm rm", status: 200, run: func(e *reviewEnv) resp { return e.post(t, "/rm", adminEmail, bobEmail) }, wantFocus: 1, focusIn: "h1"},
		{name: "signin 401", status: 401, run: func(e *reviewEnv) resp {
			return e.send(t, http.MethodPost, "/add", "", url.Values{"email": {daveEmail}}, nil)
		}},
	}
	for _, p := range pages {
		t.Run(p.name, func(t *testing.T) {
			var mutate func(*Server)
			if p.loose {
				mutate = loosenToken
			}
			e := newReviewEnv(t, fourMembers, mutate)
			if p.pre != nil {
				p.pre(e)
			}
			r := p.run(e)
			if r.status != p.status {
				t.Fatalf("status %d, want %d: %s", r.status, p.status, r.body)
			}
			checkMarkup(t, markup{name: p.name, body: r.body, wantFocus: p.wantFocus, focusIn: p.focusIn})
			noInline(t, p.name, r.body)
			switch p.clear {
			case "yes":
				contains(t, p.name, r.body, `<div role="status" id="result" data-clear-r="true">`)
			case "no":
				absent(t, p.name, r.body, "data-clear-r")
			}
		})
	}
}

// TestPortalJSRouteIsServedAndGuarded: the script is a static route like the CSS.
func TestJSRoute(t *testing.T) {
	p := startPortal(t, okAdmins)
	r := p.get(t, "/assets/portal.js", nonAdminEmail)
	if r.status != 200 || r.header.Get("Content-Type") != "text/javascript; charset=utf-8" || r.header.Get("Cache-Control") != "no-cache" || r.body != portalJS {
		t.Fatalf("js: %d %v", r.status, r.header)
	}
	checkHeaders(t, r.header)
	if n := do(t, http.MethodGet, p.base+"/assets/portal.js", ""); n.status != 401 {
		t.Fatalf("js without token: %d", n.status)
	}
	p.fake.SetIntercept(func(cftest.Request) *cftest.Reply { return &cftest.Reply{Status: 500, Body: fail500} })
	if c := p.get(t, "/assets/portal.js", adminEmail); c.status != 200 {
		t.Fatalf("js with failing admin list: %d", c.status)
	}
	p.shutdown(t)
}
