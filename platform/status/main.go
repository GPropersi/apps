// Command status is the platform status page and alerter: one binary with the subcommands `serve`, `alert` and
// `healthcheck`. `serve` is the page and its JSON feed, `alert` the Discord alerter, `healthcheck alerter|page` the container health checks.
package main

import (
	"context"
	"fmt"
	"log"
	"os"
	"os/signal"
	"syscall"
	"time"
)

// version is set at build time with -X main.version.
var version = "dev"

func main() {
	if len(os.Args) < 2 {
		fmt.Fprintln(os.Stderr, "usage: status serve|alert|healthcheck alerter|page")
		os.Exit(2)
	}
	switch os.Args[1] {
	case "serve":
		ctx, stop := signal.NotifyContext(context.Background(), syscall.SIGINT, syscall.SIGTERM)
		defer stop()
		if err := RunServe(ctx, os.Getenv, version); err != nil {
			log.Printf("status: serve failed: %v", err)
			os.Exit(1)
		}
	case "alert":
		ctx, stop := signal.NotifyContext(context.Background(), syscall.SIGINT, syscall.SIGTERM)
		defer stop()
		if err := RunAlert(ctx, os.Getenv, version); err != nil {
			log.Printf("status: alert failed: %v", err)
			os.Exit(1)
		}
	case "healthcheck":
		if err := runHealthcheck(os.Args[2:], os.Getenv); err != nil {
			fmt.Fprintf(os.Stderr, "status: healthcheck failed: %v\n", err)
			os.Exit(1)
		}
	default:
		fmt.Fprintf(os.Stderr, "status: unknown subcommand %q\n", os.Args[1])
		os.Exit(2)
	}
}

// runHealthcheck is `status healthcheck alerter|page`, the container health checks.
func runHealthcheck(args []string, getenv func(string) string) error {
	if len(args) != 1 {
		return fmt.Errorf("usage: status healthcheck alerter|page")
	}
	def := func(k, d string) string {
		if v := getenv(k); v != "" {
			return v
		}
		return d
	}
	switch args[0] {
	case "alerter":
		return HealthcheckAlerter(def("STATUS_STATE_DIR", "/var/lib/platform/status-state"), time.Now().UTC())
	case "page":
		return HealthcheckPage(context.Background(), def("STATUS_HEALTHZ_URL", "http://127.0.0.1:8080/healthz"))
	}
	return fmt.Errorf("unknown healthcheck target %q", args[0])
}
