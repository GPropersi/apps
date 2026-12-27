package app

import (
	"context"
	"encoding/json"
	"errors"
	"sync"
	"testing"
)

func itemReq(b string) itemRequest {
	var r itemRequest
	if err := json.Unmarshal([]byte(b), &r); err != nil {
		panic(err)
	}
	return r
}

// TestItemUpdateRace: two saves at the same version give exactly one success and one conflict naming the stored item.
func TestItemUpdateRace(t *testing.T) {
	s, st := newItemSvc(t)
	ctx := context.Background()
	for i := 0; i < 50; i++ {
		id := seedLong(st)
		iid := seedFood(st, id, "Start", "2027-03-02", 7)
		start := make(chan struct{})
		var wg sync.WaitGroup
		errs := make([]error, 2)
		for j, who := range []string{pOwner, pEditor} {
			title := []string{"First", "Second"}[j]
			wg.Add(1)
			go func() {
				defer wg.Done()
				<-start
				_, errs[j] = s.UpdateItem(ctx, who, id, iid, itemReq(body(food(), "title", title, "version", 7)))
			}()
		}
		close(start)
		wg.Wait()
		stored := storedItem(t, st, iid)
		ok, conflicts := 0, 0
		for _, err := range errs {
			var rc *recordConflictError
			switch {
			case err == nil:
				ok++
			case errors.As(err, &rc):
				conflicts++
				if rc.currentVersion != stored.Version {
					t.Fatalf("iter %d: conflict current %d, stored %d", i, rc.currentVersion, stored.Version)
				}
			default:
				t.Fatalf("iter %d: %v", i, err)
			}
		}
		if ok != 1 || conflicts != 1 || stored.Version != 8 {
			t.Fatalf("iter %d: ok=%d conflicts=%d version=%d", i, ok, conflicts, stored.Version)
		}
	}
}

// TestTypeDeleteRacingAnItemCreate: exactly one of the two wins and no item ever points at a missing type.
func TestTypeDeleteRacingAnItemCreate(t *testing.T) {
	s, st := newItemSvc(t)
	ctx := context.Background()
	for i := 0; i < 50; i++ {
		id := seedLong(st)
		tid := seedType(st, id, "Spa", 1)
		start := make(chan struct{})
		var wg sync.WaitGroup
		var delErr, createErr error
		wg.Add(2)
		go func() {
			defer wg.Done()
			<-start
			delErr = s.DeleteType(ctx, pOwner, id, tid, typeRequest{Version: rawJSON(`1`)})
		}()
		go func() {
			defer wg.Done()
			<-start
			_, createErr = s.CreateItem(ctx, pEditor, id, itemReq(body(map[string]any{"type": "custom", "custom_type_id": tid,
				"title": "Soak", "start_date": "2027-03-02"})))
		}()
		close(start)
		wg.Wait()
		var ru *recordsInUseError
		var ve *validationError
		switch {
		case delErr == nil && errors.As(createErr, &ve) && ve.code == "invalid_type":
		case createErr == nil && errors.As(delErr, &ru) && ru.code == "type_in_use":
		default:
			t.Fatalf("iter %d: delete = %v, create = %v", i, delErr, createErr)
		}
		types := map[int64]bool{}
		for _, ty := range st.customTypeRows() {
			types[ty.ID] = true
		}
		for _, it := range st.itemRows() {
			if it.TripID == id && it.CustomTypeID.Valid && !types[it.CustomTypeID.Int64] {
				t.Fatalf("iter %d: item %d points at the missing type %d", i, it.ID, it.CustomTypeID.Int64)
			}
		}
	}
}
