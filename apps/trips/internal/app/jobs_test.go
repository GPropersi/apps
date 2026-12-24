package app

import (
	"io"
	"log/slog"
	"testing"

	"github.com/gpropersi/apps/apps/trips/internal/platform"
)

func newJobs(store *fakeStore) *Jobs {
	return &Jobs{Tx: store, Logger: slog.New(slog.NewTextHandler(io.Discard, nil))}
}

func TestDeclaredJobsMatchTheHandlers(t *testing.T) {
	declared, err := platform.DeclaredJobs(appYAMLForTest)
	if err != nil {
		t.Fatal(err)
	}
	funcs := newJobs(newFakeStore()).Funcs()
	if len(declared) != 0 || funcs == nil || len(funcs) != 0 {
		t.Fatalf("declared %v, handlers %v: want both empty (handlers non-nil)", declared, funcs)
	}
	if err := platform.VerifyJobs(declared, funcs); err != nil {
		t.Fatal(err)
	}
}

func TestADeclaredJobWithoutAHandlerIsRefused(t *testing.T) {
	if err := platform.VerifyJobs([]string{"anything"}, newJobs(newFakeStore()).Funcs()); err == nil {
		t.Fatal("a declared job with no handler passed VerifyJobs")
	}
}
