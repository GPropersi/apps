package app

import (
	"context"
	"errors"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"testing/fstest"
	"time"

	"github.com/go-chi/chi/v5"

	"github.com/gpropersi/apps/apps/birthdays/internal/app/db"
	"github.com/gpropersi/apps/apps/birthdays/internal/platform"
)

const (
	testHost  = "app.example.test"
	testEmail = "user@example.test"
)

// fakeStore is an in-memory db.Querier covering the queries the current code paths call; any other query panics (the
// embedded interface is nil), so a handler that starts using one must extend the fake. State changes made inside
// InTx are kept only when fn returns nil, like a transaction. The SQL itself (access rule, CHECKs, cascades) is
// exercised against a real Postgres by test_image.sh, not here.
type fakeStore struct {
	db.Querier
	mu                       sync.Mutex
	arrived                  atomic.Int32       // UpsertUser calls started (before taking mu)
	users                    map[string]db.User // by email
	jobRuns                  map[string]string
	failJob                  error // InsertJobRun returns this when set
	failSharedGifts          error // DeleteSharedPersonGifts and DeleteOwnGifts return this when set (a mid-transaction failure)
	failSharedNotes          error // DeleteSharedPersonNotes and DeleteOwnNotes return this when set (a mid-transaction failure)
	nextID                   int64 // shared id counter for birthdays and gifts
	birthdays                []fBirthday
	forceOneOffViolation     bool // InsertBirthday / UpdateOwnedBirthday fail as the CHECK would after a concurrent flag flip
	shares                   []fShare
	reminders                []fReminder
	gifts                    []fGift
	notes                    []fNote
	dests                    []fDest
	remSent                  []fSent
	failRemSent              error     // InsertReminderSent returns this when set (a failed record after a successful send)
	failSetNtfy              error     // SetNtfyUser returns this when set (a failed store after a successful provision)
	failInsertDest           error     // InsertDestination returns this when set
	failGetOwnDest           error     // GetOwnDestination returns this when set
	failGetReminderCtx       error     // GetReminderContext returns this when set
	failStaleDest            error     // SetOwnDestinationStale returns this when set
	failDeleteDest           error     // DeleteOwnDestination returns this when set
	deleteReportsZero        bool      // DeleteOwnDestination deletes the row but reports 0 rows affected (removed by someone else first)
	failUpsertRem            error     // UpsertViewerReminder returns this when set (after the birthday insert in a create)
	failUpdSettings          error     // UpdateSettings returns this when set (after the reminder upsert in a create)
	failAfterUpdSettings     error     // UpdateSettings applies the change, then returns this (the default write must still roll back)
	failClearCutover         error     // ClearCutoverNotice returns this when set
	calls                    *[]string // shared call log: "tx-begin", "lock", "provision", "tx-end" (nil = not recording)
	searchUserCalls          int       // SearchUsersByEmailPrefix calls
	failSearchUsers          error     // SearchUsersByEmailPrefix returns this when set
	searchRecipientCalls     int       // SearchRecipientsByEmailPrefix calls
	failSearchRecipients     error     // SearchRecipientsByEmailPrefix returns this when set
	kinds                    []fKind   // ids 1-3 are the built-ins
	nextKindID               int64     // last custom kind id handed out (starts at 3, so the first is 4)
	failReassignKind         error     // ReassignKindDates moves the dates, then returns this (a mid-delete failure)
	failSetKind              error     // SetOwnedBirthdaysKind moves the dates, then returns this (a mid-bulk failure)
	failSetKindShort         bool      // SetOwnedBirthdaysKind reports one row fewer than it matched (a date deleted after the classify step)
	failUpdateGone           bool      // UpdateOwnedBirthday returns pgx.ErrNoRows (the date vanished after the handler's read)
	failListKinds            error     // ListKinds returns this when set
	failInsertKind           error     // InsertKind returns this when set
	failUpdateKind           error     // UpdateOwnedKind returns this when set
	overrides                []fOverride
	kindRoutes               []fKindRoute
	kindSettings             []fKindSetting // per-person overrides of the built-ins 1 and 2 (the kind_settings table)
	dateRoutes               []fDateRoute
	sendHours                []fSendHour // per-viewer per-date send-hour overrides (the date_send_hours table)
	failUpsertSendHour       error       // UpsertViewerSendHour returns this when set
	failDeleteSendHour       error       // DeleteViewerSendHour returns this when set
	sendBatches              []fSendBatch
	sendItems                []fSendItem
	linkGroups               []int64 // link_groups ids
	linkCuts                 []fLinkCut
	lockLog                  *[]string  // "lock-user:<id>", "lock-shared:<id>", "lock-batch:<id>", "lock-user-nokey:<id>", "lock-owned:<id>" in call order (nil = not recording)
	onLockShared             *lockHook  // one-shot: runs in LockBirthdayShared before its existence check
	onLockOwned              *lockHook  // one-shot: runs in LockOwnedBirthdaysForSend before it locks (id = the owner)
	onLockUserNoKey          *userHook  // one-shot: runs in LockUserNoKey for its user, before the existence check
	failInsertSendBatch      error      // InsertSendBatch returns this when set
	failInsertSendItems      error      // InsertSendBatchItems inserts the items, then returns this when set
	failLinkedQuery          string     // the named linked query (the ListLinked* reads; post-write for InsertLinkCut, DeleteLinkCut, ClearBirthdayLinkGroup, DeleteUserGroupCuts, DeleteOwnedBirthday) returns errBoom when set
	existingNotesOrder       []string   // ListViewerNotes orders rows by the index of their AuthorEmail here (unlisted last) instead of own-first byte order
	failLinkGroupShort       bool       // SetBirthdayLinkGroup reports one row fewer than it updated
	failSendItemsShort       bool       // InsertSendBatchItems reports one row fewer than it inserted
	forceRecipientID         int64      // GetUserIDByEmail returns this id for any email when non-zero
	failListIncoming         error      // ListIncomingBatches and ListIncomingItems return this when set
	failListIncomingItems    error      // ListIncomingItems (only) returns this when set, after the batches read succeeded
	failDeleteIncoming       error      // DeleteIncomingBatch returns this when set
	failAcceptQuery          string     // the named accept-transaction query (e.g. "LockIncomingBatch") returns errBoom when set
	shortInsertCopies        bool       // InsertBirthdayCopies inserts every row but returns one id fewer
	shortCopyReminders       bool       // InsertCopyReminders reports one row fewer than it inserted
	failListSent             error      // ListSentBatches returns this when set
	failDeleteSent           error      // DeleteSentBatch returns this when set
	failExpire               error      // DeleteExpiredSendBatches returns this when set
	onLockBatch              *batchHook // one-shot: runs in LockIncomingBatch before the existence check
	afterListIncomingBatches *batchHook // one-shot: runs right after ListIncomingBatches read (under s.mu), before the items read

	webpushKnobs // web push hooks and one-shot knobs (fakes_webpush_test.go); copied by reference into the InTx copy

	inTx                       bool  // set on the transaction copy
	rereadGone                 bool  // GetViewerBirthday inside a transaction finds no row (the date vanished before the re-read)
	failUpsertOverride         error // UpsertKindOverride returns this when set
	failDeleteOverride         error // DeleteKindOverride returns this when set
	failRepointOverrides       error // RepointKindOverrides returns this when set
	failDeleteOverridesForKind error // DeleteKindOverridesForKind returns this when set
	failDeleteRecipientRouting error // DeleteRecipientKindOverride, DeleteRecipientDateRoute and DeleteRecipientSendHour return this when set
	failUpsertKindRoute        error // UpsertKindRoute returns this when set
	failDeleteKindRoute        error // DeleteKindRoute returns this when set
	failListKindRoutes         error // ListKindRoutes returns this when set
	failUpsertDateRoute        error // UpsertDateRoute returns this when set
	failDeleteDateRoute        error // DeleteDateRoute returns this when set
	failListDateRoutes         error // ListDateRoutes returns this when set
	failCountDests             error // CountOwnDestinationsByIds returns this when set
	failListOwnTopics          error // ListOwnTopicKinds returns this when set
	failListReminderRules      error // ListReminderRules returns this when set
}

func newFakeStore() *fakeStore {
	return &fakeStore{users: map[string]db.User{}, jobRuns: map[string]string{}, kinds: seededKinds(), nextKindID: 3}
}

func (s *fakeStore) UpsertUser(_ context.Context, email string) (db.User, error) {
	s.arrived.Add(1) // counted before the lock so a test can see a request is in flight while another holds the tx
	s.mu.Lock()      // concurrent requests (the ntfy double-call test) race with InTx's state swap otherwise
	defer s.mu.Unlock()
	if u, ok := s.users[email]; ok {
		return u, nil
	}
	u := db.User{
		ID: int64(len(s.users) + 1), Email: email, DefaultOffsets: []int16{14, 7, 1},
		StartTab: "auto", ListView: "upcoming", CalendarZoom: "month", ColorScheme: "confetti",
		SendHour: 7, TimeZone: platform.ScheduleZoneName, DefaultNtfy: "main",
	}
	s.users[email] = u
	return u, nil
}

func (s *fakeStore) InsertJobRun(_ context.Context, arg db.InsertJobRunParams) (int64, error) {
	if s.failJob != nil {
		return 0, s.failJob
	}
	if _, ok := s.jobRuns[arg.IdempotencyKey]; ok {
		return 0, nil
	}
	s.jobRuns[arg.IdempotencyKey] = arg.Job
	return 1, nil
}

// InTx runs fn against a copy and keeps the changes only on success.
func (s *fakeStore) InTx(_ context.Context, fn func(db.Querier) error) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	cp := &fakeStore{users: map[string]db.User{}, jobRuns: map[string]string{}, failJob: s.failJob, failSharedGifts: s.failSharedGifts, failSharedNotes: s.failSharedNotes, nextID: s.nextID,
		birthdays: slices.Clone(s.birthdays), shares: slices.Clone(s.shares), reminders: slices.Clone(s.reminders),
		gifts: slices.Clone(s.gifts), notes: slices.Clone(s.notes), dests: slices.Clone(s.dests), failSetNtfy: s.failSetNtfy, failInsertDest: s.failInsertDest,
		failStaleDest: s.failStaleDest, failDeleteDest: s.failDeleteDest, deleteReportsZero: s.deleteReportsZero,
		failUpsertRem: s.failUpsertRem, failUpdSettings: s.failUpdSettings, failAfterUpdSettings: s.failAfterUpdSettings,
		calls: s.calls, remSent: slices.Clone(s.remSent), failRemSent: s.failRemSent,
		kinds: slices.Clone(s.kinds), nextKindID: s.nextKindID, failReassignKind: s.failReassignKind,
		failUpdateGone: s.failUpdateGone, forceOneOffViolation: s.forceOneOffViolation,
		failSetKind: s.failSetKind, failSetKindShort: s.failSetKindShort,
		failListKinds: s.failListKinds, failInsertKind: s.failInsertKind, failUpdateKind: s.failUpdateKind,
		overrides: slices.Clone(s.overrides), kindSettings: slices.Clone(s.kindSettings), kindRoutes: slices.Clone(s.kindRoutes), dateRoutes: slices.Clone(s.dateRoutes),
		sendHours: slices.Clone(s.sendHours), failUpsertSendHour: s.failUpsertSendHour, failDeleteSendHour: s.failDeleteSendHour,
		sendBatches: slices.Clone(s.sendBatches), sendItems: slices.Clone(s.sendItems),
		linkGroups: slices.Clone(s.linkGroups), linkCuts: slices.Clone(s.linkCuts),
		lockLog: s.lockLog, onLockShared: s.onLockShared,
		onLockOwned: s.onLockOwned, onLockUserNoKey: s.onLockUserNoKey,
		failInsertSendBatch: s.failInsertSendBatch, failInsertSendItems: s.failInsertSendItems,
		failListIncoming: s.failListIncoming, failDeleteIncoming: s.failDeleteIncoming,
		failListIncomingItems: s.failListIncomingItems, failAcceptQuery: s.failAcceptQuery,
		failListSent: s.failListSent, failDeleteSent: s.failDeleteSent,
		shortInsertCopies: s.shortInsertCopies, shortCopyReminders: s.shortCopyReminders,
		onLockBatch: s.onLockBatch, afterListIncomingBatches: s.afterListIncomingBatches,
		failLinkedQuery: s.failLinkedQuery, existingNotesOrder: s.existingNotesOrder,
		failLinkGroupShort: s.failLinkGroupShort, failSendItemsShort: s.failSendItemsShort, forceRecipientID: s.forceRecipientID,
		failUpsertOverride: s.failUpsertOverride, failDeleteOverride: s.failDeleteOverride,
		failRepointOverrides: s.failRepointOverrides, failDeleteOverridesForKind: s.failDeleteOverridesForKind,
		failDeleteRecipientRouting: s.failDeleteRecipientRouting, failUpsertKindRoute: s.failUpsertKindRoute,
		failDeleteKindRoute: s.failDeleteKindRoute,
		failListKindRoutes:  s.failListKindRoutes, failUpsertDateRoute: s.failUpsertDateRoute,
		failDeleteDateRoute: s.failDeleteDateRoute, failListDateRoutes: s.failListDateRoutes,
		failCountDests: s.failCountDests, failListOwnTopics: s.failListOwnTopics,
		failListReminderRules: s.failListReminderRules, inTx: true, rereadGone: s.rereadGone, webpushKnobs: s.webpushKnobs}
	s.logCall("tx-begin")
	defer s.logCall("tx-end")
	for k, v := range s.users {
		cp.users[k] = v
	}
	for k, v := range s.jobRuns {
		cp.jobRuns[k] = v
	}
	if err := fn(cp); err != nil {
		return err
	}
	s.users, s.jobRuns, s.nextID = cp.users, cp.jobRuns, cp.nextID
	s.birthdays, s.shares, s.reminders, s.gifts, s.dests = cp.birthdays, cp.shares, cp.reminders, cp.gifts, cp.dests
	s.remSent = cp.remSent
	s.notes = cp.notes
	s.kinds, s.nextKindID = cp.kinds, cp.nextKindID
	s.overrides, s.kindRoutes, s.dateRoutes = cp.overrides, cp.kindRoutes, cp.dateRoutes
	s.kindSettings = cp.kindSettings
	s.sendHours = cp.sendHours
	s.sendBatches, s.sendItems, s.linkGroups, s.linkCuts = cp.sendBatches, cp.sendItems, cp.linkGroups, cp.linkCuts
	return nil
}

// fakeQueue is goroutine-safe (mu guards calls and seenKeys). seenKeys maps "job:key" to the time the dedupe key
// expires: now()+ttl, where now is the fixture's injected clock. A nil now means keys never expire, so a bare
// &fakeQueue{} behaves as before. Setting seenKeys to nil resets the dedupe state.
type fakeQueue struct {
	mu        sync.Mutex
	err       error
	fullAfter int // when > 0, the queue reports ErrQueueFull once this many sends are queued
	calls     []queued
	seenKeys  map[string]time.Time
	now       func() time.Time
	// uniqueCtxs records the ctx each EnqueueUnique got, so a test can prove the scan's job instant reaches the queue.
	uniqueCtxs []context.Context
	// uniqueErrs is each of those contexts' Err() at call time (the caller cancels its derived ctx once it returns).
	uniqueErrs []error
	// uniqueDeadlines is each ctx's deadline at call time (zero when none).
	uniqueDeadlines []time.Time
}

type queued struct {
	job     string
	key     string
	ttl     time.Duration // the dedupe ttl passed to EnqueueUnique (0 for a plain Enqueue)
	payload any
}

func (q *fakeQueue) Enqueue(_ context.Context, job string, payload any) (string, error) {
	q.mu.Lock()
	defer q.mu.Unlock()
	return q.enqueueLocked(job, payload)
}

func (q *fakeQueue) enqueueLocked(job string, payload any) (string, error) {
	if q.err != nil {
		return "", q.err
	}
	if q.fullAfter > 0 && len(q.calls) >= q.fullAfter {
		return "", platform.ErrQueueFull
	}
	if job != "send-reminder" && job != "notify-batch" {
		return "", platform.ErrUndeclaredJob
	}
	q.calls = append(q.calls, queued{job: job, payload: payload})
	return "01JTESTULID0000000000000000", nil
}

func (q *fakeQueue) EnqueueUnique(ctx context.Context, job, key string, payload any, ttl time.Duration) (string, bool, error) {
	q.mu.Lock()
	defer q.mu.Unlock()
	q.uniqueCtxs = append(q.uniqueCtxs, ctx)
	q.uniqueErrs = append(q.uniqueErrs, ctx.Err())
	dl, _ := ctx.Deadline()
	q.uniqueDeadlines = append(q.uniqueDeadlines, dl)
	if q.seenKeys == nil {
		q.seenKeys = map[string]time.Time{}
	}
	var now time.Time
	if q.now != nil {
		now = q.now()
	}
	if exp, seen := q.seenKeys[job+":"+key]; seen && (q.now == nil || now.Before(exp)) {
		return "", false, nil
	}
	id, err := q.enqueueLocked(job, payload)
	if err != nil {
		return "", false, err
	}
	q.calls[len(q.calls)-1].key = key
	q.calls[len(q.calls)-1].ttl = ttl
	q.seenKeys[job+":"+key] = now.Add(ttl)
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

// harness drives two routers built from the same Server: h is the real Handler(); probe is the same middleware chain
// (security headers, request log, Auth) with one extra write route, /api/probe on every method, behind stateChanging.
// The write guard is method-agnostic middleware that the real routes reuse, so its rules are tested here without
// depending on any particular birthday route.
type harness struct {
	t          *testing.T
	store      *fakeStore
	queue      *fakeQueue
	h          http.Handler
	probe      http.Handler
	probeHits  atomic.Int64
	probeBytes atomic.Int64
	notifs     *fakeNotifs
	logs       *syncBuffer // everything the server logged
	srv        *Server
}

// syncBuffer is a concurrency-safe log sink.
type syncBuffer struct {
	mu sync.Mutex
	b  strings.Builder
}

func (s *syncBuffer) Write(p []byte) (int, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.b.Write(p)
}

func (s *syncBuffer) String() string {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.b.String()
}

func newHarness(t *testing.T) *harness {
	t.Helper()
	return newHarnessWith(t, nil)
}

// newHarnessWith is newHarness with an option applied to the Server before its handler and probe router are built.
func newHarnessWith(t *testing.T, opt func(*Server)) *harness {
	t.Helper()
	store := newFakeStore()
	queue := &fakeQueue{}
	logs := &syncBuffer{}
	logger := slog.New(slog.NewTextHandler(logs, nil))
	notifs := &fakeNotifs{}
	jobs := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusTeapot) // proves /_jobs/* reaches the jobs handler
	})
	srv := &Server{Store: store, Tx: store, Queue: queue, Notifs: notifs, NotifsAppID: "apps_dates", Jobs: jobs, Static: testStatic,
		Logger: logger, Auth: fakeAuth.Middleware, EmailOf: fakeAuth.EmailOf}
	if opt != nil {
		opt(srv)
	}
	hn := &harness{t: t, store: store, queue: queue, h: srv.Handler(), notifs: notifs, logs: logs, srv: srv}

	r := chi.NewRouter()
	r.Use(srv.securityHeaders, srv.requestLog)
	r.Route("/api", func(api chi.Router) {
		api.Use(srv.Auth)
		api.With(srv.stateChanging).HandleFunc("/probe", func(w http.ResponseWriter, r *http.Request) {
			body, tooLarge := readBody(r)
			if tooLarge {
				writeError(w, http.StatusRequestEntityTooLarge, "too_large")
				return
			}
			hn.probeHits.Add(1)
			hn.probeBytes.Add(int64(len(body)))
			w.WriteHeader(http.StatusNoContent)
		})
	})
	hn.probe = r
	return hn
}

type req struct {
	method string
	path   string
	body   string
	header map[string]string
	noAuth bool
	json   bool   // sets Content-Type: application/json
	probe  bool   // sent to the probe router instead of the real one
	host   string // overrides the request Host (default testHost)
	// chunked drops the known content length, so the guard cannot refuse the body up front and the handler's own capped read decides
	chunked bool
}

func (hn *harness) do(r req) *httptest.ResponseRecorder {
	hn.t.Helper()
	hr := httptest.NewRequest(r.method, r.path, strings.NewReader(r.body))
	if r.chunked {
		hr.ContentLength = -1
	}
	hr.Host = testHost
	if r.host != "" {
		hr.Host = r.host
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
	h := hn.h
	if r.probe {
		h = hn.probe
	}
	h.ServeHTTP(rec, hr)
	return rec
}

var errBoom = errors.New("boom")
