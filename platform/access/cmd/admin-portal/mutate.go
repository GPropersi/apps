package main

import (
	"context"
	"errors"
	"log"
	"net/http"
	"net/url"
	"slices"
	"strconv"
	"strings"
	"time"

	"github.com/gpropersi/apps/platform/access/internal/cfgroup"
	"github.com/gpropersi/apps/platform/access/internal/hostfs"
	"github.com/gpropersi/apps/platform/access/internal/membership"
	"github.com/gpropersi/apps/platform/access/internal/platform"
)

// This file is the only place in the portal that names internal/membership. It holds the member-group mutation
// plumbing, the review handlers and the confirm handlers.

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

// maxConfirmBody is the largest urlencoded confirm form the review step will emit; it sits under the form guard's
// 4 KiB cap so a confirm POST never meets a 413.
const maxConfirmBody = 3584

// maxEmailField is the longest raw email value that is validated; a longer one counts as invalid.
const maxEmailField = 1024

// redirect answers a mutation with a 303 to the list carrying the signed result token.
func (s *Server) redirect(w http.ResponseWriter, res result) {
	h := w.Header()
	h.Set("Location", "/?r="+signResult(s.key, res, time.Now()))
	h.Set("Cache-Control", "no-store")
	w.WriteHeader(http.StatusSeeOther)
}

// expired is the landing for a form re-submitted after Access redirected its POST to a GET: it changes and reads
// nothing and sends the "sign-in expired" banner.
func (s *Server) expired(w http.ResponseWriter, _ *http.Request) {
	s.redirect(w, result{Code: codeExpired})
}

// reviewAdd and reviewRm are the two review routes (read-only previews).
func (s *Server) reviewAdd(w http.ResponseWriter, r *http.Request) { s.review(w, r, membership.OpAdd) }
func (s *Server) reviewRm(w http.ResponseWriter, r *http.Request)  { s.review(w, r, membership.OpRm) }

// refuse audits a refusal the portal decided itself. A failed append is logged only.
func (s *Server) refuse(op membership.Op, email, actor string, before int, detail string) {
	if err := membership.Refuse(s.mut.Deps, op, email, actor, before, detail); err != nil {
		log.Printf("admin-portal: audit append for a refusal failed op=%s: %v", op, err)
	}
}

// tokenFailure is the 503 page for a token that is missing or has loose permissions: the list kind with the alert
// right after #result. If the member list itself cannot be read the 502 read-failure page wins.
func (s *Server) tokenFailure(w http.ResponseWriter, r *http.Request, id platform.Identity, keep string, confirm bool) {
	d, status, err := s.listPage(r, id, keep)
	if err != nil {
		log.Printf("admin-portal: admin list during a review failed: %v", err)
		s.pages(true, confirm).Unavailable(w, id.Email)
		return
	}
	if status == http.StatusOK {
		status = http.StatusServiceUnavailable
		d.AlertTitle = "The portal's Cloudflare token is missing or has loose permissions."
		d.AlertBody = `Nothing was changed. Fix it on the host (make host-access-user ARGS="--check").`
	}
	renderPage(w, status, d)
}

// gate is the prelude both review and confirm run first: identity lookup, nil-mutator guard, actor, raw and kept email,
// host file system check and the token re-check. When ok is false it has already written the response.
func (s *Server) gate(w http.ResponseWriter, r *http.Request, op membership.Op, confirm bool) (id platform.Identity, actor, raw, keep string, ok bool) {
	id, found := platform.IdentityFrom(r.Context())
	if !found {
		platform.WriteSignInRequired(w)
		return id, "", "", "", false
	}
	if s.mut == nil {
		plain(w, http.StatusInternalServerError, "internal error")
		return id, "", "", "", false
	}
	actor = "portal:" + id.Email
	raw = r.PostForm.Get("email")
	if op == membership.OpAdd { // only the add routes keep the entered email: on /rm it is the removal target
		keep = raw
	}
	stage := "review"
	if confirm {
		stage = "confirm"
	}
	if s.fs == nil {
		log.Printf("admin-portal: %s %s: no host file system", op, stage)
		s.tokenFailure(w, r, id, keep, confirm)
		return id, actor, raw, keep, false
	}
	if _, err := hostfs.LoadPortalConfig(s.fs); err != nil {
		log.Printf("admin-portal: %s %s: token re-check failed: %v", op, stage, err)
		s.tokenFailure(w, r, id, keep, confirm)
		return id, actor, raw, keep, false
	}
	return id, actor, raw, keep, true
}

// review is the read-only preview for /add and /rm. Order (a host fault before a user typo): token re-check, email
// validation, refusals, Plan, then no-op, size and the confirm page. It never writes to Cloudflare.
func (s *Server) review(w http.ResponseWriter, r *http.Request, op membership.Op) {
	id, actor, raw, keep, ok := s.gate(w, r, op, false)
	if !ok {
		return
	}

	email, verr := "", error(cfgroup.ErrInvalidEmail)
	if len(raw) <= maxEmailField {
		email, verr = cfgroup.NormalizeEmail(raw)
	}
	if verr != nil {
		if op == membership.OpRm {
			s.redirect(w, result{Code: codeRejected})
			return
		}
		d, status, err := s.listPage(r, id, raw)
		if err != nil {
			log.Printf("admin-portal: admin list during a review failed: %v", err)
			s.pages(true, false).Unavailable(w, id.Email)
			return
		}
		if status == http.StatusOK {
			status, d.FieldErr = http.StatusUnprocessableEntity, true
		}
		renderPage(w, status, d)
		return
	}

	if op == membership.OpRm {
		if code, refused, err := s.removalRefusal(r, id, email); err != nil {
			log.Printf("admin-portal: admin list during a review failed: %v", err)
			s.pages(true, false).Unavailable(w, id.Email)
			return
		} else if refused {
			before := s.countBefore(r, op, email)
			s.refuse(op, email, actor, before, "refused at review: "+code)
			s.redirect(w, result{Code: code, Email: email})
			return
		}
	}

	p, err := membership.Plan(r.Context(), s.mut.Client, s.cfg, op, email)
	switch {
	case errors.Is(err, membership.ErrWouldEmpty):
		s.refuse(op, email, actor, len(p.Before), "refused at review: would leave the group with no email members")
		s.redirect(w, result{Code: codeRefusedLast, Email: email})
		return
	case err != nil:
		d := s.readFailurePage(pageData{Kind: kindList, Heading: "Access members", Email: id.Email, StatusURL: s.statusURL(), ShowStatusLink: true, AddEmail: keep}, err)
		renderPage(w, http.StatusBadGateway, d)
		return
	case !p.Changed:
		code := codeNoopAdd
		if op == membership.OpRm {
			code = codeNoopRm
		}
		s.redirect(w, result{Code: code, Email: email})
		return
	}

	form := url.Values{"email": {email}, "n": {strconv.Itoa(len(p.Before))}, "before": p.Before}
	if len(form.Encode()) > maxConfirmBody {
		s.redirect(w, result{Code: codeTooBig})
		return
	}
	d := pageData{Email: id.Email, StatusURL: s.statusURL(), Target: email, Before: p.Before, AfterN: len(p.After)}
	if op == membership.OpAdd {
		d.Kind, d.Heading = kindConfirmAdd, "Confirm: add a person"
	} else {
		d.Kind, d.Heading = kindConfirmRm, "Confirm: remove a person"
	}
	renderPage(w, http.StatusOK, d)
}

// removalRefusal reports the refusal for removing email, decided before Plan: the signed-in admin first, then any
// address in the admins group. An error means the admins group could not be read (nothing is decided).
func (s *Server) removalRefusal(r *http.Request, id platform.Identity, email string) (code string, refused bool, err error) {
	if self, nerr := cfgroup.NormalizeEmail(id.Email); nerr == nil && self == email {
		return codeRefusedSelf, true, nil
	}
	admins, err := s.adminset.Admins(r.Context())
	if err != nil {
		return "", false, err
	}
	if slices.Contains(admins, email) {
		return codeRefusedAdmin, true, nil
	}
	return "", false, nil
}

// confirmAdd and confirmRm are the two confirm routes (the only handlers that write to Cloudflare).
func (s *Server) confirmAdd(w http.ResponseWriter, r *http.Request) {
	s.confirm(w, r, membership.OpAdd)
}
func (s *Server) confirmRm(w http.ResponseWriter, r *http.Request) { s.confirm(w, r, membership.OpRm) }

// opCode picks the add or rm variant of a result code.
func opCode(op membership.Op, add, rm string) string {
	if op == membership.OpAdd {
		return add
	}
	return rm
}

// lockFailedPrefix is the fixed start of membership.Apply's Detail for a lock failure that is not a busy lock.
const lockFailedPrefix = "lock failed"

// outcomeCode maps an Apply outcome to its result code and count. Rows are evaluated in order and the first match
// wins; the last row is the fail-closed default. ctxErr is the apply context's error read after Apply.
func outcomeCode(op membership.Op, res membership.Result, err error, ctxErr error) (string, int) {
	switch {
	case errors.Is(err, membership.ErrBusy):
		return opCode(op, codeBusyAdd, codeBusyRm), 0
	case err != nil:
		return codeUnknown, 0
	case res.Code == membership.CodeError && strings.HasPrefix(res.Detail, lockFailedPrefix):
		return opCode(op, codeErrorLockAdd, codeErrorLockRm), 0
	case ctxErr != nil && (res.Code == membership.CodeError || res.Code == membership.CodeMismatch):
		return codeUnknown, 0
	case res.Code == membership.CodeOK:
		return opCode(op, codeAdded, codeRemoved), res.After
	case res.Code == membership.CodeNoop:
		return opCode(op, codeNoopAdd, codeNoopRm), 0
	case res.Code == membership.CodeStale:
		return codeStale, 0
	case res.Code == membership.CodeRefused:
		return codeRefusedLast, 0
	case res.Code == membership.CodeError:
		return opCode(op, codeErrorAdd, codeErrorRm), 0
	case res.Code == membership.CodeMismatch:
		return codeUnknown, 0
	case res.Code == membership.CodeAuditFailed:
		return opCode(op, codeAuditFailedAdd, codeAuditFailedRm), 0
	}
	return codeUnknown, 0
}

// confirm applies the change a review page proposed. Order (a host fault before a user typo): token re-check, hidden
// field parsing, email normalization, refusals, remaining budget, then Apply under the lock.
func (s *Server) confirm(w http.ResponseWriter, r *http.Request, op membership.Op) {
	id, actor, raw, _, ok := s.gate(w, r, op, true)
	if !ok {
		return
	}

	// The reviewed member list. A missing or mismatched n is a malformed form: no member-group call.
	before := r.PostForm["before"]
	n, nerr := strconv.Atoi(r.PostForm.Get("n"))
	if nerr != nil || n != len(before) {
		plain(w, http.StatusBadRequest, "bad request")
		return
	}
	if before == nil {
		before = []string{} // Apply skips the stale check for nil
	}
	if len(raw) > maxEmailField {
		plain(w, http.StatusBadRequest, "bad request")
		return
	}
	email, verr := cfgroup.NormalizeEmail(raw)
	if verr != nil {
		plain(w, http.StatusBadRequest, "bad request")
		return
	}

	if op == membership.OpRm {
		if code, refused, err := s.removalRefusal(r, id, email); err != nil {
			log.Printf("admin-portal: admin list during a confirm failed: %v", err)
			s.pages(true, true).Unavailable(w, id.Email)
			return
		} else if refused {
			s.refuse(op, email, actor, s.countBefore(r, op, email), "refused at confirm: "+code)
			s.redirect(w, result{Code: code, Email: email})
			return
		}
	}

	dl, hasDL := r.Context().Deadline()
	if !hasDL || time.Until(dl) < s.mut.floor() {
		log.Printf("admin-portal: %s confirm: budget-floor: too little request budget left, nothing attempted", op)
		s.redirect(w, result{Code: opCode(op, codeErrorAdd, codeErrorRm), Email: email})
		return
	}
	// Apply is not cancelled by server shutdown, only bounded by the request's own deadline.
	applyCtx, cancel := context.WithDeadline(context.WithoutCancel(r.Context()), dl)
	defer cancel()
	res, err := membership.Apply(applyCtx, s.mut.Deps, op, email, actor, before)
	code, count := outcomeCode(op, res, err, applyCtx.Err())
	log.Printf("admin-portal: %s confirm: code=%s apply=%s ctxErr=%v err=%v", op, code, res.Code, applyCtx.Err(), err)
	s.redirect(w, result{Code: code, Email: email, Count: count})
}

// countBefore is the member count for a refusal's audit line, from one lock-free read; 0 when that read fails.
func (s *Server) countBefore(r *http.Request, op membership.Op, email string) int {
	p, _ := membership.Plan(r.Context(), s.mut.Client, s.cfg, op, email)
	return len(p.Before)
}
