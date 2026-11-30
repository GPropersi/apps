package main

import (
	"bytes"
	"context"
	_ "embed"
	"encoding/json"
	"errors"
	"fmt"
	"html/template"
	"io"
	"io/fs"
	"log"
	"net/http"
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"strings"
	"time"

	"github.com/gpropersi/apps/platform/status/internal/platform"
)

//go:embed templates/page.html
var pageTemplateSrc string

//go:embed static/status.css
var statusCSS []byte

//go:embed static/status.js
var statusJS []byte

// contentSecurityPolicy is the template apps' policy: files only, no inline script or style, no framing.
const contentSecurityPolicy = "default-src 'self'; base-uri 'none'; object-src 'none'; frame-ancestors 'none'"

// ServeConfig is where the page reads its inputs. Every directory is a read-only mount in the container.
type ServeConfig struct {
	StatusDir string // host.tsv, apps.tsv, services.tsv
	BackupDir string // last-run.tsv
	JobsDir   string // jobs.tsv, runner.tsv, runs-*.tsv
	AccessDir string // access.env (a read-only directory mount)
	Domain    string // platform domain, for app links
	Addr      string
}

var domainRE = regexp.MustCompile(`^[a-z0-9]([a-z0-9.-]{0,251}[a-z0-9])?$`)

// LoadServeConfig reads the page's settings from the environment, with the in-container defaults.
func LoadServeConfig(getenv func(string) string) (ServeConfig, error) {
	def := func(k, d string) string {
		if v := getenv(k); v != "" {
			return v
		}
		return d
	}
	c := ServeConfig{
		StatusDir: def("STATUS_DIR", "/var/lib/platform/status"),
		BackupDir: def("STATUS_BACKUP_DIR", "/var/lib/platform/backup-status"),
		JobsDir:   def("STATUS_JOBS_DIR", "/var/lib/platform/jobs-status"),
		AccessDir: def("STATUS_ACCESS_DIR", "/etc/platform/status-page"),
		Domain:    strings.ToLower(getenv("PLATFORM_DOMAIN")),
		Addr:      def("STATUS_ADDR", ":8080"),
	}
	if c.Domain != "" && !domainRE.MatchString(c.Domain) {
		return ServeConfig{}, errors.New("config: PLATFORM_DOMAIN is not a valid domain")
	}
	return c, nil
}

// LoadAccessEnv reads ACCESS_TEAM_DOMAIN and ACCESS_AUD from <dir>/access.env (strict KEY=VALUE lines). The error
// names a key or a line number, never a value.
func LoadAccessEnv(dir string) (team, aud string, err error) {
	b, err := os.ReadFile(filepath.Join(dir, "access.env"))
	if err != nil {
		return "", "", fmt.Errorf("access.env: %w", err)
	}
	vals := map[string]string{}
	for i, line := range strings.Split(string(b), "\n") {
		line = strings.TrimSpace(line)
		if line == "" || strings.HasPrefix(line, "#") {
			continue
		}
		k, v, ok := strings.Cut(line, "=")
		if !ok || (k != "ACCESS_TEAM_DOMAIN" && k != "ACCESS_AUD") {
			return "", "", fmt.Errorf("access.env: line %d is not ACCESS_TEAM_DOMAIN=... or ACCESS_AUD=...", i+1)
		}
		vals[k] = strings.Trim(strings.TrimSpace(v), `"'`)
	}
	for _, k := range []string{"ACCESS_TEAM_DOMAIN", "ACCESS_AUD"} {
		if vals[k] == "" {
			return "", "", fmt.Errorf("access.env: %s is missing", k)
		}
	}
	return vals["ACCESS_TEAM_DOMAIN"], vals["ACCESS_AUD"], nil
}

func readSrc(path string) Src {
	f, err := os.Open(path)
	if err != nil {
		// Log the full error (with the path) server-side; the page and API get the cause only, never the path.
		log.Printf("status: read %s: %v", filepath.Base(path), err)
		var pe *fs.PathError
		if errors.As(err, &pe) {
			err = pe.Err
		}
		return Src{Err: err}
	}
	defer f.Close()
	s := Src{}
	if st, err := f.Stat(); err == nil {
		s.ModTime = st.ModTime().UTC()
	}
	// One byte past the limit is enough for srcErr to report "file too large" without reading a runaway file whole.
	s.Data, s.Err = io.ReadAll(io.LimitReader(f, maxSourceBytes+1))
	return s
}

// runsFilesRead is how many of the newest runs-YYYY-MM-DD.tsv files feed the per-app history.
const runsFilesRead = 3

// LoadSources reads every input file once.
func LoadSources(c ServeConfig) Sources {
	src := Sources{
		Host:     readSrc(filepath.Join(c.StatusDir, "host.tsv")),
		Apps:     readSrc(filepath.Join(c.StatusDir, "apps.tsv")),
		Services: readSrc(filepath.Join(c.StatusDir, "services.tsv")),
		LastRun:  readSrc(filepath.Join(c.BackupDir, "last-run.tsv")),
		Jobs:     readSrc(filepath.Join(c.JobsDir, "jobs.tsv")),
		Runner:   readSrc(filepath.Join(c.JobsDir, "runner.tsv")),
	}
	names, _ := filepath.Glob(filepath.Join(c.JobsDir, "runs-*.tsv"))
	sort.Sort(sort.Reverse(sort.StringSlice(names)))
	if len(names) > runsFilesRead {
		names = names[:runsFilesRead]
	}
	for _, n := range names {
		src.Runs = append(src.Runs, readSrc(n))
	}
	return src
}

var timeTokenRE = regexp.MustCompile(`\[\[time:(\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ)\|(hm|hms|dt)\]\]`)

// richHTML renders a view string: plain text escaped, time tokens as <time datetime=UTC> elements whose text is the
// UTC fallback (status.js converts them to the viewer's zone).
func richHTML(s string) template.HTML {
	var b strings.Builder
	last := 0
	for _, m := range timeTokenRE.FindAllStringSubmatchIndex(s, -1) {
		b.WriteString(template.HTMLEscapeString(s[last:m[0]]))
		iso, f := s[m[2]:m[3]], s[m[4]:m[5]]
		t, err := time.Parse(time.RFC3339, iso)
		if err != nil {
			b.WriteString(template.HTMLEscapeString(iso))
		} else {
			t = t.UTC()
			text := t.Format("15:04")
			switch f {
			case fmtHMS:
				text = t.Format("15:04:05")
			case fmtDT:
				text = t.Format("Jan 2, 15:04")
			}
			fmt.Fprintf(&b, `<time datetime="%s" title="%s" data-fmt="%s">%s UTC</time>`, iso, t.Format("2006-01-02 15:04:05")+" UTC", f, text)
		}
		last = m[1]
	}
	b.WriteString(template.HTMLEscapeString(s[last:]))
	return template.HTML(b.String()) //nolint:gosec // every dynamic part above is escaped or a validated timestamp
}

// Server is the status page.
type Server struct {
	cfg      ServeConfig
	verifier *platform.AccessVerifier
	now      func() time.Time
	tmpl     *template.Template
}

// bannerKey is the banner as compact JSON, the same string JSON.stringify gives status.js for it. The page carries it
// in data-banner so the first poll recognises an unchanged banner and never rewrites (re-announces) the live region.
func bannerKey(b Banner) string {
	var buf bytes.Buffer
	enc := json.NewEncoder(&buf)
	enc.SetEscapeHTML(false)
	if err := enc.Encode(b); err != nil {
		return ""
	}
	return strings.TrimSuffix(buf.String(), "\n")
}

// NewServer parses the page template.
func NewServer(cfg ServeConfig, v *platform.AccessVerifier, now func() time.Time) (*Server, error) {
	if v == nil {
		return nil, errors.New("status: no access verifier")
	}
	t, err := template.New("page").Funcs(template.FuncMap{"rich": richHTML, "bannerKey": bannerKey}).Parse(pageTemplateSrc)
	if err != nil {
		return nil, err
	}
	return &Server{cfg: cfg, verifier: v, now: now, tmpl: t}, nil
}

func (s *Server) view() PageView {
	return BuildView(BuildModel(LoadSources(s.cfg), s.now().UTC()), s.cfg.Domain)
}

// Handler is the whole page service: /healthz is open and carries no data; every other path needs a valid Access JWT.
func (s *Server) Handler() http.Handler {
	mux := http.NewServeMux()
	mux.HandleFunc("GET /{$}", s.handleIndex)
	mux.HandleFunc("GET /api/status", s.handleAPI)
	mux.HandleFunc("GET /assets/status.css", s.asset("text/css; charset=utf-8", statusCSS))
	mux.HandleFunc("GET /assets/status.js", s.asset("text/javascript; charset=utf-8", statusJS))
	protected := platform.RequireAccess(s.verifier, mux)

	outer := http.NewServeMux()
	outer.HandleFunc("GET /healthz", func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "text/plain; charset=utf-8")
		w.Header().Set("Cache-Control", "no-store")
		_, _ = io.WriteString(w, "ok")
	})
	outer.Handle("/", protected)

	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		h := w.Header()
		h.Set("Content-Security-Policy", contentSecurityPolicy)
		h.Set("X-Content-Type-Options", "nosniff")
		h.Set("Referrer-Policy", "no-referrer")
		outer.ServeHTTP(w, r)
	})
}

func (s *Server) asset(contentType string, body []byte) http.HandlerFunc {
	return func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", contentType)
		w.Header().Set("Cache-Control", "no-cache")
		_, _ = w.Write(body)
	}
}

func (s *Server) handleAPI(w http.ResponseWriter, _ *http.Request) {
	body, err := json.Marshal(s.view())
	if err != nil {
		log.Printf("status: api marshal failed: %v", err)
		http.Error(w, "internal error", http.StatusInternalServerError)
		return
	}
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.Header().Set("Cache-Control", "no-store")
	_, _ = w.Write(body)
}

// pageData is what the template reads.
type pageData struct {
	Email string
	View  PageView
	Age   string
}

func (s *Server) handleIndex(w http.ResponseWriter, r *http.Request) {
	id, ok := platform.IdentityFrom(r.Context())
	if !ok {
		w.Header().Set("Content-Type", "text/plain; charset=utf-8")
		w.WriteHeader(http.StatusUnauthorized)
		_, _ = io.WriteString(w, platform.SignInRequired)
		return
	}
	v := s.view()
	d := pageData{Email: id.Email, View: v}
	if t, err := time.Parse(time.RFC3339, v.CollectedAt); err == nil {
		d.Age = ageText(s.now().UTC().Sub(t))
	}
	var buf bytes.Buffer
	if err := s.tmpl.ExecuteTemplate(&buf, "page", d); err != nil {
		log.Printf("status: render failed: %v", err)
		http.Error(w, "internal error", http.StatusInternalServerError)
		return
	}
	w.Header().Set("Content-Type", "text/html; charset=utf-8")
	w.Header().Set("Cache-Control", "no-store")
	_, _ = w.Write(buf.Bytes())
}

// RunServe is the `serve` subcommand: it exits non-zero at startup when its copy of access.env is absent or
// incomplete, then serves until ctx is cancelled.
func RunServe(ctx context.Context, getenv func(string) string, version string) error {
	cfg, err := LoadServeConfig(getenv)
	if err != nil {
		return err
	}
	team, aud, err := LoadAccessEnv(cfg.AccessDir)
	if err != nil {
		return err
	}
	v, err := platform.NewAccessVerifier(ctx, team, aud)
	if err != nil {
		return err
	}
	s, err := NewServer(cfg, v, time.Now)
	if err != nil {
		return err
	}
	srv := &http.Server{Addr: cfg.Addr, Handler: s.Handler(), ReadHeaderTimeout: 5 * time.Second, ReadTimeout: 10 * time.Second, WriteTimeout: 15 * time.Second, IdleTimeout: 60 * time.Second}
	errc := make(chan error, 1)
	go func() { errc <- srv.ListenAndServe() }()
	log.Printf("status: serve start version=%s addr=%s", version, cfg.Addr)
	select {
	case err := <-errc:
		return err
	case <-ctx.Done():
		shutdown, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		log.Printf("status: serve stopping")
		return srv.Shutdown(shutdown)
	}
}
