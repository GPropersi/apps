package app

import (
	"context"
	"encoding/json"
	"errors"
	"maps"
	"reflect"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/gpropersi/apps/apps/trips/internal/app/db"
)

// ---- helpers ---------------------------------------------------------------------------------------------------------------

var allCategoriesIncluded = exportOptions{Profile: profileDownload, Include: allPrivateCategories}

func mustExport(t *testing.T, s *itemService, actor string, tripID int64, opts exportOptions) tripExport {
	t.Helper()
	got, err := s.Export(context.Background(), actor, tripID, opts)
	if err != nil {
		t.Fatalf("Export(%s, %+v) = %v", actor, opts, err)
	}
	return got
}

// countingTx counts the transactions opened through it.
type countingTx struct {
	inner Transactor
	calls int
}

func (c *countingTx) InTx(ctx context.Context, fn func(db.Querier) error) error {
	c.calls++
	return c.inner.InTx(ctx, fn)
}

// outsideTxQuerier fails the test for every read Export makes on it; it stands in for the service's plain store, so a read
// made outside the transaction is caught.
type outsideTxQuerier struct {
	db.Querier // nil: any read not overridden below panics
	t          *testing.T
}

func (o outsideTxQuerier) outside(name string) error {
	o.t.Errorf("Export read %s outside its transaction", name)
	return errBoom
}

func (o outsideTxQuerier) GetTripForMember(context.Context, db.GetTripForMemberParams) (db.GetTripForMemberRow, error) {
	return db.GetTripForMemberRow{}, o.outside("GetTripForMember")
}

func (o outsideTxQuerier) GetTripForMemberForUpdate(context.Context, db.GetTripForMemberForUpdateParams) (db.GetTripForMemberForUpdateRow, error) {
	return db.GetTripForMemberForUpdateRow{}, o.outside("GetTripForMemberForUpdate")
}

func (o outsideTxQuerier) ListCustomTypes(context.Context, int64) ([]db.CustomType, error) {
	return nil, o.outside("ListCustomTypes")
}

func (o outsideTxQuerier) ListItems(context.Context, int64) ([]db.Item, error) {
	return nil, o.outside("ListItems")
}

func (o outsideTxQuerier) ListIdeas(context.Context, int64) ([]db.Idea, error) {
	return nil, o.outside("ListIdeas")
}

func (o outsideTxQuerier) ListIdeaAuthorNames(context.Context, int64) ([]db.ListIdeaAuthorNamesRow, error) {
	return nil, o.outside("ListIdeaAuthorNames")
}

func (o outsideTxQuerier) ListChoices(context.Context, int64) ([]db.Choice, error) {
	return nil, o.outside("ListChoices")
}

func (o outsideTxQuerier) ListChoiceOptions(context.Context, int64) ([]db.ListChoiceOptionsRow, error) {
	return nil, o.outside("ListChoiceOptions")
}

func (o outsideTxQuerier) ListTodos(context.Context, int64) ([]db.Todo, error) {
	return nil, o.outside("ListTodos")
}

func (o outsideTxQuerier) ListTodoAssignees(context.Context, int64) ([]db.ListTodoAssigneesRow, error) {
	return nil, o.outside("ListTodoAssignees")
}

// optionsFailTx hands fn a querier whose ListChoiceOptions fails and whose other reads go to the transaction.
type optionsFailTx struct{ inner Transactor }

func (o optionsFailTx) InTx(ctx context.Context, fn func(db.Querier) error) error {
	return o.inner.InTx(ctx, func(q db.Querier) error { return fn(failOptionsQuerier{Querier: q}) })
}

type failOptionsQuerier struct{ db.Querier }

func (failOptionsQuerier) ListChoiceOptions(context.Context, int64) ([]db.ListChoiceOptionsRow, error) {
	return nil, errBoom
}

// ---- options, reads, locks -------------------------------------------------------------------------------------------------

func TestExportValidatesOptionsBeforeAnyRead(t *testing.T) {
	hn := newHarness(t)
	trip, _ := seedSentinelTrip(t, hn.store)
	counter := &countingTx{inner: hn.store}
	s := newItemService(outsideTxQuerier{t: t}, counter, nil)
	cases := []struct {
		name string
		opts exportOptions
		want error
	}{
		{"unknown profile", exportOptions{Profile: "zip"}, errUnknownProfile},
		{"empty profile", exportOptions{}, errUnknownProfile},
		{"copy with include", exportOptions{Profile: profileCopy, Include: []privateCategory{catCosts}}, errIncludeNotAllowed},
		{"download with exclude", exportOptions{Profile: profileDownload, Exclude: []privateCategory{catPeoplesNames}}, errExcludeNotAllowed},
		{"unknown include category", exportOptions{Profile: profileDownload, Include: []privateCategory{"moods"}}, errUnknownCategory},
		{"unknown exclude category", exportOptions{Profile: profileCopy, Exclude: []privateCategory{"moods"}}, errUnknownCategory},
		{"exclude a known category that is not names", exportOptions{Profile: profileCopy, Exclude: []privateCategory{catNotes}}, errExcludeNotAllowed},
	}
	for _, c := range cases {
		got, err := s.Export(context.Background(), pOwner, trip, c.opts)
		if !errors.Is(err, c.want) {
			t.Errorf("%s: err = %v, want %v", c.name, err, c.want)
		}
		if !reflect.DeepEqual(got, tripExport{}) {
			t.Errorf("%s: a refused export returned data", c.name)
		}
	}
	if counter.calls != 0 {
		t.Errorf("a bad option opened %d transactions, want 0", counter.calls)
	}
}

func TestExportReadsEverythingInsideItsTransaction(t *testing.T) {
	hn := newHarness(t)
	trip, _ := seedSentinelTrip(t, hn.store)
	s := newItemService(outsideTxQuerier{t: t}, hn.store, nil)
	got := mustExport(t, s, pOwner, trip, allCategoriesIncluded)
	if len(got.Items) != 2 || len(got.Ideas) != 1 || len(got.Choices) != 1 || len(got.Types) != 1 {
		t.Fatalf("export = %+v, want every record", got)
	}
}

func TestExportWaitsForTheTripLock(t *testing.T) {
	hn := newHarness(t)
	trip, _ := seedSentinelTrip(t, hn.store)
	ctx := context.Background()
	locked, release := make(chan struct{}), make(chan struct{})
	var once sync.Once
	releaseHolder := func() { once.Do(func() { close(release) }) }
	t.Cleanup(releaseHolder)
	holderDone := make(chan error, 1)
	go func() {
		holderDone <- hn.store.InTx(ctx, func(q db.Querier) error {
			_, err := q.GetTripForMemberForUpdate(ctx, db.GetTripForMemberForUpdateParams{TripID: trip, Email: pOwner})
			close(locked)
			if err != nil {
				return err
			}
			<-release
			return nil
		})
	}()
	<-locked
	type result struct {
		got tripExport
		err error
	}
	done := make(chan result, 1)
	go func() {
		got, err := hn.srv.Items.Export(ctx, pViewer, trip, allCategoriesIncluded)
		done <- result{got, err}
	}()
	select {
	case r := <-done:
		t.Fatalf("Export returned while another transaction held the trip lock: %+v, %v", r.got, r.err)
	case <-time.After(150 * time.Millisecond):
	}
	releaseHolder()
	if err := <-holderDone; err != nil {
		t.Fatalf("holder = %v", err)
	}
	select {
	case r := <-done:
		if r.err != nil || len(r.got.Items) != 2 {
			t.Fatalf("Export after the release = %d items, %v", len(r.got.Items), r.err)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("Export did not finish after the lock was released")
	}
}

func TestExportFailedReadReturnsItsErrorAndNoExport(t *testing.T) {
	cases := []struct {
		name string
		arm  func(*fakeStore)
		tx   func(*fakeStore) Transactor
	}{
		{"trip", func(s *fakeStore) { s.failTripStore = errBoom }, nil},
		{"types", func(s *fakeStore) { s.failCustomTypeStore = errBoom }, nil},
		{"items", func(s *fakeStore) { s.failItemStore = errBoom }, nil},
		{"ideas", func(s *fakeStore) { s.failIdeaStore = errBoom }, nil},
		{"author names", func(s *fakeStore) { s.failIdeaAuthorNames = errBoom }, nil},
		{"choices", func(s *fakeStore) { s.failChoiceStore = errBoom }, nil},
		{"choice options", func(*fakeStore) {}, func(s *fakeStore) Transactor { return optionsFailTx{inner: s} }},
		{"to-dos", func(s *fakeStore) { s.failTodoListStore = errBoom }, nil},
		{"to-do assignees", func(s *fakeStore) { s.failTodoAssigneeStore = errBoom }, nil},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			hn := newHarness(t)
			trip, _ := seedSentinelTrip(t, hn.store)
			c.arm(hn.store)
			s := hn.srv.Items
			if c.tx != nil {
				s = newItemService(hn.store, c.tx(hn.store), nil)
			}
			got, err := s.Export(context.Background(), pOwner, trip, allCategoriesIncluded)
			if !errors.Is(err, errBoom) {
				t.Fatalf("err = %v, want the read's error", err)
			}
			if !reflect.DeepEqual(got, tripExport{}) {
				t.Fatalf("a failed read returned a partial export: %+v", got)
			}
		})
	}
}

func TestExportWritesNothing(t *testing.T) {
	hn := newHarness(t)
	trip, _ := seedSentinelTrip(t, hn.store)
	before := snapshot(hn.store)
	mustExport(t, hn.srv.Items, pOwner, trip, exportOptions{Profile: profileDownload})
	mustExport(t, hn.srv.Items, pOwner, trip, exportOptions{Profile: profileCopy})
	if after := snapshot(hn.store); after != before {
		t.Errorf("Export changed the stored state")
	}
}

func TestExportRoles(t *testing.T) {
	hn := newHarness(t)
	active, sentinels := seedSentinelTrip(t, hn.store)
	draft := seedFull(hn.store, "draft", 1)
	for _, who := range []string{pOwner, pEditor, pViewer} {
		if got := mustExport(t, hn.srv.Items, who, active, allCategoriesIncluded); got.Trip.ID != active {
			t.Errorf("%s got trip %d", who, got.Trip.ID)
		}
		for _, c := range leakCases()[:2] { // the download default and the copy profile
			got := mustExport(t, hn.srv.Items, who, active, c.opts)
			assertNoLeak(t, got, sentinels, setOfCategories(c.want))
		}
	}
	if got := mustExport(t, hn.srv.Items, pOwner, draft, allCategoriesIncluded); got.Trip.ID != draft {
		t.Errorf("the owner of a draft got trip %d", got.Trip.ID)
	}
	denied := []struct {
		name  string
		actor string
		trip  int64
		want  error
	}{
		{"non-member", pStranger, active, errTripNotFound},
		{"editor of a draft", pEditor, draft, errTripNotFound},
		{"viewer of a draft", pViewer, draft, errTripNotFound},
		{"unknown role", pOdd, active, errRoleDenied},
		{"no such trip", pOwner, 9999, errTripNotFound},
	}
	for _, d := range denied {
		got, err := hn.srv.Items.Export(context.Background(), d.actor, d.trip, allCategoriesIncluded)
		if !errors.Is(err, d.want) || !reflect.DeepEqual(got, tripExport{}) {
			t.Errorf("%s: (%+v, %v), want %v and no export", d.name, got, err, d.want)
		}
	}
}

// ---- shape -----------------------------------------------------------------------------------------------------------------

func TestExportOfAnEmptyTripIsClean(t *testing.T) {
	hn := newHarness(t)
	trip := seedFull(hn.store, "active", 1)
	got := mustExport(t, hn.srv.Items, pOwner, trip, allCategoriesIncluded)
	if got.Trip.ID != trip || got.Trip.Name != "Old" || got.Trip.Version != 1 || got.Profile != profileDownload {
		t.Fatalf("export = %+v", got)
	}
	raw := rawFields(t, got)
	for _, k := range []string{"types", "items", "ideas", "choices", "todos", "excluded"} {
		if raw[k] != "[]" {
			t.Errorf("%s encodes as %s, want []", k, raw[k])
		}
	}
}

func TestExportEmptyArraysNeverEncodeAsNull(t *testing.T) {
	hn := newHarness(t)
	trip := seedFull(hn.store, "active", 1)
	item := seedFood(hn.store, trip, "Lunch", "2027-01-02", 1)
	hn.store.seedChoice(db.Choice{TripID: trip}, 9991, 9992) // both options point at items that do not exist
	got := mustExport(t, hn.srv.Items, pOwner, trip, allCategoriesIncluded)
	if len(got.Choices) != 1 || len(got.Choices[0].ItemIDs) != 0 || len(got.Items) != 1 || got.Items[0].ID != item {
		t.Fatalf("export = %+v", got)
	}
	choices := rawFields(t, got)["choices"]
	if !strings.Contains(choices, `"item_ids":[]`) {
		t.Errorf("choices = %s, want item_ids as []", choices)
	}
	if raw := rawFields(t, got); strings.Contains(raw["ideas"], "null") || strings.Contains(raw["types"], "null") || raw["excluded"] != "[]" {
		t.Errorf("raw = %v", raw)
	}
}

func TestExportNamesAnAssigneeOnlyWhileTheyAreOnTheTrip(t *testing.T) {
	hn := newHarness(t)
	trip, _ := seedSentinelTrip(t, hn.store)
	todoID := hn.store.todoRows()[0].ID
	// a second person is assigned too, then leaves the trip: their assignee row stays stored but is never exported
	hn.store.seedTripMember(trip, pStranger, "viewer")
	seedDisplayName(hn.store, pStranger, "zqxLeaverzqx")
	hn.store.mu.Lock()
	hn.store.todoAssignees = append(hn.store.todoAssignees, db.TodoAssignee{TodoID: todoID, TripID: trip, Email: pStranger})
	hn.store.mu.Unlock()
	if got := mustExport(t, hn.srv.Items, pOwner, trip, allCategoriesIncluded); len(got.Todos[0].Assignees) != 2 {
		t.Fatalf("assignees = %v, want the owner and the new member", got.Todos[0].Assignees)
	}
	hn.store.mu.Lock()
	hn.store.removeTripMemberLocked(trip, pStranger)
	hn.store.mu.Unlock()
	got := mustExport(t, hn.srv.Items, pOwner, trip, allCategoriesIncluded)
	if len(got.Todos[0].Assignees) != 1 || strings.Contains(got.Todos[0].Assignees[0], "zqxLeaverzqx") {
		t.Errorf("assignees = %v, want only the owner once the other person left", got.Todos[0].Assignees)
	}
	if len(hn.store.todoAssigneeRows()) != 2 {
		t.Errorf("the departed person's assignee row was removed by an export")
	}
}

func TestExportOfATodoWithNoAssigneesEncodesEmptyNames(t *testing.T) {
	hn := newHarness(t)
	trip := seedFull(hn.store, "active", 1)
	hn.store.seedTodo(db.Todo{TripID: trip, Title: "Book", StartDate: dateOf("2027-01-01")})
	for _, opts := range []exportOptions{allCategoriesIncluded, {Profile: profileCopy}} {
		raw := rawFields(t, mustExport(t, hn.srv.Items, pOwner, trip, opts))["todos"]
		if !strings.Contains(raw, `"assignees":[]`) || strings.Contains(raw, `"assignees":null`) {
			t.Errorf("%+v: todos = %s, want assignees as []", opts, raw)
		}
	}
}

// rawFields returns each top-level field of the export as its raw JSON.
func rawFields(t *testing.T, v tripExport) map[string]string {
	t.Helper()
	buf, err := json.Marshal(v)
	if err != nil {
		t.Fatal(err)
	}
	var raw map[string]json.RawMessage
	if err := json.Unmarshal(buf, &raw); err != nil {
		t.Fatal(err)
	}
	out := map[string]string{}
	for k, v := range raw {
		out[k] = string(v)
	}
	return out
}

func TestExportDropsAnOptionWhoseItemIsMissing(t *testing.T) {
	hn := newHarness(t)
	trip := seedFull(hn.store, "active", 1)
	a := seedFood(hn.store, trip, "A", "2027-01-02", 1)
	b := seedFood(hn.store, trip, "B", "2027-01-01", 1)
	hn.store.seedChoice(db.Choice{TripID: trip}, a, 9991, b)
	got := mustExport(t, hn.srv.Items, pOwner, trip, allCategoriesIncluded)
	if len(got.Choices) != 1 || !reflect.DeepEqual(got.Choices[0].ItemIDs, []int64{b, a}) {
		t.Fatalf("choices = %+v, want the existing items [%d %d] in timeline order", got.Choices, b, a)
	}
	exported := map[int64]bool{}
	for _, it := range got.Items {
		exported[it.ID] = true
	}
	for _, id := range got.Choices[0].ItemIDs {
		if !exported[id] {
			t.Errorf("choice item %d is not an exported item", id)
		}
	}
}

func TestExportNamesAnAuthorOnlyWhileTheyAreOnTheTrip(t *testing.T) {
	hn := newHarness(t)
	trip, _ := seedSentinelTrip(t, hn.store)
	former := seedIdeaBy(hn.store, trip, pStranger, "Left behind")
	seedDisplayName(hn.store, pStranger, "zqxFormerNamezqx")
	hn.store.seedTripMember(trip, pStranger, "editor")
	before := mustExport(t, hn.srv.Items, pOwner, trip, allCategoriesIncluded)
	if name := ideaNameByID(before, former); name != "zqxFormerNamezqx" {
		t.Fatalf("before removal the author name = %q", name)
	}
	if _, err := hn.store.ClearIdeaAuthor(context.Background(), db.ClearIdeaAuthorParams{TripID: trip, Email: pStranger}); err != nil {
		t.Fatal(err)
	}
	after := mustExport(t, hn.srv.Items, pOwner, trip, allCategoriesIncluded)
	if name := ideaNameByID(after, former); name != "" {
		t.Errorf("a former member's idea has AuthorName %q, want empty", name)
	}
	if raw := rawFields(t, after)["ideas"]; strings.Contains(raw, "zqxFormerNamezqx") {
		t.Errorf("the former member's name is still in the export")
	}
}

func ideaNameByID(e tripExport, id int64) string {
	for _, i := range e.Ideas {
		if i.ID == id {
			return i.AuthorName
		}
	}
	return "<no such idea>"
}

func TestExportedExcludedListFollowsTheProfile(t *testing.T) {
	hn := newHarness(t)
	trip, _ := seedSentinelTrip(t, hn.store)
	cases := []struct {
		opts exportOptions
		want []privateCategory
	}{
		{exportOptions{Profile: profileDownload}, allPrivateCategories},
		{exportOptions{Profile: profileDownload, Include: []privateCategory{catNotes, catCosts}},
			[]privateCategory{catConfirmationNumbers, catExactAddresses, catTodos, catPeoplesNames}},
		{exportOptions{Profile: profileCopy}, []privateCategory{catConfirmationNumbers, catCosts}},
		{exportOptions{Profile: profileCopy, Exclude: []privateCategory{catPeoplesNames}},
			[]privateCategory{catConfirmationNumbers, catCosts, catPeoplesNames}},
		{allCategoriesIncluded, []privateCategory{}},
	}
	for _, c := range cases {
		got := mustExport(t, hn.srv.Items, pOwner, trip, c.opts)
		if got.Profile != c.opts.Profile || !reflect.DeepEqual(got.Excluded, c.want) {
			t.Errorf("%+v: profile %q excluded %v, want %v", c.opts, got.Profile, got.Excluded, c.want)
		}
	}
}

// ---- values ----------------------------------------------------------------------------------------------------------------

func asMap(t *testing.T, v any) map[string]any {
	t.Helper()
	buf, err := json.Marshal(v)
	if err != nil {
		t.Fatal(err)
	}
	var m map[string]any
	if err := json.Unmarshal(buf, &m); err != nil {
		t.Fatal(err)
	}
	return m
}

func without(m map[string]any, keys ...string) map[string]any {
	for _, k := range keys {
		delete(m, k)
	}
	return m
}

func blank(m map[string]any, keys ...string) map[string]any {
	for _, k := range keys {
		m[k] = ""
	}
	return m
}

func exportItemsByID(e tripExport) map[int64]exportItem {
	out := map[int64]exportItem{}
	for _, it := range e.Items {
		out[it.ID] = it
	}
	return out
}

func sameMap(t *testing.T, label string, got, want map[string]any) {
	t.Helper()
	if !reflect.DeepEqual(got, want) {
		g, _ := json.Marshal(got)
		w, _ := json.Marshal(want)
		t.Errorf("%s = %s, want %s", label, g, w)
	}
}

// TestExportValuesEqualTheStoredOnes compares every exported record with the matching *Out rendering of the stored row,
// less the fields the export never carries. With every category included each field equals its stored value; under the
// download default each excluded field is present as an empty string.
func TestExportValuesEqualTheStoredOnes(t *testing.T) {
	hn := newHarness(t)
	st := hn.store
	tripID, _ := seedSentinelTrip(t, st)
	names, err := authorNameMap(context.Background(), st, tripID)
	if err != nil {
		t.Fatal(err)
	}
	full := mustExport(t, hn.srv.Items, pOwner, tripID, allCategoriesIncluded)
	dflt := mustExport(t, hn.srv.Items, pOwner, tripID, exportOptions{Profile: profileDownload})

	var stored db.Trip
	for _, tr := range st.tripRows() {
		if tr.ID == tripID {
			stored = tr
		}
	}
	wantTrip := without(asMap(t, tripJSON(tripView{Trip: stored, Role: roleOwner})), "status", "role", "updated_at")
	sameMap(t, "trip", asMap(t, full.Trip), wantTrip)
	sameMap(t, "trip (download)", asMap(t, dflt.Trip), wantTrip)

	if len(full.Types) != len(st.customTypeRows()) || len(full.Items) != len(st.itemRows()) || len(full.Ideas) != len(st.ideaRows()) ||
		len(full.Choices) != len(st.choiceRows()) {
		t.Fatalf("record counts differ from the store: %+v", full)
	}
	for i, ty := range st.customTypeRows() {
		want := without(asMap(t, typeJSON(ty)), "updated_at")
		sameMap(t, "type", asMap(t, full.Types[i]), want)
		sameMap(t, "type (download)", asMap(t, dflt.Types[i]), want)
	}
	fullItems, dfltItems := exportItemsByID(full), exportItemsByID(dflt)
	for _, it := range st.itemRows() {
		want := without(asMap(t, itemJSON(it)), "updated_at")
		sameMap(t, "item", asMap(t, fullItems[it.ID]), want)
		sameMap(t, "item (download)", asMap(t, dfltItems[it.ID]),
			blank(without(asMap(t, itemJSON(it)), "updated_at"), "confirmation_number", "address", "cost", "notes"))
		if fullItems[it.ID].Link != it.Link || dfltItems[it.ID].Link != it.Link || it.Link == "" {
			t.Errorf("item %d link = %q / %q, stored %q", it.ID, fullItems[it.ID].Link, dfltItems[it.ID].Link, it.Link)
		}
	}
	for i, id := range st.ideaRows() {
		base := without(asMap(t, ideaOutFor(id, roleOwner, pOwner, names)), "updated_at", "author_email", "can_edit")
		wantFull := maps.Clone(base)
		wantFull["author_name"] = names[strings.ToLower(id.AuthorEmail.String)]
		sameMap(t, "idea", asMap(t, full.Ideas[i]), wantFull)
		sameMap(t, "idea (download)", asMap(t, dflt.Ideas[i]), blank(base, "note", "author_name"))
	}
	for i, c := range st.choiceRows() {
		want := map[string]any{"id": float64(c.ID), "version": float64(c.Version), "item_ids": []any{}}
		for _, id := range full.Choices[i].ItemIDs {
			want["item_ids"] = append(want["item_ids"].([]any), float64(id))
		}
		sameMap(t, "choice", asMap(t, full.Choices[i]), want)
		if len(full.Choices[i].ItemIDs) != 2 {
			t.Errorf("choice %d has %d items, want the two seeded", c.ID, len(full.Choices[i].ItemIDs))
		}
		for _, id := range full.Choices[i].ItemIDs {
			if _, ok := fullItems[id]; !ok {
				t.Errorf("choice %d item %d is not an exported item", c.ID, id)
			}
		}
	}
}

func TestExportedTodosEqualTheStoredOnes(t *testing.T) {
	hn := newHarness(t)
	st := hn.store
	tripID, _ := seedSentinelTrip(t, st)
	full := mustExport(t, hn.srv.Items, pOwner, tripID, allCategoriesIncluded)
	dflt := mustExport(t, hn.srv.Items, pOwner, tripID, exportOptions{Profile: profileDownload})
	stored := st.todoRows()
	if len(full.Todos) != len(stored) || len(stored) != 1 {
		t.Fatalf("to-do counts: export %d, stored %d, want the one seeded", len(full.Todos), len(stored))
	}
	td := stored[0]
	want := map[string]any{"id": float64(td.ID), "item_id": float64(td.ItemID.Int64), "title": td.Title,
		"start_date": td.StartDate.Time.Format(dateLayout), "due_date": td.DueDate.Time.Format(dateLayout), "cadence": td.Cadence,
		"cadence_days": float64(td.CadenceDays.Int16), "assignees": []any{st.personSettings[pOwner].DisplayName}}
	sameMap(t, "todo", asMap(t, full.Todos[0]), want)
	if len(dflt.Todos) != 0 {
		t.Errorf("the download default exported %d to-dos, want none", len(dflt.Todos))
	}
	for _, k := range []string{"done", "done_by", "done_at", "version", "email"} {
		if _, has := asMap(t, full.Todos[0])[k]; has {
			t.Errorf("the export carries %q", k)
		}
	}
}

// exportLeafExceptions names a leaf that is legitimately zero in every record of the all-categories export, with a reason.
var exportLeafExceptions = map[string]string{}

func TestEveryExportedFieldIsSetByTheSeed(t *testing.T) {
	hn := newHarness(t)
	tripID, _ := seedSentinelTrip(t, hn.store)
	full := mustExport(t, hn.srv.Items, pOwner, tripID, allCategoriesIncluded)
	if got := zeroLeafProblems(full, exportMetadataFields, exportLeafExceptions); len(got) != 0 {
		t.Fatalf("zero leaves: %v", got)
	}
}
