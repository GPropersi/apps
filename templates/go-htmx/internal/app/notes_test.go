package app

import (
	"net/http/httptest"
	"net/url"
	"regexp"
	"strings"
	"testing"

	"github.com/gpropersi/apps/apps/tmplgohtmx/internal/app/views"
)

const (
	emptyAlert = `<div id="add-alert" role="alert"></div>`
	fieldErr   = "Write something first (up to 200 characters)."
)

var (
	newNoteInputRe = regexp.MustCompile(`<input[^>]*id="newnote"[^>]*>`)
	hxAttrRe       = regexp.MustCompile(`<[^>]*\shx-(?:post|get)=[^>]*>`)
)

// addNote posts text as htmx (or as a plain form when hx is false).
func addNote(hn *harness, text string, hx bool) *httptest.ResponseRecorder {
	h := formHeaders(nil)
	if hx {
		h["HX-Request"] = "true"
	}
	return hn.do(formPost("text="+url.QueryEscape(text), h))
}

func TestHTMXAddReturnsRegionAndOOBResets(t *testing.T) {
	hn := newHarness(t)
	rec := addNote(hn, "buy <b>milk</b>", true)
	body := rec.Body.String()
	if rec.Code != 200 || rec.Header().Get("X-App-Fragment") != "1" || rec.Header().Get("HX-Retarget") != "" {
		t.Fatalf("add = %d, X-App-Fragment %q, HX-Retarget %q", rec.Code, rec.Header().Get("X-App-Fragment"), rec.Header().Get("HX-Retarget"))
	}
	if !strings.Contains(body, "buy &lt;b&gt;milk&lt;/b&gt;") || strings.Contains(body, "<b>") {
		t.Errorf("the new text is missing or unescaped: %s", body)
	}
	if in := newNoteInputRe.FindString(body); !strings.Contains(in, "autofocus") || !strings.Contains(in, `hx-swap-oob="true"`) || !strings.Contains(in, `value=""`) {
		t.Errorf("OOB #newnote = %q, want empty with autofocus", in)
	}
	if !strings.Contains(body, `id="newnote-msg" hx-swap-oob="innerHTML"`) || !strings.Contains(body, "Up to 200 characters.") {
		t.Error("the OOB hint is missing")
	}
	if !strings.Contains(body, `id="add-status" hx-swap-oob="innerHTML"`) || !strings.Contains(body, "Note added.") {
		t.Error("the OOB status is missing")
	}
	if !strings.Contains(body, `id="add-indicator"`) {
		t.Error("the status lost its indicator")
	}
	if hn.store.count() != 1 {
		t.Fatalf("notes = %d, want 1", hn.store.count())
	}
}

func TestStatusSuffixAlternatesPerServer(t *testing.T) {
	statusOf := func(hn *harness, text string) string {
		return regexp.MustCompile(`Note added\.[^<]*</p>`).FindString(addNote(hn, text, true).Body.String())
	}
	a, b := newHarness(t), newHarness(t)
	if got := statusOf(a, "one"); got != "Note added.</p>" {
		t.Errorf("first status = %q, want no suffix", got)
	}
	if got := statusOf(a, "two"); got != "Note added.​</p>" {
		t.Errorf("second status = %q, want U+200B", got)
	}
	if got := statusOf(a, "three"); got != "Note added.</p>" {
		t.Errorf("third status = %q, want no suffix", got)
	}
	if got := statusOf(b, "one"); got != "Note added.</p>" {
		t.Errorf("the counter is shared between Servers: %q", got)
	}
}

func TestStatusKeepsItsIndicatorAfterTwoAdds(t *testing.T) {
	hn := newHarness(t)
	addNote(hn, "one", true)
	if rec := addNote(hn, "two", true); !strings.Contains(rec.Body.String(), `<span class="htmx-indicator" id="add-indicator">`) {
		t.Error("the second add's status has no indicator")
	}
}

func TestNoJSAddRedirects(t *testing.T) {
	hn := newHarness(t)
	rec := addNote(hn, "plain", false)
	if rec.Code != 303 || rec.Header().Get("Location") != "/" || hn.store.count() != 1 {
		t.Fatalf("no-JS add = %d Location %q, notes %d", rec.Code, rec.Header().Get("Location"), hn.store.count())
	}
	if rec.Header().Get("HX-Retarget") != "" {
		t.Error("a no-JS reply carries htmx headers")
	}
}

func TestNoJSAddFailureIsAFullPage500WithTheAlert(t *testing.T) {
	hn := newHarness(t)
	hn.store.failItems = errBoom
	rec := addNote(hn, "plain", false)
	body := rec.Body.String()
	if rec.Code != 500 || !strings.Contains(body, "<html") || rec.Header().Get("HX-Retarget") != "" {
		t.Fatalf("no-JS 500 = %d, full page %v", rec.Code, strings.Contains(body, "<html"))
	}
	if !strings.Contains(body, `<div id="add-alert" role="alert"><div class="alert"><p>Something went wrong on our side. Try again in a minute.</p></div></div>`) {
		t.Error("the message is not in #add-alert")
	}
	if !strings.Contains(body, `id="notes-region"`) || !strings.Contains(body, `id="newnote"`) {
		t.Error("a failed add removed the form or the list")
	}
}

func TestHTMXAddFailureLandsInTheAlertRegion(t *testing.T) {
	hn := newHarness(t)
	hn.store.failItems = errBoom
	rec := addNote(hn, "x", true)
	if rec.Code != 500 || rec.Header().Get("HX-Retarget") != "#add-alert" || rec.Header().Get("HX-Reswap") != "innerHTML" || rec.Header().Get("X-App-Fragment") != "1" {
		t.Fatalf("htmx 500 = %d, headers %v", rec.Code, rec.Header())
	}
	if !strings.Contains(rec.Body.String(), "Something went wrong on our side. Try again in a minute.") {
		t.Error("the message is missing")
	}
}

func TestAddFormMarkup(t *testing.T) {
	body := getPage(t, nil, nil)
	for _, want := range []string{
		`method="post"`, `action="/notes"`, `data-alert="add-alert"`, `hx-post="/notes"`, `hx-target="#notes-region"`,
		`hx-swap="innerHTML"`, `hx-sync="#notes-region:queue last"`,
	} {
		if !strings.Contains(body, want) {
			t.Errorf("the add form lacks %s", want)
		}
	}
}

func TestHTMXFieldErrorIs422WithOnlyOOBElements(t *testing.T) {
	for name, text := range map[string]string{"empty": "   ", "201 runes": strings.Repeat("é", 201)} {
		hn := newHarness(t)
		rec := addNote(hn, text, true)
		body := rec.Body.String()
		if rec.Code != 422 || rec.Header().Get("HX-Retarget") != "#add-alert" || rec.Header().Get("HX-Reswap") != "innerHTML" || rec.Header().Get("X-App-Fragment") != "1" {
			t.Fatalf("%s = %d, headers %v", name, rec.Code, rec.Header())
		}
		in := newNoteInputRe.FindString(body)
		for _, want := range []string{`aria-invalid="true"`, "data-focus", `aria-describedby="newnote-msg"`, `hx-swap-oob="true"`} {
			if !strings.Contains(in, want) {
				t.Errorf("%s: OOB input lacks %s: %s", name, want, in)
			}
		}
		if strings.Contains(body, "add-alert") || strings.Contains(body, "notes-region") || strings.Contains(body, "<ul") {
			t.Errorf("%s: the body has main content or an alert region: %s", name, body)
		}
		if n := strings.Count(body, fieldErr); n != 1 {
			t.Errorf("%s: the error appears %d times, want once", name, n)
		}
		if hn.store.count() != 0 {
			t.Errorf("%s: a refused note was stored", name)
		}
	}
}

func TestNoJSFieldErrorIsAFullPage422KeepingTheValue(t *testing.T) {
	hn := newHarness(t)
	rec := addNote(hn, "  "+strings.Repeat("x", 201), false)
	body := rec.Body.String()
	if rec.Code != 422 || !strings.Contains(body, "<html") || rec.Header().Get("HX-Retarget") != "" {
		t.Fatalf("no-JS 422 = %d", rec.Code)
	}
	in := newNoteInputRe.FindString(body)
	if !strings.Contains(in, "autofocus") || !strings.Contains(in, `aria-invalid="true"`) || !strings.Contains(in, `value="  `+strings.Repeat("x", 201)+`"`) {
		t.Errorf("the input does not keep the value: %s", in)
	}
	if !strings.Contains(body, `<div id="newnote-msg"><p class="fielderr" id="newnote-err">`+fieldErr) {
		t.Error("the error is not in #newnote-msg")
	}
	if !strings.Contains(body, emptyAlert) {
		t.Error("#add-alert is not empty")
	}
}

func TestNotesListFragmentCarriesRefreshedStatus(t *testing.T) {
	hn := newHarness(t)
	addNote(hn, "kept", true)
	rec := hn.do(req{method: "GET", path: "/notes", header: map[string]string{"HX-Request": "true"}})
	body := rec.Body.String()
	if rec.Code != 200 || rec.Header().Get("X-App-Fragment") != "1" || !strings.Contains(body, "kept") {
		t.Fatalf("GET /notes = %d", rec.Code)
	}
	if !strings.Contains(body, `id="add-status" hx-swap-oob="innerHTML"`) || !strings.Contains(body, "Notes refreshed.") || !strings.Contains(body, `id="add-indicator"`) {
		t.Error("the refreshed status or its indicator is missing")
	}
	// The second render on this Server carries the U+200B suffix (one status render happened for the add).
	if !strings.Contains(body, "Notes refreshed.​</p>") {
		t.Error("the status did not alternate")
	}
}

func TestNotesListErrorRetargetsTheRegion(t *testing.T) {
	hn := newHarness(t)
	hn.store.failList = errBoom
	rec := hn.do(req{method: "GET", path: "/notes", header: map[string]string{"HX-Request": "true"}})
	if rec.Code != 500 || rec.Header().Get("HX-Retarget") != "#notes-region" || rec.Header().Get("HX-Reswap") != "innerHTML" || rec.Header().Get("X-App-Fragment") != "1" {
		t.Fatalf("list error = %d, headers %v", rec.Code, rec.Header())
	}
	if !strings.Contains(rec.Body.String(), "Couldn&#39;t load your notes.") && !strings.Contains(rec.Body.String(), "Couldn't load your notes.") {
		t.Error("the list-error alert is missing")
	}
}

// The plan is silent on a create that succeeds followed by a list read that fails. Decision: the note was stored, so the
// response is still the 200 "Note added." success (inputs reset, status), and #notes-region shows the list-error alert
// with Try again; the 500 shape is for a failed create only.
func TestHTMXAddThenListFailureIsStill200WithTheListError(t *testing.T) {
	hn := newHarness(t)
	hn.store.failList = errBoom
	rec := addNote(hn, "kept", true)
	body := rec.Body.String()
	if rec.Code != 200 || rec.Header().Get("HX-Retarget") != "" || rec.Header().Get("X-App-Fragment") != "1" {
		t.Fatalf("add + list failure = %d, headers %v", rec.Code, rec.Header())
	}
	if hn.store.count() != 1 {
		t.Fatalf("notes = %d, want the note stored", hn.store.count())
	}
	if !strings.Contains(body, "Note added.") || !strings.Contains(body, "Couldn't load your notes.") || !strings.Contains(body, `hx-get="/notes"`) {
		t.Errorf("want the success status and the list-error alert with Try again: %s", body)
	}
}

// A plain (non-htmx) GET /notes gets the bare fragment, with no htmx retarget headers.
func TestListErrorWithoutHXRequestHasNoRetargetHeaders(t *testing.T) {
	hn := newHarness(t)
	hn.store.failList = errBoom
	rec := hn.do(req{method: "GET", path: "/notes"})
	if rec.Code != 500 || rec.Header().Get("X-App-Fragment") != "1" || rec.Header().Get("HX-Retarget") != "" || rec.Header().Get("HX-Reswap") != "" {
		t.Fatalf("direct GET /notes failure = %d, headers %v", rec.Code, rec.Header())
	}
}

func TestVaryIsAppendedNotOverwritten(t *testing.T) {
	srv := newHarness(t).srv
	rec := httptest.NewRecorder()
	rec.Header().Set("Vary", "Origin")
	hr := httptest.NewRequest("GET", "/notes", nil)
	srv.writePage(rec, hr, 200, views.Page{})
	if got := strings.Join(rec.Header().Values("Vary"), ","); got != "Origin,HX-Request" {
		t.Errorf("Vary = %q, want Origin,HX-Request", got)
	}
}

func TestEveryHTMXTriggerSyncsItsRegionAndNamesAnAlert(t *testing.T) {
	hn := newHarness(t)
	hn.store.failList = errBoom
	pages := []string{getPage(t, nil, nil), hn.do(req{method: "GET", path: "/"}).Body.String()}
	for _, body := range pages {
		triggers := hxAttrRe.FindAllString(body, -1)
		if len(triggers) == 0 {
			t.Fatal("no hx-post or hx-get in the page")
		}
		for _, tag := range triggers {
			if strings.Contains(tag, "hx-disabled-elt") {
				t.Errorf("%s has hx-disabled-elt", tag)
			}
			if strings.Contains(tag, `hx-post="/tasks"`) { // the task section has its own sync (tasks_test.go)
				if !strings.Contains(tag, `hx-sync="this:drop"`) {
					t.Errorf("%s does not drop a second Run", tag)
				}
			} else if !strings.Contains(tag, `hx-sync="#notes-region:queue last"`) {
				t.Errorf("%s does not sync #notes-region with queue last", tag)
			}
			m := regexp.MustCompile(`data-alert="([^"]+)"`).FindStringSubmatch(tag)
			if m == nil || !strings.Contains(body, `id="`+m[1]+`"`) {
				t.Errorf("%s names no existing alert region", tag)
			}
		}
	}
	if len(hxAttrRe.FindAllString(pages[1], -1)) < 2 {
		t.Error("the list-error page has no Try again trigger")
	}
}

func TestListErrorStillRendersThePage(t *testing.T) {
	hn := newHarness(t)
	hn.store.failList = errBoom
	rec := hn.do(req{method: "GET", path: "/"})
	body := rec.Body.String()
	if rec.Code != 200 || !strings.Contains(body, "Couldn't load your notes.") || !strings.Contains(body, `hx-get="/notes"`) {
		t.Fatalf("GET / with a failing list = %d", rec.Code)
	}
}

func TestEmptyStateAndFirstPaintHaveNoPlaceholder(t *testing.T) {
	body := getPage(t, nil, nil)
	if !strings.Contains(body, "No notes yet. Add your first one above.") {
		t.Error("the empty-state copy is missing")
	}
	hn := newHarness(t)
	addNote(hn, "first paint", true)
	body = hn.do(req{method: "GET", path: "/"}).Body.String()
	if !strings.Contains(body, "first paint") || strings.Contains(strings.ToLower(body), "loading") {
		t.Error("the first paint lacks the note or shows a loading placeholder")
	}
	if !strings.Contains(body, `<ul class="items" aria-label="Notes">`) {
		t.Error("the notes list element is missing")
	}
}

func TestNoteTimesAreInTheScheduleZone(t *testing.T) {
	hn := newHarness(t)
	addNote(hn, "timed", true)
	body := hn.do(req{method: "GET", path: "/"}).Body.String()
	// The fake store stamps 2026-01-02 03:04:05 UTC.
	if !strings.Contains(body, `<time datetime="2026-01-02T03:04:05Z">Jan 1, 2026, 7:04 PM PST</time>`) {
		t.Errorf("the time is not rendered in America/Los_Angeles")
	}
}

func TestNoteTextValidation(t *testing.T) {
	for text, ok := range map[string]bool{"": false, "  \t ": false, "a": true, strings.Repeat("é", 200): true, strings.Repeat("é", 201): false, "a\x00b": false, " padded ": true} {
		if _, got := validNoteText(text); got != ok {
			t.Errorf("validNoteText(%q) = %v, want %v", text, got, ok)
		}
	}
	if text, _ := validNoteText("  padded "); text != "padded" {
		t.Errorf("text = %q, want it trimmed", text)
	}
}
