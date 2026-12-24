# Status page and alerter image, built on the host by install-status.sh (tag: platform-status:<source hash>). One
# binary, two containers: the compose file picks the subcommand (`serve` or `alert`).
# Both base images are pinned by multi-arch index digest, so the same pin resolves on amd64 CI and the arm64 Pi; the
# builder digest must equal platform/jobs/Dockerfile's and its tag platform/jobs/GO_VERSION (test_status_stack.sh
# enforces both).
# The COPY list below is hand-kept and names every build file (the Go sources and the three embedded assets); it never
# copies a directory, so nothing else can enter the build context or change the image hash.
FROM golang:1.26.0@sha256:fb612b7831d53a89cbc0aaa7855b69ad7b0caf603715860cf538df854d047b84 AS build
ARG VERSION=dev
ENV GOTOOLCHAIN=local
WORKDIR /src
COPY go.mod go.sum ./
RUN --mount=type=cache,target=/go/pkg/mod go mod download
COPY alert.go alerter.go alertstate.go hub.go health.go limits.go main.go model.go parse.go server.go view.go ./
COPY internal/platform/access.go internal/platform/support.go ./internal/platform/
COPY templates/page.html ./templates/
COPY static/status.css static/status.js ./static/
RUN --mount=type=cache,target=/go/pkg/mod --mount=type=cache,target=/root/.cache/go-build CGO_ENABLED=0 go build -trimpath -ldflags "-s -w -X main.version=${VERSION}" -o /status .

FROM gcr.io/distroless/static-debian12:nonroot@sha256:afa5c872c891853ca7fcf1f12c3edb23f7eeef36189728842dd51042ff57f7ab
COPY --from=build /status /status
USER 65532:65532
ENTRYPOINT ["/status"]
CMD ["serve"]
