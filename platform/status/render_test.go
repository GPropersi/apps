package main

import (
	"os"
	"regexp"
	"strings"
	"testing"
)

// cssRule returns the declaration block of the rule whose selector list is exactly sel.
func cssRule(t *testing.T, css, sel string) string {
	t.Helper()
	i := strings.Index(css, "\n"+sel+" {")
	if i < 0 {
		t.Fatalf("css rule %q not found", sel)
	}
	rest := css[i:]
	return rest[:strings.Index(rest, "}")]
}

func TestCSSAccessibilityRules(t *testing.T) {
	css := string(statusCSS)
	// Every control is at least 44px tall, including the app-name link rule.
	for _, sel := range []string{"button", "summary", "a.signout", "ul.items a"} {
		if !strings.Contains(cssRule(t, css, sel), "min-height: 2.75rem") {
			t.Errorf("%s: no min-height: 2.75rem", sel)
		}
	}
	if !strings.Contains(css, "summary::before") {
		t.Error("no summary::before chevron")
	}
	if r := cssRule(t, css, ":focus-visible"); !strings.Contains(r, "3px solid") {
		t.Errorf("focus ring %q", r)
	}
	who := cssRule(t, css, ".who")
	if !strings.Contains(who, "overflow-wrap: anywhere") || !strings.Contains(who, "min-width: 0") {
		t.Errorf(".who must wrap a long email: %q", who)
	}
	for _, token := range []string{"--warn: #a16207", "--warn: #fcd34d", "--warn)"} {
		if !strings.Contains(css, token) {
			t.Errorf("css lacks %q", token)
		}
	}
	if !strings.Contains(css, ".sr-only") {
		t.Error("no .sr-only rule")
	}
}

func TestRenderedPageShape(t *testing.T) {
	f := newFixture(t, newWorld(memApp("web", 890, 1000)))
	_, body := f.get("/", f.sign("<b>x</b>@example.test"))

	if regexp.MustCompile(`\sstyle=`).MatchString(body) {
		t.Error("the page carries a style= attribute (the CSP forbids inline style)")
	}
	for _, m := range regexp.MustCompile(`<script[^>]*>`).FindAllString(body, -1) {
		if !strings.Contains(m, `src="/assets/status.js"`) {
			t.Errorf("inline script %q", m)
		}
	}
	if n := strings.Count(body, `role="status"`); n != 1 {
		t.Errorf("%d role=status regions, want exactly 1", n)
	}
	if strings.Contains(body, `role="alert"`) {
		t.Error("the served page has no Retry or Reload alert yet, so no role=alert")
	}
	for _, want := range []string{`<noscript><p class="meta">Reload the page to refresh.</p></noscript>`, `class="sr-only"`, `Sign out`} {
		if !strings.Contains(body, want) {
			t.Errorf("missing %q", want)
		}
	}
	if strings.Contains(body, "Refresh now") {
		t.Error("no Refresh button before the script runs")
	}
	// Identity escape: markup in the Access email renders as literal text.
	if strings.Contains(body, "<b>x</b>") || !strings.Contains(body, "&lt;b&gt;x&lt;/b&gt;@example.test") {
		t.Error("the identity email was not escaped")
	}
}

func TestRenderedNearCapNote(t *testing.T) {
	cases := []struct {
		line  string
		note  bool
		meter string
	}{
		{memApp("web", 890, 1000), false, `value="89"`},
		{memApp("web", 900, 1000), true, `value="90"`},
		{"web\trunning\thealthy\tok\tv1\t2026-11-01T00:00:00Z\t900\t-\tweb", false, ""},
	}
	for _, c := range cases {
		f := newFixture(t, newWorld(c.line))
		_, body := f.get("/", f.sign("a@example.test"))
		if got := strings.Contains(body, "Consider raising memory_cap"); got != c.note {
			t.Errorf("%q: near-cap note = %v, want %v", c.line, got, c.note)
		}
		if c.meter != "" && !strings.Contains(body, c.meter) {
			t.Errorf("%q: meter %s missing", c.line, c.meter)
		}
		if c.meter == "" && !strings.Contains(body, "Memory unknown") {
			t.Errorf("%q: an unknown cap must say Memory unknown", c.line)
		}
	}
}

// idsLine is an 11-column apps.tsv line for a running, healthy app with the given display_name and notifs_app_id.
func idsLine(app, display, appID string) string {
	return app + "\trunning\thealthy\tok\tv1\t2026-11-01T00:00:00Z\t100\t200\t" + app + "\t" + display + "\t" + appID
}

func TestRenderedAppIDs(t *testing.T) {
	cases := []struct {
		name, line string
		want       []string
		absent     []string
	}{
		{"notifs app shows display name and app_id", idsLine("web", "Foo Tool", "apps_a0b0c0d0e0"),
			[]string{`<p class="meta ids">Foo Tool (app_id apps_a0b0c0d0e0)</p>`}, nil},
		{"a non-notifs app shows only its display name", idsLine("web", "Foo Tool", "-"),
			[]string{`<p class="meta ids">Foo Tool</p>`}, []string{"app_id"}},
		{"a row with both fields - shows neither", idsLine("web", "-", "-"), nil, []string{"app_id", `class="meta ids"`, "Source error"}},
		{"a notifs app with no display name shows only the app_id", idsLine("web", "-", "apps_a0b0c0d0e0"),
			[]string{`<p class="meta ids">(app_id apps_a0b0c0d0e0)</p>`}, nil},
		{"a line without the two columns is accepted", appLine("web", "running", "healthy", "ok"), nil, []string{"app_id", `class="meta ids"`, "Source error"}},
		{"markup in a display name renders as literal text", idsLine("web", "<b>x</b> & y", "-"),
			[]string{"&lt;b&gt;x&lt;/b&gt; &amp; y"}, []string{"<b>x</b>"}},
	}
	for _, c := range cases {
		f := newFixture(t, newWorld(c.line))
		_, body := f.get("/", f.sign("a@example.test"))
		for _, w := range c.want {
			if !strings.Contains(body, w) {
				t.Errorf("%s: body lacks %q", c.name, w)
			}
		}
		for _, a := range c.absent {
			if strings.Contains(body, a) {
				t.Errorf("%s: body has %q", c.name, a)
			}
		}
	}
}

func TestRenderedRunErrorIsEscapedAndCut(t *testing.T) {
	w := newWorld()
	run := strings.Join([]string{"r1", "web", "job", "cron", iso(t0), iso(t0), iso(t0), "1200", "failed", "502", "1",
		"<script>alert(1)</script>" + strings.Repeat("y", 300)}, "\t")
	w.runs = []string{run}
	f := newFixture(t, w)
	_, body := f.get("/", f.sign("a@example.test"))
	if strings.Contains(body, "<script>alert(1)") {
		t.Fatal("job error markup was not escaped")
	}
	if !strings.Contains(body, "&lt;script&gt;alert(1)&lt;/script&gt;") {
		t.Fatal("the escaped error text is missing")
	}
	if strings.Contains(body, strings.Repeat("y", 200)) {
		t.Error("the error was not cut to 200 characters")
	}
}

func TestRenderedDownRowShowsOnlySnapshotFacts(t *testing.T) {
	f := newFixture(t, newWorld(appLine("chores", "exited", "none", "fail")))
	_, body := f.get("/", f.sign("a@example.test"))
	if !strings.Contains(body, "Docker state: exited.") {
		t.Error("a Down row shows the docker state")
	}
	for _, banned := range []string{"alert was sent", "exited at", "next backup", "Discord"} {
		if strings.Contains(body, banned) {
			t.Errorf("the page claims something the snapshot cannot know: %q", banned)
		}
	}
}

func TestStatusJSTemplateTokensMatchGo(t *testing.T) {
	js, err := os.ReadFile("static/status.js")
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(string(js), timeTokenRE.String()) {
		t.Error("status.js and server.go must parse the same time token")
	}
}
