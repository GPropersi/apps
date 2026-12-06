package app

import (
	"encoding/json"
	"html"
	"regexp"
	"strings"
	"testing"

	"github.com/gpropersi/apps/apps/tmplgohtmx/internal/app/views"
)

// wantResponseHandling is the Contracts string for the htmx responseHandling array, exactly.
const wantResponseHandling = `[{"code":"204","swap":false},{"code":"2..","swap":true},{"code":"40[13]","swap":false,"error":true},{"code":"41[35]","swap":false,"error":true},{"code":"4..","swap":true,"error":false},{"code":"500","swap":true,"error":false},{"code":"...","swap":false,"error":true}]`

var (
	metaConfigRe = regexp.MustCompile(`<meta name="htmx-config" content="([^"]*)"`)
	inlineScript = regexp.MustCompile(`<script(\s[^>]*)?>`)
	styleAttr    = regexp.MustCompile(`\sstyle\s*=`)
)

func getPage(t *testing.T, tweak func(*Server), headers map[string]string) string {
	t.Helper()
	rec := newHarnessWith(t, tweak).do(req{method: "GET", path: "/", header: headers})
	if rec.Code != 200 {
		t.Fatalf("GET / = %d", rec.Code)
	}
	if got := rec.Header().Get("Content-Type"); !strings.HasPrefix(got, "text/html") {
		t.Fatalf("Content-Type = %q", got)
	}
	if got := rec.Header().Get("Cache-Control"); got != "no-store" {
		t.Fatalf("Cache-Control = %q, want no-store", got)
	}
	return rec.Body.String()
}

func TestPageHeadIsCSPSafe(t *testing.T) {
	body := getPage(t, nil, nil)
	for _, m := range inlineScript.FindAllString(body, -1) {
		if !strings.Contains(m, " src=") {
			t.Errorf("inline script tag %q", m)
		}
	}
	if styleAttr.MatchString(body) || strings.Contains(body, "<style") {
		t.Error("the page has inline style")
	}
	for _, want := range []string{
		`<link rel="stylesheet" href="/static/app.css">`,
		`<link rel="icon" href="/static/favicon.svg" type="image/svg+xml">`,
		`<script src="/static/htmx.min.js" defer></script>`,
		`<script src="/static/app.js" defer></script>`,
		`<div id="page-alert" role="alert"></div>`,
		`href="/cdn-cgi/access/logout"`,
		"Signs you out of all family apps",
	} {
		if !strings.Contains(body, want) {
			t.Errorf("page lacks %s", want)
		}
	}
}

func TestHTMXConfigKeysAndResponseHandling(t *testing.T) {
	m := metaConfigRe.FindStringSubmatch(getPage(t, nil, nil))
	if m == nil {
		t.Fatal("no htmx-config meta tag")
	}
	var cfg map[string]json.RawMessage
	if err := json.Unmarshal([]byte(html.UnescapeString(m[1])), &cfg); err != nil {
		t.Fatalf("htmx-config is not JSON: %v", err)
	}
	wantKeys := map[string]string{
		"includeIndicatorStyles": "false",
		"allowEval":              "false",
		"allowScriptTags":        "false",
		"selfRequestsOnly":       "true",
		"historyCacheSize":       "0",
		"refreshOnHistoryMiss":   "true",
	}
	if len(cfg) != len(wantKeys)+1 {
		t.Errorf("htmx-config has %d keys, want %d", len(cfg), len(wantKeys)+1)
	}
	for k, v := range wantKeys {
		if got := string(cfg[k]); got != v {
			t.Errorf("htmx-config %s = %s, want %s", k, got, v)
		}
	}
	if got := string(cfg["responseHandling"]); got != wantResponseHandling {
		t.Errorf("responseHandling = %s\nwant %s", got, wantResponseHandling)
	}
	if views.HTMXConfig != html.UnescapeString(m[1]) {
		t.Error("rendered htmx-config differs from views.HTMXConfig")
	}
}

// matches applies one responseHandling pattern the way htmx does: anchored, "." is one digit, "[13]" a class.
func matches(pattern string, status string) bool {
	return regexp.MustCompile("^" + strings.ReplaceAll(pattern, ".", "[0-9]") + "$").MatchString(status)
}

func TestResponseHandlingTable(t *testing.T) {
	var rules []struct {
		Code  string `json:"code"`
		Swap  bool   `json:"swap"`
		Error *bool  `json:"error"`
	}
	if err := json.Unmarshal([]byte(wantResponseHandling), &rules); err != nil {
		t.Fatal(err)
	}
	cases := []struct {
		status    string
		swap, err bool
	}{
		{"200", true, false}, {"204", false, false},
		{"401", false, true}, {"403", false, true}, {"413", false, true}, {"415", false, true},
		{"404", true, false}, {"405", true, false}, {"409", true, false}, {"422", true, false}, {"429", true, false},
		{"500", true, false}, {"502", false, true}, {"504", false, true},
	}
	for _, c := range cases {
		found := false
		for _, r := range rules {
			if !matches(r.Code, c.status) {
				continue
			}
			found = true
			isErr := r.Error != nil && *r.Error
			if r.Swap != c.swap || isErr != c.err {
				t.Errorf("status %s: swap=%v error=%v, want swap=%v error=%v", c.status, r.Swap, isErr, c.swap, c.err)
			}
			break
		}
		if !found {
			t.Errorf("status %s matches no rule", c.status)
		}
	}
}

func TestTitleIsTheDisplayName(t *testing.T) {
	yamlText := "schema_version: 1\nname: shortname\ndisplay_name: Family Pantry\n"
	body := getPage(t, func(s *Server) { s.AppYAML = []byte(yamlText) }, nil)
	if !strings.Contains(body, "<title>Family Pantry</title>") || !strings.Contains(body, "<h1>Family Pantry</h1>") {
		t.Errorf("title and h1 are not the display name")
	}
	if strings.Contains(body, "shortname") {
		t.Error("the page shows the name instead of the display name")
	}
}

func TestEmbeddedDisplayNameIsUsedByDefault(t *testing.T) {
	body := getPage(t, nil, nil)
	if !strings.Contains(body, "<title>") || strings.Contains(body, "<title></title>") {
		t.Error("the default title is empty")
	}
}

func TestEmailAndAppNameAreEscaped(t *testing.T) {
	yamlText := "name: x\ndisplay_name: \"<i>App</i>\"\n"
	body := getPage(t, func(s *Server) { s.AppYAML = []byte(yamlText) }, map[string]string{"X-Test-Email": "<b>me</b>@example.test"})
	if strings.Contains(body, "<b>") || strings.Contains(body, "<i>") {
		t.Error("an email or app name was rendered unescaped")
	}
	if !strings.Contains(body, "&lt;b&gt;me&lt;/b&gt;@example.test") || !strings.Contains(body, "&lt;i&gt;App&lt;/i&gt;") {
		t.Error("the escaped email and app name are missing")
	}
}
