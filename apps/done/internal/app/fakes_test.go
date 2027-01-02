package app

import (
	"bytes"
	"context"
	"errors"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"testing/fstest"
	"time"

	"github.com/gpropersi/apps/apps/done/internal/app/db"
	"github.com/gpropersi/apps/apps/done/internal/platform"
)

const (
	testHost  = "app.example.test"
	testEmail = "user@example.test"
)

// fakeStore is an in-memory db.Querier. Its InTx (fakes_tx_test.go) shares the live state and keeps an undo log, so a
// failed or cancelled transaction rolls back like a real one. mu guards one query call at a time and is never held
// across a transaction body. The model is read-uncommitted (other callers see a transaction's writes before it ends), so
// tests assert cancellation and rollback, never "invisible until commit".
type fakeStore struct {
	mu sync.Mutex

	members           map[string]bool // stored members rows (fakes_members_test.go)
	recordMemberCalls int
	searchMemberCalls int
	failRecordMember  error // RecordMember returns this when set
	failSearchMembers error // SearchMembers returns this when set

	userSettings        map[string]db.UserSetting // seeded user_settings rows by email (fakes_items_test.go)
	failGetUserSettings error                     // GetUserSettings returns this when set

	failUpdateUserSettings error // UpdateUserSettings returns this when set (after EnsureUserSettings ran)

	items               map[int64]db.Item // seeded items rows by id (fakes_items_test.go)
	itemMembers         []db.ItemMember   // seeded item_members rows
	logs                []db.Log          // seeded logs rows
	failGetViewerItem   error             // GetViewerItem returns this when set
	failListViewerItems error             // ListViewerItems returns this when set

	joinSeq              int64 // InsertItemMember counter behind a deterministic JoinedAt
	lastItemID           int64 // id of the newest InsertItem row; seeded items keep their own ids
	failCountViewerItems error // CountViewerItems returns this when set
	failInsertItem       error // InsertItem returns this when set
	failInsertItemMember error // InsertItemMember returns this when set

	failUpdateItem  error // UpdateItem returns this when set
	failAfterUpdate error // after a successful UpdateItem, GetViewerItem returns this (the re-read fails)
	lockItemCalls   int   // LockItem calls, so a test can assert none ran
	storeCalls      int   // calls to every item query (items, item_members, logs); RecordMember and settings are not counted

	failSetItemArchived     error // SetItemArchived returns this when set
	failSetItemSharingMode  error // SetItemSharingMode returns this when set
	failAfterSharing        error // after a successful SetItemSharingMode, GetViewerItem returns this (the re-read fails)
	failLockViewerPositions error // LockViewerPositions returns this when set
	failListViewerPositions error // ListViewerPositions returns this when set
	failSetViewerPositions  error // SetViewerPositions returns this when set
	lockPositionsCalls      int   // LockViewerPositions calls
	listPositionsCalls      int   // ListViewerPositions calls

	appliedOps           []db.AppliedOp // seeded applied_ops rows
	failDeleteItemMember error          // DeleteItemMember returns this when set
	failDeleteMemberLogs error          // DeleteMemberLogs returns this when set
	failDeleteMemberOps  error          // DeleteMemberAppliedOps returns this when set
	failDeleteItem       error          // DeleteItem returns this when set

	failGetLog            error // GetLog returns this when set (fakes_logs_test.go)
	failSetLog            error // SetLog returns this when set
	failDeleteLog         error // DeleteLog returns this when set
	failDeleteDayLogs     error // DeleteDayLogsWithoutNote returns this when set
	failZeroDayCounts     error // ZeroDayCounts returns this when set
	failSumItemCount      error // SumItemCount returns this when set
	failCountItemDoneDays error // CountItemDoneDays returns this when set
	failListDayCounts     error // ListDayCounts returns this when set
	failGetAppliedOp      error // GetAppliedOp returns this when set
	failInsertAppliedOp   error // InsertAppliedOp returns this when set
	failPruneAppliedOps   error // PruneAppliedOps returns this when set
	pruneCalls            int   // PruneAppliedOps calls (storeCalls counts reads too, so it cannot prove "no writes")
	pruneBatchLimit       int   // batch size of the last PruneAppliedOps call

	failListItemMembers  error // ListItemMembers returns this when set
	failCountItemMembers error // CountItemMembers returns this when set
	failIsItemMember     error // IsItemMember returns this when set

	failListViewerItemMembers error // ListViewerItemMembers returns this when set (fakes_stats_test.go)
	failListViewerTodayLogs   error // ListViewerTodayLogs returns this when set
	failListViewerWeekTotals  error // ListViewerWeekTotals returns this when set

	failItemWindowTallies error // ItemWindowTallies returns this when set (fakes_stats_test.go)
	failListWeekdayDone   error // ListWeekdayDoneDays returns this when set
	failListRecentNotes   error // ListRecentNotes returns this when set
	failListMemberTallies error // ListMemberTallies returns this when set

	failListItemMonthLogs      error // ListItemMonthLogs returns this when set (fakes_calendar_test.go)
	failListViewerCalendarDays error // ListViewerCalendarDays returns this when set

	failListExportLogs error                                       // ListExportLogs returns this from call failExportFromCall on (fakes_export_test.go)
	failExportFromCall int                                         // 1-based ListExportLogs call number the failure starts at; 0 means every call
	exportCalls        int                                         // ListExportLogs calls
	onListExportLogs   func(call int, arg db.ListExportLogsParams) // runs at the start of each ListExportLogs call (no lock held), so a test can record ordering and the cursor
}

func newFakeStore() *fakeStore {
	return &fakeStore{members: map[string]bool{}, userSettings: map[string]db.UserSetting{}, items: map[int64]db.Item{}}
}

// count is the number of stored members rows: the only state a request through the router can create now.
func (s *fakeStore) count() int { return len(s.memberRows()) }

type fakeQueue struct {
	err      error
	seenKeys map[string]bool
}

// Enqueue refuses every name, matching a real queue client built from an empty declared-jobs list.
func (q *fakeQueue) Enqueue(_ context.Context, _ string, _ any) (string, error) {
	if q.err != nil {
		return "", q.err
	}
	return "", platform.ErrUndeclaredJob
}

func (q *fakeQueue) EnqueueUnique(ctx context.Context, job, key string, payload any, _ time.Duration) (string, bool, error) {
	if q.seenKeys == nil {
		q.seenKeys = map[string]bool{}
	}
	if q.seenKeys[job+":"+key] {
		return "", false, nil
	}
	id, err := q.Enqueue(ctx, job, payload)
	if err != nil {
		return "", false, err
	}
	q.seenKeys[job+":"+key] = true
	return id, true, nil
}

type testIdentityKey struct{}

// fakeAuth stands in for Cloudflare Access: the X-Test-Email header is the identity, and no header is a 401.
var fakeAuth = Auth{
	Middleware: func(next http.Handler) http.Handler {
		return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			email := r.Header.Get("X-Test-Email")
			if email == "" {
				w.Header().Set("Content-Type", "application/json")
				w.WriteHeader(http.StatusUnauthorized)
				_, _ = io.WriteString(w, `{"error":"unauthenticated"}`)
				return
			}
			next.ServeHTTP(w, r.WithContext(context.WithValue(r.Context(), testIdentityKey{}, email)))
		})
	},
	EmailOf: func(r *http.Request) (string, bool) {
		email, ok := r.Context().Value(testIdentityKey{}).(string)
		return email, ok
	},
}

var testStatic = fstest.MapFS{
	"index.html":           {Data: []byte("<!doctype html><title>spa</title>")},
	"assets/app-abc123.js": {Data: []byte("console.log(1)")},
	"robots.txt":           {Data: []byte("User-agent: *\n")},
}

type harness struct {
	t     *testing.T
	store *fakeStore
	queue *fakeQueue
	srv   *Server
	h     http.Handler
	logs  *syncBuffer // the captured log, only for a harness built with newHarnessLogged
}

// syncBuffer is a bytes.Buffer safe for concurrent writes from the server's goroutines.
type syncBuffer struct {
	mu  sync.Mutex
	buf bytes.Buffer
}

func (b *syncBuffer) Write(p []byte) (int, error) {
	b.mu.Lock()
	defer b.mu.Unlock()
	return b.buf.Write(p)
}

func (b *syncBuffer) String() string {
	b.mu.Lock()
	defer b.mu.Unlock()
	return b.buf.String()
}

func newHarness(t *testing.T) *harness { return newHarnessWith(t, nil) }

// newHarnessWith builds the harness and lets the test adjust the Server (clock, limits) before its router is
// built. Logs are discarded.
func newHarnessWith(t *testing.T, tweak func(*Server)) *harness {
	t.Helper()
	return buildHarness(t, false, tweak)
}

// newHarnessLogged is newHarnessWith with the slog output captured into h.logs.
func newHarnessLogged(t *testing.T, tweak func(*Server)) *harness {
	t.Helper()
	return buildHarness(t, true, tweak)
}

func buildHarness(t *testing.T, captureLogs bool, tweak func(*Server)) *harness {
	t.Helper()
	store := newFakeStore()
	queue := &fakeQueue{}
	var logs *syncBuffer
	var sink io.Writer = io.Discard
	if captureLogs {
		logs = &syncBuffer{}
		sink = logs
	}
	logger := slog.New(slog.NewTextHandler(sink, nil))
	jobs := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusTeapot) // proves /_jobs/* reaches the jobs handler
	})
	srv := &Server{Store: store, Queue: queue, Jobs: jobs, Static: testStatic, Logger: logger,
		Auth: fakeAuth.Middleware, EmailOf: fakeAuth.EmailOf, Tx: store}
	if tweak != nil {
		tweak(srv)
	}
	return &harness{t: t, store: store, queue: queue, srv: srv, h: srv.Handler(), logs: logs}
}

type req struct {
	method string
	path   string
	body   string
	header map[string]string
	noAuth bool
	json   bool // sets Content-Type: application/json
	chunk  bool // the body has no known length (ContentLength -1), like a chunked upload
	ctx    context.Context
	reader io.Reader // when set, the body is read from it instead of body (e.g. one that fails)
}

func (hn *harness) do(r req) *httptest.ResponseRecorder {
	hn.t.Helper()
	var bodyIn io.Reader = strings.NewReader(r.body)
	if r.reader != nil {
		bodyIn = r.reader
	}
	hr := httptest.NewRequest(r.method, r.path, bodyIn)
	hr.Host = testHost
	if r.chunk {
		hr.ContentLength = -1
	}
	if r.ctx != nil {
		hr = hr.WithContext(r.ctx)
	}
	if !r.noAuth {
		hr.Header.Set("X-Test-Email", testEmail)
	}
	if r.json {
		hr.Header.Set("Content-Type", "application/json")
	}
	for k, v := range r.header {
		hr.Header.Set(k, v)
	}
	rec := httptest.NewRecorder()
	hn.h.ServeHTTP(rec, hr)
	return rec
}

var errBoom = errors.New("boom")

func TestFakeInTxRollsBackEveryWriteOnError(t *testing.T) {
	ctx := context.Background()
	s := newFakeStore()
	s.seedMembers("keep@x.y")
	err := s.InTx(ctx, func(q db.Querier) error {
		_ = q.RecordMember(ctx, "new@x.y")
		return errBoom
	})
	if !errors.Is(err, errBoom) {
		t.Fatalf("InTx = %v, want the callback error", err)
	}
	if rows := s.memberRows(); len(rows) != 1 || rows[0] != "keep@x.y" {
		t.Fatalf("members after rollback = %v, want only the original row", rows)
	}
}

func TestFakeInTxRollsBackWhenTheBodyPanics(t *testing.T) {
	ctx := context.Background()
	s := newFakeStore()
	func() {
		defer func() { _ = recover() }()
		_ = s.InTx(ctx, func(q db.Querier) error {
			_ = q.RecordMember(ctx, "a@x.y")
			panic("boom")
		})
	}()
	if rows := s.memberRows(); len(rows) != 0 {
		t.Fatalf("a write survived a panicking transaction: %v", rows)
	}
}

func TestFakeInTxCommitsOnSuccess(t *testing.T) {
	ctx := context.Background()
	s := newFakeStore()
	if err := s.InTx(ctx, func(q db.Querier) error { return q.RecordMember(ctx, "a@x.y") }); err != nil {
		t.Fatal(err)
	}
	if rows := s.memberRows(); len(rows) != 1 || rows[0] != "a@x.y" {
		t.Fatalf("after commit = %v", rows)
	}
}

func TestFakeInTxRollsBackWhenTheContextEnds(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	s := newFakeStore()
	err := s.InTx(ctx, func(q db.Querier) error {
		_ = q.RecordMember(ctx, "a@x.y")
		cancel()
		return nil
	})
	if !errors.Is(err, context.Canceled) {
		t.Fatalf("InTx = %v, want context.Canceled", err)
	}
	if rows := s.memberRows(); len(rows) != 0 {
		t.Fatalf("a write survived a cancelled transaction: %v", rows)
	}
}
