package app

import (
	"encoding/json"
	"sort"
	"strconv"
	"strings"
	"testing"

	"github.com/jackc/pgx/v5/pgtype"

	"github.com/gpropersi/apps/apps/trips/internal/app/db"
)

// The shared sentinel leak helper. Trips Steps 16 (copy a trip) and 26 (download as one web page) must use it: seed the
// trip with seedSentinelTrip, build the copy or the download, then call assertNoLeak with the excluded categories. An
// excluded sentinel that appears is a leak; a kept sentinel that is missing means the test proves nothing (positive
// control). Known limit: the helper sees only the planted private fields, not free text typed by hand (a trip name or a
// title can still hold a cost or a name); classification is per field, not per value.

// sentinel is one planted marker value in one private field (Field is the "Struct.Field" key).
type sentinel struct {
	Field    string
	Category privateCategory
	Value    string
	// Also lists further categories the value depends on: it is absent from an export when its own Category or any of
	// these is excluded (an assignee's name lives inside a to-do, so it is gone with the todos category too).
	Also []privateCategory
}

// absentWhen reports whether the sentinel must be absent from an export that leaves out the excluded categories.
func (s sentinel) absentWhen(excluded map[privateCategory]bool) bool {
	if excluded[s.Category] {
		return true
	}
	for _, c := range s.Also {
		if excluded[c] {
			return true
		}
	}
	return false
}

// displayNameField is the sentinel field of a person's display name; it has no private dbFieldClasses entry because it
// lives in person_settings, not in a trip struct.
const displayNameField = "PersonSetting.DisplayName"

// sentinelValue is ASCII alphanumeric (unchanged by JSON or HTML escaping) and ends in a delimiter, so no value is a
// substring of another.
func sentinelValue(field string, n int) string {
	return "zqx" + strings.ReplaceAll(field, ".", "") + strconv.Itoa(n) + "zqx"
}

// sentinelPlanter hands out sentinel values and remembers them.
type sentinelPlanter struct{ list []sentinel }

func (p *sentinelPlanter) plant(field string, cat privateCategory, n int) string {
	v := sentinelValue(field, n)
	p.list = append(p.list, sentinel{Field: field, Category: cat, Value: v})
	return v
}

// plantTyped plants a fixed, typed value (a date string or a cadence name, which cannot take the zqx form) as the sentinel
// of a private field. The value must be distinctive: overlappingSentinels and the leak search rely on it.
func (p *sentinelPlanter) plantTyped(field string, cat privateCategory, value string) string {
	p.list = append(p.list, sentinel{Field: field, Category: cat, Value: value})
	return value
}

// plantAlso is plant for a value that also depends on a second category.
func (p *sentinelPlanter) plantAlso(field string, cat privateCategory, n int, also privateCategory) string {
	v := p.plant(field, cat, n)
	p.list[len(p.list)-1].Also = []privateCategory{also}
	return v
}

// Distinctive typed sentinels of the to-do's start date, due date and cadence (no other seeded record uses them).
const (
	sentinelTodoStart   = "2027-04-11"
	sentinelTodoDue     = "2027-04-23"
	sentinelTodoCadence = "every_few_days"
	// The day count, as the exported JSON key and value (a bare digit is not distinctive).
	sentinelTodoCadenceDays = `"cadence_days":4`
)

// plantTodo plants a sentinel in each private field of a to-do.
func (p *sentinelPlanter) plantTodo(t db.Todo) db.Todo {
	t.Title = p.plant("Todo.Title", catTodos, 1)
	t.StartDate = dateOf(p.plantTyped("Todo.StartDate", catTodos, sentinelTodoStart))
	t.DueDate = dateOf(p.plantTyped("Todo.DueDate", catTodos, sentinelTodoDue))
	t.Cadence = p.plantTyped("Todo.Cadence", catTodos, sentinelTodoCadence)
	p.plantTyped("Todo.CadenceDays", catTodos, sentinelTodoCadenceDays)
	t.CadenceDays = pgtype.Int2{Int16: 4, Valid: true}
	return t
}

// plantItem plants a sentinel in each private field of an item; n tells the two items apart.
func (p *sentinelPlanter) plantItem(it db.Item, n int) db.Item {
	it.ConfirmationNumber = p.plant("Item.ConfirmationNumber", catConfirmationNumbers, n)
	it.Address = p.plant("Item.Address", catExactAddresses, n)
	it.Cost = p.plant("Item.Cost", catCosts, n)
	it.Notes = p.plant("Item.Notes", catNotes, n)
	return it
}

// seedSentinelTrip seeds an active trip with an owner, an editor, a viewer and an unknown-role member, a custom type, two
// items in one choice and an idea authored by the editor, who has a display name. Every record sets every exported field
// and every private field carries its own sentinel. It fails when a private field of dbFieldClasses has no sentinel.
func seedSentinelTrip(t *testing.T, st *fakeStore) (int64, []sentinel) {
	t.Helper()
	p := &sentinelPlanter{}
	tripID := st.seedTrip(db.Trip{Name: "Sentinel trip", StartDate: dateOf("2027-05-01"), EndDate: dateOf("2027-05-07"),
		TimeZone: "Europe/Lisbon", Status: "active", Version: 3})
	st.seedTripMember(tripID, pOwner, "owner")
	st.seedTripMember(tripID, pEditor, "editor")
	st.seedTripMember(tripID, pViewer, "viewer")
	st.seedTripMember(tripID, pOdd, "admin")
	typ := st.seedCustomType(db.CustomType{TripID: tripID, Name: "Photo walk", Icon: "star", Tint: 2, Version: 2})
	itemA := st.seedItem(p.plantItem(db.Item{TripID: tripID, Type: "custom", CustomTypeID: pgInt8(typ), Title: "Item A",
		StartDate: dateOf("2027-05-02"), StartTime: tmOf(9, 30), Slot: textOf("morning"), TimeZone: "Europe/Lisbon",
		EndDate: dateOf("2027-05-03"), EndTime: tmOf(11, 15), EndTimeZone: textOf("America/New_York"),
		Link: "https://example.test/a", Version: 4}, 1))
	itemB := st.seedItem(p.plantItem(db.Item{TripID: tripID, Type: "food", Title: "Item B", StartDate: dateOf("2027-05-02"),
		TimeZone: "Europe/Lisbon", Link: "https://example.test/b", Version: 5}, 2))
	st.seedChoice(db.Choice{TripID: tripID, Version: 2}, itemA, itemB)
	seedDisplayName(st, pEditor, p.plant(displayNameField, catPeoplesNames, 1))
	st.seedIdea(db.Idea{TripID: tripID, Type: "food", CustomTypeID: pgInt8(typ), Title: "Idea", Note: p.plant("Idea.Note", catNotes, 1),
		ItemID: pgInt8(itemA), Day: dateOf("2027-05-04"), AuthorEmail: textOf(pEditor), Version: 2})
	// A to-do tied to item A, assigned to the owner (neither the idea author, the editor, nor the viewer whose name
	// TestExportCarriesNoExtraData checks). Its assignee's display name is a second name sentinel that depends on todos.
	seedDisplayName(st, pOwner, p.plantAlso(displayNameField, catPeoplesNames, 2, catTodos))
	st.seedTodo(p.plantTodo(db.Todo{TripID: tripID, ItemID: pgInt8(itemA), Version: 3}), pOwner)
	if gaps := missingSentinels(dbFieldClasses, p.list); len(gaps) > 0 {
		t.Fatalf("seedSentinelTrip: %s", strings.Join(gaps, "; "))
	}
	if overlaps := overlappingSentinels(p.list); len(overlaps) > 0 {
		t.Fatalf("seedSentinelTrip: %s", strings.Join(overlaps, "; "))
	}
	return tripID, p.list
}

// missingSentinels names every private field of classes (a field classed as a private category) that has no sentinel, and
// the display name if it has none. Categories with no fields yet need none.
func missingSentinels(classes map[string]fieldClass, sentinels []sentinel) []string {
	have := map[string]bool{}
	for _, s := range sentinels {
		have[s.Field] = true
	}
	var out []string
	for key, class := range classes {
		if isKnownCategory(privateCategory(class)) && !have[key] {
			out = append(out, "private field "+key+" has no sentinel")
		}
	}
	if !have[displayNameField] {
		out = append(out, "private field "+displayNameField+" has no sentinel")
	}
	sort.Strings(out)
	return out
}

// overlappingSentinels names every pair where one value is a substring of another (or equal).
func overlappingSentinels(sentinels []sentinel) []string {
	var out []string
	for i, a := range sentinels {
		for j, b := range sentinels {
			if i != j && strings.Contains(a.Value, b.Value) {
				out = append(out, "sentinel "+b.Field+" is inside "+a.Field)
			}
		}
	}
	sort.Strings(out)
	return out
}

// leakProblems checks text against the sentinels: an excluded category's value must not appear (a leak), a kept one must
// (the positive control).
func leakProblems(text string, sentinels []sentinel, excluded map[privateCategory]bool) []string {
	var out []string
	for _, s := range sentinels {
		present := strings.Contains(text, s.Value)
		absent := s.absentWhen(excluded)
		switch {
		case absent && present:
			out = append(out, "leak: "+s.Field+" ("+string(s.Category)+") value appears although the category is excluded")
		case !absent && !present:
			out = append(out, "missing: "+s.Field+" ("+string(s.Category)+") value does not appear although the category is kept")
		}
	}
	return out
}

// assertNoLeak searches v for the sentinels: a string or []byte verbatim (Step 26's rendered page), anything else as its
// JSON. It fails naming the field and category of an excluded sentinel that appears and of a kept one that is missing.
func assertNoLeak(t *testing.T, v any, sentinels []sentinel, excluded map[privateCategory]bool) {
	t.Helper()
	text, err := leakText(v)
	if err != nil {
		t.Fatalf("assertNoLeak: marshal %T: %v", v, err)
	}
	for _, p := range leakProblems(text, sentinels, excluded) {
		t.Error(p)
	}
}

// leakText is the text assertNoLeak searches: a string or []byte verbatim, anything else as its JSON.
func leakText(v any) (string, error) {
	switch x := v.(type) {
	case string:
		return x, nil
	case []byte:
		return string(x), nil
	}
	raw, err := json.Marshal(v)
	if err != nil {
		return "", err
	}
	return string(raw), nil
}

func TestLeakTextExposesAnExcludedSentinelInEveryInputKind(t *testing.T) {
	sn := []sentinel{{Field: "Item.Cost", Category: catCosts, Value: "zqxCost1zqx"}}
	excluded := map[privateCategory]bool{catCosts: true}
	inputs := map[string]any{
		"string": "page zqxCost1zqx",
		"[]byte": []byte("page zqxCost1zqx"),
		"struct": exportItem{Cost: "zqxCost1zqx"},
	}
	for name, in := range inputs {
		text, err := leakText(in)
		if err != nil {
			t.Fatalf("%s: %v", name, err)
		}
		if got := strings.Join(leakProblems(text, sn, excluded), "|"); !strings.Contains(got, "leak: Item.Cost (costs)") {
			t.Errorf("%s: leak not reported: %q", name, got)
		}
	}
	if _, err := leakText(make(chan int)); err == nil {
		t.Error("an unmarshalable value did not error")
	}
}

// ---- tests of the helpers themselves --------------------------------------------------------------------------------------

func TestLeakProblemsReportsLeaksAndMissingControls(t *testing.T) {
	sn := []sentinel{
		{Field: "Item.Cost", Category: catCosts, Value: "zqxCost1zqx"},
		{Field: "Item.Notes", Category: catNotes, Value: "zqxNotes1zqx"},
	}
	excluded := map[privateCategory]bool{catCosts: true}
	if got := leakProblems("only zqxNotes1zqx here", sn, excluded); len(got) != 0 {
		t.Fatalf("clean text reported %v", got)
	}
	if got := strings.Join(leakProblems("zqxCost1zqx and zqxNotes1zqx", sn, excluded), "|"); !strings.Contains(got, "leak: Item.Cost (costs)") {
		t.Errorf("a string leak was not reported: %q", got)
	}
	if got := strings.Join(leakProblems(string([]byte("zqxCost1zqx zqxNotes1zqx")), sn, excluded), "|"); !strings.Contains(got, "leak: Item.Cost") {
		t.Errorf("a []byte leak was not reported: %q", got)
	}
	if got := strings.Join(leakProblems("nothing", sn, excluded), "|"); !strings.Contains(got, "missing: Item.Notes (notes)") {
		t.Errorf("a missing kept sentinel was not reported: %q", got)
	}
}

func TestAssertNoLeakHandlesStringBytesAndStructs(t *testing.T) {
	sn := []sentinel{{Field: "Item.Cost", Category: catCosts, Value: "zqxCost1zqx"}}
	none := map[privateCategory]bool{}
	assertNoLeak(t, "a page with zqxCost1zqx in it", sn, none)
	assertNoLeak(t, []byte("a page with zqxCost1zqx in it"), sn, none)
	assertNoLeak(t, exportItem{Cost: "zqxCost1zqx"}, sn, none)
	assertNoLeak(t, exportItem{}, sn, map[privateCategory]bool{catCosts: true})
}

func TestMissingSentinelsNamesAPrivateFieldWithoutOne(t *testing.T) {
	classes := map[string]fieldClass{"Item.Cost": fieldClass(catCosts), "Item.Title": classContent, "Item.Notes": fieldClass(catNotes)}
	all := []sentinel{{Field: "Item.Cost"}, {Field: "Item.Notes"}, {Field: displayNameField}}
	if got := missingSentinels(classes, all); len(got) != 0 {
		t.Fatalf("a complete set reported %v", got)
	}
	got := strings.Join(missingSentinels(classes, all[:1]), "|")
	if !strings.Contains(got, "Item.Notes has no sentinel") || !strings.Contains(got, displayNameField+" has no sentinel") || strings.Contains(got, "Item.Title") {
		t.Errorf("problems = %q", got)
	}
}

func TestOverlappingSentinelsNamesASubstring(t *testing.T) {
	ok := []sentinel{{Field: "A", Value: "zqxA1zqx"}, {Field: "B", Value: "zqxA11zqx"}}
	if got := overlappingSentinels(ok); len(got) != 0 {
		t.Fatalf("distinct delimited values reported %v", got)
	}
	bad := []sentinel{{Field: "A", Value: "abc"}, {Field: "B", Value: "xabcx"}}
	if got := overlappingSentinels(bad); len(got) == 0 {
		t.Fatal("a substring was not reported")
	}
}

func TestSeedSentinelTripPlantsEveryPrivateField(t *testing.T) {
	st := newFakeStore()
	_, sn := seedSentinelTrip(t, st)
	per := map[string]int{}
	for _, s := range sn {
		per[s.Field]++
	}
	for _, f := range []string{"Item.ConfirmationNumber", "Item.Address", "Item.Cost", "Item.Notes"} {
		if per[f] != 2 {
			t.Errorf("%s has %d sentinels, want one per item (2)", f, per[f])
		}
	}
	if per["Idea.Note"] != 1 || per[displayNameField] != 2 {
		t.Errorf("idea note / display name sentinels = %d / %d, want 1 / 2 (the idea author and the to-do assignee)", per["Idea.Note"], per[displayNameField])
	}
	for _, f := range []string{"Todo.Title", "Todo.StartDate", "Todo.DueDate", "Todo.Cadence", "Todo.CadenceDays"} {
		if per[f] != 1 {
			t.Errorf("%s has %d sentinels, want 1", f, per[f])
		}
	}
	var assigneeName sentinel
	for _, s := range sn {
		if s.Field == displayNameField && len(s.Also) > 0 {
			assigneeName = s
		}
	}
	if len(assigneeName.Also) != 1 || assigneeName.Also[0] != catTodos || !assigneeName.absentWhen(map[privateCategory]bool{catTodos: true}) {
		t.Errorf("the assignee name sentinel = %+v, want it absent when todos is excluded", assigneeName)
	}
}
