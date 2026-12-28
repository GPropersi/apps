package app

import (
	"crypto/sha256"
	"strconv"
	"time"

	"github.com/jackc/pgx/v5/pgtype"
)

// Constants of the done-logging contract (payload version 1). Persisted device outboxes replay ops across deploys,
// so these are frozen. They are not mirrored in web/src/caps.ts.
const (
	// logOpVersion is the only accepted value of the op's `v` key.
	logOpVersion = 1
	// futureToleranceDays is how many days past today a `day` may be; tapped_at may be futureTolerance past now.
	futureToleranceDays = 1
	// futureTolerance is how far past server time a tapped_at may be.
	futureTolerance = 24 * time.Hour
	// opRetentionDays is how old a tapped_at may be before the op is op_expired.
	opRetentionDays = 90
	// opPruneBatch is how many expired applied_ops rows one applied write prunes.
	opPruneBatch = 100
	// maxOpIDLen mirrors applied_ops_op_id_check (1..64 chars).
	maxOpIDLen = 64
	// maxTappedAtLen is the byte cap of the tapped_at string.
	maxTappedAtLen = 64
)

// minLogDay is the earliest accepted `day`.
var minLogDay = Day{Year: 2000, Month: time.January, Day: 1}

// logKind is the kind of a log write. The zero value is unhandled and never valid.
type logKind int

const (
	logKindAdd logKind = iota + 1
	logKindRemove
	logKindDelta
	logKindSetCount
	logKindNote
)

var logKindNames = map[logKind]string{
	logKindAdd:      "add",
	logKindRemove:   "remove",
	logKindDelta:    "delta",
	logKindSetCount: "set_count",
	logKindNote:     "note",
}

// String is the wire name of the kind ("" for an unhandled value).
func (k logKind) String() string { return logKindNames[k] }

// parseLogKind maps a wire name to its kind; ok is false for any other string.
func parseLogKind(s string) (logKind, bool) {
	for k, n := range logKindNames {
		if n == s {
			return k, true
		}
	}
	return 0, false
}

// logOp is one validated log write.
type logOp struct {
	Version  int
	OpID     string
	Kind     logKind
	Day      Day
	TappedAt time.Time
	Delta    int
	Count    int
	Note     pgtype.Text // Valid false means "clear"
}

// validOpID reports whether s is 1..64 characters of [A-Za-z0-9_-].
func validOpID(s string) bool {
	if len(s) < 1 || len(s) > maxOpIDLen {
		return false
	}
	for i := 0; i < len(s); i++ {
		c := s[i]
		ok := c >= 'a' && c <= 'z' || c >= 'A' && c <= 'Z' || c >= '0' && c <= '9' || c == '_' || c == '-'
		if !ok {
			return false
		}
	}
	return true
}

// parseLogOp types and validates an op body. It reports the first failing key in the published order (v, op_id, kind,
// day, tapped_at, the kind's own key, then a kind-specific key sent with another kind) and never touches a store.
func parseLogOp(o object) (op logOp, field string, ok bool) {
	var v int
	if o.value("v", false, &v) != valueSet || v != logOpVersion {
		return logOp{}, "v", false
	}
	op.Version = v

	if o.value("op_id", false, &op.OpID) != valueSet || !validOpID(op.OpID) {
		return logOp{}, "op_id", false
	}

	var kindName string
	if o.value("kind", false, &kindName) != valueSet {
		return logOp{}, "kind", false
	}
	kind, known := parseLogKind(kindName)
	if !known {
		return logOp{}, "kind", false
	}
	op.Kind = kind

	var dayStr string
	if o.value("day", false, &dayStr) != valueSet {
		return logOp{}, "day", false
	}
	day, err := ParseDay(dayStr)
	if err != nil || day.utc().Before(minLogDay.utc()) {
		return logOp{}, "day", false
	}
	op.Day = day

	var tapped string
	if o.value("tapped_at", false, &tapped) != valueSet || len(tapped) > maxTappedAtLen {
		return logOp{}, "tapped_at", false
	}
	at, err := time.Parse(time.RFC3339Nano, tapped)
	if err != nil {
		return logOp{}, "tapped_at", false
	}
	op.TappedAt = at

	if field, ok := parseKindValue(o, &op); !ok {
		return logOp{}, field, false
	}
	return op, "", true
}

// parseKindValue validates the key the op's kind requires, then rejects the keys it does not allow.
func parseKindValue(o object, op *logOp) (string, bool) {
	switch op.Kind {
	case logKindAdd, logKindRemove:
	case logKindDelta:
		if o.value("delta", false, &op.Delta) != valueSet || op.Delta == 0 || op.Delta < -maxDailyCount || op.Delta > maxDailyCount {
			return "delta", false
		}
	case logKindSetCount:
		if o.value("count", false, &op.Count) != valueSet || op.Count < 0 || op.Count > maxDailyCount {
			return "count", false
		}
	case logKindNote:
		var note string
		switch o.value("note", true, &note) {
		case valueNull:
			op.Note = pgtype.Text{}
		case valueSet:
			if !validNote(note) {
				return "note", false
			}
			if note != "" {
				op.Note = pgtype.Text{String: note, Valid: true}
			}
		default:
			return "note", false
		}
	default:
		return "kind", false // an unhandled kind is refused, never passed
	}
	for _, key := range []string{"delta", "count", "note"} {
		if key == kindKey(op.Kind) {
			continue
		}
		if _, present := o[key]; present {
			return key, false
		}
	}
	return "", true
}

// kindKey is the one kind-specific key a kind carries ("" for add and remove).
func kindKey(k logKind) string {
	switch k {
	case logKindDelta:
		return "delta"
	case logKindSetCount:
		return "count"
	case logKindNote:
		return "note"
	}
	return ""
}

// opHash is SHA-256 over a canonical encoding of the op's meaning: v, kind, day, tapped_at in UTC RFC3339Nano and the
// kind's value, never op_id, key order, whitespace or the offset notation of tapped_at. The note comes last and an
// absent note is told apart from a present one by its prefix, so no two ops share an encoding.
func opHash(op logOp) []byte {
	s := "v=" + strconv.Itoa(op.Version) +
		"\nkind=" + op.Kind.String() +
		"\nday=" + op.Day.String() +
		"\ntapped_at=" + op.TappedAt.UTC().Format(time.RFC3339Nano)
	switch op.Kind {
	case logKindDelta:
		s += "\ndelta=" + strconv.Itoa(op.Delta)
	case logKindSetCount:
		s += "\ncount=" + strconv.Itoa(op.Count)
	case logKindNote:
		if op.Note.Valid && op.Note.String != "" {
			s += "\nnote=s:" + op.Note.String
		} else {
			s += "\nnote=null"
		}
	}
	sum := sha256.Sum256([]byte(s))
	return sum[:]
}
