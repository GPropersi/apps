package main

import (
	"crypto/hmac"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"fmt"
	"strconv"
	"strings"
	"time"

	"github.com/gpropersi/apps/platform/access/internal/cfgroup"
)

// The result carrier: a mutation answers with a 303 to /?r=<token>, where the token is a signed, short-lived record of
// what happened. There are no cookies. A forged, tampered, expired or unknown token shows no banner.

const (
	// resultTTL is how long a token is accepted after it was signed.
	resultTTL = 10 * time.Minute
	// resultSkew is how far in the future a token's timestamp may be (clock drift inside one process is nil; this is slack).
	resultSkew = time.Minute
	// resultKeyLen is the HMAC key size.
	resultKeyLen = 32
)

// Result codes. The set is closed: readResult rejects anything else.
const (
	codeAdded          = "added"
	codeRemoved        = "removed"
	codeNoopAdd        = "noop-add"
	codeNoopRm         = "noop-rm"
	codeRefusedSelf    = "refused-self"
	codeRefusedAdmin   = "refused-admin"
	codeRefusedLast    = "refused-last"
	codeTooBig         = "too-big"
	codeStale          = "stale"
	codeExpired        = "expired"
	codeRejected       = "rejected"
	codeBusyAdd        = "busy-add"
	codeBusyRm         = "busy-rm"
	codeErrorAdd       = "error-add"
	codeErrorRm        = "error-rm"
	codeErrorLockAdd   = "error-lock-add"
	codeErrorLockRm    = "error-lock-rm"
	codeUnknown        = "unknown"
	codeAuditFailedAdd = "audit-failed-add"
	codeAuditFailedRm  = "audit-failed-rm"
)

// clearCodes are the codes whose banner is spent once announced: portal.js removes r from the URL for them.
var clearCodes = []string{
	codeAdded, codeRemoved, codeNoopAdd, codeNoopRm, codeRefusedSelf, codeRefusedAdmin, codeRefusedLast, codeTooBig,
	codeStale, codeExpired, codeRejected, codeBusyAdd, codeBusyRm, codeErrorAdd, codeErrorRm, codeErrorLockAdd,
	codeErrorLockRm,
}

// keepCodes are the alerts the user must act on: r stays in the URL so a reload still shows them until the TTL.
var keepCodes = []string{codeUnknown, codeAuditFailedAdd, codeAuditFailedRm}

// resultCodes is the allowlist, built from the two lists so a code cannot exist without choosing a side.
var resultCodes = func() map[string]bool {
	m := make(map[string]bool, len(clearCodes)+len(keepCodes))
	for _, c := range clearCodes {
		m[c] = true
	}
	for _, c := range keepCodes {
		m[c] = true
	}
	return m
}()

// clearsR reports whether r is removed from the URL after the banner is announced. Only an explicit clear-list entry
// is true; everything else (a code added later, a bogus code, the empty string) keeps r.
func clearsR(code string) bool {
	for _, c := range clearCodes {
		if c == code {
			return true
		}
	}
	return false
}

// result is what a mutation reports to the next GET /.
type result struct {
	Code  string
	Email string
	Count int
}

// newResultKey returns 32 random bytes for one process. An error means the portal must not listen.
func newResultKey() ([]byte, error) {
	k := make([]byte, resultKeyLen)
	if _, err := rand.Read(k); err != nil {
		return nil, fmt.Errorf("result key: %w", err)
	}
	return k, nil
}

var tokenEnc = base64.RawURLEncoding

func macOf(key, payload []byte) []byte {
	m := hmac.New(sha256.New, key)
	m.Write(payload)
	return m.Sum(nil)
}

// signResult encodes r as base64url(payload) + "." + base64url(HMAC-SHA256(key, payload)).
func signResult(key []byte, r result, now time.Time) string {
	payload := []byte(r.Code + "\n" + r.Email + "\n" + strconv.Itoa(r.Count) + "\n" + strconv.FormatInt(now.Unix(), 10))
	return tokenEnc.EncodeToString(payload) + "." + tokenEnc.EncodeToString(macOf(key, payload))
}

// readResult verifies token and returns the result it carries. Any defect (malformed, bad MAC, unknown code, bad
// email, expired, from the future) is ok == false. The email is returned normalized.
func readResult(key []byte, token string, now time.Time) (result, bool) {
	if len(key) == 0 {
		return result{}, false
	}
	p, m, found := strings.Cut(token, ".")
	if !found || p == "" || m == "" {
		return result{}, false
	}
	payload, err := tokenEnc.DecodeString(p)
	if err != nil {
		return result{}, false
	}
	mac, err := tokenEnc.DecodeString(m)
	if err != nil || !hmac.Equal(mac, macOf(key, payload)) {
		return result{}, false
	}
	parts := strings.Split(string(payload), "\n")
	if len(parts) != 4 || !resultCodes[parts[0]] {
		return result{}, false
	}
	email := parts[1]
	if email != "" {
		n, err := cfgroup.NormalizeEmail(email)
		if err != nil {
			return result{}, false
		}
		email = n
	}
	count, err := strconv.Atoi(parts[2])
	if err != nil || count < 0 {
		return result{}, false
	}
	secs, err := strconv.ParseInt(parts[3], 10, 64)
	if err != nil {
		return result{}, false
	}
	at := time.Unix(secs, 0)
	if now.Sub(at) > resultTTL || at.Sub(now) > resultSkew {
		return result{}, false
	}
	return result{Code: parts[0], Email: email, Count: count}, true
}

// banner is a status-region message; Class is "", "ok" or "warn".
type banner struct {
	Class string
	Title string
	Body  string
}

// resultView is the page content for one valid result.
type resultView struct {
	Banner *banner
	// AlertTitle and AlertBody are set instead of Banner for the role=alert codes.
	AlertTitle, AlertBody string
	// AddEmail re-fills the Add input (busy-add, error-add, error-lock-add only).
	AddEmail string
	ClearR   bool
}

func members(n int) string {
	if n == 1 {
		return "1 member."
	}
	return strconv.Itoa(n) + " members."
}

const (
	cliHint       = "Use the CLI (make host-access-user)"
	lockTitle     = "The portal could not take the change lock."
	lockBody      = `Nothing was changed. Tell the platform operator, who can check the host with make host-access-user ARGS="--check".`
	unchangedBody = "The member list was left unchanged. "
)

// viewOf maps a valid result to its copy. The copy comes only from this table, never from the token's text beyond
// the validated email and count. An unrecognised code (unreachable past readResult) renders as unknown.
func viewOf(r result) resultView {
	e := r.Email
	v := resultView{ClearR: clearsR(r.Code)}
	warn := func(title, body string) { v.Banner = &banner{Class: "warn", Title: title, Body: body} }
	alert := func(title, body string) { v.AlertTitle, v.AlertBody = title, body }
	switch r.Code {
	case codeAdded:
		v.Banner = &banner{Class: "ok", Title: "Added " + e + ".", Body: "They can sign in now. " + members(r.Count)}
	case codeRemoved:
		v.Banner = &banner{Class: "ok", Title: "Removed " + e + ".", Body: members(r.Count) + ` Their access ends when their current sign-in expires; to cut it off now, use "Revoke user session" in the Cloudflare dashboard.`}
	case codeNoopAdd:
		v.Banner = &banner{Title: e + " is already a member.", Body: "Nothing was changed."}
	case codeNoopRm:
		v.Banner = &banner{Title: e + " is not a member.", Body: "Nothing was changed."}
	case codeRefusedSelf:
		warn("You can't remove yourself here.", "Nothing was changed. Use the CLI (make host-access-user) to change your own access.")
	case codeRefusedAdmin:
		warn(e+" is a platform admin and can't be removed here.", "Nothing was changed. Use the CLI (make host-access-user) to remove an admin's member access.")
	case codeRefusedLast:
		warn(e+" is the last member.", "The portal never empties the group, so nothing was changed. Use the CLI (make host-access-user) if the group really must be emptied.")
	case codeTooBig:
		warn("The member list is too long to change here.", "Nothing was changed. "+cliHint+".")
	case codeStale:
		warn("The member list changed since you reviewed it.", "Nothing was changed. Review the list and try again.")
	case codeExpired:
		warn("Your sign-in expired before the change was made.", "Nothing was changed. Review it again.")
	case codeRejected:
		warn("That request could not be processed.", "Nothing was changed. Review it again from the list.")
	case codeBusyAdd:
		alert("Another change is in progress.", unchangedBody+"Wait a few seconds, then press Review add again.")
		v.AddEmail = e
	case codeBusyRm:
		alert("Another change is in progress.", unchangedBody+"Wait a few seconds, then press Remove again.")
	case codeErrorAdd:
		alert("Couldn't reach Cloudflare.", readFailureBody)
		v.AddEmail = e
	case codeErrorRm:
		alert("Couldn't reach Cloudflare.", readFailureBody)
	case codeErrorLockAdd:
		alert(lockTitle, lockBody)
		v.AddEmail = e
	case codeErrorLockRm:
		alert(lockTitle, lockBody)
	case codeAuditFailedAdd:
		alert("Added "+e+", but the audit log could not be written.", "The change was made. Tell the platform operator so the record can be fixed.")
	case codeAuditFailedRm:
		alert("Removed "+e+", but the audit log could not be written.", "The change was made. Tell the platform operator so the record can be fixed.")
	default:
		v.ClearR = false
		alert("The change may or may not have been made.", "Cloudflare did not confirm it. Check the list below before trying again.")
	}
	return v
}
