package app

import (
	"bytes"
	"log/slog"
	"strings"
	"testing"

	"github.com/jackc/pgx/v5/pgconn"
)

func TestLogPostgresNoticeWritesOneLineWithSeverityAndMessage(t *testing.T) {
	var buf bytes.Buffer
	log := slog.New(slog.NewTextHandler(&buf, nil))
	logPostgresNotice(log, &pgconn.Notice{Severity: "NOTICE", Message: "share cutover: converted=0"})
	out := buf.String()
	if got := strings.Count(out, "\n"); got != 1 {
		t.Fatalf("want one log line, got %d: %q", got, out)
	}
	for _, want := range []string{"level=INFO", `msg="postgres notice"`, "severity=NOTICE", `message="share cutover: converted=0"`} {
		if !strings.Contains(out, want) {
			t.Errorf("log line missing %q: %q", want, out)
		}
	}
}
