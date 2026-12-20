package main

import (
	"time"

	"github.com/gpropersi/apps/platform/access/internal/cfgroup"
	"github.com/gpropersi/apps/platform/access/internal/hostfs"
	"github.com/gpropersi/apps/platform/access/internal/membership"
)

// This file is the only place in the portal that names internal/membership. It holds the member-group mutation
// plumbing; the request handlers that use it arrive in a later step.

// portalLockWait is how long a change waits for the state-dir lock. It is short so a busy lock answers inside the
// request budget (the CLI waits longer).
const portalLockWait = 2 * time.Second

// applyBudgetFloor is the least request budget that must remain before a change starts. Below it the handler reports
// a failure without taking the lock or calling Apply.
const applyBudgetFloor = 3 * time.Second

// mutator holds everything a member change needs. It embeds membership.Deps; it writes only the member group named by
// the Config (the admins group is never passed to it).
type mutator struct {
	membership.Deps
	// budgetFloor overrides applyBudgetFloor when non-zero (only the test helper direct() sets it).
	budgetFloor time.Duration
}

// newMutator builds the mutator. An empty lockPath or auditPath selects the host state-dir default.
func newMutator(client *cfgroup.Client, cfg hostfs.Config, lockPath, auditPath string, logf func(string)) *mutator {
	if lockPath == "" {
		lockPath = hostfs.LockFile
	}
	if auditPath == "" {
		auditPath = hostfs.AuditFile
	}
	return &mutator{Deps: membership.Deps{
		Client:    client,
		Config:    cfg,
		LockPath:  lockPath,
		AuditPath: auditPath,
		LockWait:  portalLockWait,
		Log:       logf,
	}}
}

// floor is the remaining-budget minimum before a change starts.
func (m *mutator) floor() time.Duration {
	if m.budgetFloor > 0 {
		return m.budgetFloor
	}
	return applyBudgetFloor
}
