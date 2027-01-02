package app

import (
	"context"
	"errors"
	"fmt"
	"reflect"
	"strings"
	"sync"
	"testing"

	"github.com/jackc/pgx/v5/pgtype"

	"github.com/gpropersi/apps/apps/trips/internal/app/db"
)

func memReq(email, role string) memberRequest {
	r := memberRequest{}
	if email != "" {
		r.Email = rawJSON(email)
	}
	if role != "" {
		r.Role = rawJSON(role)
	}
	return r
}

func newMemberSvc(t *testing.T) (*memberService, *fakeStore) {
	h := newHarness(t)
	return h.srv.Members, h.store
}

func emailsOf(l []memberOut) string {
	parts := make([]string, 0, len(l))
	for _, m := range l {
		parts = append(parts, m.Email+":"+m.Role)
	}
	return strings.Join(parts, ",")
}

func TestMemberOnlyOwnerManages(t *testing.T) {
	s, st := newMemberSvc(t)
	id := seedFull(st, "active", 1)
	before := st.tripMemberRows()
	ctx := context.Background()
	bodies := []memberRequest{memReq(`"new@x.y"`, `"editor"`), memReq(`5`, `5`), memReq(`"viewer@x.y"`, `"viewer"`)}
	for _, b := range bodies {
		for who, want := range map[string]error{pEditor: errRoleDenied, pViewer: errRoleDenied, pOdd: errRoleDenied, pStranger: errTripNotFound} {
			if _, err := s.Add(ctx, who, id, b); !errors.Is(err, want) {
				t.Errorf("Add by %s = %v, want %v", who, err, want)
			}
			if _, err := s.SetRole(ctx, who, id, b); !errors.Is(err, want) {
				t.Errorf("SetRole by %s = %v, want %v", who, err, want)
			}
		}
	}
	for who, want := range map[string]error{pEditor: errRoleDenied, pViewer: errRoleDenied, pOdd: errRoleDenied, pStranger: errTripNotFound} {
		if _, err := s.Remove(ctx, who, id, pViewer); !errors.Is(err, want) {
			t.Errorf("Remove by %s = %v, want %v", who, err, want)
		}
	}
	if !reflect.DeepEqual(before, st.tripMemberRows()) {
		t.Errorf("rows changed in a refusal: %v -> %v", before, st.tripMemberRows())
	}
	// a draft hides from a non-owner: not found, never denied
	draft := seedFull(st, "draft", 1)
	if _, err := s.Add(ctx, pEditor, draft, memReq(`"n@x.y"`, "")); !errors.Is(err, errTripNotFound) {
		t.Errorf("Add by editor on draft = %v, want not found", err)
	}
}

func TestMemberAddDraftRefused(t *testing.T) {
	s, st := newMemberSvc(t)
	draft := seedFull(st, "draft", 1)
	before := st.tripMemberRows()
	if _, err := s.Add(context.Background(), pOwner, draft, memReq(`"n@x.y"`, "")); !errors.Is(err, errDraftNotShareable) {
		t.Errorf("Add on draft = %v", err)
	}
	if !reflect.DeepEqual(before, st.tripMemberRows()) {
		t.Error("rows changed")
	}
}

func TestMemberAddNormalisesAndDefaults(t *testing.T) {
	s, st := newMemberSvc(t)
	id := seedFull(st, "active", 3)
	ctx := context.Background()
	out, err := s.Add(ctx, pOwner, id, memReq(`"  New@X.Y "`, ""))
	if err != nil {
		t.Fatal(err)
	}
	if got := emailsOf(out); got != "owner@x.y:owner,editor@x.y:editor,new@x.y:viewer,odd@x.y:admin,viewer@x.y:viewer" {
		t.Errorf("list = %s", got)
	}
	out, err = s.Add(ctx, pOwner, id, memReq(`"b@x.y"`, `""`))
	if err != nil || !strings.Contains(emailsOf(out), "b@x.y:viewer") {
		t.Errorf("empty role: %v %v", out, err)
	}
	if _, err := s.Add(ctx, pOwner, id, memReq(`"c@x.y"`, `"editor"`)); err != nil {
		t.Fatal(err)
	}
	for _, tr := range st.tripRows() {
		if tr.ID == id && tr.Version != 3 {
			t.Errorf("version changed to %d", tr.Version)
		}
	}
}

func TestMemberAddValidation(t *testing.T) {
	s, st := newMemberSvc(t)
	id := seedFull(st, "active", 1)
	ctx := context.Background()
	long := `"` + strings.Repeat("a", 251) + `@x.y"`
	cases := []struct {
		name string
		req  memberRequest
		code string
	}{
		{"absent email", memReq("", `"viewer"`), "invalid_email"},
		{"null email", memReq(`null`, ""), "invalid_email"},
		{"number email", memReq(`5`, ""), "invalid_email"},
		{"empty email", memReq(`""`, ""), "invalid_email"},
		{"no at", memReq(`"abc"`, ""), "invalid_email"},
		{"space inside", memReq(`"a b@x.y"`, ""), "invalid_email"},
		{"non ascii", memReq(`"é@x.y"`, ""), "invalid_email"},
		{"too long", memReq(long, ""), "invalid_email"},
		{"null role", memReq(`"n@x.y"`, `null`), "invalid_role"},
		{"number role", memReq(`"n@x.y"`, `5`), "invalid_role"},
		{"owner role", memReq(`"n@x.y"`, `"owner"`), "invalid_role"},
		{"unknown role", memReq(`"n@x.y"`, `"admin"`), "invalid_role"},
		{"own email", memReq(`" OWNER@x.y"`, ""), "self_share"},
		{"bad email beats bad role", memReq(`"abc"`, `"owner"`), "invalid_email"},
		{"bad role beats self", memReq(`"owner@x.y"`, `"owner"`), "invalid_role"},
	}
	for _, c := range cases {
		_, err := s.Add(ctx, pOwner, id, c.req)
		if got := validationCode(t, err); got != c.code {
			t.Errorf("%s: code = %s, want %s", c.name, got, c.code)
		}
	}
}

func TestMemberAddStateRefusals(t *testing.T) {
	s, st := newMemberSvc(t)
	id := seedFull(st, "active", 1)
	ctx := context.Background()
	if _, err := s.Add(ctx, pOwner, id, memReq(`"viewer@x.y"`, `"editor"`)); !errors.Is(err, errAlreadyMember) {
		t.Errorf("duplicate = %v", err)
	}
	if _, err := s.Add(ctx, pOwner, id, memReq(`"odd@x.y"`, "")); !errors.Is(err, errAlreadyMember) {
		t.Errorf("duplicate of odd role = %v", err)
	}
}

func fillTrip(st *fakeStore, id int64, total int) {
	n := len(st.tripMemberRows())
	for i := n; i < total; i++ {
		st.seedTripMember(id, fmt.Sprintf("fill%02d@x.y", i), "viewer")
	}
}

func TestMemberCapAndPrecedenceOnFullTrip(t *testing.T) {
	s, st := newMemberSvc(t)
	id := seedFull(st, "active", 1)
	fillTrip(st, id, maxTripMembers)
	ctx := context.Background()
	if _, err := s.Add(ctx, pOwner, id, memReq(`"new@x.y"`, "")); !errors.Is(err, errTooManyMembers) {
		t.Errorf("31st = %v", err)
	}
	if _, err := s.Add(ctx, pOwner, id, memReq(`"abc"`, "")); validationCode(t, err) != "invalid_email" {
		t.Errorf("malformed on full = %v", err)
	}
	if _, err := s.Add(ctx, pOwner, id, memReq(`"owner@x.y"`, "")); validationCode(t, err) != "self_share" {
		t.Errorf("own email on full = %v", err)
	}
	if _, err := s.Add(ctx, pOwner, id, memReq(`"viewer@x.y"`, "")); !errors.Is(err, errAlreadyMember) {
		t.Errorf("existing on full = %v", err)
	}
	if got := len(st.tripMemberRows()); got != maxTripMembers {
		t.Errorf("rows = %d", got)
	}
}

func TestMemberOwnEmailOnDraftIsSelfShare(t *testing.T) {
	s, st := newMemberSvc(t)
	draft := seedFull(st, "draft", 1)
	_, err := s.Add(context.Background(), pOwner, draft, memReq(`"owner@x.y"`, ""))
	if validationCode(t, err) != "self_share" {
		t.Errorf("err = %v", err)
	}
	_, err = s.Add(context.Background(), pOwner, draft, memReq(`"abc"`, ""))
	if validationCode(t, err) != "invalid_email" {
		t.Errorf("malformed on draft = %v", err)
	}
}

func TestMemberSetRole(t *testing.T) {
	s, st := newMemberSvc(t)
	id := seedFull(st, "active", 4)
	ctx := context.Background()
	out, err := s.SetRole(ctx, pOwner, id, memReq(`"VIEWER@x.y"`, `"editor"`))
	if err != nil || !strings.Contains(emailsOf(out), "viewer@x.y:editor") {
		t.Fatalf("SetRole = %v, %v", out, err)
	}
	before := st.tripMemberRows()
	if _, err := s.SetRole(ctx, pOwner, id, memReq(`"viewer@x.y"`, `"editor"`)); err != nil {
		t.Errorf("same role again = %v", err)
	}
	if !reflect.DeepEqual(before, st.tripMemberRows()) {
		t.Error("same-role changed rows")
	}
	for _, role := range []string{"", `null`, `""`, `5`, `"owner"`, `"admin"`} {
		_, err := s.SetRole(ctx, pOwner, id, memReq(`"viewer@x.y"`, role))
		if validationCode(t, err) != "invalid_role" {
			t.Errorf("role %q = %v", role, err)
		}
	}
	if _, err := s.SetRole(ctx, pOwner, id, memReq(`"ghost@x.y"`, `"editor"`)); !errors.Is(err, errMemberNotFound) {
		t.Errorf("ghost = %v", err)
	}
	if _, err := s.SetRole(ctx, pOwner, id, memReq(`"owner@x.y"`, `"editor"`)); !errors.Is(err, errOwnerFixed) {
		t.Errorf("owner = %v", err)
	}
	if _, err := s.SetRole(ctx, pOwner, id, memReq(`"abc"`, `"editor"`)); validationCode(t, err) != "invalid_email" {
		t.Errorf("bad email = %v", err)
	}
	for _, tr := range st.tripRows() {
		if tr.ID == id && tr.Version != 4 {
			t.Errorf("version changed to %d", tr.Version)
		}
	}
}

func TestMemberRemove(t *testing.T) {
	s, st := newMemberSvc(t)
	id := seedFull(st, "active", 6)
	ctx := context.Background()
	out, err := s.Remove(ctx, pOwner, id, " Viewer@X.y")
	if err != nil || strings.Contains(emailsOf(out), "viewer@x.y") {
		t.Fatalf("Remove = %v, %v", out, err)
	}
	if _, err := s.Remove(ctx, pOwner, id, pViewer); !errors.Is(err, errMemberNotFound) {
		t.Errorf("second remove = %v", err)
	}
	if _, err := s.Remove(ctx, pOwner, id, pOwner); !errors.Is(err, errOwnerFixed) {
		t.Errorf("owner = %v", err)
	}
	if _, err := s.Remove(ctx, pOwner, id, "nope"); validationCode(t, err) != "invalid_email" {
		t.Errorf("bad email = %v", err)
	}
	if got := len(st.tripMemberRows()); got != 3 {
		t.Errorf("rows = %d, want 3", got)
	}
	for _, tr := range st.tripRows() {
		if tr.ID == id && tr.Version != 6 {
			t.Errorf("version changed to %d", tr.Version)
		}
	}
}

// removal is allowed on a draft (sharing is not, but a trip can return to draft with members).
func TestMemberRemoveOnDraft(t *testing.T) {
	s, st := newMemberSvc(t)
	draft := seedFull(st, "draft", 1)
	out, err := s.Remove(context.Background(), pOwner, draft, pViewer)
	if err != nil || strings.Contains(emailsOf(out), "viewer@x.y") {
		t.Fatalf("Remove on draft = %v, %v", out, err)
	}
}

// Removing a person keeps the ideas and conversion records they wrote but clears their email; other authors, other
// trips and idea rows with no author are untouched.
func TestMemberRemoveClearsTheirIdeaAuthorship(t *testing.T) {
	s, st := newMemberSvc(t)
	id := seedFull(st, "active", 1)
	other := seedFull(st, "active", 1)
	author := func(e string) pgtype.Text { return pgtype.Text{String: e, Valid: e != ""} }
	mine := st.seedIdea(db.Idea{TripID: id, Type: "explore", Title: "mine", AuthorEmail: author(pViewer)})
	mixed := st.seedIdea(db.Idea{TripID: id, Type: "explore", Title: "mixed case", AuthorEmail: author("Viewer@X.y")})
	theirs := st.seedIdea(db.Idea{TripID: id, Type: "explore", Title: "owner's", AuthorEmail: author(pOwner)})
	former := st.seedIdea(db.Idea{TripID: id, Type: "explore", Title: "former"})
	elsewhere := st.seedIdea(db.Idea{TripID: other, Type: "explore", Title: "other trip", AuthorEmail: author(pViewer)})
	st.seedConversion(db.IdeaConversion{ItemID: 1, TripID: id, Type: "explore", Title: "c1", AuthorEmail: author(pViewer)})
	st.seedConversion(db.IdeaConversion{ItemID: 2, TripID: id, Type: "explore", Title: "c2", AuthorEmail: author(pOwner)})
	st.seedConversion(db.IdeaConversion{ItemID: 3, TripID: other, Type: "explore", Title: "c3", AuthorEmail: author(pViewer)})

	if _, err := s.Remove(context.Background(), pOwner, id, pViewer); err != nil {
		t.Fatalf("Remove = %v", err)
	}
	want := map[int64]string{mine: "", mixed: "", theirs: pOwner, former: "", elsewhere: pViewer}
	rows := st.ideaRows()
	if len(rows) != len(want) {
		t.Fatalf("ideas = %d, want %d (they stay)", len(rows), len(want))
	}
	for _, r := range rows {
		if got := r.AuthorEmail.String; r.AuthorEmail.Valid != (want[r.ID] != "") || got != want[r.ID] {
			t.Errorf("idea %q author = %v, want %q", r.Title, r.AuthorEmail, want[r.ID])
		}
	}
	wantConv := map[int64]string{1: "", 2: pOwner, 3: pViewer}
	for _, c := range st.conversionRows() {
		if got := c.AuthorEmail.String; c.AuthorEmail.Valid != (wantConv[c.ItemID] != "") || got != wantConv[c.ItemID] {
			t.Errorf("conversion %d author = %v, want %q", c.ItemID, c.AuthorEmail, wantConv[c.ItemID])
		}
	}
}

// Removing a person deletes their marks in that trip (any case of the email); other people's marks and the same person's
// marks in another trip stay.
func TestMemberRemoveDeletesTheirMarksOnly(t *testing.T) {
	s, st := newMemberSvc(t)
	id := seedFull(st, "active", 1)
	other := seedFull(st, "active", 1)
	item := pgtype.Int8{Int64: 1, Valid: true}
	idea := pgtype.Int8{Int64: 2, Valid: true}
	st.seedMark(db.Mark{TripID: id, Email: pViewer, ItemID: item})
	st.seedMark(db.Mark{TripID: id, Email: pViewer, IdeaID: idea})
	keptOwner := st.seedMark(db.Mark{TripID: id, Email: pOwner, ItemID: item})
	keptElsewhere := st.seedMark(db.Mark{TripID: other, Email: pViewer, ItemID: item})

	if _, err := s.Remove(context.Background(), pOwner, id, "Viewer@X.y"); err != nil {
		t.Fatalf("Remove = %v", err)
	}
	rows := st.markRows()
	if len(rows) != 2 || rows[0].ID != keptOwner || rows[1].ID != keptElsewhere {
		t.Errorf("marks after the removal = %v, want only the owner's and the other trip's", rows)
	}
}

// Removing a person deletes their snoozes and reminder history in that trip only (any case of the email); other people's rows
// and the same person's rows in another trip stay.
func TestMemberRemoveDeletesTheirSnoozesAndRemindersOnly(t *testing.T) {
	s, st := newMemberSvc(t)
	id := seedFull(st, "active", 1)
	other := seedFull(st, "active", 1)
	day := dateOf("2027-03-05")
	todo := st.seedTodo(db.Todo{TripID: id, Title: "Book", StartDate: dateOf("2027-03-01")}, pOwner, pViewer)
	elsewhere := st.seedTodo(db.Todo{TripID: other, Title: "Book", StartDate: dateOf("2027-03-01")}, pOwner, pViewer)
	for _, r := range []struct {
		trip, todo int64
		email      string
	}{{id, todo, pViewer}, {id, todo, pOwner}, {other, elsewhere, pViewer}} {
		st.seedSnooze(db.TodoSnooze{TodoID: r.todo, TripID: r.trip, Email: r.email, Until: day})
		st.seedReminder(db.TodoReminder{TodoID: r.todo, TripID: r.trip, Email: r.email, LocalDate: day})
	}

	if _, err := s.Remove(context.Background(), pOwner, id, "Viewer@X.y"); err != nil {
		t.Fatalf("Remove = %v", err)
	}
	snoozes, reminders := st.snoozeRows(), st.reminderRows()
	if len(snoozes) != 2 || snoozes[0].Email != pOwner || snoozes[0].TripID != id || snoozes[1].TripID != other || snoozes[1].Email != pViewer {
		t.Errorf("snoozes after the removal = %v, want the owner's and the other trip's", snoozes)
	}
	if len(reminders) != 2 || reminders[0].Email != pOwner || reminders[0].TripID != id || reminders[1].TripID != other || reminders[1].Email != pViewer {
		t.Errorf("reminders after the removal = %v, want the owner's and the other trip's", reminders)
	}
}

// A removal that fails after the snoozes and reminders are deleted puts them back.
func TestMemberRemoveRestoresSnoozesAndRemindersOnLaterFailure(t *testing.T) {
	s, st := newMemberSvc(t)
	id := seedFull(st, "active", 1)
	todo := st.seedTodo(db.Todo{TripID: id, Title: "Book", StartDate: dateOf("2027-03-01")}, pViewer)
	st.seedSnooze(db.TodoSnooze{TodoID: todo, TripID: id, Email: pViewer, Until: dateOf("2027-03-05")})
	st.seedReminder(db.TodoReminder{TodoID: todo, TripID: id, Email: pViewer, LocalDate: dateOf("2027-03-05")})
	before := snapshot(st)
	boom := errors.New("read failed")
	st.mu.Lock()
	st.failListAfterDelete = boom
	st.mu.Unlock()

	if _, err := s.Remove(context.Background(), pOwner, id, pViewer); !errors.Is(err, boom) {
		t.Fatalf("err = %v, want the injected read failure", err)
	}
	if len(st.snoozeRows()) != 1 || len(st.reminderRows()) != 1 {
		t.Errorf("rows after the rolled-back removal = %v / %v, want both back", st.snoozeRows(), st.reminderRows())
	}
	if after := snapshot(st); after != before {
		t.Errorf("rollback left changes:\nbefore %s\nafter  %s", before, after)
	}
}

// A removal that fails after the marks are deleted puts them back.
func TestMemberRemoveRestoresMarksOnLaterFailure(t *testing.T) {
	s, st := newMemberSvc(t)
	id := seedFull(st, "active", 1)
	st.seedMark(db.Mark{TripID: id, Email: pViewer, ItemID: pgtype.Int8{Int64: 1, Valid: true}})
	before := snapshot(st)
	boom := errors.New("read failed")
	st.mu.Lock()
	st.failListAfterDelete = boom
	st.mu.Unlock()
	if _, err := s.Remove(context.Background(), pOwner, id, pViewer); !errors.Is(err, boom) {
		t.Fatalf("err = %v, want the injected read failure", err)
	}
	if after := snapshot(st); after != before {
		t.Errorf("rollback left changes:\nbefore %s\nafter  %s", before, after)
	}
}

// A removal that fails after the author is cleared puts the authorship back.
func TestMemberRemoveRestoresIdeaAuthorshipOnLaterFailure(t *testing.T) {
	s, st := newMemberSvc(t)
	id := seedFull(st, "active", 1)
	st.seedIdea(db.Idea{TripID: id, Type: "explore", Title: "mine", AuthorEmail: pgtype.Text{String: pViewer, Valid: true}})
	before := snapshot(st)
	boom := errors.New("read failed")
	st.mu.Lock()
	st.failListAfterDelete = boom
	st.mu.Unlock()
	if _, err := s.Remove(context.Background(), pOwner, id, pViewer); !errors.Is(err, boom) {
		t.Fatalf("err = %v, want the injected read failure", err)
	}
	if after := snapshot(st); after != before {
		t.Errorf("rollback left changes:\nbefore %s\nafter  %s", before, after)
	}
}

func TestMemberSetRoleStoreErrorLeavesRows(t *testing.T) {
	s, st := newMemberSvc(t)
	id := seedFull(st, "active", 1)
	before := st.tripMemberRows()
	boom := errors.New("update failed")
	st.mu.Lock()
	st.failUpdateTripMember = boom
	st.mu.Unlock()
	if _, err := s.SetRole(context.Background(), pOwner, id, memReq(`"viewer@x.y"`, `"editor"`)); !errors.Is(err, boom) {
		t.Fatalf("err = %v, want the injected failure", err)
	}
	if !reflect.DeepEqual(before, st.tripMemberRows()) {
		t.Errorf("rows changed: %v", st.tripMemberRows())
	}
}

func TestMemberRemoveRollsBackOnLaterFailure(t *testing.T) {
	s, st := newMemberSvc(t)
	id := seedFull(st, "active", 1)
	before := st.tripMemberRows()
	boom := errors.New("read failed")
	st.mu.Lock()
	st.failListAfterDelete = boom
	st.mu.Unlock()
	_, err := s.Remove(context.Background(), pOwner, id, pViewer)
	if !errors.Is(err, boom) {
		t.Fatalf("err = %v, want the injected read failure", err)
	}
	if !reflect.DeepEqual(before, st.tripMemberRows()) {
		t.Errorf("member row not restored: %v", st.tripMemberRows())
	}
}

func TestMemberAddRollsBackOnLaterFailure(t *testing.T) {
	s, st := newMemberSvc(t)
	id := seedFull(st, "active", 1)
	before := st.tripMemberRows()
	boom := errors.New("read failed")
	st.mu.Lock()
	st.failListAfterInsert = boom
	st.mu.Unlock()
	if _, err := s.Add(context.Background(), pOwner, id, memReq(`"n@x.y"`, "")); !errors.Is(err, boom) {
		t.Fatalf("err = %v, want the injected read failure", err)
	}
	if !reflect.DeepEqual(before, st.tripMemberRows()) {
		t.Errorf("inserted row not rolled back: %v", st.tripMemberRows())
	}
}

func TestMemberConcurrentAddAtCap(t *testing.T) {
	s, st := newMemberSvc(t)
	id := seedFull(st, "active", 1)
	fillTrip(st, id, maxTripMembers-1)
	start := make(chan struct{})
	errs := make(chan error, 2)
	var wg sync.WaitGroup
	for _, e := range []string{`"p@x.y"`, `"q@x.y"`} {
		wg.Add(1)
		go func(email string) {
			defer wg.Done()
			<-start
			_, err := s.Add(context.Background(), pOwner, id, memReq(email, ""))
			errs <- err
		}(e)
	}
	close(start)
	wg.Wait()
	close(errs)
	ok, full := 0, 0
	for err := range errs {
		switch {
		case err == nil:
			ok++
		case errors.Is(err, errTooManyMembers):
			full++
		default:
			t.Errorf("unexpected %v", err)
		}
	}
	if ok != 1 || full != 1 {
		t.Errorf("ok=%d full=%d, want 1 and 1", ok, full)
	}
	if got := len(st.tripMemberRows()); got != maxTripMembers {
		t.Errorf("rows = %d, want %d", got, maxTripMembers)
	}
}

func TestMemberLogsHaveNoEmail(t *testing.T) {
	h := newHarnessLogged(t, nil)
	id := seedFull(h.store, "active", 1)
	ctx := context.Background()
	if _, err := h.srv.Members.Add(ctx, pOwner, id, memReq(`"secret@x.y"`, `"editor"`)); err != nil {
		t.Fatal(err)
	}
	if _, err := h.srv.Members.SetRole(ctx, pOwner, id, memReq(`"secret@x.y"`, `"viewer"`)); err != nil {
		t.Fatal(err)
	}
	if _, err := h.srv.Members.Remove(ctx, pOwner, id, "secret@x.y"); err != nil {
		t.Fatal(err)
	}
	out := h.logs.String()
	for _, want := range []string{"member added", "member role changed", "member removed", "trip_id=", "role=", "members="} {
		if !strings.Contains(out, want) {
			t.Errorf("log missing %q:\n%s", want, out)
		}
	}
	if strings.Contains(out, "secret@x.y") || strings.Contains(out, "owner@x.y") {
		t.Errorf("log holds an email:\n%s", out)
	}
}

// compile-time check that the fake mirrors the generated interface.
var _ db.Querier = (*fakeStore)(nil)
