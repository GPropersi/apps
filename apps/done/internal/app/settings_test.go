package app

import (
	"context"
	"errors"
	"testing"

	"github.com/jackc/pgx/v5"

	"github.com/gpropersi/apps/apps/done/internal/app/db"
)

func TestLoadSettingsSeededRowReturned(t *testing.T) {
	s := newFakeStore()
	want := defaultSettings("a@x.y")
	want.TimeZone = "Europe/Paris"
	want.DayEndsAt = 5
	want.Haptics = false
	s.seedUserSettings(want)
	got, isDefault, err := loadSettings(context.Background(), s, "a@x.y")
	if err != nil {
		t.Fatal(err)
	}
	if got != want {
		t.Fatalf("loadSettings = %+v, want %+v", got, want)
	}
	if !isDefault {
		t.Fatal("an unconfirmed row must be is_default")
	}
}

func TestLoadSettingsAbsentEmailGivesDefaults(t *testing.T) {
	s := newFakeStore()
	got, isDefault, err := loadSettings(context.Background(), s, "none@x.y")
	if err != nil {
		t.Fatal(err)
	}
	if !isDefault {
		t.Fatal("no row must be is_default")
	}
	if got != defaultSettings("none@x.y") {
		t.Fatalf("loadSettings = %+v, want defaults", got)
	}
	if got.Email != "none@x.y" || got.TimeZone != "America/Los_Angeles" || got.DayEndsAt != 3 {
		t.Fatalf("unexpected defaults: %+v", got)
	}
}

func TestLoadSettingsInjectedErrorReturned(t *testing.T) {
	s := newFakeStore()
	s.failGetUserSettings = errBoom
	_, _, err := loadSettings(context.Background(), s, "a@x.y")
	if !errors.Is(err, errBoom) {
		t.Fatalf("loadSettings error = %v, want errBoom", err)
	}
}

// recordingQuerier logs the order of LockItem and IsItemMember and returns the configured results.
type recordingQuerier struct {
	db.Querier
	calls     []string
	lockErr   error
	memberRes bool
	memberErr error
}

func (r *recordingQuerier) LockItem(_ context.Context, id int64) (int64, error) {
	r.calls = append(r.calls, "LockItem")
	if r.lockErr != nil {
		return 0, r.lockErr
	}
	return id, nil
}

func (r *recordingQuerier) IsItemMember(context.Context, db.IsItemMemberParams) (bool, error) {
	r.calls = append(r.calls, "IsItemMember")
	return r.memberRes, r.memberErr
}

func TestLockItemForMemberOrderForMember(t *testing.T) {
	r := &recordingQuerier{Querier: newFakeStore(), memberRes: true}
	if err := lockItemForMember(context.Background(), r, 1, "a@x.y"); err != nil {
		t.Fatal(err)
	}
	if len(r.calls) != 2 || r.calls[0] != "LockItem" || r.calls[1] != "IsItemMember" {
		t.Fatalf("calls = %v, want LockItem then IsItemMember", r.calls)
	}
}

func TestLockItemForMemberMissingItem(t *testing.T) {
	r := &recordingQuerier{Querier: newFakeStore(), lockErr: pgx.ErrNoRows}
	err := lockItemForMember(context.Background(), r, 1, "a@x.y")
	if !errors.Is(err, errItemNotFound) {
		t.Fatalf("err = %v, want errItemNotFound", err)
	}
	if len(r.calls) != 1 || r.calls[0] != "LockItem" {
		t.Fatalf("calls = %v, want only LockItem", r.calls)
	}
}

func TestLockItemForMemberNonMember(t *testing.T) {
	r := &recordingQuerier{Querier: newFakeStore(), memberRes: false}
	err := lockItemForMember(context.Background(), r, 1, "a@x.y")
	if !errors.Is(err, errItemNotFound) {
		t.Fatalf("err = %v, want errItemNotFound", err)
	}
	if len(r.calls) != 2 || r.calls[0] != "LockItem" || r.calls[1] != "IsItemMember" {
		t.Fatalf("calls = %v, want both in order", r.calls)
	}
}

func TestLockItemForMemberLockErrorPassesThrough(t *testing.T) {
	r := &recordingQuerier{Querier: newFakeStore(), lockErr: errBoom}
	err := lockItemForMember(context.Background(), r, 1, "a@x.y")
	if !errors.Is(err, errBoom) || errors.Is(err, errItemNotFound) {
		t.Fatalf("err = %v, want errBoom unchanged", err)
	}
	if len(r.calls) != 1 {
		t.Fatalf("calls = %v, IsItemMember must not run", r.calls)
	}
}

func TestLockItemForMemberMembershipErrorPassesThrough(t *testing.T) {
	r := &recordingQuerier{Querier: newFakeStore(), memberErr: errBoom}
	err := lockItemForMember(context.Background(), r, 1, "a@x.y")
	if !errors.Is(err, errBoom) || errors.Is(err, errItemNotFound) {
		t.Fatalf("err = %v, want errBoom unchanged", err)
	}
	if len(r.calls) != 2 {
		t.Fatalf("calls = %v, want LockItem then IsItemMember", r.calls)
	}
}

func TestFakeUnimplementedQueriesFailLoudly(t *testing.T) {
	s := newFakeStore()
	ctx := context.Background()
	_, e1 := s.LockItem(ctx, 1)
	_, e2 := s.IsItemMember(ctx, db.IsItemMemberParams{})
	_, e3 := s.GetViewerItem(ctx, db.GetViewerItemParams{})
	_, e4 := s.ListViewerItems(ctx, "")
	_, e5 := s.ListItemMembers(ctx, db.ListItemMembersParams{})
	_, e6 := s.CountViewerItems(ctx, "")
	_, e7 := s.CountItemMembers(ctx, 1)
	for i, err := range []error{e1, e2, e3, e4, e5, e6, e7} {
		if !errors.Is(err, errFakeUnimplemented) {
			t.Fatalf("unimplemented query #%d err = %v", i, err)
		}
	}
}
