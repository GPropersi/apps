package app

import (
	"context"
	"encoding/json"
	"reflect"
	"slices"
	"sort"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/jackc/pgx/v5/pgtype"

	"github.com/gpropersi/apps/apps/trips/internal/app/db"
)

// allExcept is allPrivateCategories without c, in order.
func allExcept(c privateCategory) []privateCategory {
	out := []privateCategory{}
	for _, k := range allPrivateCategories {
		if k != c {
			out = append(out, k)
		}
	}
	return out
}

func setOfCategories(cs []privateCategory) map[privateCategory]bool {
	m := map[privateCategory]bool{}
	for _, c := range cs {
		m[c] = true
	}
	return m
}

type leakCase struct {
	name string
	opts exportOptions
	want []privateCategory // the expected Excluded list, in allPrivateCategories order
}

func leakCases() []leakCase {
	cases := []leakCase{
		{"download default", exportOptions{Profile: profileDownload}, allPrivateCategories},
		{"copy", exportOptions{Profile: profileCopy}, []privateCategory{catConfirmationNumbers, catCosts}},
		{"copy without names", exportOptions{Profile: profileCopy, Exclude: []privateCategory{catPeoplesNames}},
			[]privateCategory{catConfirmationNumbers, catCosts, catPeoplesNames}},
	}
	for _, c := range allPrivateCategories {
		cases = append(cases, leakCase{"download with " + string(c), exportOptions{Profile: profileDownload, Include: []privateCategory{c}}, allExcept(c)})
	}
	// The pair the assignee-name sentinel depends on: to-dos and people's names both kept.
	cases = append(cases, leakCase{"download with todos and peoples_names",
		exportOptions{Profile: profileDownload, Include: []privateCategory{catTodos, catPeoplesNames}},
		slices.DeleteFunc(slices.Clone(allPrivateCategories), func(c privateCategory) bool { return c == catTodos || c == catPeoplesNames })})
	return cases
}

func TestExportLeaksNoExcludedSentinel(t *testing.T) {
	for _, c := range leakCases() {
		t.Run(c.name, func(t *testing.T) {
			hn := newHarness(t)
			tripID, sentinels := seedSentinelTrip(t, hn.store)
			got := mustExport(t, hn.srv.Items, pOwner, tripID, c.opts)
			assertNoLeak(t, got, sentinels, setOfCategories(c.want))
			if got.Profile != c.opts.Profile || !reflect.DeepEqual(got.Excluded, c.want) {
				t.Errorf("profile %q excluded %v, want %q and %v", got.Profile, got.Excluded, c.opts.Profile, c.want)
			}
			assertIDsAndVersions(t, hn.store, tripID, got)
			if len(got.Ideas) != 1 {
				t.Fatalf("export has %d ideas, want the one seeded", len(got.Ideas))
			}
			if c.opts.Profile == profileCopy {
				wantName := setOfCategories(c.want)[catPeoplesNames]
				if (got.Ideas[0].AuthorName == "") != wantName {
					t.Errorf("idea AuthorName = %q with names excluded = %v", got.Ideas[0].AuthorName, wantName)
				}
			}
			assertTodoSection(t, got, setOfCategories(c.want), hn.store.personSettings[pOwner].DisplayName)
		})
	}
}

// assertTodoSection checks the to-do section against the excluded categories: always present and never null, empty when
// todos is left out, otherwise the one seeded to-do with an assignee list that is [] exactly when the names are left out
// (and never null or holding a blank entry).
func assertTodoSection(t *testing.T, got tripExport, excluded map[privateCategory]bool, want string) {
	t.Helper()
	buf, err := json.Marshal(got)
	if err != nil {
		t.Fatal(err)
	}
	text := string(buf)
	if strings.Contains(text, `"todos":null`) || strings.Contains(text, `"assignees":null`) {
		t.Errorf("a to-do list encodes as null: %s", text)
	}
	if excluded[catTodos] {
		if !strings.Contains(text, `"todos":[]`) || len(got.Todos) != 0 {
			t.Errorf("todos excluded but the section is %+v", got.Todos)
		}
		return
	}
	if len(got.Todos) != 1 {
		t.Fatalf("export has %d to-dos, want the one seeded", len(got.Todos))
	}
	names := got.Todos[0].Assignees
	if excluded[catPeoplesNames] {
		if len(names) != 0 || !strings.Contains(text, `"assignees":[]`) {
			t.Errorf("names excluded but assignees = %#v", names)
		}
		return
	}
	if len(names) != 1 || names[0] != want {
		t.Errorf("assignees = %#v, want the owner's display name %q", names, want)
	}
}

// assertIDsAndVersions checks that every stored record of the trip is exported with its id and version.
func assertIDsAndVersions(t *testing.T, st *fakeStore, tripID int64, got tripExport) {
	t.Helper()
	have := map[string]int64{}
	have["trip"+itoa(got.Trip.ID)] = got.Trip.Version
	for _, r := range got.Types {
		have["type"+itoa(r.ID)] = r.Version
	}
	for _, r := range got.Items {
		have["item"+itoa(r.ID)] = r.Version
	}
	for _, r := range got.Ideas {
		have["idea"+itoa(r.ID)] = r.Version
	}
	for _, r := range got.Choices {
		have["choice"+itoa(r.ID)] = r.Version
	}
	for _, r := range got.Todos {
		have["todo"+itoa(r.ID)] = 0 // the export carries the id; a to-do's version is not exported
	}
	want := map[string]int64{}
	for _, r := range st.tripRows() {
		if r.ID == tripID {
			want["trip"+itoa(r.ID)] = r.Version
		}
	}
	for _, r := range st.customTypeRows() {
		want["type"+itoa(r.ID)] = r.Version
	}
	for _, r := range st.itemRows() {
		want["item"+itoa(r.ID)] = r.Version
	}
	for _, r := range st.ideaRows() {
		want["idea"+itoa(r.ID)] = r.Version
	}
	for _, r := range st.choiceRows() {
		want["choice"+itoa(r.ID)] = r.Version
	}
	todosLeftOut := slices.Contains(got.Excluded, catTodos) // the section is then empty by design
	for _, r := range st.todoRows() {
		if r.TripID == tripID && !todosLeftOut {
			want["todo"+itoa(r.ID)] = 0
		}
	}
	if !reflect.DeepEqual(have, want) {
		t.Errorf("exported ids and versions = %v, want %v", have, want)
	}
}

func itoa(n int64) string { return strconv.FormatInt(n, 10) }

// TestExportCarriesNoExtraData checks the JSON keys against an allow-list and that no email, mark or marking member's name
// appears, even with every category included.
func TestExportCarriesNoExtraData(t *testing.T) {
	hn := newHarness(t)
	st := hn.store
	tripID, sentinels := seedSentinelTrip(t, st)
	const markerName = "zqxMarkerNamezqx"
	seedDisplayName(st, pViewer, markerName)
	item, idea := st.itemRows()[0].ID, st.ideaRows()[0].ID
	seedMarkOn(st, tripID, pViewer, item, 0)
	seedMarkOn(st, tripID, pViewer, 0, idea)
	// The to-do is done, ticked by the viewer, and also assigned to a member with no display name: none of that may show
	// beyond the name (an email's local part stands in for a missing name, never the address).
	ctx := context.Background()
	todo := st.todoRows()[0]
	const tickOp = "zqxtickopzqx"
	doneAt := time.Date(2031, 2, 3, 4, 5, 6, 0, time.UTC)
	if _, err := st.SetTodoDone(ctx, db.SetTodoDoneParams{ID: todo.ID, TripID: tripID, Done: true, DoneBy: textOf(pViewer),
		DoneAt: pgtype.Timestamptz{Time: doneAt, Valid: true}}); err != nil {
		t.Fatal(err)
	}
	if err := st.InsertTodoTick(ctx, db.InsertTodoTickParams{TripID: tripID, TodoID: todo.ID, Email: pViewer, OpID: tickOp,
		WantDone: true, At: pgtype.Timestamptz{Time: doneAt, Valid: true}, Applied: true, Done: true}); err != nil {
		t.Fatal(err)
	}
	if err := st.InsertTodoAssignee(ctx, db.InsertTodoAssigneeParams{TodoID: todo.ID, TripID: tripID, Email: pOdd}); err != nil {
		t.Fatal(err)
	}
	got := mustExport(t, hn.srv.Items, pOwner, tripID, allCategoriesIncluded)
	assertNoLeak(t, got, sentinels, map[privateCategory]bool{})

	buf, err := json.Marshal(got)
	if err == nil {
		for _, leaked := range []string{tickOp, "2031", `"done"`, "done_by", "done_at"} {
			if strings.Contains(string(buf), leaked) {
				t.Errorf("to-do completion data %q is in the export", leaked)
			}
		}
	}
	if err != nil {
		t.Fatal(err)
	}
	text := string(buf)
	if strings.Contains(text, markerName) {
		t.Errorf("the marking member's display name is in the export")
	}
	for _, email := range []string{pOwner, pEditor, pViewer, pStranger, pOdd} {
		if strings.Contains(text, email) {
			t.Errorf("member %q is in the export", email)
		}
	}
	if strings.Contains(text, "@") {
		t.Errorf("an email address is in the export: %s", text)
	}
	var top map[string]any
	if err := json.Unmarshal(buf, &top); err != nil {
		t.Fatal(err)
	}
	wantKeys := map[string][]string{
		"":      {"profile", "excluded", "trip", "types", "items", "ideas", "choices", "todos"},
		"trip":  {"id", "name", "start_date", "end_date", "time_zone", "version"},
		"types": {"id", "name", "icon", "tint", "version"},
		"items": {"id", "type", "custom_type_id", "title", "start_date", "start_time", "slot", "time_zone", "end_date", "end_time",
			"end_time_zone", "confirmation_number", "address", "link", "cost", "notes", "version"},
		"ideas":   {"id", "type", "custom_type_id", "title", "note", "item_id", "day", "author_name", "version"},
		"choices": {"id", "version", "item_ids"},
		"todos":   {"id", "item_id", "title", "start_date", "due_date", "cadence", "cadence_days", "assignees"},
	}
	sameKeys(t, "top level", top, wantKeys[""])
	sameKeys(t, "trip", top["trip"].(map[string]any), wantKeys["trip"])
	for _, section := range []string{"types", "items", "ideas", "choices", "todos"} {
		records := top[section].([]any)
		if len(records) == 0 {
			t.Errorf("section %s has no record", section)
		}
		for _, r := range records {
			sameKeys(t, section, r.(map[string]any), wantKeys[section])
		}
	}
}

func sameKeys(t *testing.T, label string, m map[string]any, want []string) {
	t.Helper()
	got := make([]string, 0, len(m))
	for k := range m {
		got = append(got, k)
	}
	sort.Strings(got)
	w := append([]string(nil), want...)
	sort.Strings(w)
	if !reflect.DeepEqual(got, w) {
		t.Errorf("%s keys = %v, want %v", label, got, w)
	}
}
