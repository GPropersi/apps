package app

import (
	"reflect"
	"sort"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/jackc/pgx/v5/pgtype"

	"github.com/gpropersi/apps/apps/trips/internal/app/db"
)

// ---- helpers shared by the export tests ------------------------------------------------------------------------------------

// containerElem returns the struct type of a container field: a struct, a pointer to a struct or a slice of structs.
func containerElem(t reflect.Type) (reflect.Type, bool) {
	switch {
	case t.Kind() == reflect.Struct:
		return t, true
	case t.Kind() == reflect.Ptr && t.Elem().Kind() == reflect.Struct:
		return t.Elem(), true
	case t.Kind() == reflect.Slice && t.Elem().Kind() == reflect.Struct:
		return t.Elem(), true
	}
	return nil, false
}

func validExportClass(tag string) bool {
	return tag == string(classContent) || tag == string(classStructural) || isKnownCategory(privateCategory(tag))
}

// classTagProblems walks a struct type and names every leaf field whose class tag is missing, never or unknown.
// An untagged container is walked; a tagged one is a leaf and its tag is validated. skip names top-level fields to leave out.
func classTagProblems(t reflect.Type, skip map[string]bool) []string {
	var out []string
	for i := 0; i < t.NumField(); i++ {
		sf := t.Field(i)
		if !sf.IsExported() || skip[sf.Name] {
			continue
		}
		name := t.Name() + "." + sf.Name
		tag, has := sf.Tag.Lookup("class")
		if elem, ok := containerElem(sf.Type); ok && (!has || tag == "") {
			out = append(out, classTagProblems(elem, nil)...)
			continue
		}
		switch {
		case !has:
			out = append(out, name+" has no class tag")
		case !validExportClass(tag):
			out = append(out, name+" has class tag "+strconv.Quote(tag)+", not content, structural or a private category")
		}
	}
	return out
}

// exportStructsByDB maps each trip struct name to the export struct that carries it.
var exportStructsByDB = map[string]reflect.Type{
	"Trip":         reflect.TypeOf(exportTrip{}),
	"Item":         reflect.TypeOf(exportItem{}),
	"CustomType":   reflect.TypeOf(exportType{}),
	"Idea":         reflect.TypeOf(exportIdea{}),
	"Choice":       reflect.TypeOf(exportChoice{}),
	"ChoiceOption": reflect.TypeOf(exportChoice{}),
	"Todo":         reflect.TypeOf(exportTodo{}),
	"TodoAssignee": reflect.TypeOf(exportTodo{}),
}

// exportFieldExceptions names every non-never stored field with no same-named export field, with its reason.
var exportFieldExceptions = map[string]string{
	"CustomType.TripID":     "the trip is the export's own root",
	"Item.TripID":           "the trip is the export's own root",
	"Idea.TripID":           "the trip is the export's own root",
	"Choice.TripID":         "the trip is the export's own root",
	"ChoiceOption.ItemID":   "carried as exportChoice.ItemIDs",
	"ChoiceOption.ChoiceID": "carried by the choice record the item ids sit in",
	"ChoiceOption.TripID":   "the trip is the export's own root",
	"Todo.TripID":           "the trip is the export's own root",
	"Todo.Version":          "a to-do is never edited through an export, so its version is not carried",
	"TodoAssignee.TodoID":   "carried by the to-do record the assignee names sit in",
	"TodoAssignee.TripID":   "the trip is the export's own root",
}

// parityProblems reports every non-never stored field that has neither a same-named export field nor an exception with a
// reason, and every exception that matches no such field.
func parityProblems(classes map[string]fieldClass, exports map[string]reflect.Type, exceptions map[string]string) []string {
	var out []string
	missing := map[string]bool{}
	for key, class := range classes {
		if class == classNever {
			continue
		}
		structName, field, _ := strings.Cut(key, ".")
		et, ok := exports[structName]
		if ok {
			if _, has := et.FieldByName(field); has {
				continue
			}
		}
		missing[key] = true
		if reason, excepted := exceptions[key]; !excepted {
			out = append(out, key+" has no export field and no exception")
		} else if reason == "" {
			out = append(out, "exception "+key+" has no reason")
		}
	}
	for key := range exceptions {
		if !missing[key] {
			out = append(out, "exception "+key+" matches no stored field that lacks an export field")
		}
	}
	sort.Strings(out)
	return out
}

// mirrorClassProblems reports every leaf of export struct exp whose same-named db field has another class.
func mirrorClassProblems(exp reflect.Type, dbStruct string, classes map[string]fieldClass) []string {
	var out []string
	for i := 0; i < exp.NumField(); i++ {
		sf := exp.Field(i)
		want, ok := classes[dbStruct+"."+sf.Name]
		if !ok {
			continue
		}
		if tag := sf.Tag.Get("class"); tag != string(want) {
			out = append(out, exp.Name()+"."+sf.Name+" is "+strconv.Quote(tag)+" but "+dbStruct+"."+sf.Name+" is "+strconv.Quote(string(want)))
		}
	}
	return out
}

// ---- class tags ------------------------------------------------------------------------------------------------------------

func TestExportLeafFieldsCarryAValidClass(t *testing.T) {
	if got := classTagProblems(reflect.TypeOf(tripExport{}), exportMetadataFields); len(got) != 0 {
		t.Fatalf("class tag problems: %v", got)
	}
}

func TestClassTagProblemsNamesBadAndMissingTags(t *testing.T) {
	type inner struct {
		Deep string `class:"never"`
	}
	type probe struct {
		Good    string `class:"content"`
		Private string `class:"costs"`
		Never   string `class:"never"`
		Missing string
		Unknown string `class:"bogus"`
		Sub     inner
		List    []inner
		Skipped string
	}
	got := strings.Join(classTagProblems(reflect.TypeOf(probe{}), map[string]bool{"Skipped": true}), "|")
	for _, want := range []string{"probe.Never has class tag", "probe.Missing has no class tag", "probe.Unknown has class tag", "inner.Deep has class tag"} {
		if !strings.Contains(got, want) {
			t.Errorf("problems %q do not name %q", got, want)
		}
	}
	if strings.Contains(got, "Good") || strings.Contains(got, "Private") || strings.Contains(got, "Skipped") || strings.Contains(got, "probe.Sub") {
		t.Errorf("problems %q name a good, skipped or container field", got)
	}
}

func TestExportFieldsKeepTheClassOfTheirStoredField(t *testing.T) {
	for dbStruct, exp := range exportStructsByDB {
		if got := mirrorClassProblems(exp, dbStruct, dbFieldClasses); len(got) != 0 {
			t.Errorf("%s: %v", dbStruct, got)
		}
	}
	sf, ok := reflect.TypeOf(exportIdea{}).FieldByName("AuthorName")
	if !ok || sf.Tag.Get("class") != string(catPeoplesNames) {
		t.Errorf("exportIdea.AuthorName = %v (found %v), want class %q", sf.Tag, ok, catPeoplesNames)
	}
}

func TestMirrorClassProblemsNamesADifferentClass(t *testing.T) {
	type probe struct {
		Cost  string `class:"content"`
		Title string `class:"content"`
		Extra string `class:"content"`
	}
	classes := map[string]fieldClass{"Item.Cost": fieldClass(catCosts), "Item.Title": classContent}
	got := strings.Join(mirrorClassProblems(reflect.TypeOf(probe{}), "Item", classes), "|")
	if !strings.Contains(got, "probe.Cost") || strings.Contains(got, "Title") || strings.Contains(got, "Extra") {
		t.Errorf("problems = %q", got)
	}
}

// ---- parity ----------------------------------------------------------------------------------------------------------------

func TestEveryStoredFieldIsExportedOrExcepted(t *testing.T) {
	if got := parityProblems(dbFieldClasses, exportStructsByDB, exportFieldExceptions); len(got) != 0 {
		t.Fatalf("parity problems: %v", got)
	}
}

func TestParityProblemsNamesAMissingFieldAndAStaleException(t *testing.T) {
	type expItem struct {
		Title string
	}
	exports := map[string]reflect.Type{"Item": reflect.TypeOf(expItem{})}
	classes := map[string]fieldClass{"Item.Title": classContent, "Item.Cost": fieldClass(catCosts), "Item.CreatedAt": classNever}
	got := strings.Join(parityProblems(classes, exports, map[string]string{}), "|")
	if !strings.Contains(got, "Item.Cost has no export field and no exception") || strings.Contains(got, "CreatedAt") || strings.Contains(got, "Item.Title") {
		t.Errorf("missing-field problems = %q", got)
	}
	got = strings.Join(parityProblems(classes, exports, map[string]string{"Item.Cost": "carried elsewhere", "Item.Title": "stale"}), "|")
	if strings.Contains(got, "Item.Cost") || !strings.Contains(got, "exception Item.Title matches no stored field") {
		t.Errorf("stale-exception problems = %q", got)
	}
	got = strings.Join(parityProblems(classes, exports, map[string]string{"Item.Cost": ""}), "|")
	if !strings.Contains(got, "exception Item.Cost has no reason") {
		t.Errorf("empty-reason problems = %q", got)
	}
}

// ---- zero leaves -----------------------------------------------------------------------------------------------------------

type leafState struct {
	seen, nonzero map[string]bool
	empty         []string
}

// walkLeaves records every leaf of the record structs reachable from v (skipping the top-level names in skip): whether it
// is the zero value in every record, and every section (slice of structs) with no record.
func walkLeaves(v reflect.Value, skip map[string]bool, st *leafState) {
	t := v.Type()
	for i := 0; i < t.NumField(); i++ {
		sf := t.Field(i)
		if !sf.IsExported() || skip[sf.Name] {
			continue
		}
		f := v.Field(i)
		name := t.Name() + "." + sf.Name
		switch {
		case f.Kind() == reflect.Struct:
			walkLeaves(f, nil, st)
		case f.Kind() == reflect.Ptr && f.Type().Elem().Kind() == reflect.Struct:
			if !f.IsNil() {
				walkLeaves(f.Elem(), nil, st)
			}
		case f.Kind() == reflect.Slice && f.Type().Elem().Kind() == reflect.Struct:
			if f.Len() == 0 {
				st.empty = append(st.empty, name)
			}
			for j := 0; j < f.Len(); j++ {
				walkLeaves(f.Index(j), nil, st)
			}
		default:
			st.seen[name] = true
			if !f.IsZero() {
				st.nonzero[name] = true
			}
		}
	}
}

// zeroLeafProblems names every leaf that is zero in every record (unless excepted with a reason), every section with no
// record and every stale exception. v is a struct value; skip names its top-level fields to leave out.
func zeroLeafProblems(v any, skip map[string]bool, exceptions map[string]string) []string {
	st := &leafState{seen: map[string]bool{}, nonzero: map[string]bool{}}
	walkLeaves(reflect.ValueOf(v), skip, st)
	var out []string
	for name := range st.seen {
		if _, excepted := exceptions[name]; !st.nonzero[name] && !excepted {
			out = append(out, name+" is the zero value in every record")
		}
	}
	for _, name := range st.empty {
		out = append(out, "section "+name+" has no record")
	}
	for name, reason := range exceptions {
		if !st.seen[name] || st.nonzero[name] {
			out = append(out, "exception "+name+" is stale: the leaf is missing or not zero in every record")
		} else if reason == "" {
			out = append(out, "exception "+name+" has no reason")
		}
	}
	sort.Strings(out)
	return out
}

func TestZeroLeafProblemsNamesAZeroLeafAnEmptySectionAndAStaleException(t *testing.T) {
	type rec struct {
		A string
		B string
	}
	type outer struct {
		Meta  string
		Recs  []rec
		Empty []rec
	}
	v := outer{Meta: "", Recs: []rec{{A: "x"}, {A: ""}}}
	got := strings.Join(zeroLeafProblems(v, map[string]bool{"Meta": true}, nil), "|")
	if !strings.Contains(got, "rec.B is the zero value in every record") || strings.Contains(got, "rec.A") || strings.Contains(got, "Meta") {
		t.Errorf("zero-leaf problems = %q", got)
	}
	if !strings.Contains(got, "section outer.Empty has no record") {
		t.Errorf("empty-section problems = %q", got)
	}
	got = strings.Join(zeroLeafProblems(v, map[string]bool{"Meta": true}, map[string]string{"rec.B": "always empty", "rec.A": "wrong"}), "|")
	if strings.Contains(got, "rec.B is the zero") || !strings.Contains(got, "exception rec.A is stale") {
		t.Errorf("exception problems = %q", got)
	}
}

// ---- redact ----------------------------------------------------------------------------------------------------------------

type redactSub struct {
	Cost string `class:"costs"`
	Keep string `class:"content"`
}

type redactProbe struct {
	Keep    string `class:"content"`
	ID      int64  `class:"structural"`
	Cost    string `class:"costs"`
	Note    string `class:"notes"`
	Never   string `class:"never"`
	Unknown string `class:"bogus"`
	Bare    string
	PtrCost *string `class:"costs"`
	IDs     []int64 `class:"structural"`
	Sub     redactSub
	SubPtr  *redactSub
	List    []redactSub
}

func newRedactProbe() redactProbe {
	cost := "9"
	return redactProbe{Keep: "k", ID: 7, Cost: "c", Note: "n", Never: "v", Unknown: "u", Bare: "b", PtrCost: &cost, IDs: []int64{1, 2},
		Sub: redactSub{Cost: "c", Keep: "k"}, SubPtr: &redactSub{Cost: "c", Keep: "k"}, List: []redactSub{{Cost: "c", Keep: "k"}, {Cost: "c2", Keep: "k2"}}}
}

func TestRedactZeroesExcludedNeverUnknownAndUntaggedLeaves(t *testing.T) {
	p := newRedactProbe()
	redact(&p, map[privateCategory]bool{catCosts: true})
	if p.Cost != "" || p.PtrCost != nil || p.Never != "" || p.Unknown != "" || p.Bare != "" {
		t.Errorf("excluded, never, unknown or bare leaf survived: %+v", p)
	}
	if p.Keep != "k" || p.ID != 7 || p.Note != "n" || len(p.IDs) != 2 {
		t.Errorf("a kept leaf was changed: %+v", p)
	}
	if p.Sub.Cost != "" || p.Sub.Keep != "k" || p.SubPtr.Cost != "" || p.SubPtr.Keep != "k" {
		t.Errorf("containers were not recursed into: %+v %+v", p.Sub, p.SubPtr)
	}
	if len(p.List) != 2 || p.List[0].Cost != "" || p.List[1].Cost != "" || p.List[0].Keep != "k" || p.List[1].Keep != "k2" {
		t.Errorf("a list of structs was not recursed into: %+v", p.List)
	}
}

func TestClassKeptFailsClosedOnAMissingOrBogusClass(t *testing.T) {
	for _, class := range []string{"", "bogus", "Costs", "never"} {
		if classKept(class, map[privateCategory]bool{}) {
			t.Errorf("class %q was kept with nothing excluded", class)
		}
	}
}

func TestRedactKeepsAnIncludedPrivateCategory(t *testing.T) {
	p := newRedactProbe()
	redact(&p, map[privateCategory]bool{catNotes: true})
	if p.Cost != "c" || p.Note != "" || p.Sub.Cost != "c" || p.List[1].Cost != "c2" {
		t.Errorf("redact touched a category that is not excluded, or missed one that is: %+v", p)
	}
}

func TestRedactPanicsOnANonPointer(t *testing.T) {
	p := newRedactProbe()
	defer func() {
		if recover() == nil {
			t.Errorf("redact of a non-pointer did not panic")
		}
		if p.Cost != "c" {
			t.Errorf("a non-pointer was modified")
		}
	}()
	redact(p, map[privateCategory]bool{catCosts: true})
}

func TestRedactTreatsATaggedContainerAsALeaf(t *testing.T) {
	type probe struct {
		When time.Time `class:"costs"`
		Free time.Time `class:"content"`
	}
	now := time.Date(2027, 1, 2, 3, 4, 5, 0, time.UTC)
	p := probe{When: now, Free: now}
	redact(&p, map[privateCategory]bool{catCosts: true})
	if !p.When.IsZero() || !p.Free.Equal(now) {
		t.Errorf("excluded: %+v", p)
	}
	p = probe{When: now, Free: now}
	redact(&p, map[privateCategory]bool{})
	if !p.When.Equal(now) || !p.Free.Equal(now) {
		t.Errorf("kept: %+v", p)
	}
}

func TestRedactExceptMetadataLeavesOnlyTheTwoNamedFields(t *testing.T) {
	type outer struct {
		Profile  exportProfile
		Excluded []privateCategory
		Further  []redactSub
		Loose    string
	}
	o := outer{Profile: profileDownload, Excluded: []privateCategory{catCosts}, Further: []redactSub{{Cost: "c", Keep: "k"}}, Loose: "l"}
	redactExceptMetadata(&o, map[privateCategory]bool{catCosts: true})
	if o.Profile != profileDownload || len(o.Excluded) != 1 || o.Excluded[0] != catCosts {
		t.Errorf("metadata was changed: %+v", o)
	}
	if o.Further[0].Cost != "" || o.Further[0].Keep != "k" || o.Loose != "" {
		t.Errorf("a further section was not redacted: %+v", o)
	}
}

func TestBuildExportNeverReturnsNilArrays(t *testing.T) {
	got := buildExport(db.Trip{}, nil, nil, nil, nil, nil, nil, nil)
	if got.Types == nil || got.Items == nil || got.Ideas == nil || got.Choices == nil || got.Todos == nil || got.Excluded == nil {
		t.Errorf("a nil array would encode as null: %+v", got)
	}
	withTodo := buildExport(db.Trip{}, nil, nil, nil, nil, nil, []db.Todo{{ID: 1}}, nil)
	if len(withTodo.Todos) != 1 || withTodo.Todos[0].Assignees == nil {
		t.Errorf("a to-do with no assignees must carry [] not null: %+v", withTodo.Todos)
	}
}

func TestFinishTodoExportKeepsEveryTodoListAsAnEmptyArray(t *testing.T) {
	todo := func() tripExport {
		return tripExport{Todos: []exportTodo{{ID: 1, Title: "t", Assignees: []string{"Ana"}}}}
	}
	// redacted the way Export does it, then finished
	cases := []struct {
		name     string
		excluded map[privateCategory]bool
		wantLen  int
		wantAss  int
	}{
		{"nothing excluded", map[privateCategory]bool{}, 1, 1},
		{"todos excluded", map[privateCategory]bool{catTodos: true}, 0, 0},
		{"names excluded", map[privateCategory]bool{catPeoplesNames: true}, 1, 0},
	}
	for _, c := range cases {
		out := todo()
		redactExceptMetadata(&out, c.excluded)
		finishTodoExport(&out, c.excluded)
		if out.Todos == nil || len(out.Todos) != c.wantLen {
			t.Errorf("%s: todos = %#v, want %d entries and not nil", c.name, out.Todos, c.wantLen)
			continue
		}
		if c.wantLen == 1 && (out.Todos[0].Assignees == nil || len(out.Todos[0].Assignees) != c.wantAss) {
			t.Errorf("%s: assignees = %#v, want %d entries and not nil", c.name, out.Todos[0].Assignees, c.wantAss)
		}
	}
}

func TestBuildExportTodosUsesDisplayNamesAndNeverAnEmail(t *testing.T) {
	due := pgtype.Date{Time: time.Date(2027, 5, 1, 0, 0, 0, 0, time.UTC), Valid: true}
	todos := []db.Todo{{ID: 7, Title: "Tickets", StartDate: due, DueDate: due, Cadence: "weekly", ItemID: pgtype.Int8{Int64: 3, Valid: true}, Done: true}}
	rows := []db.ListTodoAssigneesRow{
		{TodoID: 7, Email: "zed@example.test", Name: ""},
		{TodoID: 7, Email: "ana@example.test", Name: "Ana B."},
	}
	got := buildExportTodos(todos, rows)
	if len(got) != 1 || got[0].ItemID == nil || *got[0].ItemID != 3 || got[0].DueDate == nil || *got[0].DueDate != "2027-05-01" {
		t.Fatalf("todo = %+v", got)
	}
	if strings.Join(got[0].Assignees, "|") != "Ana B.|zed" {
		t.Errorf("assignees = %v, want Ana B.|zed (display name as typed, else the local part, never an address)", got[0].Assignees)
	}
}
