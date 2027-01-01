package app

import (
	"context"
	"encoding/csv"
	"errors"
	"log/slog"
	"net/http"
	"strconv"
	"time"

	"github.com/gpropersi/apps/apps/done/internal/app/db"
	"github.com/gpropersi/apps/apps/done/internal/platform"
)

const (
	// exportBatchRows is the keyset page size of the CSV export: at most one batch is held in memory.
	exportBatchRows = 500
	// exportWriteWindow is how far each batch pushes the response write deadline forward.
	exportWriteWindow = 60 * time.Second
	// exportBOM makes spreadsheets read the file as UTF-8 (emoji in item names and notes).
	exportBOM = "\xef\xbb\xbf"
)

var exportHeader = []string{"item", "day", "count", "note", "logged_at"}

// exportRate returns the per-viewer export limiter, created on first use with a late-bound clock.
func (s *Server) exportRate() *platform.WindowLimiter {
	s.exportLimiterOnce.Do(func() {
		s.exportLimiter = platform.NewWindowLimiter(exportLimit, exportWindowMinutes*time.Minute, func() time.Time { return s.now() })
	})
	return s.exportLimiter
}

// csvSafe neutralises a text cell a spreadsheet would run as a formula: one that starts with = + - @ tab or carriage
// return gets a leading apostrophe. Every other cell is returned unchanged.
func csvSafe(cell string) string {
	if cell == "" {
		return cell
	}
	switch cell[0] {
	case '=', '+', '-', '@', '\t', '\r':
		return "'" + cell
	}
	return cell
}

// exportCSVRow is one logs row as CSV cells, in exportHeader order.
func exportCSVRow(r db.ListExportLogsRow) []string {
	note := ""
	if r.Note.Valid {
		note = csvSafe(r.Note.String)
	}
	return []string{csvSafe(r.Name), dayOf(r.Day.Time).String(), strconv.Itoa(int(r.Count)), note,
		r.LoggedAt.Time.UTC().Format(time.RFC3339)}
}

// beneathWrapper returns the writer under the request logger's wrapper. chi's wrapper exposes only Flush() with no error
// result, so a flush through it can never fail; the writer beneath it has FlushError.
func beneathWrapper(w http.ResponseWriter) http.ResponseWriter {
	if u, ok := w.(interface{ Unwrap() http.ResponseWriter }); ok {
		return u.Unwrap()
	}
	return w
}

// exportStream writes the CSV body batch by batch. Any failure after the first byte aborts the response.
type exportStream struct {
	store   db.Querier
	logger  *slog.Logger
	w       http.ResponseWriter
	rc      *http.ResponseController
	cw      *csv.Writer
	viewer  string
	written int
}

// exportPage is the store call for the batch after the given row (the zero cursor starts at the beginning).
func exportPage(viewer string, after *db.ListExportLogsRow) db.ListExportLogsParams {
	p := db.ListExportLogsParams{ViewerEmail: viewer, AfterDay: toPGDate(Day{Year: 1, Month: time.January, Day: 1}), MaxRows: exportBatchRows}
	if after != nil {
		p.AfterItemID = after.ItemID
		p.AfterDay = after.Day
	}
	return p
}

// abort logs the failure and ends the response so the client sees a truncated download.
func (e *exportStream) abort(step string, err error) {
	e.logger.Error("export failed", "step", step, "err_class", errClass(err), "rows", e.written)
	panic(http.ErrAbortHandler)
}

// writeBatch writes rows, then flushes the CSV writer, the response, and moves the write deadline forward.
func (e *exportStream) writeBatch(rows []db.ListExportLogsRow) {
	for _, r := range rows {
		if err := e.cw.Write(exportCSVRow(r)); err != nil {
			e.abort("csv", err)
		}
		e.written++
	}
	e.cw.Flush()
	if err := e.cw.Error(); err != nil {
		e.abort("write", err)
	}
	if err := e.rc.Flush(); err != nil {
		e.abort("flush", err)
	}
	if err := e.rc.SetWriteDeadline(time.Now().Add(exportWriteWindow)); err != nil && !errors.Is(err, http.ErrNotSupported) {
		e.abort("deadline", err)
	}
}

// run streams first, then pages until a short batch.
func (e *exportStream) run(ctx context.Context, first []db.ListExportLogsRow) {
	if _, err := e.w.Write([]byte(exportBOM)); err != nil {
		e.abort("write", err)
	}
	if err := e.cw.Write(exportHeader); err != nil {
		e.abort("csv", err)
	}
	batch := first
	for {
		e.writeBatch(batch)
		if len(batch) < exportBatchRows {
			return
		}
		next, err := e.store.ListExportLogs(ctx, exportPage(e.viewer, &batch[len(batch)-1]))
		if err != nil {
			e.abort("store", err)
		}
		if len(next) == 0 {
			return
		}
		batch = next
	}
}

// handleExport serves GET /api/export.csv: the viewer's own logs as a streamed, rate-limited, formula-safe CSV.
func (s *Server) handleExport(w http.ResponseWriter, r *http.Request) {
	viewer, ok := s.memberViewer(r)
	if !ok {
		writeError(w, http.StatusUnauthorized, "unauthenticated")
		return
	}
	if r.Header.Get("Sec-Fetch-Site") == "cross-site" {
		writeError(w, http.StatusForbidden, "cross_site")
		return
	}
	if retry, allowed := s.exportRate().Allow(viewer); !allowed {
		w.Header().Set("Retry-After", strconv.Itoa(platform.RetryAfterSeconds(retry)))
		writeError(w, http.StatusTooManyRequests, "rate_limited")
		return
	}
	clock, err := viewerDay(r.Context(), s.Store, viewer, s.now())
	if err != nil {
		s.Logger.Error("export failed", "step", "viewer day", "err_class", errClass(err))
		writeError(w, http.StatusInternalServerError, "internal")
		return
	}
	first, err := s.Store.ListExportLogs(r.Context(), exportPage(viewer, nil))
	if err != nil {
		s.Logger.Error("export failed", "step", "first batch", "err_class", errClass(err))
		writeError(w, http.StatusInternalServerError, "internal")
		return
	}
	h := w.Header()
	h.Set("Content-Type", "text/csv; charset=utf-8")
	h.Set("Content-Disposition", `attachment; filename="done-export-`+clock.today.String()+`.csv"`)
	w.WriteHeader(http.StatusOK)
	e := &exportStream{store: s.Store, logger: s.Logger, w: w, rc: http.NewResponseController(beneathWrapper(w)),
		cw: csv.NewWriter(w), viewer: viewer}
	e.run(r.Context(), first)
}
