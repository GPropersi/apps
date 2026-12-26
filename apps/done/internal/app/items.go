package app

import (
	"errors"
	"net/http"
	"strconv"

	"github.com/go-chi/chi/v5"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgtype"

	"github.com/gpropersi/apps/apps/done/internal/app/db"
)

// itemJSON is the item answer. Every key is always present; the nullable targets encode as null.
type itemJSON struct {
	ID          int64  `json:"id"`
	Name        string `json:"name"`
	Emoji       string `json:"emoji"`
	Color       int    `json:"color"`
	Mode        string `json:"mode"`
	TargetKind  string `json:"target_kind"`
	TargetValue *int32 `json:"target_value"`
	DailyGoal   *int32 `json:"daily_goal"`
	SharingMode string `json:"sharing_mode"`
	Archived    bool   `json:"archived"`
	HasLogs     bool   `json:"has_logs"`
}

// nullableInt is a nullable column as the JSON pointer (nil encodes as null).
func nullableInt(v pgtype.Int4) *int32 {
	if !v.Valid {
		return nil
	}
	return &v.Int32
}

// itemFromViewerRow converts a GetViewerItem row (the one place that maps it; Step 6's home handler reuses it).
func itemFromViewerRow(r db.GetViewerItemRow) itemJSON {
	return itemJSON{
		ID: r.ID, Name: r.Name, Emoji: r.Emoji, Color: int(r.Color), Mode: r.Mode, TargetKind: r.TargetKind,
		TargetValue: nullableInt(r.TargetValue), DailyGoal: nullableInt(r.DailyGoal), SharingMode: r.SharingMode,
		Archived: r.ArchivedAt.Valid, HasLogs: r.HasLogs,
	}
}

// itemFromListRow converts a ListViewerItems row.
func itemFromListRow(r db.ListViewerItemsRow) itemJSON {
	return itemFromViewerRow(db.GetViewerItemRow(r))
}

// itemsAnswer is the list answer: items is always an array, never null.
type itemsAnswer struct {
	Items []itemJSON `json:"items"`
}

// pathItemID parses the {id} path value: a positive integer, else not ok (the handler answers 404).
func pathItemID(r *http.Request) (int64, bool) {
	raw := chi.URLParam(r, "id")
	id, err := strconv.ParseInt(raw, 10, 64)
	if err != nil || id < 1 || strconv.FormatInt(id, 10) != raw { // canonical digits only: "+5" and "05" are 404
		return 0, false
	}
	return id, true
}

func (s *Server) handleListItems(w http.ResponseWriter, r *http.Request) {
	email, ok := s.memberViewer(r)
	if !ok {
		writeError(w, http.StatusUnauthorized, "unauthenticated")
		return
	}
	rows, err := s.Store.ListViewerItems(r.Context(), email)
	if err != nil {
		s.Logger.Error("list items failed", "err_class", errClass(err))
		writeError(w, http.StatusInternalServerError, "internal")
		return
	}
	out := itemsAnswer{Items: make([]itemJSON, 0, len(rows))}
	for _, row := range rows {
		out.Items = append(out.Items, itemFromListRow(row))
	}
	writeJSON(w, http.StatusOK, out)
}

func (s *Server) handleGetItem(w http.ResponseWriter, r *http.Request) {
	email, ok := s.memberViewer(r)
	if !ok {
		writeError(w, http.StatusUnauthorized, "unauthenticated")
		return
	}
	id, ok := pathItemID(r)
	if !ok {
		writeError(w, http.StatusNotFound, "not_found")
		return
	}
	row, err := s.Store.GetViewerItem(r.Context(), db.GetViewerItemParams{ItemID: id, ViewerEmail: email})
	if errors.Is(err, pgx.ErrNoRows) {
		writeError(w, http.StatusNotFound, "not_found")
		return
	}
	if err != nil {
		s.Logger.Error("get item failed", "err_class", errClass(err))
		writeError(w, http.StatusInternalServerError, "internal")
		return
	}
	writeJSON(w, http.StatusOK, itemFromViewerRow(row))
}
