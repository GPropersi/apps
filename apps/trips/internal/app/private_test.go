package app

import (
	"errors"
	"go/ast"
	"go/parser"
	"go/token"
	"reflect"
	"sort"
	"strings"
	"testing"
)

func catSet(cs ...privateCategory) map[privateCategory]bool {
	m := map[privateCategory]bool{}
	for _, c := range cs {
		m[c] = true
	}
	return m
}

func TestExcludedCategories(t *testing.T) {
	cases := []struct {
		name    string
		p       exportProfile
		include []privateCategory
		exclude []privateCategory
		want    map[privateCategory]bool
		err     error
	}{
		{"download default", profileDownload, nil, nil, catSet(allPrivateCategories...), nil},
		{"copy default keeps names", profileCopy, nil, nil, catSet(catConfirmationNumbers, catCosts), nil},
		{"download include costs", profileDownload, []privateCategory{catCosts}, nil,
			catSet(catConfirmationNumbers, catExactAddresses, catNotes, catTodos, catPeoplesNames), nil},
		{"copy exclude names", profileCopy, nil, []privateCategory{catPeoplesNames},
			catSet(catConfirmationNumbers, catCosts, catPeoplesNames), nil},
		{"unknown profile", exportProfile("x"), nil, nil, nil, errUnknownProfile},
		{"unknown include", profileDownload, []privateCategory{"bogus"}, nil, nil, errUnknownCategory},
		{"unknown exclude with copy", profileCopy, nil, []privateCategory{"bogus"}, nil, errUnknownCategory},
		{"include with copy", profileCopy, []privateCategory{catCosts}, nil, nil, errIncludeNotAllowed},
		{"exclude other with copy", profileCopy, nil, []privateCategory{catCosts}, nil, errExcludeNotAllowed},
		{"exclude with download", profileDownload, nil, []privateCategory{catPeoplesNames}, nil, errExcludeNotAllowed},
		// ordering: unknown profile, then profile rules, then category validation
		{"unknown profile with bad include", exportProfile("x"), []privateCategory{"bogus"}, nil, nil, errUnknownProfile},
		{"unknown profile with bad exclude", exportProfile("x"), nil, []privateCategory{"bogus"}, nil, errUnknownProfile},
		{"empty profile", exportProfile(""), nil, nil, nil, errUnknownProfile},
		{"download exclude bogus", profileDownload, nil, []privateCategory{"bogus"}, nil, errExcludeNotAllowed},
		{"download exclude bogus and include bogus", profileDownload, []privateCategory{"bogus"}, []privateCategory{"bogus"}, nil, errExcludeNotAllowed},
		{"copy include bogus", profileCopy, []privateCategory{"bogus"}, nil, nil, errIncludeNotAllowed},
		{"copy exclude notes", profileCopy, nil, []privateCategory{catNotes}, nil, errExcludeNotAllowed},
		{"copy exclude todos", profileCopy, nil, []privateCategory{catTodos}, nil, errExcludeNotAllowed},
		{"copy exclude names then costs", profileCopy, nil, []privateCategory{catPeoplesNames, catCosts}, nil, errExcludeNotAllowed},
		{"copy exclude costs then names", profileCopy, nil, []privateCategory{catCosts, catPeoplesNames}, nil, errExcludeNotAllowed},
		{"copy exclude costs then bogus", profileCopy, nil, []privateCategory{catCosts, "bogus"}, nil, errUnknownCategory},
		{"download include unknown among known", profileDownload, []privateCategory{catCosts, "bogus"}, nil, nil, errUnknownCategory},
		{"copy exclude names twice", profileCopy, nil, []privateCategory{catPeoplesNames, catPeoplesNames},
			catSet(catConfirmationNumbers, catCosts, catPeoplesNames), nil},
		{"download include several", profileDownload, []privateCategory{catCosts, catNotes}, nil,
			catSet(catConfirmationNumbers, catExactAddresses, catTodos, catPeoplesNames), nil},
		{"download include duplicates", profileDownload, []privateCategory{catCosts, catCosts}, nil,
			catSet(catConfirmationNumbers, catExactAddresses, catNotes, catTodos, catPeoplesNames), nil},
		{"download include all six", profileDownload, allPrivateCategories, nil, catSet(), nil},
		{"download empty non-nil slices", profileDownload, []privateCategory{}, []privateCategory{}, catSet(allPrivateCategories...), nil},
		{"copy empty non-nil slices", profileCopy, []privateCategory{}, []privateCategory{},
			catSet(catConfirmationNumbers, catCosts), nil},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			got, err := excludedCategories(c.p, c.include, c.exclude)
			if !errors.Is(err, c.err) {
				t.Fatalf("err = %v, want %v", err, c.err)
			}
			if c.err != nil {
				if got != nil {
					t.Fatalf("got exclusion set %v with error", got)
				}
				return
			}
			if !reflect.DeepEqual(got, c.want) {
				t.Fatalf("got %v, want %v", got, c.want)
			}
		})
	}
}

// classificationProblems reports fields with no class and table entries that
// match no field.
func classificationProblems(fields []string, table map[string]fieldClass) []string {
	var out []string
	seen := map[string]bool{}
	for _, f := range fields {
		seen[f] = true
		if _, ok := table[f]; !ok {
			out = append(out, "field "+f+" has no classification")
		}
	}
	for k := range table {
		if !seen[k] {
			out = append(out, "classification "+k+" matches no field")
		}
	}
	sort.Strings(out)
	return out
}

func TestClassificationProblemsNamesEveryGap(t *testing.T) {
	got := classificationProblems(
		[]string{"A.X", "A.Y"},
		map[string]fieldClass{"A.X": classContent, "A.Gone": classNever})
	want := []string{"classification A.Gone matches no field", "field A.Y has no classification"}
	if !reflect.DeepEqual(got, want) {
		t.Fatalf("got %v, want %v", got, want)
	}
	if p := classificationProblems([]string{"A.X"}, map[string]fieldClass{"A.X": classContent}); len(p) != 0 {
		t.Fatalf("clean input reported %v", p)
	}
}

// structListProblems compares declared struct names with the trip names and
// the non-trip names.
func structListProblems(declared, trip []string, nonTrip map[string]string) []string {
	var out []string
	decl := map[string]bool{}
	for _, d := range declared {
		decl[d] = true
	}
	inTrip := map[string]bool{}
	for _, n := range trip {
		if inTrip[n] {
			out = append(out, "struct "+n+" is listed twice in tripStructs")
		}
		inTrip[n] = true
		if !decl[n] {
			out = append(out, "struct "+n+" is listed but no longer declared")
		}
		if _, ok := nonTrip[n]; ok {
			out = append(out, "struct "+n+" is listed in both tripStructs and nonTripStructs")
		}
	}
	for n := range nonTrip {
		if !decl[n] {
			out = append(out, "struct "+n+" is listed but no longer declared")
		}
	}
	for _, d := range declared {
		if _, ok := nonTrip[d]; !inTrip[d] && !ok {
			out = append(out, "struct "+d+" is declared but unlisted")
		}
	}
	sort.Strings(out)
	return out
}

func TestStructListProblemsNamesEveryGap(t *testing.T) {
	got := structListProblems(
		[]string{"A", "B", "C"},
		[]string{"A", "C", "Gone"},
		map[string]string{"C": "dup", "D": "stale"})
	want := []string{
		"struct B is declared but unlisted",
		"struct C is listed in both tripStructs and nonTripStructs",
		"struct D is listed but no longer declared",
		"struct Gone is listed but no longer declared",
	}
	if !reflect.DeepEqual(got, want) {
		t.Fatalf("got %v, want %v", got, want)
	}
	if p := structListProblems([]string{"A", "B"}, []string{"A"}, map[string]string{"B": "r"}); len(p) != 0 {
		t.Fatalf("clean input reported %v", p)
	}
	dup := structListProblems([]string{"A"}, []string{"A", "A"}, nil)
	if !reflect.DeepEqual(dup, []string{"struct A is listed twice in tripStructs"}) {
		t.Fatalf("duplicate inside the trip list: got %v", dup)
	}
}

func tripFieldNames(t *testing.T) []string {
	t.Helper()
	var out []string
	for _, v := range tripStructs {
		typ := reflect.TypeOf(v)
		if typ == nil || typ.Kind() != reflect.Struct {
			t.Fatalf("tripStructs entry %v is not a struct value", v)
		}
		if typ.NumField() == 0 {
			t.Fatalf("tripStructs entry %s has no fields", typ.Name())
		}
		for i := 0; i < typ.NumField(); i++ {
			out = append(out, typ.Name()+"."+typ.Field(i).Name)
		}
	}
	return out
}

func TestTripFieldsAreClassedPerStruct(t *testing.T) {
	// every tripStructs entry must contribute classified fields of its own
	// (not just a non-zero total), so an empty or mistyped entry cannot hide
	perStruct := map[string]int{}
	for _, f := range tripFieldNames(t) {
		name, _, _ := strings.Cut(f, ".")
		perStruct[name]++
	}
	if len(perStruct) != len(tripStructs) {
		t.Fatalf("%d distinct structs derived from %d tripStructs entries", len(perStruct), len(tripStructs))
	}
	for name, n := range perStruct {
		if n == 0 {
			t.Errorf("struct %s contributed no fields", name)
		}
	}
}

// The private categories must sit on exactly these fields (the plan's
// assignments); any other field carrying a category is a mis-class.
func TestPrivateCategoryAssignmentsArePinned(t *testing.T) {
	want := map[string]privateCategory{
		"Item.ConfirmationNumber": catConfirmationNumbers,
		"Item.Cost":               catCosts,
		"Item.Address":            catExactAddresses,
		"Item.Notes":              catNotes,
		"Idea.Note":               catNotes,
		"Todo.Title":              catTodos,
		"Todo.StartDate":          catTodos,
		"Todo.DueDate":            catTodos,
		"Todo.Cadence":            catTodos,
		"Todo.CadenceDays":        catTodos,
	}
	got := map[string]privateCategory{}
	for k, c := range dbFieldClasses {
		if isKnownCategory(privateCategory(c)) {
			got[k] = privateCategory(c)
		}
	}
	if !reflect.DeepEqual(got, want) {
		t.Fatalf("private field assignments = %v, want %v", got, want)
	}
	if dbFieldClasses["Item.Link"] != classContent || dbFieldClasses["Idea.AuthorEmail"] != classNever {
		t.Fatal("Item.Link must be content and Idea.AuthorEmail never")
	}
	// an assignee's email is never export content; completion is never export content either
	for _, k := range []string{"TodoAssignee.Email", "Todo.Done", "Todo.DoneBy", "Todo.DoneAt"} {
		if dbFieldClasses[k] != classNever {
			t.Errorf("%s must be class never, is %q", k, dbFieldClasses[k])
		}
	}
	if nonTripStructs["TodoTick"] == "" {
		t.Error("TodoTick must be a non-trip struct with a reason")
	}
}

func TestEveryTripFieldIsClassified(t *testing.T) {
	fields := tripFieldNames(t)
	if len(fields) == 0 {
		t.Fatal("no trip struct fields found")
	}
	if p := classificationProblems(fields, dbFieldClasses); len(p) != 0 {
		t.Fatalf("classification gaps:\n%s", strings.Join(p, "\n"))
	}
}

func TestEveryDeclaredStructIsListed(t *testing.T) {
	f, err := parser.ParseFile(token.NewFileSet(), "db/models.go", nil, 0)
	if err != nil {
		t.Fatal(err)
	}
	// only models.go is checked: query Params/Row types emitted elsewhere in
	// package db are not stored rows, on purpose.
	var declared []string
	for _, d := range f.Decls {
		gd, ok := d.(*ast.GenDecl)
		if !ok {
			continue
		}
		for _, s := range gd.Specs {
			ts, ok := s.(*ast.TypeSpec)
			if !ok {
				continue
			}
			if _, ok := ts.Type.(*ast.StructType); ok {
				declared = append(declared, ts.Name.Name)
			}
		}
	}
	if len(declared) == 0 {
		t.Fatal("no structs found in db/models.go")
	}
	var trip []string
	for _, v := range tripStructs {
		trip = append(trip, reflect.TypeOf(v).Name())
	}
	if p := structListProblems(declared, trip, nonTripStructs); len(p) != 0 {
		t.Fatalf("struct list gaps:\n%s", strings.Join(p, "\n"))
	}
}

func TestClassValuesAndProfilesAreKnown(t *testing.T) {
	for k, c := range dbFieldClasses {
		switch c {
		case classContent, classStructural, classNever:
		default:
			if !isKnownCategory(privateCategory(c)) {
				t.Errorf("%s has unknown class %q", k, c)
			}
		}
	}
	seen := map[privateCategory]bool{}
	for _, c := range allPrivateCategories {
		if seen[c] {
			t.Errorf("category %q listed twice", c)
		}
		seen[c] = true
		switch fieldClass(c) {
		case classContent, classStructural, classNever:
			t.Errorf("category %q collides with a plain class", c)
		}
	}
	want := map[exportProfile]map[privateCategory]bool{
		profileDownload: catSet(allPrivateCategories...),
		profileCopy:     catSet(catConfirmationNumbers, catCosts),
	}
	for p, w := range want {
		got, err := excludedCategories(p, nil, nil)
		if err != nil {
			t.Fatal(err)
		}
		for c := range got {
			if !isKnownCategory(c) {
				t.Errorf("profile %s excludes unknown category %q", p, c)
			}
		}
		if !reflect.DeepEqual(got, w) {
			t.Errorf("profile %s default exclusions = %v, want %v", p, got, w)
		}
	}
}
