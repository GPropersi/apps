package app

import (
	"fmt"
	"reflect"
	"slices"
	"strings"
	"testing"
)

// HTTP behaviour of the link-group write routes: PUT .../linked-with and DELETE .../link, and the
// failure table over them and the grouped owner delete.

const dave = "dave@example.test"

func linkedWithPath(id int64) string { return fmt.Sprintf("/api/birthdays/%d/linked-with", id) }
func unlinkPath(id int64) string     { return fmt.Sprintf("/api/birthdays/%d/link", id) }

func (hn *harness) putLinkedWith(email string, id int64, body string) string {
	hn.t.Helper()
	return hn.as(email, "PUT", linkedWithPath(id), body).Body.String()
}

func cutBody(email string, sharing bool) string {
	return fmt.Sprintf(`{"email":%q,"sharing":%t}`, email, sharing)
}

func (f *linkedFx) group() int64 {
	return f.groupOf(f.a)
}

func (f *linkedFx) wantCuts(want ...fLinkCut) {
	f.hn.t.Helper()
	if got := f.hn.store.linkCuts; !slices.Equal(got, want) {
		f.hn.t.Fatalf("linkCuts = %+v, want %+v", got, want)
	}
}

func TestPutLinkedWithCutAndUncutAreIdempotent(t *testing.T) {
	f := newLinkedFx(t)
	hn := f.hn
	g := f.group()
	want := fLinkCut{GroupID: g, CutterID: hn.uid(alice), TargetID: hn.uid(bob)}
	for range 2 {
		hn.wantStatus(hn.as(alice, "PUT", linkedWithPath(f.a), cutBody(bob, false)), 204, "")
		f.wantCuts(want)
	}
	for range 2 {
		hn.wantStatus(hn.as(alice, "PUT", linkedWithPath(f.a), cutBody(bob, true)), 204, "")
		f.wantCuts()
	}
}

func TestPutLinkedWithBodyIs400Empty(t *testing.T) {
	f := newLinkedFx(t)
	for _, body := range []string{``, `{`, `[]`, `null`, `{}`,
		`{"sharing":false}`, `{"email":5,"sharing":false}`, `{"email":null,"sharing":false}`, `{"email":"  ","sharing":false}`,
		`{"email":"` + bob + `"}`, `{"email":"` + bob + `","sharing":"false"}`, `{"email":"` + bob + `","sharing":null}`} {
		t.Run(body, func(t *testing.T) {
			f.hn.wantStatus(f.hn.as(alice, "PUT", linkedWithPath(f.a), body), 400, "empty")
		})
	}
	f.wantCuts()
}

func TestPutLinkedWithNotFoundIsUniform(t *testing.T) {
	f := newLinkedFx(t)
	hn := f.hn
	hn.viewerOf(dave)
	other := hn.mkDates(dave, 1)[0]
	hn.groupTogether(other) // dave's own group, a different one
	ungrouped := hn.mkDates(alice, 1)[0]
	cases := []struct{ name, path, body string }{
		{"bad id abc", "/api/birthdays/abc/linked-with", cutBody(bob, false)},
		{"id zero", "/api/birthdays/0/linked-with", cutBody(bob, false)},
		{"not the viewer's date", linkedWithPath(f.b), cutBody(carol, false)},
		{"ungrouped date", linkedWithPath(ungrouped), cutBody(bob, false)},
		{"unknown email", linkedWithPath(f.a), cutBody("ghost@example.test", false)},
		{"own email", linkedWithPath(f.a), cutBody(alice, false)},
		{"member of a different group", linkedWithPath(f.a), cutBody(dave, false)},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			rec := hn.as(alice, "PUT", c.path, c.body)
			hn.wantSendError(rec, 404, "not_found")
		})
	}
	f.wantCuts()
	t.Run("mixed-case member succeeds", func(t *testing.T) {
		hn.wantStatus(hn.as(alice, "PUT", linkedWithPath(f.a), cutBody("Bob@Example.Test", false)), 204, "")
		f.wantCuts(fLinkCut{GroupID: f.group(), CutterID: hn.uid(alice), TargetID: hn.uid(bob)})
	})
	t.Run("padded mixed-case member succeeds", func(t *testing.T) {
		hn.wantStatus(hn.as(alice, "PUT", linkedWithPath(f.a), cutBody(" Carol@Example.TEST ", false)), 204, "")
		if !slices.Contains(hn.store.linkCuts, fLinkCut{GroupID: f.group(), CutterID: hn.uid(alice), TargetID: hn.uid(carol)}) {
			t.Fatalf("no cut stored for carol's id: %+v", hn.store.linkCuts)
		}
	})
}

func TestPutLinkedWithOversizedBodyIs413AndChangesNothing(t *testing.T) {
	f := newLinkedFx(t)
	body := `{"email":"` + bob + `","sharing":false,"x":"` + strings.Repeat("p", 4096) + `"}`
	f.hn.wantStatus(f.hn.as(alice, "PUT", linkedWithPath(f.a), body), 413, "too_large")
	f.wantCuts()
}

func TestUnlinkClearsOnlyThatCopyAndAnswersNotFoundAfter(t *testing.T) {
	f := newLinkedFx(t)
	hn := f.hn
	hn.wantStatus(hn.as(alice, "DELETE", unlinkPath(f.a), ""), 204, "")
	if b, ok := hn.store.birthdayByID(f.a); !ok || b.LinkGroupID != 0 {
		t.Fatalf("alice's copy = %+v ok=%v, want kept and ungrouped", b, ok)
	}
	if b, _ := hn.store.birthdayByID(f.b); b.LinkGroupID == 0 {
		t.Fatal("bob's copy lost its group")
	}
	if len(hn.store.linkGroups) != 1 {
		t.Fatalf("link groups = %v, want the group row kept", hn.store.linkGroups)
	}
	hn.wantSendError(hn.as(alice, "DELETE", unlinkPath(f.a), ""), 404, "not_found") // second Unlink: ungrouped now
	hn.wantSendError(hn.as(alice, "DELETE", unlinkPath(f.b), ""), 404, "not_found") // not the viewer's date
	hn.wantSendError(hn.as(alice, "DELETE", "/api/birthdays/abc/link", ""), 404, "not_found")
}

func TestUnlinkFailsClosedWhenTheClearReportsNoRow(t *testing.T) {
	f := newLinkedFx(t)
	hn := f.hn
	beforeB := slices.Clone(hn.store.birthdays)
	hn.store.failLinkedQuery = "ClearBirthdayLinkGroupShort"
	hn.wantSendError(hn.as(alice, "DELETE", unlinkPath(f.a), ""), 404, "not_found")
	if !reflect.DeepEqual(hn.store.birthdays, beforeB) {
		t.Fatalf("birthdays changed:\n got %+v\nwant %+v", hn.store.birthdays, beforeB)
	}
	logs := hn.logs.String()
	if strings.Contains(logs, "level=ERROR") || !strings.Contains(logs, "unlink rolled back") || !strings.Contains(logs, "locked row not cleared") {
		t.Fatalf("want one Info rollback log naming the branch, got:\n%s", logs)
	}
}

func TestLinkWritesLogSuccessAndRollbackReason(t *testing.T) {
	f := newLinkedFx(t)
	hn := f.hn
	hn.wantStatus(hn.as(alice, "PUT", linkedWithPath(f.a), cutBody(bob, false)), 204, "")
	logs := hn.logs.String()
	if n := strings.Count(logs, "msg=\"put linked-with\""); n != 1 || !strings.Contains(logs, "target_id=") {
		t.Fatalf("want one success log with target_id, got:\n%s", logs)
	}
	hn.wantSendError(hn.as(alice, "DELETE", unlinkPath(f.b), ""), 404, "not_found") // not alice's date
	if logs = hn.logs.String(); !strings.Contains(logs, "unlink rolled back") || !strings.Contains(logs, "lock date") {
		t.Fatalf("want a rollback log naming the lock that found nothing, got:\n%s", logs)
	}
	if strings.Contains(logs, "level=ERROR") {
		t.Fatalf("unexpected ERROR log:\n%s", logs)
	}
}

func TestLinkWriteStoreFailuresRollBack(t *testing.T) {
	type tc struct {
		name, query, step string
		run               func(f *linkedFx) (method, path, body string)
		setup             func(f *linkedFx)
	}
	seedCuts := func(f *linkedFx) {
		g := f.group()
		a, b, c := f.hn.uid(alice), f.hn.uid(bob), f.hn.uid(carol)
		f.hn.store.linkCuts = []fLinkCut{{g, a, b}, {g, c, a}, {g, b, c}}
	}
	twoCopies := func(f *linkedFx) {
		a2 := f.hn.mkDates(alice, 1)[0]
		f.hn.groupTogetherInto(f.a, a2)
		seedCuts(f)
	}
	cases := []tc{
		{"PUT cut", "InsertLinkCut", "put linked-with",
			func(f *linkedFx) (string, string, string) { return "PUT", linkedWithPath(f.a), cutBody(bob, false) }, nil},
		{"PUT uncut", "DeleteLinkCut", "put linked-with",
			func(f *linkedFx) (string, string, string) { return "PUT", linkedWithPath(f.a), cutBody(bob, true) }, seedCuts},
		{"Unlink one of two copies", "ClearBirthdayLinkGroup", "unlink",
			func(f *linkedFx) (string, string, string) { return "DELETE", unlinkPath(f.a), "" }, twoCopies},
		{"Unlink the last copy", "DeleteUserGroupCuts", "unlink",
			func(f *linkedFx) (string, string, string) { return "DELETE", unlinkPath(f.a), "" }, seedCuts},
		{"owner delete one of two copies", "DeleteOwnedBirthday", "delete birthday",
			func(f *linkedFx) (string, string, string) { return "DELETE", fmt.Sprintf("/api/birthdays/%d", f.a), "" }, twoCopies},
		{"owner delete the last copy", "DeleteUserGroupCuts", "delete birthday",
			func(f *linkedFx) (string, string, string) { return "DELETE", fmt.Sprintf("/api/birthdays/%d", f.a), "" }, seedCuts},
		{"PUT target email lookup", "GetUserIDByEmail", "put linked-with lookup",
			func(f *linkedFx) (string, string, string) { return "PUT", linkedWithPath(f.a), cutBody(bob, false) }, nil},
		{"PUT member re-check", "ListUserLinkGroups", "put linked-with",
			func(f *linkedFx) (string, string, string) { return "PUT", linkedWithPath(f.a), cutBody(bob, false) }, nil},
		{"Unlink last-copy check", "ListUserLinkGroups", "unlink",
			func(f *linkedFx) (string, string, string) { return "DELETE", unlinkPath(f.a), "" }, seedCuts},
		{"owner delete last-copy check", "ListUserLinkGroups", "delete birthday",
			func(f *linkedFx) (string, string, string) { return "DELETE", fmt.Sprintf("/api/birthdays/%d", f.a), "" }, seedCuts},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			f := newLinkedFx(t)
			if c.setup != nil {
				c.setup(f)
			}
			beforeB := slices.Clone(f.hn.store.birthdays)
			beforeC := slices.Clone(f.hn.store.linkCuts)
			beforeItems := slices.Clone(f.hn.store.sendItems)
			beforeGroups := slices.Clone(f.hn.store.linkGroups)
			f.hn.store.failLinkedQuery = c.query
			method, path, body := c.run(f)
			f.hn.wantStatus(f.hn.as(alice, method, path, body), 500, "internal")
			logs := f.hn.logs.String()
			want := "step=" + c.step // slog quotes a value only when it holds a space
			if strings.Contains(c.step, " ") {
				want = fmt.Sprintf("step=%q", c.step)
			}
			if n := strings.Count(logs, "level=ERROR"); n != 1 || !strings.Contains(logs, want) {
				t.Fatalf("want one ERROR naming %q, got:\n%s", c.step, logs)
			}
			if !reflect.DeepEqual(f.hn.store.birthdays, beforeB) {
				t.Fatalf("birthdays changed:\n got %+v\nwant %+v", f.hn.store.birthdays, beforeB)
			}
			if !reflect.DeepEqual(f.hn.store.sendItems, beforeItems) || !slices.Equal(f.hn.store.linkGroups, beforeGroups) {
				t.Fatal("send items or link groups changed")
			}
			if !slices.Equal(f.hn.store.linkCuts, beforeC) {
				t.Fatalf("cuts changed: got %+v want %+v", f.hn.store.linkCuts, beforeC)
			}
		})
	}
}
