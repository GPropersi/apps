package app

import (
	"context"
	"fmt"
	"reflect"
	"sort"
	"strings"

	"github.com/gpropersi/apps/apps/trips/internal/app/db"
)

// The export view of a stored trip: ids and versions, no marks, members, roles, timestamps or status. Every leaf field
// of the record structs carries a class tag (content, structural or a private category); redact empties the leaves
// whose category the chosen profile leaves out. Known limit (documented, not enforced): free text (trip name, titles,
// custom type names) can contain a cost or name a person typed by hand; classification is per field, not per value.
// Item links are kept as content, so a link carrying a code or token in its URL is exported as is.

// exportTrip is the trip record of an export.
type exportTrip struct {
	ID        int64  `json:"id" class:"structural"`
	Name      string `json:"name" class:"content"`
	StartDate string `json:"start_date" class:"content"`
	EndDate   string `json:"end_date" class:"content"`
	TimeZone  string `json:"time_zone" class:"content"`
	Version   int64  `json:"version" class:"structural"`
}

// exportType is a custom type record of an export.
type exportType struct {
	ID      int64  `json:"id" class:"structural"`
	Name    string `json:"name" class:"content"`
	Icon    string `json:"icon" class:"content"`
	Tint    int16  `json:"tint" class:"content"`
	Version int64  `json:"version" class:"structural"`
}

// exportItem is an item record of an export; the four booking fields are empty strings when left out.
type exportItem struct {
	ID                 int64   `json:"id" class:"structural"`
	Type               string  `json:"type" class:"content"`
	CustomTypeID       *int64  `json:"custom_type_id" class:"structural"`
	Title              string  `json:"title" class:"content"`
	StartDate          string  `json:"start_date" class:"content"`
	StartTime          *string `json:"start_time" class:"content"`
	Slot               *string `json:"slot" class:"content"`
	TimeZone           string  `json:"time_zone" class:"content"`
	EndDate            *string `json:"end_date" class:"content"`
	EndTime            *string `json:"end_time" class:"content"`
	EndTimeZone        *string `json:"end_time_zone" class:"content"`
	ConfirmationNumber string  `json:"confirmation_number" class:"confirmation_numbers"`
	Address            string  `json:"address" class:"exact_addresses"`
	Link               string  `json:"link" class:"content"`
	Cost               string  `json:"cost" class:"costs"`
	Notes              string  `json:"notes" class:"notes"`
	Version            int64   `json:"version" class:"structural"`
}

// exportIdea is an idea record of an export. AuthorName is the author's display name (empty for a removed member's
// idea); it is the source of the copy step's "suggested by" label. It never carries an email.
type exportIdea struct {
	ID           int64   `json:"id" class:"structural"`
	Type         string  `json:"type" class:"content"`
	CustomTypeID *int64  `json:"custom_type_id" class:"structural"`
	Title        string  `json:"title" class:"content"`
	Note         string  `json:"note" class:"notes"`
	ItemID       *int64  `json:"item_id" class:"structural"`
	Day          *string `json:"day" class:"content"`
	AuthorName   string  `json:"author_name" class:"peoples_names"`
	Version      int64   `json:"version" class:"structural"`
}

// exportChoice is a choice record of an export; ItemIDs are the ids of its exported items in timeline order.
type exportChoice struct {
	ID      int64   `json:"id" class:"structural"`
	Version int64   `json:"version" class:"structural"`
	ItemIDs []int64 `json:"item_ids" class:"structural"`
}

// exportTodo is a to-do record of an export. Title, the dates and the cadence are private to-do data (class todos); who
// ticked it, when and whether it is done are never exported. Assignees are display names as typed, else the email's local
// part, for current members only; an assignee's email is never exported. The slice is [] (never null) when empty, whether
// the names are excluded or there are none (finishTodoExport).
type exportTodo struct {
	ID        int64   `json:"id" class:"structural"`
	ItemID    *int64  `json:"item_id" class:"structural"`
	Title     string  `json:"title" class:"todos"`
	StartDate string  `json:"start_date" class:"todos"`
	DueDate   *string `json:"due_date" class:"todos"`
	Cadence   string  `json:"cadence" class:"todos"`
	// CadenceDays is the day count of every_few_days (2-6, 3 when unset); absent for any other cadence.
	CadenceDays *int16   `json:"cadence_days,omitempty" class:"todos"`
	Assignees   []string `json:"assignees" class:"peoples_names"`
}

// tripExport is the export of one trip. Profile and Excluded are metadata outside redaction; every other field is
// redacted, so a section added later is redacted by default.
type tripExport struct {
	Profile  exportProfile     `json:"profile"`
	Excluded []privateCategory `json:"excluded"`
	Trip     exportTrip        `json:"trip"`
	Types    []exportType      `json:"types"`
	Items    []exportItem      `json:"items"`
	Ideas    []exportIdea      `json:"ideas"`
	Choices  []exportChoice    `json:"choices"`
	// Todos is untagged so redaction recurses into it; finishTodoExport empties it when the todos category is left out.
	Todos []exportTodo `json:"todos"`
}

// exportMetadataFields are the tripExport fields redaction leaves alone.
var exportMetadataFields = map[string]bool{"Profile": true, "Excluded": true}

// exportOptions chooses the profile and the per-request category overrides (see excludedCategories).
type exportOptions struct {
	Profile exportProfile
	Include []privateCategory
	Exclude []privateCategory
}

// buildExport maps stored rows to the export shape, unredacted. Arrays are never nil, so they encode as [].
func buildExport(trip db.Trip, types []db.CustomType, items []db.Item, ideas []db.Idea, authorNames map[string]string, choices []exportChoice, todos []db.Todo, assignees []db.ListTodoAssigneesRow) tripExport {
	out := tripExport{
		Excluded: []privateCategory{},
		Trip: exportTrip{ID: trip.ID, Name: trip.Name, StartDate: trip.StartDate.Time.Format(dateLayout),
			EndDate: trip.EndDate.Time.Format(dateLayout), TimeZone: trip.TimeZone, Version: trip.Version},
		Types:   make([]exportType, 0, len(types)),
		Items:   make([]exportItem, 0, len(items)),
		Ideas:   make([]exportIdea, 0, len(ideas)),
		Choices: choices,
		Todos:   buildExportTodos(todos, assignees),
	}
	if out.Choices == nil {
		out.Choices = []exportChoice{}
	}
	for _, t := range types {
		out.Types = append(out.Types, buildExportType(t))
	}
	for _, it := range items {
		out.Items = append(out.Items, buildExportItem(it))
	}
	for _, i := range ideas {
		out.Ideas = append(out.Ideas, buildExportIdea(i, authorNames))
	}
	return out
}

func buildExportType(t db.CustomType) exportType {
	return exportType{ID: t.ID, Name: t.Name, Icon: t.Icon, Tint: t.Tint, Version: t.Version}
}

func buildExportItem(it db.Item) exportItem {
	var custom *int64
	if it.CustomTypeID.Valid {
		id := it.CustomTypeID.Int64
		custom = &id
	}
	return exportItem{ID: it.ID, Type: it.Type, CustomTypeID: custom, Title: it.Title, StartDate: it.StartDate.Time.Format(dateLayout),
		StartTime: clockString(it.StartTime), Slot: textString(it.Slot), TimeZone: it.TimeZone, EndDate: dateString(it.EndDate),
		EndTime: clockString(it.EndTime), EndTimeZone: textString(it.EndTimeZone), ConfirmationNumber: it.ConfirmationNumber,
		Address: it.Address, Link: it.Link, Cost: it.Cost, Notes: it.Notes, Version: it.Version}
}

func buildExportIdea(i db.Idea, authorNames map[string]string) exportIdea {
	out := exportIdea{ID: i.ID, Type: i.Type, Title: i.Title, Note: i.Note, Day: dateString(i.Day), Version: i.Version}
	if i.CustomTypeID.Valid {
		id := i.CustomTypeID.Int64
		out.CustomTypeID = &id
	}
	if i.ItemID.Valid {
		id := i.ItemID.Int64
		out.ItemID = &id
	}
	if i.AuthorEmail.Valid {
		out.AuthorName = authorNames[strings.ToLower(i.AuthorEmail.String)]
	}
	return out
}

// buildExportChoices groups the options under their choices as viewChoices does: an option whose item is not in items is
// dropped, and the kept items are in timeline order.
func buildExportChoices(choices []db.Choice, opts []db.ListChoiceOptionsRow, items []db.Item) []exportChoice {
	byID := make(map[int64]db.Item, len(items))
	for _, it := range items {
		byID[it.ID] = it
	}
	grouped := map[int64][]db.Item{}
	for _, o := range opts {
		if it, ok := byID[o.ItemID]; ok {
			grouped[o.ChoiceID] = append(grouped[o.ChoiceID], it)
		}
	}
	out := make([]exportChoice, 0, len(choices))
	for _, c := range choices {
		members := grouped[c.ID]
		sortItemsInTimelineOrder(members)
		out = append(out, exportChoice{ID: c.ID, Version: c.Version, ItemIDs: idsOf(members)})
	}
	return out
}

// buildExportTodos maps the to-dos, in id order, with each one's assignee display names (current members only, as the
// assignee rows are), sorted by name then by the byte order of the name; an assignee email never reaches the result.
func buildExportTodos(todos []db.Todo, assignees []db.ListTodoAssigneesRow) []exportTodo {
	type named struct{ name, email string }
	byTodo := map[int64][]named{}
	for _, a := range assignees {
		byTodo[a.TodoID] = append(byTodo[a.TodoID], named{name: markName(a.Name, a.Email), email: a.Email})
	}
	out := make([]exportTodo, 0, len(todos))
	for _, t := range todos {
		people := byTodo[t.ID]
		sort.SliceStable(people, func(i, j int) bool {
			if people[i].name != people[j].name {
				return people[i].name < people[j].name
			}
			return people[i].email < people[j].email
		})
		names := make([]string, 0, len(people))
		for _, p := range people {
			names = append(names, p.name)
		}
		e := exportTodo{ID: t.ID, Title: t.Title, StartDate: t.StartDate.Time.Format(dateLayout), DueDate: dateString(t.DueDate),
			Cadence: t.Cadence, Assignees: names}
		if t.Cadence == cadenceEveryFewDays {
			days := defaultCadenceDays
			if t.CadenceDays.Valid {
				days = t.CadenceDays.Int16
			}
			e.CadenceDays = &days
		}
		if t.ItemID.Valid {
			id := t.ItemID.Int64
			e.ItemID = &id
		}
		out = append(out, e)
	}
	return out
}

// finishTodoExport runs after redaction: zeroing makes a slice nil (JSON null), so an excluded todos category leaves an
// empty section and every assignees list the redaction zeroed becomes [] again, never null and never a blank entry.
func finishTodoExport(out *tripExport, excluded map[privateCategory]bool) {
	if excluded[catTodos] {
		out.Todos = []exportTodo{}
		return
	}
	if out.Todos == nil {
		out.Todos = []exportTodo{}
	}
	for i := range out.Todos {
		if out.Todos[i].Assignees == nil {
			out.Todos[i].Assignees = []string{}
		}
	}
}

// excludedList returns the excluded categories in allPrivateCategories order, never nil.
func excludedList(excluded map[privateCategory]bool) []privateCategory {
	out := []privateCategory{}
	for _, c := range allPrivateCategories {
		if excluded[c] {
			out = append(out, c)
		}
	}
	return out
}

// Export reads one trip for copying or downloading and leaves out the categories the profile excludes. Steps that copy
// or download a trip (Trips Steps 16 and 26) must call it, never read the trip another way, and must test the result with
// assertNoLeak (export_leak_helpers_test.go). Free text typed by hand (a trip name, a title) can still hold a cost or a
// name: classification is per field, not per value.
//
// The options are validated before any read. The reads run in one transaction under the trip lock, so a concurrent write
// cannot leave a record pointing at one that is not in the export. It writes nothing and returns a zero tripExport with
// any error. Errors from authorize pass through unchanged.
func (s *itemService) Export(ctx context.Context, actor string, tripID int64, opts exportOptions) (tripExport, error) {
	excluded, err := excludedCategories(opts.Profile, opts.Include, opts.Exclude)
	if err != nil {
		return tripExport{}, err
	}
	var out tripExport
	err = s.tx.InTx(ctx, func(q db.Querier) error {
		var err error
		out, err = readExport(ctx, q, actor, tripID)
		if err != nil {
			return err
		}
		out.Profile = opts.Profile
		out.Excluded = excludedList(excluded)
		redactExceptMetadata(&out, excluded)
		finishTodoExport(&out, excluded)
		return nil
	})
	if err != nil {
		return tripExport{}, err
	}
	return out, nil
}

// readExport authorizes with the trip lock and reads every record of the trip; a name lookup failure is an error.
func readExport(ctx context.Context, q db.Querier, actor string, tripID int64) (tripExport, error) {
	acc, err := authorize(ctx, q, actor, tripID, actRead, true)
	if err != nil {
		return tripExport{}, err
	}
	types, err := q.ListCustomTypes(ctx, tripID)
	if err != nil {
		return tripExport{}, err
	}
	items, err := q.ListItems(ctx, tripID)
	if err != nil {
		return tripExport{}, err
	}
	ideas, err := q.ListIdeas(ctx, tripID)
	if err != nil {
		return tripExport{}, err
	}
	names, err := authorNameMap(ctx, q, tripID)
	if err != nil {
		return tripExport{}, err
	}
	choices, err := q.ListChoices(ctx, tripID)
	if err != nil {
		return tripExport{}, err
	}
	opts, err := q.ListChoiceOptions(ctx, tripID)
	if err != nil {
		return tripExport{}, err
	}
	todos, err := q.ListTodos(ctx, tripID)
	if err != nil {
		return tripExport{}, err
	}
	assignees, err := q.ListTodoAssignees(ctx, tripID)
	if err != nil {
		return tripExport{}, err
	}
	return buildExport(acc.trip, types, items, ideas, names, buildExportChoices(choices, opts, items), todos, assignees), nil
}

// ---- redaction -----------------------------------------------------------------------------------------------------------

// redact empties every leaf field of *v whose class is not kept. It is an allow-list: a leaf is kept only when its
// class tag is content, structural or a private category that is not excluded; every other leaf (an excluded category,
// never, a missing or an unknown tag) is set to its zero value. A struct, pointer-to-struct or slice-of-struct field
// with a class tag is a leaf (kept or zeroed whole); an untagged one is recursed into. v must be a non-nil pointer to a
// struct, else redact panics (programmer error).
func redact(v any, excluded map[privateCategory]bool) {
	redactTop(v, excluded, nil)
}

// redactExceptMetadata is redact for a tripExport-shaped struct: its top-level Profile and Excluded fields are left
// alone and every other field is redacted, so a section added later is redacted by default.
func redactExceptMetadata(v any, excluded map[privateCategory]bool) {
	redactTop(v, excluded, exportMetadataFields)
}

func redactTop(v any, excluded map[privateCategory]bool, skip map[string]bool) {
	rv := reflect.ValueOf(v)
	if rv.Kind() != reflect.Ptr || rv.IsNil() || rv.Elem().Kind() != reflect.Struct {
		panic(fmt.Sprintf("redact: v must be a non-nil pointer to a struct, got %T", v))
	}
	redactStruct(rv.Elem(), excluded, skip)
}

func redactStruct(v reflect.Value, excluded map[privateCategory]bool, skip map[string]bool) {
	t := v.Type()
	for i := 0; i < t.NumField(); i++ {
		sf := t.Field(i)
		if !sf.IsExported() || skip[sf.Name] {
			continue
		}
		redactField(v.Field(i), sf.Tag.Get("class"), excluded)
	}
}

func redactField(f reflect.Value, class string, excluded map[privateCategory]bool) {
	switch {
	case class == "" && f.Kind() == reflect.Struct:
		redactStruct(f, excluded, nil)
	case class == "" && f.Kind() == reflect.Ptr && f.Type().Elem().Kind() == reflect.Struct:
		if !f.IsNil() {
			redactStruct(f.Elem(), excluded, nil)
		}
	case class == "" && f.Kind() == reflect.Slice && f.Type().Elem().Kind() == reflect.Struct:
		for i := 0; i < f.Len(); i++ {
			redactStruct(f.Index(i), excluded, nil)
		}
	default:
		// a leaf, or a tagged container (struct, pointer or slice of struct): kept or zeroed whole
		if !classKept(class, excluded) && f.CanSet() {
			f.SetZero()
		}
	}
}

// classKept is the allow-list: content, structural, or a known private category that is not excluded.
func classKept(class string, excluded map[privateCategory]bool) bool {
	switch fieldClass(class) {
	case classContent, classStructural:
		return true
	case classNever:
		return false
	}
	c := privateCategory(class)
	return isKnownCategory(c) && !excluded[c]
}
