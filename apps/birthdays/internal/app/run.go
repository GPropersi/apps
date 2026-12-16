package app

import (
	"context"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"log/slog"
	"net"
	"net/http"
	"os"
	"time"

	app_birthdays "github.com/gpropersi/apps/apps/birthdays"
	"github.com/gpropersi/apps/apps/birthdays/internal/platform"
)

// ListenAddr is the container port; it matches app.yaml `port` and the Dockerfile EXPOSE.
const ListenAddr = ":8080"

const shutdownTimeout = 10 * time.Second

// Auth is the identity gate: the middleware that answers 401 without a valid identity, and the reader of the identity
// it established.
type Auth struct {
	Middleware func(http.Handler) http.Handler
	EmailOf    func(*http.Request) (string, bool)
}

// Deps are the pieces Run wires together. Production uses ProductionDeps; tests replace the parts they fake.
type Deps struct {
	Version     string
	Logger      *slog.Logger
	AppYAML     []byte
	Static      fs.FS
	Addr        string
	LoadConfig  func() (platform.Config, error)
	Connect     func(ctx context.Context, cfg platform.Config) (Backend, error)
	NewAuth     func(ctx context.Context, cfg platform.Config) (Auth, error)
	NewQueue    func(cfg platform.Config, declared []string) (Enqueuer, io.Closer, error) // closer may be nil
	Listen      func(addr string) (net.Listener, error)
	LoadZone    func() (*time.Location, error) // the schedule zone; Run fails startup if it cannot load
	Jobs        *Jobs                          // optional: a test passes one to inspect it; Run creates one when nil
	Notifs      Notifier                       // optional: nil makes the notification settings routes answer notify_unavailable
	NotifsAppID string                         // the app's 4irl-notifs app_id, for the phone setup link
	// NotifsReturnURL is the optional setup-page return link ("" omits it); NotifsReturnURLReason says why it is empty.
	NotifsReturnURL       string
	NotifsReturnURLReason string
	// TargetHost is the new-address host for the move banner ("" hides it); see targetHostFromEnv.
	TargetHost string
}

// ProductionDeps wires the real config, Postgres, Cloudflare Access, Redis and embedded files.
func ProductionDeps(version string, logger *slog.Logger) (Deps, error) {
	static, err := Static()
	if err != nil {
		return Deps{}, fmt.Errorf("static files: %w", err)
	}
	// The hub id is the embedded app.yaml's `notifs_id`, never derived from the name; a missing or bad one fails startup.
	declared, err := platform.DeclaredApp(app_birthdays.AppYAML)
	if err != nil {
		return Deps{}, fmt.Errorf("declared app: %w", err)
	}
	appID, err := platform.NotifsAppID(declared.NotifsID)
	if err != nil {
		return Deps{}, fmt.Errorf("notifs app id: %w", err)
	}
	nc := platform.NewNotifsClient(platform.NotifsSecretsDir, appID)
	nc.Logger = logger
	nc.AppName = declared.Name
	returnURL, returnReason := returnURLFromEnv(os.Getenv)
	return Deps{
		Notifs:                nc,
		NotifsAppID:           appID,
		NotifsReturnURL:       returnURL,
		NotifsReturnURLReason: returnReason,
		TargetHost:            targetHostFromEnv(os.Getenv),
		Version:               version,
		Logger:                logger,
		AppYAML:               app_birthdays.AppYAML,
		Static:                static,
		Addr:                  ListenAddr,
		LoadConfig:            platform.LoadConfig,
		Connect:               ConnectPostgres,
		NewAuth: func(ctx context.Context, cfg platform.Config) (Auth, error) {
			v, err := platform.NewAccessVerifier(ctx, cfg.AccessTeamDomain, cfg.AccessAud)
			if err != nil {
				return Auth{}, err
			}
			return Auth{
				Middleware: platform.RequireAccess(v),
				EmailOf: func(r *http.Request) (string, bool) {
					id, ok := platform.IdentityFrom(r.Context())
					return id.Email, ok
				},
			}, nil
		},
		NewQueue: func(cfg platform.Config, declared []string) (Enqueuer, io.Closer, error) {
			rdb := platform.NewRedisClient(cfg)
			q, err := platform.NewEnqueuer(rdb, cfg.RedisKeyPrefix, declared)
			if err != nil {
				_ = rdb.Close()
				return nil, nil, err
			}
			return q, rdb, nil
		},
		Listen:   func(addr string) (net.Listener, error) { return net.Listen("tcp", addr) },
		LoadZone: platform.ScheduleZone,
	}, nil
}

// Run is the whole server lifecycle. The startup sequence is: config, declared jobs, VerifyJobs, database, migrations,
// identity verifier, queue, and only then the listener. Any failure returns an error before the listener opens (main
// maps it to exit 1, so the deploy health check fails and the old container is restored). A cancelled ctx shuts the
// server down gracefully within 10 seconds.
func Run(ctx context.Context, d Deps) error {
	log := d.Logger
	started := time.Now()

	// Scheduled jobs decide "today" in the schedule zone; refuse to start without it (zoneinfo is embedded in the binary).
	if d.LoadZone == nil {
		return errors.New("startup: no schedule zone loader")
	}
	if _, err := d.LoadZone(); err != nil {
		return fmt.Errorf("startup: %w", err)
	}

	cfg, err := d.LoadConfig()
	if err != nil {
		return fmt.Errorf("startup: %w", err)
	}
	declared, err := platform.DeclaredJobs(d.AppYAML)
	if err != nil {
		return fmt.Errorf("startup: %w", err)
	}
	jobs := d.Jobs
	if jobs == nil {
		jobs = &Jobs{}
	}
	if jobs.Logger == nil {
		jobs.Logger = log
	}
	if jobs.Clock == nil {
		jobs.Clock = platform.JobClock{}
	}
	jobFuncs := jobs.Funcs()
	if err := platform.VerifyJobs(declared, jobFuncs); err != nil {
		return fmt.Errorf("startup: %w", err)
	}
	jobsHandler, err := platform.JobsHandler([]byte(cfg.JobsSecret), jobFuncs)
	if err != nil {
		return fmt.Errorf("startup: %w", err)
	}

	backend, err := d.Connect(ctx, cfg)
	if err != nil {
		return fmt.Errorf("startup: %w", err)
	}
	defer backend.Close()
	migStart := time.Now()
	applied, err := backend.Migrate(ctx)
	if err != nil {
		return fmt.Errorf("startup: %w", err)
	}
	log.Info("migrations done", "applied", applied, "duration_ms", time.Since(migStart).Milliseconds())
	jobs.Tx = backend
	jobs.Store = backend
	if rn, ok := d.Notifs.(ReminderNotifier); ok && jobs.Notifs == nil {
		jobs.Notifs = rn // a nil or non-reminder client leaves the jobs answering ErrNotifsUnconfigured
	}

	auth, err := d.NewAuth(ctx, cfg)
	if err != nil {
		return fmt.Errorf("startup: %w", err)
	}
	queue, queueCloser, err := d.NewQueue(cfg, declared)
	if err != nil {
		return fmt.Errorf("startup: %w", err)
	}
	if queueCloser != nil {
		defer func() { _ = queueCloser.Close() }()
	}
	if queue == nil {
		return errors.New("startup: queue is not wired")
	}
	jobs.Queue = queue

	srv := &Server{Store: backend, Tx: backend, Queue: queue, Notifs: d.Notifs, NotifsAppID: d.NotifsAppID, NotifsReturnURL: d.NotifsReturnURL, TargetHost: d.TargetHost,
		Jobs: jobsHandler, Static: d.Static, Logger: log, Auth: auth.Middleware, EmailOf: auth.EmailOf}
	httpSrv := &http.Server{
		Handler:           srv.Handler(),
		ReadHeaderTimeout: 5 * time.Second,
		ReadTimeout:       30 * time.Second,
		WriteTimeout:      60 * time.Second, // above the 55 s reminder-scan timeout
		IdleTimeout:       120 * time.Second,
	}
	ln, err := d.Listen(d.Addr)
	if err != nil {
		return fmt.Errorf("startup: listen: %w", err)
	}

	returnLog := d.NotifsReturnURL
	if returnLog == "" {
		returnLog = "unset"
	}
	appName := "-"
	if declared, err := platform.DeclaredApp(d.AppYAML); err == nil {
		appName = declared.Name
	}
	logAppID := "-"
	if d.NotifsAppID != "" {
		logAppID = d.NotifsAppID
	}
	startAttrs := []any{"app", appName, "notifs_app_id", logAppID, "version", d.Version, "addr", d.Addr, "migrations_applied", applied,
		"startup_ms", time.Since(started).Milliseconds(), "return_url", returnLog, "return_url_reason", d.NotifsReturnURLReason, "target_host", d.TargetHost}
	log.Info("server starting", startAttrs...)
	serveErr := make(chan error, 1)
	go func() { serveErr <- httpSrv.Serve(ln) }()

	select {
	case err := <-serveErr:
		return fmt.Errorf("serve: %w", err)
	case <-ctx.Done():
	}
	log.Info("server shutting down")
	shutCtx, cancel := context.WithTimeout(context.Background(), shutdownTimeout)
	defer cancel()
	if err := httpSrv.Shutdown(shutCtx); err != nil {
		_ = httpSrv.Close()
		return fmt.Errorf("shutdown: %w", err)
	}
	if err := <-serveErr; err != nil && !errors.Is(err, http.ErrServerClosed) {
		return fmt.Errorf("serve: %w", err)
	}
	log.Info("server stopped")
	return nil
}
