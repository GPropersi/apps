package app

import (
	"bytes"
	"crypto/sha256"
	"embed"
	"encoding/hex"
	"errors"
	"io/fs"
	"net/http"
	"time"
)

// staticFS holds the committed assets (htmx, app.js, app.css, favicon). They are embedded as they are: there is no
// front-end build.
//
//go:embed static
var staticFS embed.FS

// Static returns the embedded files rooted at the static directory.
func Static() (fs.FS, error) {
	return fs.Sub(staticFS, "static")
}

// staticHandler serves GET and HEAD /static/{file} from files: 200 with Cache-Control no-cache and a strong ETag (the
// sha256 of the content), 304 on a matching If-None-Match, and a text/plain 404 for an unknown name, a nested path or
// a directory (there is no SPA fallback).
type staticHandler struct {
	files fs.FS
}

func (h staticHandler) serve(w http.ResponseWriter, r *http.Request, name string) {
	if name == "" || !fs.ValidPath(name) || h.files == nil {
		plain(w, http.StatusNotFound, "not found")
		return
	}
	body, err := fs.ReadFile(h.files, name)
	if err != nil {
		if errors.Is(err, fs.ErrNotExist) || errors.Is(err, fs.ErrInvalid) || isDirErr(h.files, name) {
			plain(w, http.StatusNotFound, "not found")
			return
		}
		plain(w, http.StatusInternalServerError, "internal error")
		return
	}
	sum := sha256.Sum256(body)
	w.Header().Set("Cache-Control", "no-cache")
	w.Header().Set("ETag", `"`+hex.EncodeToString(sum[:])+`"`)
	http.ServeContent(w, r, name, time.Time{}, bytes.NewReader(body))
}

// isDirErr reports whether name is a directory (ReadFile on one fails with a non-ErrNotExist error).
func isDirErr(files fs.FS, name string) bool {
	info, err := fs.Stat(files, name)
	return err == nil && info.IsDir()
}
