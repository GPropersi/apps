package app

import (
	"encoding/json"
	"io"
	"log/slog"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"testing"
	"time"

	"github.com/jackc/pgx/v5/pgtype"

	"github.com/gpropersi/apps/apps/trips/internal/app/db"
)

// TestBrowserHarness is not a unit test: apps/trips/test_browser.sh starts it (TRIPS_HARNESS_READY set) to serve the real
// handler, the real security headers and a built SPA over the in-memory fake store on a loopback TLS port, for the
// Playwright suite. Identity comes from the X-Test-Email header. It writes the port and the seeded trip ids to the ready
// file and runs until "<ready>.stop" appears.
func TestBrowserHarness(t *testing.T) {
	ready := os.Getenv("TRIPS_HARNESS_READY")
	if ready == "" {
		t.Skip("TRIPS_HARNESS_READY is not set; run apps/trips/test_browser.sh")
	}
	static := os.Getenv("TRIPS_HARNESS_STATIC")
	if static == "" {
		t.Fatal("TRIPS_HARNESS_STATIC is not set")
	}
	store := newFakeStore()
	trip, empty, stays := seedBrowserTrips(store)
	edit, editEmpty := seedEditingTrips(store)
	share, shareDraft := seedSharingTrips(store)
	ideas := seedIdeasTrip(store)
	choices := seedChoicesTrip(store)
	todos := seedTodosTrip(store)
	logger := slog.New(slog.NewTextHandler(io.Discard, nil))
	srv := &Server{Store: store, Queue: &fakeQueue{}, Jobs: http.NotFoundHandler(), Static: os.DirFS(static), Logger: logger,
		Auth: fakeAuth.Middleware, EmailOf: fakeAuth.EmailOf, Tx: store,
		Trips: newTripService(store, store, logger), Items: newItemService(store, store, logger),
		Members: newMemberService(store, store, logger), Ideas: newIdeaService(store, store, logger),
		Choices: newChoiceService(store, store, logger), Todos: newTodoService(store, store, logger, wallClock)}
	ts := httptest.NewUnstartedServer(srv.Handler())
	ts.StartTLS()
	defer ts.Close()

	addr, ok := ts.Listener.Addr().(*net.TCPAddr)
	if !ok {
		t.Fatalf("listener address is %T, want *net.TCPAddr", ts.Listener.Addr())
	}
	body, err := json.Marshal(map[string]any{"port": addr.Port, "trip": trip, "empty": empty, "stays": stays,
		"edit": edit, "editEmpty": editEmpty, "share": share, "shareDraft": shareDraft, "ideas": ideas, "choices": choices, "todos": todos})
	if err != nil {
		t.Fatal(err)
	}
	// Write then rename so the script never reads a half-written file.
	if err := os.WriteFile(ready+".tmp", body, 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.Rename(ready+".tmp", ready); err != nil {
		t.Fatal(err)
	}
	// Ends cleanly before `go test -timeout 1450s` and the script's `timeout -k 5 1500` can fire.
	deadline := time.Now().Add(24 * time.Minute)
	for time.Now().Before(deadline) {
		if _, err := os.Stat(ready + ".stop"); err == nil {
			return
		}
		time.Sleep(200 * time.Millisecond)
	}
	t.Fatal("no stop file within 24 minutes")
}

func tmOf(hour, minute int64) pgtype.Time {
	return pgtype.Time{Microseconds: (hour*60 + minute) * 60 * 1_000_000, Valid: true}
}

func textOf(s string) pgtype.Text { return pgtype.Text{String: s, Valid: true} }

// seedTripWithMembers seeds an active Lisbon-zone trip owned by owner@x.y with viewer@x.y as a viewer.
func seedTripWithMembers(st *fakeStore, name, start, end string) int64 {
	id := st.seedTrip(db.Trip{Name: name, StartDate: dateOf(start), EndDate: dateOf(end), TimeZone: "Europe/Lisbon",
		Status: "active", Version: 1})
	st.seedTripMember(id, pOwner, "owner")
	st.seedTripMember(id, pViewer, "viewer")
	return id
}

// seedItemDefaults seeds an item at version 1, in the Lisbon zone unless it names one.
func seedItemDefaults(st *fakeStore, it db.Item) {
	it.Version = 1
	if it.TimeZone == "" {
		it.TimeZone = "Europe/Lisbon"
	}
	st.seedItem(it)
}

// seedBrowserTrips seeds the three trips the Playwright suite reads: the Portugal trip, an empty one and one with two
// overlapping stays. owner@x.y owns each; viewer@x.y is a viewer of each.
func seedBrowserTrips(st *fakeStore) (trip, empty, stays int64) {
	trip = seedTripWithMembers(st, "Portugal", "2027-05-01", "2027-05-07")
	empty = seedTripWithMembers(st, "Empty trip", "2027-07-01", "2027-07-03")
	stays = seedTripWithMembers(st, "Two stays", "2027-06-01", "2027-06-05")

	const lis = "Europe/Lisbon"
	const ny = "America/New_York"
	ctype := st.seedCustomType(db.CustomType{TripID: trip, Name: "Photo walk", Icon: "star", Tint: 2, Version: 1})

	seedItemDefaults(st, db.Item{TripID: trip, Type: "travel", Title: "Flight to Lisbon", StartDate: dateOf("2027-05-01"), StartTime: tmOf(21, 30),
		TimeZone: ny, EndDate: dateOf("2027-05-02"), EndTime: tmOf(9, 40), EndTimeZone: textOf(lis)})
	seedItemDefaults(st, db.Item{TripID: trip, Type: "stay", Title: "Hotel Alfama", StartDate: dateOf("2027-05-02"), StartTime: tmOf(15, 0),
		EndDate: dateOf("2027-05-04"), EndTime: tmOf(11, 0), Address: "Rua de Sao Tome 12, Lisbon"})
	seedItemDefaults(st, db.Item{TripID: trip, Type: "activity", Title: "Castle tour", StartDate: dateOf("2027-05-03"), StartTime: tmOf(10, 0),
		EndTime: tmOf(12, 0), Address: "Castelo de Sao Jorge, Lisbon"})
	seedItemDefaults(st, db.Item{TripID: trip, Type: "explore", Title: "Tram 28 ride", StartDate: dateOf("2027-05-03"), StartTime: tmOf(11, 0),
		EndTime: tmOf(12, 30)})
	seedItemDefaults(st, db.Item{TripID: trip, Type: "food", Title: "Pasteis de nata", StartDate: dateOf("2027-05-03"), Slot: textOf("afternoon"),
		Notes: "Queue early"})
	seedItemDefaults(st, db.Item{TripID: trip, Type: "stay", Title: "Casa Sintra", StartDate: dateOf("2027-05-05"), EndDate: dateOf("2027-05-07"),
		Address: "Rua Consiglieri Pedroso 3, Sintra"})
	seedItemDefaults(st, db.Item{TripID: trip, Type: "custom", CustomTypeID: pgInt8(ctype), Title: "Sunset photo walk", StartDate: dateOf("2027-05-05"),
		Slot: textOf("evening")})
	seedItemDefaults(st, db.Item{TripID: trip, Type: "travel", Title: "Flight home", StartDate: dateOf("2027-05-07"), StartTime: tmOf(15, 0),
		EndDate: dateOf("2027-05-07"), EndTime: tmOf(18, 0), EndTimeZone: textOf(ny)})
	seedItemDefaults(st, db.Item{TripID: trip, Type: "food", Title: "Farewell dinner", StartDate: dateOf("2027-05-08"), Slot: textOf("evening")})

	seedItemDefaults(st, db.Item{TripID: stays, Type: "stay", Title: "Hotel A", StartDate: dateOf("2027-06-01"), EndDate: dateOf("2027-06-04")})
	seedItemDefaults(st, db.Item{TripID: stays, Type: "stay", Title: "Hotel B", StartDate: dateOf("2027-06-02"), EndDate: dateOf("2027-06-05")})
	return trip, empty, stays
}

// seedSharingTrips seeds the two trips only the sharing spec writes to: "Sharing" (owner@x.y owns, editor@x.y edits,
// viewer@x.y views, no items: each scenario creates its own) and the draft "Sharing draft" owned by owner@x.y alone. It
// also records two people the Share dialog's member search can find (neither is on a trip).
func seedSharingTrips(st *fakeStore) (share, shareDraft int64) {
	share = seedTripWithMembers(st, "Sharing", "2027-05-01", "2027-05-07")
	st.seedTripMember(share, pEditor, "editor")
	shareDraft = st.seedTrip(db.Trip{Name: "Sharing draft", StartDate: dateOf("2027-08-01"), EndDate: dateOf("2027-08-03"),
		TimeZone: "Europe/Lisbon", Status: "draft", Version: 1})
	st.seedTripMember(shareDraft, pOwner, "owner")
	st.seedMembers("pat.combo@x.y", "pam.combo@x.y")
	return share, shareDraft
}

// seedIdeasTrip seeds the one trip only the ideas spec uses ("Ideas": owner@x.y owns, editor@x.y edits, viewer@x.y views):
// a stay with one idea, a timed item with two, a day idea, and two Anytime ideas (one authored by viewer@x.y, one by a
// former member). The other trips are untouched. Scenarios create and remove their own ideas beside these fixed ones.
func seedIdeasTrip(st *fakeStore) int64 {
	id := seedTripWithMembers(st, "Ideas", "2027-05-01", "2027-05-07")
	st.seedTripMember(id, pEditor, "editor")
	stay := st.seedItem(db.Item{TripID: id, Type: "stay", Title: "Ideas hotel", StartDate: dateOf("2027-05-02"), StartTime: tmOf(15, 0),
		EndDate: dateOf("2027-05-05"), EndTime: tmOf(11, 0), Address: "Rua do Alecrim 1, Lisbon", Version: 1, TimeZone: "Europe/Lisbon"})
	tour := st.seedItem(db.Item{TripID: id, Type: "activity", Title: "Ideas castle tour", StartDate: dateOf("2027-05-03"), StartTime: tmOf(10, 0),
		EndTime: tmOf(12, 0), Version: 1, TimeZone: "Europe/Lisbon"})
	st.seedIdea(db.Idea{TripID: id, Type: "food", Title: "Rooftop bar near the hotel", ItemID: pgInt8(stay), AuthorEmail: textOf(pOwner)})
	st.seedIdea(db.Idea{TripID: id, Type: "explore", Title: "Queue tip for the castle", Note: "Go before nine", ItemID: pgInt8(tour), AuthorEmail: textOf(pOwner)})
	st.seedIdea(db.Idea{TripID: id, Type: "activity", Title: "Audio guide for the castle", ItemID: pgInt8(tour), AuthorEmail: textOf(pOwner)})
	st.seedIdea(db.Idea{TripID: id, Type: "activity", Title: "Day trip to Sintra", Day: dateOf("2027-05-04"), AuthorEmail: textOf(pEditor)})
	st.seedIdea(db.Idea{TripID: id, Type: "rest", Title: "Bookshop browse", AuthorEmail: textOf(pViewer)})
	st.seedIdea(db.Idea{TripID: id, Type: "food", Title: "Fado night", Note: "Book ahead"})
	return id
}

// seedChoicesTrip seeds the one trip only the choices spec uses ("Choices": owner@x.y owns, editor@x.y edits, viewer@x.y
// views). On 2027-05-03 a two-option afternoon choice ("Choices castle tour" with an address, "Choices pasteis") with marks
// from the owner and the editor on the castle tour, an idea on the castle tour, and an outside plan ("Choices tram ride")
// that overlaps the castle tour. On 2027-05-05 two together plans in no choice ("Choices lunch one" and "two").
func seedChoicesTrip(st *fakeStore) int64 {
	id := seedTripWithMembers(st, "Choices", "2027-05-01", "2027-05-07")
	st.seedTripMember(id, pEditor, "editor")
	castle := st.seedItem(db.Item{TripID: id, Type: "activity", Title: "Choices castle tour", StartDate: dateOf("2027-05-03"), StartTime: tmOf(13, 0),
		EndTime: tmOf(15, 0), Address: "Castelo de Sao Jorge, Lisbon", Version: 1, TimeZone: "Europe/Lisbon"})
	pasteis := st.seedItem(db.Item{TripID: id, Type: "food", Title: "Choices pasteis", StartDate: dateOf("2027-05-03"), StartTime: tmOf(15, 0),
		EndTime: tmOf(16, 0), Version: 1, TimeZone: "Europe/Lisbon"})
	st.seedItem(db.Item{TripID: id, Type: "explore", Title: "Choices tram ride", StartDate: dateOf("2027-05-03"), StartTime: tmOf(14, 0),
		EndTime: tmOf(15, 30), Version: 1, TimeZone: "Europe/Lisbon"})
	st.seedChoice(db.Choice{TripID: id}, castle, pasteis)
	st.seedMark(db.Mark{TripID: id, Email: pOwner, ItemID: pgInt8(castle)})
	st.seedMark(db.Mark{TripID: id, Email: pEditor, ItemID: pgInt8(castle)})
	st.seedIdea(db.Idea{TripID: id, Type: "activity", Title: "Choices audio guide", ItemID: pgInt8(castle), AuthorEmail: textOf(pOwner)})
	seedItemDefaults(st, db.Item{TripID: id, Type: "food", Title: "Choices lunch one", StartDate: dateOf("2027-05-05"), StartTime: tmOf(12, 30),
		EndTime: tmOf(13, 15)})
	seedItemDefaults(st, db.Item{TripID: id, Type: "food", Title: "Choices lunch two", StartDate: dateOf("2027-05-05"), StartTime: tmOf(13, 30),
		EndTime: tmOf(14, 15)})
	return id
}

// todosLongTitle is one unbroken run of letters, to prove a long title wraps inside its row at 320 px.
const todosLongTitle = "Todos-supercalifragilisticexpialidocious-confirmation-of-the-airport-transfer-booking-reference-number"

// seedTodosTrip seeds the one trip only the todos spec uses ("Todos": owner@x.y owns, editor@x.y edits, viewer@x.y views).
// Every date is fixed and far from any run date, so "overdue" never depends on today: the trip, both plans and the future
// to-dos are in 2099; the overdue and the done to-do are unlinked with start, due and done_at in 2000. Open to-dos:
// "Todos overdue passport" (overdue, owner), "Todos hotel deposit" (on the hotel plan, owner and editor), and the unbroken
// long title (owner); done: "Todos visas" (done by editor). The spec creates, edits and deletes its own beside these.
func seedTodosTrip(st *fakeStore) int64 {
	id := seedTripWithMembers(st, "Todos", "2099-05-01", "2099-05-07")
	st.seedTripMember(id, pEditor, "editor")
	hotel := st.seedItem(db.Item{TripID: id, Type: "stay", Title: "Todos hotel", StartDate: dateOf("2099-05-02"), StartTime: tmOf(15, 0),
		EndDate: dateOf("2099-05-05"), EndTime: tmOf(11, 0), Address: "Rua do Alecrim 1, Lisbon", Version: 1, TimeZone: "Europe/Lisbon"})
	st.seedItem(db.Item{TripID: id, Type: "activity", Title: "Todos castle tour", StartDate: dateOf("2099-05-03"), StartTime: tmOf(10, 0),
		EndTime: tmOf(12, 0), Version: 1, TimeZone: "Europe/Lisbon"})
	st.seedTodo(db.Todo{TripID: id, Title: "Todos overdue passport", StartDate: dateOf("2000-01-01"), DueDate: dateOf("2000-01-10")}, pOwner)
	st.seedTodo(db.Todo{TripID: id, ItemID: pgInt8(hotel), Title: "Todos hotel deposit", StartDate: dateOf("2099-01-01")}, pOwner, pEditor)
	st.seedTodo(db.Todo{TripID: id, Title: todosLongTitle, StartDate: dateOf("2099-01-01"), DueDate: dateOf("2099-04-01")}, pOwner)
	st.seedTodo(db.Todo{TripID: id, Title: "Todos visas", StartDate: dateOf("2000-01-01"), DueDate: dateOf("2000-03-01"), Done: true,
		DoneBy: textOf(pEditor), DoneAt: pgtype.Timestamptz{Time: time.Date(2000, 2, 1, 12, 0, 0, 0, time.UTC), Valid: true}}, pEditor)
	return id
}

// seedEditingTrips seeds the two trips only the editor spec writes to: "Editing" (a few fixed items, one custom type used
// by one item) and the empty "Editing empty". owner@x.y owns each, editor@x.y edits and viewer@x.y views. The spec never
// relies on them beyond the fixed items it reads: every scenario creates its own records through a second session.
func seedEditingTrips(st *fakeStore) (edit, editEmpty int64) {
	edit = seedTripWithMembers(st, "Editing", "2027-05-01", "2027-05-07")
	editEmpty = seedTripWithMembers(st, "Editing empty", "2027-07-01", "2027-07-03")
	st.seedTripMember(edit, pEditor, "editor")
	st.seedTripMember(editEmpty, pEditor, "editor")

	const ny = "America/New_York"
	ctype := st.seedCustomType(db.CustomType{TripID: edit, Name: "Photo walk", Icon: "star", Tint: 2, Version: 1})
	seedItemDefaults(st, db.Item{TripID: edit, Type: "travel", Title: "Edit flight", StartDate: dateOf("2027-05-01"), StartTime: tmOf(21, 30),
		TimeZone: ny, EndDate: dateOf("2027-05-02"), EndTime: tmOf(9, 40), EndTimeZone: textOf("Europe/Lisbon")})
	seedItemDefaults(st, db.Item{TripID: edit, Type: "stay", Title: "Edit hotel", StartDate: dateOf("2027-05-02"), StartTime: tmOf(15, 0),
		EndDate: dateOf("2027-05-05"), EndTime: tmOf(11, 0), Address: "Rua do Alecrim 1, Lisbon"})
	seedItemDefaults(st, db.Item{TripID: edit, Type: "activity", Title: "Edit castle tour", StartDate: dateOf("2027-05-03"), StartTime: tmOf(10, 0),
		EndTime: tmOf(12, 0)})
	seedItemDefaults(st, db.Item{TripID: edit, Type: "food", Title: "Edit pasteis", StartDate: dateOf("2027-05-03"), Slot: textOf("afternoon")})
	seedItemDefaults(st, db.Item{TripID: edit, Type: "custom", CustomTypeID: pgInt8(ctype), Title: "Edit sunset photo walk",
		StartDate: dateOf("2027-05-04"), Slot: textOf("evening")})
	return edit, editEmpty
}
