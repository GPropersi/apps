package app

import (
	"context"
	"log/slog"

	"github.com/gpropersi/apps/apps/trips/internal/app/db"
	"github.com/gpropersi/apps/apps/trips/internal/platform"
)

// Transactor runs fn inside one database transaction: commit when fn returns nil, roll back otherwise.
type Transactor interface {
	InTx(ctx context.Context, fn func(db.Querier) error) error
}

// Jobs holds the handlers for the jobs declared in app.yaml. Tx and Queue are set by Run (the database and the queue
// client) before the listener opens, so a scheduled job can hand work to a queued job through Queue.
type Jobs struct {
	Tx     Transactor
	Queue  Enqueuer
	Logger *slog.Logger
}

// Funcs maps each job name to its handler; platform.VerifyJobs checks the keys against app.yaml `jobs[]`.
func (j *Jobs) Funcs() map[string]platform.JobFunc {
	return map[string]platform.JobFunc{}
}
