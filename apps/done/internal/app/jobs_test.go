package app

import (
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/gpropersi/apps/apps/done/internal/platform"
)

func newJobs(store *fakeStore) *Jobs {
	return &Jobs{Tx: store, Logger: slog.New(slog.NewTextHandler(io.Discard, nil))}
}

func TestJobsHandlerWithNoJobs(t *testing.T) {
	h, err := platform.JobsHandler([]byte("s3cret"), newJobs(newFakeStore()).Funcs())
	if err != nil {
		t.Fatal(err)
	}
	post := func(auth string) int {
		r := httptest.NewRequest(http.MethodPost, "/_jobs/anything", strings.NewReader(`{"v":1,"run_id":"R1","job":"anything","trigger":"queue","attempt":1}`))
		if auth != "" {
			r.Header.Set("Authorization", auth)
		}
		rec := httptest.NewRecorder()
		h.ServeHTTP(rec, r)
		return rec.Code
	}
	if code := post(""); code != 401 {
		t.Fatalf("no bearer = %d, want 401", code)
	}
	if code := post("Bearer wrong"); code != 401 {
		t.Fatalf("wrong bearer = %d, want 401", code)
	}
	if code := post("Bearer s3cret"); code != 404 {
		t.Fatalf("right bearer, undeclared job = %d, want 404", code)
	}
}

func TestDeclaredJobsMatchTheHandlers(t *testing.T) {
	declared, err := platform.DeclaredJobs(appYAMLForTest)
	if err != nil {
		t.Fatal(err)
	}
	funcs := newJobs(newFakeStore()).Funcs()
	if len(declared) != 0 || len(funcs) != 0 {
		t.Fatalf("declared jobs %v, handlers %d: Done has no jobs", declared, len(funcs))
	}
	if err := platform.VerifyJobs(declared, funcs); err != nil {
		t.Fatal(err)
	}
}
