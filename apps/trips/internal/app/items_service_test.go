package app

import (
	"context"
	"errors"
	"sync"
	"testing"

	"github.com/gpropersi/apps/apps/trips/internal/app/db"
)

func newItemSvc(t *testing.T) (*itemService, *fakeStore) {
	h := newHarness(t)
	return h.srv.Items, h.store
}

func typeReq(name, version string) typeRequest {
	return typeRequest{Name: rawJSON(`"` + name + `"`), Icon: rawJSON(`"star"`), Tint: rawJSON(`1`), Version: rawJSON(version)}
}

func TestParseVersionTakesTheRawField(t *testing.T) {
	for raw, want := range map[string]int64{`1`: 1, ` 7 `: 7, `9223372036854775807`: 9223372036854775807} {
		if got, err := parseVersion(rawJSON(raw)); err != nil || got != want {
			t.Errorf("parseVersion(%q) = %d, %v", raw, got, err)
		}
	}
	for _, raw := range []string{``, `0`, `-1`, `"1"`, `1.5`, `null`, `9223372036854775808`} {
		if _, err := parseVersion(rawJSON(raw)); validationCode(t, err) != "invalid_version" {
			t.Errorf("parseVersion(%q) accepted", raw)
		}
	}
	if _, err := parseVersion(nil); validationCode(t, err) != "invalid_version" {
		t.Error("parseVersion(nil) accepted")
	}
}

func TestItemServiceTypeErrorsAreTyped(t *testing.T) {
	s, st := newItemSvc(t)
	id := seedFull(st, "active", 1)
	tid := seedType(st, id, "Spa", 1)
	ctx := context.Background()
	if _, err := s.CreateType(ctx, pViewer, id, typeReq("New", `1`)); !errors.Is(err, errRoleDenied) {
		t.Errorf("viewer create = %v", err)
	}
	if _, err := s.CreateType(ctx, pStranger, id, typeReq("New", `1`)); !errors.Is(err, errTripNotFound) {
		t.Errorf("stranger create = %v", err)
	}
	if _, err := s.ListTypes(ctx, pStranger, id); !errors.Is(err, errTripNotFound) {
		t.Errorf("stranger list = %v", err)
	}
	if _, err := s.CreateType(ctx, pOwner, id, typeReq("spa", `1`)); !errors.Is(err, errDuplicateType) {
		t.Errorf("duplicate create = %v", err)
	}
	if _, err := s.UpdateType(ctx, pOwner, id, tid+50, typeReq("New", `1`)); !errors.Is(err, errItemGone) {
		t.Errorf("update missing = %v", err)
	}
	var rc *recordConflictError
	if _, err := s.UpdateType(ctx, pOwner, id, tid, typeReq("New", `2`)); !errors.As(err, &rc) || rc.currentVersion != 1 || rc.expected != 2 || rc.recordID != tid {
		t.Errorf("stale update = %v", err)
	}
	if err := s.DeleteType(ctx, pOwner, id, tid, typeRequest{Version: rawJSON(`2`)}); !errors.As(err, &rc) {
		t.Errorf("stale delete = %v", err)
	}
	seedTypeItem(st, id, tid, "Soak", "2027-01-01", nil, 1)
	var ru *recordsInUseError
	if err := s.DeleteType(ctx, pOwner, id, tid, typeRequest{Version: rawJSON(`1`)}); !errors.As(err, &ru) || ru.code != "type_in_use" || len(ru.items) != 1 {
		t.Errorf("in-use delete = %v", err)
	}
}

// TestTypeUpdateRace: two renames at the same version give exactly one success and one conflict, and the conflict names
// the stored (newer) type.
func TestTypeUpdateRace(t *testing.T) {
	s, st := newItemSvc(t)
	ctx := context.Background()
	for i := 0; i < 50; i++ {
		id := seedFull(st, "active", 1)
		tid := seedType(st, id, "Start", 7)
		start := make(chan struct{})
		var wg sync.WaitGroup
		errs := make([]error, 2)
		for j, who := range []string{pOwner, pEditor} {
			name := []string{"First", "Second"}[j]
			wg.Add(1)
			go func() {
				defer wg.Done()
				<-start
				_, errs[j] = s.UpdateType(ctx, who, id, tid, typeReq(name, `7`))
			}()
		}
		close(start)
		wg.Wait()
		var stored db.CustomType
		for _, r := range st.customTypeRows() {
			if r.ID == tid {
				stored = r
			}
		}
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

// TestTypeCreateRaceOnTheName: two creates of the same name at once give one success and one duplicate.
func TestTypeCreateRaceOnTheName(t *testing.T) {
	s, st := newItemSvc(t)
	ctx := context.Background()
	for i := 0; i < 50; i++ {
		id := seedFull(st, "active", 1)
		start := make(chan struct{})
		var wg sync.WaitGroup
		errs := make([]error, 2)
		for j, who := range []string{pOwner, pEditor} {
			wg.Add(1)
			go func() {
				defer wg.Done()
				<-start
				_, errs[j] = s.CreateType(ctx, who, id, typeReq("Same", `1`))
			}()
		}
		close(start)
		wg.Wait()
		ok, dups := 0, 0
		for _, err := range errs {
			switch {
			case err == nil:
				ok++
			case errors.Is(err, errDuplicateType):
				dups++
			default:
				t.Fatalf("iter %d: %v", i, err)
			}
		}
		if ok != 1 || dups != 1 {
			t.Fatalf("iter %d: ok=%d dups=%d", i, ok, dups)
		}
	}
}
