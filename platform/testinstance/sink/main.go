// Command sink is the recording stand-in for 4irl-notifs used by a platform test instance: it answers the calls an app's
// NotifsClient makes, sends nothing, and records one TSV line per request to $SINK_RECORD.
package main

import (
	"errors"
	"log/slog"
	"net/http"
	"os"
	"time"
)

var version = "dev"

func main() {
	log := slog.New(slog.NewTextHandler(os.Stderr, nil))
	record := os.Getenv("SINK_RECORD")
	if record == "" {
		log.Error("SINK_RECORD is not set")
		os.Exit(2)
	}
	addr := os.Getenv("SINK_ADDR")
	if addr == "" {
		addr = ":8080"
	}
	srv := &http.Server{
		Addr:              addr,
		Handler:           newSink(newRecorder(record), log),
		ReadHeaderTimeout: 5 * time.Second,
		ReadTimeout:       15 * time.Second,
		WriteTimeout:      15 * time.Second,
		IdleTimeout:       60 * time.Second,
	}
	log.Info("sink starting", "addr", addr, "record", record, "version", version)
	if err := srv.ListenAndServe(); err != nil && !errors.Is(err, http.ErrServerClosed) {
		log.Error("sink stopped", "err", err.Error())
		os.Exit(1)
	}
}
