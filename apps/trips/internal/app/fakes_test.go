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

	"github.com/gpropersi/apps/apps/trips/internal/app/db"
	"github.com/gpropersi/apps/apps/trips/internal/platform"
)

const (
	testHost  = "app.example.test"
	testEmail = "user@example.test"
)

// fakeStore is an in-memory db.Querier. Its InTx (fakes_tx_test.go) shares the live state and keeps an undo log, so a
// failed or cancelled transaction rolls back like a real one. mu guards one query call at a time and is never held
// across a transaction body. The model is read-uncommitted (other callers see a transaction's writes before it ends), so
// tests assert serialisation, caps, cancellation and rollback, never "invisible until commit". A transaction locks one
// email only.
type fakeStore struct {
	mu          sync.Mutex
	ntfyUsers   map[string]string // email -> ntfy user id (notifs_users)
	dests       []destRow         // ordered by id
	nextDestID  int64
	failPhone   error // GetNtfyUserID and GetDestinationCounts return this when set
	failCounts  error // only GetDestinationCounts returns this (a phone read that fails after the mutation)
	failDelete  error // DeleteOwnDestination returns this when set (a local delete failing after the remote one)
	failInsert  error // InsertDestination returns this when set (a local insert failing after the remote create)
	failSetNtfy error // the next SetNtfyUserID in a transaction returns this once (a local write failing after a remote provision)

	members           map[string]bool // stored members rows (fakes_members_test.go)
	recordMemberCalls int
	searchMemberCalls int
	failRecordMember  error // RecordMember returns this when set
	failSearchMembers error // SearchMembers returns this when set

	trips                []db.Trip                   // stored trips rows (fakes_trips_test.go)
	tripMembers          []db.TripMember             // stored trip_members rows
	personSettings       map[string]db.PersonSetting // stored person_settings rows by email
	nextTripID           int64
	failInsertTripMember error // InsertTripMember returns this when set
	failTripStore        error // every trip query other than InsertTripMember returns this when set
	failGetSettings      error // GetPersonSettings returns this when set
	failUpdateTrip       error // UpdateTripVersioned returns this when set
	failDeleteTrip       error // DeleteTrip returns this when set
	deleteTripNoRows     bool  // DeleteTrip reports 0 rows deleted without removing anything

	failListTripMembers  error // ListTripMembers returns this when set
	failListAfterDelete  error // once DeleteTripMember removes a row, failListTripMembers is set to this (a read failing after the delete)
	failListAfterInsert  error // once InsertTripMember writes a row, failListTripMembers is set to this (cleared by the undo)
	failUpdateTripMember error // UpdateTripMemberRole returns this when set

	customTypes         []db.CustomType // stored custom_types rows (fakes_items_test.go)
	items               []db.Item       // stored items rows
	nextTypeID          int64
	nextItemID          int64
	failCustomTypeStore error // every custom-type query returns this when set
	failItemStore       error // every item query returns this when set
	typeNameViolation   bool  // InsertCustomType and UpdateCustomTypeVersioned fail with the unique-name violation

	ideas         []db.Idea           // stored ideas rows (fakes_ideas_test.go)
	conversions   []db.IdeaConversion // stored idea_conversions rows
	nextIdeaID    int64
	failIdeaStore error // every idea and conversion query returns this when set

	choices         []db.Choice       // stored choices rows (fakes_choices_test.go)
	choiceOptions   []db.ChoiceOption // stored choice_options rows
	marks           []db.Mark         // stored marks rows
	nextChoiceID    int64
	nextMarkID      int64
	failChoiceStore error // every choice, option and mark query returns this when set

	todos                 []db.Todo         // stored todos rows (fakes_todos_test.go)
	todoAssignees         []db.TodoAssignee // stored todo_assignees rows
	todoTicks             []db.TodoTick     // stored todo_ticks rows
	todoSnoozes           []db.TodoSnooze   // stored todo_snoozes rows (fakes_reminders_test.go)
	todoReminders         []db.TodoReminder // stored todo_reminders rows
	nextTodoID            int64
	nextTickID            int64
	failTodoStore         error // every to-do, assignee and tick query returns this when set
	failReachStore        error // only ListMemberReachability returns this when set (a reminder decoration read failing)
	failTodoListStore     error // only ListTodos returns this when set (a to-do read failing in an export)
	failTodoAssigneeStore error // only the assignee queries return this when set

	failInsertConversion error // only InsertIdeaConversion returns this (a conversion failing after its item insert)
	failDeleteIdea       error // only DeleteIdea returns this (a conversion failing at its last write)
	failInsertIdeaWithID error // only InsertIdeaWithID returns this (an Undo failing after the item delete)
	failIdeaAuthorNames  error // only ListIdeaAuthorNames returns this when set (a name lookup failing after a committed write)

	lockMu sync.Mutex
	locks  map[string]chan struct{} // per-email transaction locks (LockNotifsEmail)
}

// destRow is one destinations row.
type destRow struct {
	id, notifsID int64
	email, kind  string
	label, hint  string
	stale        bool
}

func newFakeStore() *fakeStore {
	return &fakeStore{ntfyUsers: map[string]string{}, locks: map[string]chan struct{}{}, members: map[string]bool{},
		personSettings: map[string]db.PersonSetting{}}
}

type fakeQueue struct {
	err      error
	calls    []map[string]string
	seenKeys map[string]bool
}

func (q *fakeQueue) Enqueue(_ context.Context, job string, payload any) (string, error) {
	if q.err != nil {
		return "", q.err
	}
	return "", platform.ErrUndeclaredJob // Trips declares no jobs yet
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

// newHarnessWith builds the harness and lets the test adjust the Server (flags, clock, notifier) before its router is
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
		Auth: fakeAuth.Middleware, EmailOf: fakeAuth.EmailOf, Tx: store,
		Trips: newTripService(store, store, logger), Items: newItemService(store, store, logger),
		Members: newMemberService(store, store, logger), Ideas: newIdeaService(store, store, logger),
		Choices: newChoiceService(store, store, logger), Todos: newTodoService(store, store, logger, wallClock)}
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
}

func (hn *harness) do(r req) *httptest.ResponseRecorder {
	hn.t.Helper()
	hr := httptest.NewRequest(r.method, r.path, strings.NewReader(r.body))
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
