package app

import (
	"context"
	"crypto/rand"
	"encoding/base64"
	"errors"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"time"
	"unicode"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgtype"

	"github.com/gpropersi/apps/apps/birthdays/internal/app/db"
	"github.com/gpropersi/apps/apps/birthdays/internal/platform"
)

const (
	maxDestinations    = 10
	notifsSetupName    = "Dates"
	cleanupTimeout     = 5 * time.Second
	signingSecretLen   = 32
	maxTopicLabelRunes = 32
	maxOwnTopics       = 20
)

// Notifier is the part of the 4irl-notifs client the notification settings routes use; *platform.NotifsClient
// satisfies it and tests fake it. A nil Notifier answers every notify call 500 notify_unavailable.
//
// It is app-local rather than a widening of platform.Notifier: that interface is copied byte-identically into five
// places (and faked in trips, done and both templates), and only Dates needs the web push key. *platform.NotifsClient
// already has WebPushKey, so only Dates' fake changes.
type Notifier interface {
	platform.Notifier
	WebPushKey(ctx context.Context) (platform.WebPushKey, error)
}

var _ Notifier = (*platform.NotifsClient)(nil)

// destinationJSON is D from the HTTP API contract. It never carries the URL or any push endpoint or key. Discord and
// webhook rows keep exactly {id, kind, label, hint, stale}; webpush rows add fingerprint and expired (expired equals
// stale and is present even when false, so it is a *bool, never a bool with omitempty).
type destinationJSON struct {
	ID          int64  `json:"id"`
	Kind        string `json:"kind"`
	Label       string `json:"label"`
	Hint        string `json:"hint"`
	Stale       bool   `json:"stale"`
	Fingerprint string `json:"fingerprint,omitempty"`
	Expired     *bool  `json:"expired,omitempty"`
	// Push rows only. DeviceType, Standalone and LastSentAt are left out when unknown; CreatedAt is RFC 3339.
	DeviceType string `json:"device_type,omitempty"`
	Standalone *bool  `json:"standalone,omitempty"`
	CreatedAt  string `json:"created_at,omitempty"`
	LastSentAt string `json:"last_sent_at,omitempty"`
}

// destRow is the destination columns every destination answer needs, whichever query produced them. The destination
// queries' row types have these fields in this order, so each converts with destRow(row).
type destRow struct {
	ID          int64
	NotifsID    int64
	Kind        string
	Label       string
	Hint        string
	Stale       bool
	Fingerprint pgtype.Text
	DeviceType  pgtype.Text
	Standalone  pgtype.Bool
	CreatedAt   pgtype.Timestamptz
	LastSentAt  pgtype.Timestamptz
}

// noStore marks a response as uncacheable: notify answers can carry one-time secrets.
func noStore(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Cache-Control", "no-store")
		next.ServeHTTP(w, r)
	})
}

// ownTopic is one own-topic channel the setup link offers: the kind id (channel k<id>) and its label.
type ownTopic struct {
	KindID int64
	Label  string
}

// buildSetupURL is the one builder of the notifs setup link: the platform base plus the sorted query, one
// channel=k<id>:<label> per topic in the given order.
func buildSetupURL(appID, userID, name, returnURL string, topics []ownTopic) string {
	base := platform.NotifsSetupURL(appID, userID, name)
	u, err := url.Parse(base)
	if err != nil {
		return base
	}
	q := url.Values{}
	q.Set("app", appID)
	q.Set("user", userID)
	q.Set("name", name)
	if returnURL != "" {
		q.Set("return", returnURL)
	}
	for _, t := range topics {
		q.Add("channel", "k"+strconv.FormatInt(t.KindID, 10)+":"+t.Label)
	}
	u.RawQuery = q.Encode()
	return u.String()
}

// topicLabel removes control and format characters, cuts to 32 code points, trims, and falls back to k<id>.
func topicLabel(kindID int64, name string) string {
	clean := strings.Map(func(r rune) rune {
		if unicode.IsControl(r) || unicode.Is(unicode.Cf, r) {
			return -1
		}
		return r
	}, name)
	if rs := []rune(clean); len(rs) > maxTopicLabelRunes {
		clean = string(rs[:maxTopicLabelRunes])
	}
	clean = strings.TrimSpace(clean)
	if clean == "" {
		return "k" + strconv.FormatInt(kindID, 10)
	}
	return clean
}

// ownTopics reads the viewer's own-topic kinds (in the Settings card order) as setup-link channels, at most 20.
func ownTopics(ctx context.Context, q db.Querier, dbUserID int64, viewerEmail string) ([]ownTopic, error) {
	rows, err := q.ListOwnTopicKinds(ctx, db.ListOwnTopicKindsParams{UserID: dbUserID, ViewerEmail: viewerEmail})
	if err != nil {
		return nil, err
	}
	out := make([]ownTopic, 0, len(rows))
	for _, r := range rows {
		if len(out) == maxOwnTopics {
			break
		}
		name := r.Name
		if r.ID == kindOtherID {
			name = "Other kinds"
		}
		out = append(out, ownTopic{KindID: r.ID, Label: topicLabel(r.ID, name)})
	}
	return out, nil
}

// setupURL is pure: callers read ownTopics first (before any call that issues a password).
func (s *Server) setupURL(ntfyUserID string, topics []ownTopic) string {
	return buildSetupURL(s.NotifsAppID, ntfyUserID, notifsSetupName, s.NotifsReturnURL, topics)
}

// notifyUnavailable answers 500 notify_unavailable and logs the step and the status code only: never the error text
// (it can echo a request value), an email, a URL or a secret.
func (s *Server) notifyUnavailable(w http.ResponseWriter, r *http.Request, op string, err error) {
	attrs := []any{"method", r.Method, "path", r.URL.Path, "step", op}
	var ne *platform.NotifsError
	switch {
	case errors.As(err, &ne):
		attrs = append(attrs, "status", ne.Status)
	case errors.Is(err, platform.ErrNotifsUnconfigured):
		attrs = append(attrs, "class", "unconfigured")
	case err == nil:
		attrs = append(attrs, "class", "no_client")
	default:
		attrs = append(attrs, "class", "unavailable")
	}
	s.Logger.Error("notify failed", attrs...)
	writeError(w, http.StatusInternalServerError, "notify_unavailable")
}

// casOutcome is what a re-read by id says after a compare-and-set on notifs_id reported zero rows.
type casOutcome int

const (
	casGone      casOutcome = iota // no row: deleted since the caller read it
	casChanged                     // a row with a different notifs_id: a replace committed in between
	casUnchanged                   // a row with the same notifs_id: nothing legitimate produces this
)

// destinationChanged re-reads the row by id after a zero-row compare-and-set. It is total over the re-read: gone,
// changed or unchanged, or an error (any failure other than no row), which the caller answers 500 with no write.
func (s *Server) destinationChanged(ctx context.Context, userID, id, notifsID int64) (casOutcome, error) {
	cur, err := s.Store.GetOwnDestination(ctx, db.GetOwnDestinationParams{DestinationID: id, UserID: userID})
	switch {
	case errors.Is(err, pgx.ErrNoRows):
		return casGone, nil
	case err != nil:
		return 0, err
	case cur.NotifsID != notifsID:
		return casChanged, nil
	default:
		return casUnchanged, nil
	}
}

// casRowGone handles a zero-row compare-and-set. It returns true when the row is gone (the caller gives its own
// "already gone" answer). Otherwise it has already answered: 409 destination_changed (a replace committed in between),
// or 500 internal, failing closed with no write, when the re-read failed or the row is unchanged.
func (s *Server) casRowGone(w http.ResponseWriter, r *http.Request, userID, id, notifsID int64) bool {
	out, err := s.destinationChanged(r.Context(), userID, id, notifsID)
	if err != nil {
		s.Logger.Error("destination cas reread failed", "destination_id", id, "class", "store")
		writeError(w, http.StatusInternalServerError, "internal")
		return false
	}
	switch out {
	case casGone:
		return true
	case casChanged:
		if r.Method == http.MethodDelete {
			s.Logger.Warn("destination changed during remove", "destination_id", id)
		}
		writeError(w, http.StatusConflict, "destination_changed")
	default:
		s.Logger.Error("destination cas zero rows, row unchanged", "destination_id", id)
		writeError(w, http.StatusInternalServerError, "internal")
	}
	return false
}

func destJSON(d destRow) destinationJSON {
	out := destinationJSON{ID: d.ID, Kind: d.Kind, Label: d.Label, Hint: d.Hint, Stale: d.Stale}
	if d.Kind == "webpush" {
		out.Fingerprint = d.Fingerprint.String
		expired := d.Stale
		out.Expired = &expired
		if d.DeviceType.Valid {
			out.DeviceType = d.DeviceType.String
		}
		if d.Standalone.Valid {
			standalone := d.Standalone.Bool
			out.Standalone = &standalone
		}
		if d.CreatedAt.Valid {
			out.CreatedAt = d.CreatedAt.Time.UTC().Format(time.RFC3339)
		}
		if d.LastSentAt.Valid {
			out.LastSentAt = d.LastSentAt.Time.UTC().Format(time.RFC3339)
		}
	}
	return out
}

func (s *Server) handleNtfy(w http.ResponseWriter, r *http.Request) {
	v, ok := s.ensureUser(w, r)
	if !ok {
		return
	}
	if s.Notifs == nil {
		s.notifyUnavailable(w, r, "ntfy", nil)
		return
	}
	var userID, password string
	var topics []ownTopic
	// One transaction under a per-user advisory lock: a concurrent first call waits, then sees the stored id and never
	// provisions again (a second provision would issue a fresh token and invalidate the first). This is the one place
	// a notifs call sits inside a transaction; it holds one pool connection for one 10 s-bounded call.
	err := s.Tx.InTx(r.Context(), func(q db.Querier) error {
		ctx := r.Context()
		if err := q.LockUserNtfy(ctx, v.user.ID); err != nil {
			return err
		}
		cur, err := q.GetNtfyUser(ctx, v.user.ID)
		if err != nil {
			return err
		}
		// Read the own topics before any password can be issued: a failure must leave no provisioned user.
		topics, err = ownTopics(ctx, q, v.user.ID, v.email)
		if err != nil {
			return err
		}
		if cur.Valid && cur.String != "" {
			userID = cur.String
			return nil
		}
		p, err := s.Notifs.Provision(ctx, v.email)
		if err != nil {
			return err
		}
		if p.UserID == "" {
			return platform.ErrNotifsRetryable
		}
		if err := q.SetNtfyUser(ctx, db.SetNtfyUserParams{NtfyUserID: pgtype.Text{String: p.UserID, Valid: true}, UserID: v.user.ID}); err != nil {
			return err
		}
		userID, password = p.UserID, p.Password
		return nil
	})
	if err != nil {
		if platform.IsNotifsErr(err) {
			s.notifyUnavailable(w, r, "ntfy provision", err)
			return
		}
		s.internal(w, r, "ntfy provision store", err)
		return
	}
	v.user.NtfyUserID = pgtype.Text{String: userID, Valid: true}
	set, err := s.settingsFor(r.Context(), v.user)
	if err != nil {
		s.internal(w, r, "settings", err)
		return
	}
	var pw *string
	if password != "" {
		pw = &password
	}
	writeJSON(w, http.StatusOK, map[string]any{"user_id": userID, "setup_url": s.setupURL(userID, topics), "password": pw, "settings": set})
}

func (s *Server) handleNtfyReset(w http.ResponseWriter, r *http.Request) {
	v, ok := s.ensureUser(w, r)
	if !ok {
		return
	}
	if !v.user.NtfyUserID.Valid {
		writeError(w, http.StatusConflict, "ntfy_not_set_up")
		return
	}
	if s.Notifs == nil {
		s.notifyUnavailable(w, r, "ntfy reset", nil)
		return
	}
	topics, err := ownTopics(r.Context(), s.Store, v.user.ID, v.email)
	if err != nil {
		s.internal(w, r, "own topics", err)
		return
	}
	res, err := s.Notifs.ResetPassword(r.Context(), v.email)
	if err != nil {
		switch platform.NotifsStatus(err) {
		case http.StatusNotFound:
			writeError(w, http.StatusConflict, "ntfy_not_set_up")
		case http.StatusTooManyRequests:
			writeError(w, http.StatusTooManyRequests, "rate_limited")
		default:
			s.notifyUnavailable(w, r, "ntfy reset", err)
		}
		return
	}
	if res.Password == "" {
		// The old password is already invalid: never show the person a blank one.
		s.notifyUnavailable(w, r, "ntfy reset", platform.ErrNotifsRetryable)
		return
	}
	userID := res.UserID
	if userID == "" {
		userID = v.user.NtfyUserID.String
	}
	set, err := s.settingsFor(r.Context(), v.user)
	if err != nil {
		s.internal(w, r, "settings", err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"password": res.Password, "setup_url": s.setupURL(userID, topics), "settings": set})
}

func (s *Server) handleListDestinations(w http.ResponseWriter, r *http.Request) {
	v, ok := s.ensureUser(w, r)
	if !ok {
		return
	}
	rows, err := s.Store.ListDestinations(r.Context(), v.user.ID)
	if err != nil {
		s.internal(w, r, "list destinations", err)
		return
	}
	out := make([]destinationJSON, 0, len(rows))
	for _, d := range rows {
		out = append(out, destJSON(destRow(d)))
	}
	writeJSON(w, http.StatusOK, map[string]any{"destinations": out})
}

// validDestination checks the kind, label and URL through the shared rules and returns the 400 code on failure.
func validDestination(kind, label, rawURL string) (cleanLabel, code string) {
	clean, err := platform.ValidDestination(kind, label, rawURL)
	switch {
	case err == nil:
		return clean, ""
	case errors.Is(err, platform.ErrInvalidLabel):
		return "", "invalid_label"
	default: // ErrInvalidURL and anything unforeseen: fail closed
		return "", "invalid_url"
	}
}

func (s *Server) handlePostDestination(w http.ResponseWriter, r *http.Request) {
	v, ok := s.ensureUser(w, r)
	if !ok {
		return
	}
	var body struct {
		Kind  string `json:"kind"`
		Label string `json:"label"`
		URL   string `json:"url"`
	}
	if ok, handled := decodeBody(w, r, &body); !ok {
		if !handled {
			writeError(w, http.StatusBadRequest, "invalid_url")
		}
		return
	}
	if body.Kind != "discord" && body.Kind != "webhook" {
		writeError(w, http.StatusBadRequest, "invalid_url")
		return
	}
	label, code := validDestination(body.Kind, body.Label, body.URL)
	if code != "" {
		writeError(w, http.StatusBadRequest, code)
		return
	}
	ctx := r.Context()
	if n, err := s.Store.CountDestinations(ctx, v.user.ID); err != nil {
		s.internal(w, r, "count destinations", err)
		return
	} else if n >= maxDestinations {
		writeError(w, http.StatusConflict, "too_many_destinations")
		return
	}
	if s.Notifs == nil {
		s.notifyUnavailable(w, r, "create destination", nil)
		return
	}

	in := platform.PersonalDestinationInput{Label: label, Type: body.Kind}
	signingSecret := ""
	if body.Kind == "discord" {
		in.Secrets = map[string]string{"webhook_url": body.URL}
	} else {
		raw := make([]byte, signingSecretLen)
		if _, err := rand.Read(raw); err != nil {
			s.internal(w, r, "signing secret", errors.New("random source failed"))
			return
		}
		signingSecret = base64.RawURLEncoding.EncodeToString(raw)
		in.Secrets = map[string]string{"url": body.URL, "signing_secret": signingSecret}
	}
	notifsID, err := s.Notifs.CreatePersonalDestination(ctx, v.email, in)
	if err != nil {
		var ne *platform.NotifsError
		if errors.As(err, &ne) && ne.Status == http.StatusBadRequest {
			if strings.Contains(ne.Message, "must resolve to public addresses") {
				writeError(w, http.StatusBadRequest, "url_not_public")
			} else {
				writeError(w, http.StatusBadRequest, "invalid_url")
			}
			return
		}
		s.notifyUnavailable(w, r, "create destination", err)
		return
	}

	var row db.InsertDestinationRow
	full := false
	err = s.Tx.InTx(ctx, func(q db.Querier) error {
		// The count check and insert run under the user's row lock so two parallel adds cannot both pass the limit.
		if _, err := q.LockUser(ctx, v.user.ID); err != nil {
			return err
		}
		n, err := q.CountDestinations(ctx, v.user.ID)
		if err != nil {
			return err
		}
		if n >= maxDestinations {
			full = true
			return nil
		}
		row, err = q.InsertDestination(ctx, db.InsertDestinationParams{UserID: v.user.ID, NotifsID: notifsID, Kind: body.Kind,
			Label: label, Hint: platform.DestinationHint(body.URL)})
		return err
	})
	if err != nil || full {
		// The remote destination was created but not stored: remove it so it is not orphaned (best effort).
		cctx, cancel := context.WithTimeout(context.WithoutCancel(ctx), cleanupTimeout)
		defer cancel()
		if derr := s.Notifs.DeletePersonalDestination(cctx, v.email, notifsID); derr != nil {
			s.Logger.Warn("notify cleanup failed", "step", "delete orphan destination", "status", platform.NotifsStatus(derr))
		}
		if full {
			writeError(w, http.StatusConflict, "too_many_destinations")
			return
		}
		s.internal(w, r, "store destination", err)
		return
	}
	set, err := s.settingsFor(ctx, v.user)
	if err != nil {
		s.internal(w, r, "settings", err)
		return
	}
	resp := map[string]any{"destination": destJSON(destRow(row)), "settings": set}
	if signingSecret != "" {
		resp["signing_secret"] = signingSecret
	}
	writeJSON(w, http.StatusCreated, resp)
}

func (s *Server) handleCheckDestination(w http.ResponseWriter, r *http.Request) {
	v, ok := s.ensureUser(w, r)
	if !ok {
		return
	}
	id, ok := pathID(r)
	if !ok {
		writeError(w, http.StatusNotFound, "not_found")
		return
	}
	ctx := r.Context()
	d, err := s.Store.GetOwnDestination(ctx, db.GetOwnDestinationParams{DestinationID: id, UserID: v.user.ID})
	if errors.Is(err, pgx.ErrNoRows) {
		writeError(w, http.StatusNotFound, "not_found")
		return
	}
	if err != nil {
		s.internal(w, r, "get destination", err)
		return
	}
	if d.Stale {
		if s.Notifs == nil {
			s.notifyUnavailable(w, r, "check destination", nil)
			return
		}
		ok, err := s.Notifs.LookupPersonalDestinations(ctx, v.email, []int64{d.NotifsID})
		if err != nil {
			s.notifyUnavailable(w, r, "check destination", err)
			return
		}
		// Absent from a successful lookup: deleted in notifications, so drop the local row. Nothing is called on notifs.
		if ok[d.NotifsID] == platform.DestGone {
			n, err := s.Store.DeleteOwnDestination(ctx, db.DeleteOwnDestinationParams{DestinationID: id, UserID: v.user.ID, NotifsID: d.NotifsID})
			if err != nil {
				s.internal(w, r, "delete gone destination", err)
				return
			}
			if n == 0 {
				if s.casRowGone(w, r, v.user.ID, id, d.NotifsID) {
					writeError(w, http.StatusNotFound, "not_found") // deleted concurrently
				}
				return
			}
			set, err := s.settingsFor(ctx, v.user)
			if err != nil {
				s.internal(w, r, "settings", err)
				return
			}
			writeJSON(w, http.StatusOK, map[string]any{"destination": destJSON(destRow(d)), "gone": true, "settings": set})
			return
		}
		// Only a deliverable id (enabled and opted in) clears the flag; opt-in is never changed here.
		if ok[d.NotifsID] == platform.DestDeliverable {
			n, err := s.Store.SetOwnDestinationStale(ctx, db.SetOwnDestinationStaleParams{Stale: false, DestinationID: id, UserID: v.user.ID, NotifsID: d.NotifsID})
			if err != nil {
				s.internal(w, r, "clear stale", err)
				return
			}
			if n == 0 {
				if s.casRowGone(w, r, v.user.ID, id, d.NotifsID) {
					writeError(w, http.StatusNotFound, "not_found") // deleted concurrently
				}
				return
			}
			d.Stale = false
		}
	}
	set, err := s.settingsFor(ctx, v.user)
	if err != nil {
		s.internal(w, r, "settings", err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"destination": destJSON(destRow(d)), "settings": set})
}

func (s *Server) handleDeleteDestination(w http.ResponseWriter, r *http.Request) {
	v, ok := s.ensureUser(w, r)
	if !ok {
		return
	}
	id, ok := pathID(r)
	if !ok {
		writeError(w, http.StatusNotFound, "not_found")
		return
	}
	ctx := r.Context()
	d, err := s.Store.GetOwnDestination(ctx, db.GetOwnDestinationParams{DestinationID: id, UserID: v.user.ID})
	if errors.Is(err, pgx.ErrNoRows) {
		writeError(w, http.StatusNotFound, "not_found")
		return
	}
	if err != nil {
		s.internal(w, r, "get destination", err)
		return
	}
	if s.Notifs == nil {
		s.notifyUnavailable(w, r, "delete destination", nil)
		return
	}
	// A delivery-api 404 means it is already gone there, so the local row still goes; any other failure keeps the row.
	if err := s.Notifs.DeletePersonalDestination(ctx, v.email, d.NotifsID); err != nil && platform.NotifsStatus(err) != http.StatusNotFound {
		s.notifyUnavailable(w, r, "delete destination", err)
		return
	}
	n, err := s.Store.DeleteOwnDestination(ctx, db.DeleteOwnDestinationParams{DestinationID: id, UserID: v.user.ID, NotifsID: d.NotifsID})
	if err != nil {
		s.internal(w, r, "delete destination row", err)
		return
	}
	// 0 rows: already gone answers as today (200); a replace that committed in between is 409 and the row stays.
	if n == 0 && !s.casRowGone(w, r, v.user.ID, id, d.NotifsID) {
		return
	}
	set, err := s.settingsFor(ctx, v.user)
	if err != nil {
		s.internal(w, r, "settings", err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"settings": set})
}
