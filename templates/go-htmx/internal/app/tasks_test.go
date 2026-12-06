package app

import (
	"regexp"
	"strings"
	"testing"

	"github.com/gpropersi/apps/apps/tmplgohtmx/internal/platform"
)

const (
	queuedText = "Queued. It will show up in your notes in a few seconds."
	fullText   = "Too many background tasks are waiting. Try again in a few minutes."
	failedText = "Something went wrong on our side. Try again in a minute."
)

// taskPost is a same-origin POST /tasks, as htmx (hx true) or as a plain form.
func taskPost(hx bool) req {
	h := formHeaders(nil)
	if hx {
		h["HX-Request"] = "true"
	}
	return req{method: "POST", path: "/tasks", body: "", header: h}
}

func TestTaskSuccessIsOnlyTheRefreshButtonPlusOOBStatus(t *testing.T) {
	hn := newHarness(t)
	rec := hn.do(taskPost(true))
	body := rec.Body.String()
	if rec.Code != 200 || rec.Header().Get("X-App-Fragment") != "1" || rec.Header().Get("HX-Retarget") != "" {
		t.Fatalf("POST /tasks = %d, headers %v", rec.Code, rec.Header())
	}
	if len(hn.queue.calls) != 1 || hn.queue.calls[0]["by"] != testEmail {
		t.Fatalf("queued = %v, want one add-note by the viewer", hn.queue.calls)
	}
	if !strings.Contains(body, `hx-get="/notes?status=task"`) || !strings.Contains(body, `hx-target="#notes-region"`) ||
		!strings.Contains(body, `hx-sync="#notes-region:queue last"`) || !strings.Contains(body, `data-alert="task-alert"`) {
		t.Errorf("the Refresh notes button is wrong: %s", body)
	}
	if !strings.Contains(body, `id="task-status" hx-swap-oob="innerHTML"`) || !strings.Contains(body, queuedText) || !strings.Contains(body, `id="task-indicator"`) {
		t.Errorf("the OOB status is wrong: %s", body)
	}
	if strings.Contains(body, "Run background task") || strings.Contains(body, `<form`) {
		t.Error("the fragment contains the Run form")
	}
	// The second render on this Server carries the alternating U+200B suffix.
	if !strings.Contains(hn.do(taskPost(true)).Body.String(), queuedText+"\u200b</p>") {
		t.Error("the status did not alternate")
	}
}

func TestTaskNoJSRedirectsToQueued(t *testing.T) {
	hn := newHarness(t)
	rec := hn.do(taskPost(false))
	if rec.Code != 303 || rec.Header().Get("Location") != "/?queued=1" {
		t.Fatalf("no-JS task = %d, Location %q", rec.Code, rec.Header().Get("Location"))
	}
	if rec.Header().Get("HX-Retarget") != "" || rec.Header().Get("X-App-Fragment") != "" {
		t.Error("a no-JS reply carries htmx headers")
	}
	if len(hn.queue.calls) != 1 {
		t.Fatalf("queued = %d, want 1", len(hn.queue.calls))
	}
}

func TestTaskErrorsRetargetTheAlertOrRenderTheFullPage(t *testing.T) {
	cases := map[string]struct {
		err    error
		status int
		msg    string
	}{
		"queue full": {platform.ErrQueueFull, 429, fullText},
		"queue down": {errBoom, 500, failedText},
	}
	for name, c := range cases {
		hn := newHarness(t)
		hn.queue.err = c.err
		rec := hn.do(taskPost(true))
		if rec.Code != c.status || rec.Header().Get("HX-Retarget") != "#task-alert" || rec.Header().Get("HX-Reswap") != "innerHTML" || rec.Header().Get("X-App-Fragment") != "1" {
			t.Fatalf("%s: htmx = %d, headers %v", name, rec.Code, rec.Header())
		}
		if !strings.Contains(rec.Body.String(), c.msg) {
			t.Errorf("%s: message missing: %s", name, rec.Body.String())
		}
		for key, want := range map[string]string{"Content-Security-Policy": cspValue, "X-Content-Type-Options": "nosniff", "Referrer-Policy": "same-origin"} {
			if rec.Header().Get(key) != want {
				t.Errorf("%s: %s = %q", name, key, rec.Header().Get(key))
			}
		}
		page := hn.do(taskPost(false))
		if page.Code != c.status || page.Header().Get("HX-Retarget") != "" || page.Header().Get("X-App-Fragment") != "" {
			t.Fatalf("%s: no-JS = %d, headers %v", name, page.Code, page.Header())
		}
		if !strings.Contains(page.Body.String(), `<div id="task-alert" role="alert"><div class="alert"><p>`+c.msg) || !strings.Contains(page.Body.String(), "<h1>") {
			t.Errorf("%s: the full page does not hold the message in #task-alert", name)
		}
	}
}

func TestTaskFormMarkupAndSync(t *testing.T) {
	body := getPage(t, nil, nil)
	form := regexp.MustCompile(`<form[^>]*hx-post="/tasks"[^>]*>`).FindString(body)
	for _, want := range []string{`method="post"`, `action="/tasks"`, `hx-target="#task-result"`, `hx-swap="innerHTML"`, `hx-sync="this:drop"`, `data-alert="task-alert"`} {
		if !strings.Contains(form, want) {
			t.Errorf("Run form %q lacks %s", form, want)
		}
	}
	if !strings.Contains(body, `<div id="task-result"></div>`) || strings.Contains(body, "Refresh notes") {
		t.Error("a plain page holds a Refresh notes control or a non-empty #task-result")
	}
	if !strings.Contains(body, `data-busy-lock`) {
		t.Error("the Add button lost data-busy-lock")
	}
}

func TestQueuedStateOnlyForQueuedEqualsOne(t *testing.T) {
	hn := newHarness(t)
	queued := hn.do(req{method: "GET", path: "/?queued=1"}).Body.String()
	if !strings.Contains(queued, queuedText) || !strings.Contains(queued, `<a class="secondary" href="/">Refresh notes</a>`) {
		t.Error("?queued=1 lacks the queued status or the Refresh link")
	}
	for _, path := range []string{"/", "/?queued=2", "/?queued="} {
		if body := hn.do(req{method: "GET", path: path}).Body.String(); strings.Contains(body, queuedText) || strings.Contains(body, "Refresh notes") {
			t.Errorf("GET %s shows the queued state", path)
		}
	}
}

func TestNotesRefreshStatusRegion(t *testing.T) {
	hx := map[string]string{"HX-Request": "true"}
	cases := map[string]string{
		"/notes?status=task":  `id="task-status" hx-swap-oob="innerHTML"`,
		"/notes":              `id="add-status" hx-swap-oob="innerHTML"`,
		"/notes?status=other": `id="add-status" hx-swap-oob="innerHTML"`,
	}
	for path, want := range cases {
		body := newHarness(t).do(req{method: "GET", path: path, header: hx}).Body.String()
		if !strings.Contains(body, want) || !strings.Contains(body, "Notes refreshed.") {
			t.Errorf("GET %s: want %s with the status: %s", path, want, body)
		}
	}
}

func TestMembersSearch(t *testing.T) {
	hn := newHarness(t)
	hn.store.seedMembers("alice@example.test", "alvin@example.test", "bob@example.test", testEmail, "al<b>@example.test")
	body := hn.do(req{method: "GET", path: "/members?q=AL"}).Body.String()
	if !strings.Contains(body, `<option value="alice@example.test">`) || !strings.Contains(body, `<option value="alvin@example.test">`) || strings.Contains(body, "bob@") {
		t.Errorf("prefix match (lower-cased) = %s", body)
	}
	if !strings.Contains(body, "al&lt;b&gt;@example.test") || strings.Contains(body, "<b>") {
		t.Errorf("a stored < is not escaped: %s", body)
	}
	if strings.Contains(hn.do(req{method: "GET", path: "/members?q=us"}).Body.String(), testEmail) {
		t.Error("the viewer is listed")
	}
	rec := hn.do(req{method: "GET", path: "/members?q=a"})
	if rec.Code != 200 || strings.TrimSpace(rec.Body.String()) != "" || hn.store.searchCalls() != 2 {
		t.Errorf("a too-short query = %d %q, searches %d", rec.Code, rec.Body.String(), hn.store.searchCalls())
	}
}

func TestMembersRateLimitAndStoreFailureAreEmptyFragments(t *testing.T) {
	hn := newHarness(t)
	for i := 0; i < memberSearchLimit; i++ {
		if rec := hn.do(req{method: "GET", path: "/members?q=al"}); rec.Code != 200 {
			t.Fatalf("search %d = %d", i, rec.Code)
		}
	}
	rec := hn.do(req{method: "GET", path: "/members?q=al"})
	if rec.Code != 429 || rec.Header().Get("Retry-After") == "" || rec.Header().Get("X-App-Fragment") != "1" || rec.Header().Get("HX-Retarget") != "" || strings.TrimSpace(rec.Body.String()) != "" {
		t.Fatalf("429 = %d, headers %v, body %q", rec.Code, rec.Header(), rec.Body.String())
	}
	fail := newHarness(t)
	fail.store.failSearchMembers = errBoom
	rec = fail.do(req{method: "GET", path: "/members?q=al", header: map[string]string{"HX-Request": "true"}})
	if rec.Code != 500 || rec.Header().Get("X-App-Fragment") != "1" || rec.Header().Get("HX-Retarget") != "" || strings.TrimSpace(rec.Body.String()) != "" {
		t.Fatalf("500 = %d, headers %v, body %q", rec.Code, rec.Header(), rec.Body.String())
	}
}
