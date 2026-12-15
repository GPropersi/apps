// Command admin-portal is the platform admin portal's web service: one binary with the subcommands `serve` and
// `healthcheck`. `serve` verifies the Cloudflare Access JWT and the admins group; `healthcheck` is the container
// health check (the distroless image has no curl).
package main

import (
	"context"
	"fmt"
	"log"
	"os"
	"os/signal"
	"syscall"

	"github.com/gpropersi/apps/platform/access/internal/hostfs"
)

// version is set at build time with -X main.version.
var version = "dev"

func main() {
	if len(os.Args) < 2 {
		fmt.Fprintln(os.Stderr, "usage: admin-portal serve|healthcheck")
		os.Exit(2)
	}
	switch os.Args[1] {
	case "serve":
		ctx, stop := signal.NotifyContext(context.Background(), syscall.SIGINT, syscall.SIGTERM)
		defer stop()
		if err := RunServe(ctx, os.Getenv, version, deps{FS: hostfs.OSFS{}}); err != nil {
			log.Printf("admin-portal: serve failed: %v", err)
			stop()
			os.Exit(1)
		}
	case "healthcheck":
		if err := RunHealthcheck(context.Background(), os.Getenv); err != nil {
			fmt.Fprintf(os.Stderr, "admin-portal: healthcheck failed: %v\n", err)
			os.Exit(1)
		}
	default:
		fmt.Fprintf(os.Stderr, "admin-portal: unknown subcommand %q\nusage: admin-portal serve|healthcheck\n", os.Args[1])
		os.Exit(2)
	}
}
