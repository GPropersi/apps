package app

import (
	"fmt"
	"slices"
	"testing"
)

// Leave semantics and lock discipline of the link-group write paths (plan Step 2).

func dateDelete(id int64) string { return fmt.Sprintf("/api/birthdays/%d", id) }

// leaveFx is linkedFx plus a second group (alice's a2 with bob's b2) and cuts: group 1 a->b, c->a, b->c; group 2 a->b.
type leaveFx struct {
	*linkedFx
	a2, b2 int64
	g1, g2 int64
}

func newLeaveFx(t *testing.T) *leaveFx {
	f := &leaveFx{linkedFx: newLinkedFx(t)}
	hn := f.hn
	f.a2, f.b2 = hn.mkDates(alice, 1)[0], hn.mkDates(bob, 1)[0]
	f.g2 = hn.groupTogether(f.a2, f.b2)
	a, b, c, g := hn.uid(alice), hn.uid(bob), hn.uid(carol), f.group()
	f.g1 = g
	hn.store.linkCuts = []fLinkCut{{g, a, b}, {g, c, a}, {g, b, c}, {f.g2, a, b}}
	return f
}

func (f *leaveFx) wantOnlyOtherCutsLeft() {
	f.hn.t.Helper()
	g := f.g1
	f.wantCuts(fLinkCut{g, f.hn.uid(bob), f.hn.uid(carol)}, fLinkCut{f.g2, f.hn.uid(alice), f.hn.uid(bob)})
}

func TestLastCopyLeavingDropsOnlyThatUsersCutsInThatGroup(t *testing.T) {
	for name, leave := range map[string]func(f *leaveFx){
		"unlink": func(f *leaveFx) { f.hn.wantStatus(f.hn.as(alice, "DELETE", unlinkPath(f.a), ""), 204, "") },
		"delete": func(f *leaveFx) { f.hn.wantStatus(f.hn.as(alice, "DELETE", dateDelete(f.a), ""), 204, "") },
	} {
		t.Run(name, func(t *testing.T) {
			f := newLeaveFx(t)
			leave(f)
			f.wantOnlyOtherCutsLeft()
			f.hn.wantLinkedWith(bob, f.b, linkedWithT{Email: carol, ICut: true}) // alice is out of group 1; bob's own cut toward carol stays
		})
	}
}

func TestOneOfTwoCopiesLeavingDropsNoCut(t *testing.T) {
	for name, leave := range map[string]func(f *leaveFx, extra int64){
		"unlink": func(f *leaveFx, extra int64) {
			f.hn.wantStatus(f.hn.as(alice, "DELETE", unlinkPath(extra), ""), 204, "")
		},
		"delete": func(f *leaveFx, extra int64) {
			f.hn.wantStatus(f.hn.as(alice, "DELETE", dateDelete(extra), ""), 204, "")
		},
	} {
		t.Run(name, func(t *testing.T) {
			f := newLeaveFx(t)
			extra := f.hn.mkDates(alice, 1)[0]
			f.hn.groupTogetherInto(f.a, extra)
			before := slices.Clone(f.hn.store.linkCuts)
			leave(f, extra)
			f.wantCuts(before...)
			// bob still sees alice (his cut toward carol and alice's cut toward bob aside, she is listed)
			got := f.hn.linkedWithOf(bob, f.b)
			if !slices.ContainsFunc(got, func(l linkedWithT) bool { return l.Email == alice }) {
				t.Fatalf("bob's linked_with = %+v lacks alice", got)
			}
		})
	}
}

func TestUnlinkedCopyShowsNoLinkedItems(t *testing.T) {
	f := newLinkedFx(t)
	f.hn.wantStatus(f.hn.as(alice, "DELETE", unlinkPath(f.a), ""), 204, "")
	f.hn.wantLinkedWith(alice, f.a)
	f.hn.wantNotes(alice, f.a, "N-alice")
	f.hn.wantGifts(alice, f.a, "G-alice", "P-alice")
}

func TestLinkWriteLockOrder(t *testing.T) {
	lock := func(id int64) string { return fmt.Sprintf("lock-user-nokey:%d", id) }
	owned := func(id int64) string { return fmt.Sprintf("lock-owned:%d", id) }
	t.Run("unlink", func(t *testing.T) {
		f := newLinkedFx(t)
		var log []string
		f.hn.store.lockLog = &log
		f.hn.wantStatus(f.hn.as(alice, "DELETE", unlinkPath(f.a), ""), 204, "")
		if want := []string{lock(f.hn.uid(alice)), owned(f.a)}; !slices.Equal(log, want) {
			t.Fatalf("locks = %v, want %v", log, want)
		}
	})
	t.Run("owner delete grouped and ungrouped", func(t *testing.T) {
		f := newLinkedFx(t)
		free := f.hn.mkDates(alice, 1)[0]
		for _, id := range []int64{f.a, free} {
			var log []string
			f.hn.store.lockLog = &log
			f.hn.wantStatus(f.hn.as(alice, "DELETE", dateDelete(id), ""), 204, "")
			if want := []string{lock(f.hn.uid(alice)), owned(id)}; !slices.Equal(log, want) {
				t.Fatalf("date %d locks = %v, want %v", id, log, want)
			}
		}
	})
	t.Run("PUT locks both users in ascending id", func(t *testing.T) {
		for _, c := range []struct {
			viewer, target string
			id             func(f *linkedFx) int64
		}{{alice, bob, func(f *linkedFx) int64 { return f.a }}, {bob, alice, func(f *linkedFx) int64 { return f.b }}} {
			f := newLinkedFx(t)
			var log []string
			f.hn.store.lockLog = &log
			f.hn.wantStatus(f.hn.as(c.viewer, "PUT", linkedWithPath(c.id(f)), cutBody(c.target, false)), 204, "")
			lo, hi := min(f.hn.uid(alice), f.hn.uid(bob)), max(f.hn.uid(alice), f.hn.uid(bob))
			if want := []string{lock(lo), lock(hi)}; !slices.Equal(log, want) {
				t.Fatalf("viewer %s locks = %v, want %v", c.viewer, log, want)
			}
		}
	})
}

// removeCopies deletes every date the user owns, inside the transaction the hook runs in.
func removeCopies(tx *fakeStore, userID int64) {
	tx.birthdays = slices.DeleteFunc(tx.birthdays, func(b fBirthday) bool { return b.OwnerID == userID })
}

func deleteUser(tx *fakeStore, email string) { delete(tx.users, email) }

func TestPutLinkedWithRacesAreNotFoundWithNoCut(t *testing.T) {
	// viewer id lower than the target (target locked second) and higher (target locked first)
	for _, c := range []struct{ viewer, target string }{{alice, bob}, {bob, alice}} {
		for name, race := range map[string]func(f *linkedFx, hook *userHook){
			"target loses its last copy": func(f *linkedFx, hook *userHook) {
				hook.id = f.hn.uid(c.target)
				hook.fn = func(tx *fakeStore) { removeCopies(tx, hook.id) }
			},
			"target user deleted": func(f *linkedFx, hook *userHook) {
				hook.id = f.hn.uid(c.target)
				hook.fn = func(tx *fakeStore) { deleteUser(tx, c.target) }
			},
			"viewer user deleted": func(f *linkedFx, hook *userHook) {
				hook.id = f.hn.uid(c.viewer)
				hook.fn = func(tx *fakeStore) { deleteUser(tx, c.viewer) }
			},
		} {
			t.Run(fmt.Sprintf("%s/%s", c.viewer, name), func(t *testing.T) {
				f := newLinkedFx(t)
				hook := &userHook{}
				race(f, hook)
				f.hn.store.onLockUserNoKey = hook
				date := f.a
				if c.viewer == bob {
					date = f.b
				}
				f.hn.wantSendError(f.hn.as(c.viewer, "PUT", linkedWithPath(date), cutBody(c.target, false)), 404, "not_found")
				if !hook.fired {
					t.Fatal("hook never ran")
				}
				f.wantCuts()
			})
		}
	}
}

func TestOwnerDeleteRacesUnderTheLock(t *testing.T) {
	t.Run("date row removed while waiting: 204, no cleanup", func(t *testing.T) {
		f := newLeaveFx(t)
		before := slices.Clone(f.hn.store.linkCuts)
		f.hn.store.onLockUserNoKey = &userHook{id: f.hn.uid(alice), fn: func(tx *fakeStore) {
			tx.birthdays = slices.DeleteFunc(tx.birthdays, func(b fBirthday) bool { return b.ID == f.a })
		}}
		f.hn.wantStatus(f.hn.as(alice, "DELETE", dateDelete(f.a), ""), 204, "")
		f.wantCuts(before...)
	})
	t.Run("ungrouped at pre-read, grouped by a concurrent send: the group is read under the lock", func(t *testing.T) {
		f := newLinkedFx(t)
		free := f.hn.mkDates(alice, 1)[0]
		// alice's only copy in the group will be `free`: drop the grouped one first.
		f.hn.deleteDates(f.a)
		g := f.groupOf(f.b)
		f.hn.store.onLockUserNoKey = &userHook{id: f.hn.uid(alice), fn: func(tx *fakeStore) {
			for i := range tx.birthdays {
				if tx.birthdays[i].ID == free {
					tx.birthdays[i].LinkGroupID = g
				}
			}
			tx.linkCuts = append(tx.linkCuts, fLinkCut{g, f.hn.uid(alice), f.hn.uid(bob)}, fLinkCut{g, f.hn.uid(carol), f.hn.uid(alice)},
				fLinkCut{g, f.hn.uid(bob), f.hn.uid(carol)})
		}}
		f.hn.wantStatus(f.hn.as(alice, "DELETE", dateDelete(free), ""), 204, "")
		f.wantCuts(fLinkCut{g, f.hn.uid(bob), f.hn.uid(carol)})
	})
	t.Run("viewer user deleted: Unlink 404, owner delete 204, no cleanup", func(t *testing.T) {
		for name, call := range map[string]struct {
			path   string
			status int
		}{"unlink": {"unlink", 404}, "delete": {"delete", 204}} {
			t.Run(name, func(t *testing.T) {
				f := newLeaveFx(t)
				before := slices.Clone(f.hn.store.linkCuts)
				f.hn.store.onLockUserNoKey = &userHook{id: f.hn.uid(alice), fn: func(tx *fakeStore) { deleteUser(tx, alice) }}
				path := unlinkPath(f.a)
				if call.path == "delete" {
					path = dateDelete(f.a)
				}
				rec := f.hn.as(alice, "DELETE", path, "")
				if call.status == 404 {
					f.hn.wantStatus(rec, 404, "not_found")
				} else {
					f.hn.wantStatus(rec, 204, "")
				}
				if !f.hn.store.onLockUserNoKey.fired {
					t.Fatal("hook never ran")
				}
				f.wantCuts(before...)
			})
		}
	})
}

// groupOf is the group the given date holds.
func (f *linkedFx) groupOf(id int64) int64 {
	b, _ := f.hn.store.birthdayByID(id)
	return b.LinkGroupID
}

func TestLiveShareViewerGets404OnLinkWrites(t *testing.T) {
	f := newLinkedFx(t)
	f.hn.viewerOf(dave)
	f.hn.share(alice, f.a, dave)
	f.hn.wantSendError(f.hn.as(dave, "PUT", linkedWithPath(f.a), cutBody(bob, false)), 404, "not_found")
	f.hn.wantSendError(f.hn.as(dave, "DELETE", unlinkPath(f.a), ""), 404, "not_found")
	f.wantCuts()
	if b, _ := f.hn.store.birthdayByID(f.a); b.LinkGroupID == 0 {
		t.Fatal("a live-share viewer unlinked the owner's copy")
	}
}

// Each sent date sits in its own group, so Unlinking one of them leaves exactly that copy unjoinable.
func TestAcceptAfterSenderUnlinkedOneDateLandsOneUnlinked(t *testing.T) {
	hn := threeUsers(t)
	dates := hn.mkDates(alice, 2)
	hn.groupTogether(dates[0])
	hn.groupTogether(dates[1])
	hn.wantSend(hn.viewerOf(alice), sendBody(bob, true, dates...), "")
	hn.wantStatus(hn.as(alice, "DELETE", unlinkPath(dates[0]), ""), 204, "")
	hn.wantAccepted(hn.accept(bob, "1", itemsBody(1, 2)), 2, 1)
	linked := 0
	for _, b := range hn.ownedBy(bob) {
		if b.LinkGroupID != 0 {
			linked++
		}
	}
	if linked != 1 {
		t.Fatalf("bob has %d linked copies, want 1", linked)
	}
}

func TestAcceptAfterSenderUnlinkedLandsUnlinked(t *testing.T) {
	hn := threeUsers(t)
	dates := hn.mkDates(alice, 2)
	hn.groupTogether(dates...)
	hn.wantSend(hn.viewerOf(alice), sendBody(bob, true, dates...), "")
	for _, id := range dates {
		hn.wantStatus(hn.as(alice, "DELETE", unlinkPath(id), ""), 204, "")
	}
	hn.wantAccepted(hn.accept(bob, "1", itemsBody(1, 2)), 2, 2)
}
