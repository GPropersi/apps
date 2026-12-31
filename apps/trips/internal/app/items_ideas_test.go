package app

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"strings"
	"testing"

	"github.com/gpropersi/apps/apps/trips/internal/app/db"
)

// failDeleteItemQuerier always fails DeleteItem, so earlier statements of the transaction must roll back.
type failDeleteItemQuerier struct {
	db.Querier
	err error
}

func (f failDeleteItemQuerier) DeleteItem(context.Context, db.DeleteItemParams) (int64, error) {
	return 0, f.err
}

func TestDeleteItemMovesIdeasToItsStartDay(t *testing.T) {
	s, st := newItemSvc(t)
	id := seedLong(st)
	stay := st.seedItem(db.Item{TripID: id, Type: "stay", Title: "Hotel", StartDate: dateOf("2027-03-04"), EndDate: dateOf("2027-03-08"),
		TimeZone: "UTC", Version: 3})
	other := seedFood(st, id, "Other", "2027-03-06", 1)
	on := st.seedIdea(db.Idea{TripID: id, Type: "explore", Title: "On stay", ItemID: pgInt8(stay), Version: 1})
	elsewhere := st.seedIdea(db.Idea{TripID: id, Type: "explore", Title: "On other", ItemID: pgInt8(other), Version: 1})
	if err := s.DeleteItem(context.Background(), pOwner, id, stay, itemRequest{Version: rawJSON(`3`)}); err != nil {
		t.Fatalf("DeleteItem: %v", err)
	}
	for _, i := range st.ideaRows() {
		switch i.ID {
		case on:
			if i.ItemID.Valid || !i.Day.Valid || i.Day.Time.Format(dateLayout) != "2027-03-04" || i.Version != 2 {
				t.Errorf("re-attached idea = %+v, want the stay's start day and version 2", i)
			}
		case elsewhere:
			if !i.ItemID.Valid || i.Version != 1 {
				t.Errorf("idea on another item changed: %+v", i)
			}
		}
	}
}

// TestDeleteItemRefusedLeavesIdeasAttached: a stale or missing delete re-attaches nothing.
func TestDeleteItemRefusedLeavesIdeasAttached(t *testing.T) {
	s, st := newItemSvc(t)
	id := seedLong(st)
	item := seedFood(st, id, "Dinner", "2027-03-05", 3)
	st.seedIdea(db.Idea{TripID: id, Type: "explore", Title: "Idea", ItemID: pgInt8(item), Version: 1})
	var rc *recordConflictError
	if err := s.DeleteItem(context.Background(), pOwner, id, item, itemRequest{Version: rawJSON(`2`)}); !errors.As(err, &rc) {
		t.Fatalf("stale delete = %v", err)
	}
	if err := s.DeleteItem(context.Background(), pOwner, id, item+99, itemRequest{Version: rawJSON(`1`)}); !errors.Is(err, errItemGone) {
		t.Fatalf("missing delete = %v", err)
	}
	if rows := st.ideaRows(); len(rows) != 1 || !rows[0].ItemID.Valid || rows[0].Version != 1 {
		t.Fatalf("ideas changed by a refused delete: %+v", rows)
	}
}

// TestDeleteItemBodyFailureMovesNoIdea: a delete that fails after the re-attach rolls the re-attach back.
func TestDeleteItemBodyFailureMovesNoIdea(t *testing.T) {
	_, st := newItemSvc(t)
	id := seedLong(st)
	item := seedFood(st, id, "Dinner", "2027-03-05", 1)
	ideaID := st.seedIdea(db.Idea{TripID: id, Type: "explore", Title: "Idea", ItemID: pgInt8(item), Version: 1})
	before := st.ideaRows()
	boom := errors.New("boom")
	err := st.InTx(context.Background(), func(q db.Querier) error {
		return deleteItemBody(context.Background(), failDeleteItemQuerier{Querier: q, err: boom}, id,
			db.Item{ID: item, TripID: id, StartDate: dateOf("2027-03-05")})
	})
	if !errors.Is(err, boom) {
		t.Fatalf("err = %v, want the forced failure", err)
	}
	after := st.ideaRows()
	if len(after) != len(before) || after[0].ID != ideaID || !after[0].ItemID.Valid || after[0].Version != 1 || after[0].Day.Valid {
		t.Fatalf("an idea moved despite the failed delete: %+v", after)
	}
}

func TestTripUpdateRefusesStrandingDayIdeas(t *testing.T) {
	s, st := newSvc(t)
	id := seedLong(st)
	anchor := seedFood(st, id, "Mid", "2027-03-05", 1)
	late := st.seedIdea(db.Idea{TripID: id, Type: "explore", Title: "Late day", Day: dateOf("2027-03-09"), Version: 1})
	st.seedIdea(db.Idea{TripID: id, Type: "explore", Title: "On item", ItemID: pgInt8(anchor), Version: 1})
	st.seedIdea(db.Idea{TripID: id, Type: "explore", Title: "Anytime", Version: 1})
	tripsBefore := st.tripRows()
	err := errOf(s.Update(context.Background(), pOwner, id, strandReq("Long", "2027-03-01", "2027-03-07", "Europe/Lisbon", "1")))
	var ru *recordsInUseError
	if !errors.As(err, &ru) || ru.code != "dates_strand_items" || len(ru.items) != 0 || len(ru.ideas) != 1 || ru.ideas[0].ID != late {
		t.Fatalf("err = %v, ru = %+v", err, ru)
	}
	if got := st.tripRows(); got[0].Version != tripsBefore[0].Version || got[0].EndDate != tripsBefore[0].EndDate {
		t.Fatal("a refused change altered the trip")
	}
	// item-attached and Anytime ideas never block a narrowing that keeps the day idea inside
	if _, err := s.Update(context.Background(), pOwner, id, strandReq("Long", "2027-03-05", "2027-03-09", "Europe/Lisbon", "1")); err != nil {
		t.Fatalf("narrowing around the day idea: %v", err)
	}
}

func TestDeleteTypeRefusedByIdea(t *testing.T) {
	s, st := newItemSvc(t)
	id := seedLong(st)
	tid := seedType(st, id, "Spa", 1)
	idea := st.seedIdea(db.Idea{TripID: id, Type: "custom", CustomTypeID: pgInt8(tid), Title: "Massage", Day: dateOf("2027-03-03"), Version: 1})
	var ru *recordsInUseError
	err := s.DeleteType(context.Background(), pOwner, id, tid, typeRequest{Version: rawJSON(`1`)})
	if !errors.As(err, &ru) || ru.code != "type_in_use" || len(ru.items) != 0 || len(ru.ideas) != 1 || ru.ideas[0].ID != idea {
		t.Fatalf("err = %v, ru = %+v", err, ru)
	}
	if len(st.customTypeRows()) != 1 {
		t.Fatal("the type was deleted")
	}
}

func TestRefusalBodiesCarryItemsAndIdeas(t *testing.T) {
	hn := newHarness(t)
	id := seedLong(hn.store)
	tid := seedType(hn.store, id, "Spa", 1)
	seedTypeItem(hn.store, id, tid, "Soak", "2027-03-02", nil, 1)
	hn.store.seedIdea(db.Idea{TripID: id, Type: "custom", CustomTypeID: pgInt8(tid), Title: "Dated", Day: dateOf("2027-03-09"), Version: 1})
	hn.store.seedIdea(db.Idea{TripID: id, Type: "custom", CustomTypeID: pgInt8(tid), Title: "Loose", Version: 1})

	var got struct {
		Error string `json:"error"`
		Items []struct {
			ID int64 `json:"id"`
		} `json:"items"`
		Ideas []struct {
			ID    int64   `json:"id"`
			Title string  `json:"title"`
			Day   *string `json:"day"`
		} `json:"ideas"`
	}
	rec := hn.as(pOwner, req{method: "DELETE", path: typeURL(id, tid), body: `{"version":1}`})
	if err := json.Unmarshal(rec.Body.Bytes(), &got); err != nil || rec.Code != http.StatusConflict || got.Error != "type_in_use" ||
		len(got.Items) != 1 || len(got.Ideas) != 2 || got.Ideas[0].Day == nil || *got.Ideas[0].Day != "2027-03-09" || got.Ideas[1].Day != nil {
		t.Fatalf("type delete = %d %s", rec.Code, rec.Body.String())
	}

	id2 := seedLong(hn.store)
	hn.store.seedIdea(db.Idea{TripID: id2, Type: "explore", Title: "Late", Day: dateOf("2027-03-09"), Version: 1})
	b := `{"name":"Long","start_date":"2027-03-01","end_date":"2027-03-05","time_zone":"Europe/Lisbon","version":1}`
	rec = hn.as(pOwner, req{method: "PUT", path: tripURL(id2), body: b})
	got.Items = nil
	if err := json.Unmarshal(rec.Body.Bytes(), &got); err != nil || rec.Code != http.StatusConflict || got.Error != "dates_strand_items" ||
		len(got.Ideas) != 1 || !strings.Contains(rec.Body.String(), `"items":[]`) || !strings.Contains(rec.Body.String(), `"day":"2027-03-09"`) {
		t.Fatalf("date change = %d %s", rec.Code, rec.Body.String())
	}
}
