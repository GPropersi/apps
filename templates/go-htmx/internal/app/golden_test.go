package app

import (
	"bytes"
	"context"
	"encoding/json"
	"flag"
	"fmt"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"testing"

	"github.com/a-h/templ"

	"github.com/gpropersi/apps/apps/tmplgohtmx/internal/app/views"
)

// The golden test renders every notes/task/members fragment from a fixed input table (testdata/golden/inputs.json) and
// compares the bytes with the committed testdata/golden/<name>.html files, so a changed .templ view with stale goldens
// fails. It rewrites the goldens ONLY when run with -update-golden (default false; test_go.sh never passes it), and it
// never creates the directory or inputs.json: a missing one fails the test. The flask template carries byte-identical
// copies of the goldens (check-template-copies.sh) and renders its Jinja fragments against them.
//
// An owner who edits a .templ view regenerates the goldens with:
//
//	go test ./internal/app -run TestGoldenFragments -update-golden
var updateGolden = flag.Bool("update-golden", false, "rewrite testdata/golden/*.html from the current views (never set by test_go.sh)")

const goldenDir = "testdata/golden"

type goldenSection struct {
	Notes      []views.NoteView `json:"notes"`
	ListError  bool             `json:"list_error"`
	Value      string           `json:"value"`
	FieldError bool             `json:"field_error"`
	Autofocus  bool             `json:"autofocus"`
	AddAlert   string           `json:"add_alert"`
}

type goldenTask struct {
	Queued bool   `json:"queued"`
	Alert  string `json:"alert"`
}

type goldenFixture struct {
	Name          string           `json:"name"`
	View          string           `json:"view"`
	Section       goldenSection    `json:"section"`
	TaskSection   goldenTask       `json:"task_section"`
	Notes         []views.NoteView `json:"notes"`
	ListError     bool             `json:"list_error"`
	Value         string           `json:"value"`
	Invalid       bool             `json:"invalid"`
	Autofocus     bool             `json:"autofocus"`
	DataFocus     bool             `json:"data_focus"`
	OOB           bool             `json:"oob"`
	Message       string           `json:"message"`
	Status        string           `json:"status"`
	StatusCounter uint64           `json:"status_counter"`
	Task          bool             `json:"task"`
	Emails        []string         `json:"emails"`
}

// statusFor is the status text a handler would pass: the base message through a fresh Server's statusText with its
// render counter at the fixture's state (so the U+200B alternation is the real one). An empty status stays empty.
func (f goldenFixture) statusFor() string {
	if f.Status == "" {
		return ""
	}
	s := &Server{}
	s.statusRenders.n.Store(f.StatusCounter)
	return s.statusText(f.Status)
}

func (f goldenFixture) component() (templ.Component, error) {
	switch f.View {
	case "Notes":
		return views.Notes(views.NotesSection{
			Notes: f.Section.Notes, ListError: f.Section.ListError, Value: f.Section.Value,
			FieldError: f.Section.FieldError, Autofocus: f.Section.Autofocus, AddAlert: f.Section.AddAlert,
		}), nil
	case "AddAlertFragment":
		return views.AddAlertFragment(f.Message), nil
	case "NoteInput":
		return views.NoteInput(f.Value, f.Invalid, f.Autofocus, f.DataFocus, f.OOB), nil
	case "NoteMessage":
		return views.NoteMessage(f.Invalid), nil
	case "AddStatusContent":
		return views.AddStatusContent(f.statusFor()), nil
	case "AddStatusOOB":
		return views.AddStatusOOB(f.statusFor()), nil
	case "NotesRegion":
		return views.NotesRegion(f.Notes, f.ListError), nil
	case "NoteAdded":
		return views.NoteAdded(f.Notes, f.ListError, f.statusFor()), nil
	case "NotesRefreshed":
		return views.NotesRefreshed(f.Notes, f.ListError, f.statusFor(), f.Task), nil
	case "NoteFieldErrorFragment":
		return views.NoteFieldErrorFragment(f.Value), nil
	case "Task":
		return views.Task(views.TaskSection{Queued: f.TaskSection.Queued, Status: f.statusFor(), Alert: f.TaskSection.Alert}), nil
	case "TaskAlertFragment":
		return views.TaskAlertFragment(f.Message), nil
	case "TaskStatusContent":
		return views.TaskStatusContent(f.statusFor()), nil
	case "TaskStatusOOB":
		return views.TaskStatusOOB(f.statusFor()), nil
	case "RefreshNotesButton":
		return views.RefreshNotesButton(), nil
	case "TaskQueued":
		return views.TaskQueued(f.statusFor()), nil
	case "MemberOptions":
		return views.MemberOptions(f.Emails), nil
	}
	return nil, fmt.Errorf("unknown view %q", f.View)
}

func loadGoldenFixtures(t *testing.T) []goldenFixture {
	t.Helper()
	raw, err := os.ReadFile(filepath.Join(goldenDir, "inputs.json"))
	if err != nil {
		t.Fatalf("the golden input table is missing (the test never creates it): %v", err)
	}
	var table struct {
		Fixtures []goldenFixture `json:"fixtures"`
	}
	dec := json.NewDecoder(bytes.NewReader(raw))
	dec.DisallowUnknownFields()
	if err := dec.Decode(&table); err != nil {
		t.Fatalf("inputs.json: %v", err)
	}
	if len(table.Fixtures) == 0 {
		t.Fatal("inputs.json has no fixtures")
	}
	return table.Fixtures
}

func TestGoldenFragments(t *testing.T) {
	if info, err := os.Stat(goldenDir); err != nil || !info.IsDir() {
		t.Fatalf("the golden directory %s is missing (the test never creates it): %v", goldenDir, err)
	}
	fixtures := loadGoldenFixtures(t)
	names := map[string]bool{}
	for _, f := range fixtures {
		if f.Name == "" || strings.ContainsAny(f.Name, `/\.`) || names[f.Name] {
			t.Fatalf("fixture name %q is empty, has a path character or repeats", f.Name)
		}
		names[f.Name] = true
		comp, err := f.component()
		if err != nil {
			t.Fatalf("%s: %v", f.Name, err)
		}
		var got bytes.Buffer
		if err := comp.Render(context.Background(), &got); err != nil {
			t.Fatalf("%s: render: %v", f.Name, err)
		}
		path := filepath.Join(goldenDir, f.Name+".html")
		if *updateGolden {
			if err := os.WriteFile(path, got.Bytes(), 0o644); err != nil {
				t.Fatalf("%s: %v", f.Name, err)
			}
			continue
		}
		want, err := os.ReadFile(path)
		if err != nil {
			t.Errorf("%s: golden file missing (regenerate with -update-golden after reviewing the view): %v", f.Name, err)
			continue
		}
		if !bytes.Equal(got.Bytes(), want) {
			t.Errorf("%s: the rendered view differs from %s (regenerate with -update-golden if the change is intended)\n got: %q\nwant: %q", f.Name, path, got.String(), string(want))
		}
	}
	// A golden with no fixture is stale: the table and the directory must list the same names.
	entries, err := os.ReadDir(goldenDir)
	if err != nil {
		t.Fatal(err)
	}
	var orphans []string
	for _, e := range entries {
		if n, ok := strings.CutSuffix(e.Name(), ".html"); ok && !names[n] {
			orphans = append(orphans, e.Name())
		}
	}
	sort.Strings(orphans)
	if len(orphans) > 0 {
		t.Errorf("goldens without a fixture in inputs.json: %v", orphans)
	}
}

// The test above must never write without the flag: this guards the default.
func TestGoldenUpdateFlagDefaultsToFalse(t *testing.T) {
	if f := flag.Lookup("update-golden"); f == nil || f.DefValue != "false" {
		t.Fatal("the update-golden flag must exist and default to false")
	}
}
