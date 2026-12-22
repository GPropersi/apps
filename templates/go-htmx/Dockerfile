# Image for an app built from the go-htmx template. Every base image is pinned by multi-arch index digest, so the same
# pin resolves on the amd64 CI runner and the arm64 host. The builder tag and digest equal platform/jobs/Dockerfile
# (platform/jobs/GO_VERSION); bump them together. The final stage must stay last (CI builds the default target).
#
# Stages: appjs-test (only names the pinned node image that test_app_js.sh reads, like sqlc; nothing copies from it),
# sqlc (only names the pinned sqlc image that test_sqlc.sh and platform/test/prewarm.sh read), build (Go binary, no
# -tags: the dev identity code is never compiled in; the static assets are committed under internal/app/static and
# embedded, so there is no front-end build), final (distroless, non-root).
FROM node:24.21.0-bookworm-slim@sha256:d6aa754f16b3197301076f047b5def2f02ea1dbbc2ca920407d46d7ec7f87b20 AS appjs-test

FROM sqlc/sqlc:1.30.0@sha256:b8d1092c720438e093a231e75eba5d55b7696122f390292acabd5b6d3e986a12 AS sqlc

FROM golang:1.26.0@sha256:fb612b7831d53a89cbc0aaa7855b69ad7b0caf603715860cf538df854d047b84 AS build
ARG VERSION=dev
ENV GOTOOLCHAIN=local
WORKDIR /src
COPY go.mod go.sum ./
# Cache mounts keep the Go module and build caches across builds on the same builder; they never land in a layer, so
# the image content is unchanged. BuildKit only (every build path here uses it).
RUN --mount=type=cache,target=/go/pkg/mod go mod download
COPY appmeta.go app.yaml ./
COPY cmd/ ./cmd/
COPY internal/ ./internal/
COPY migrations/ ./migrations/
RUN --mount=type=cache,target=/go/pkg/mod --mount=type=cache,target=/root/.cache/go-build CGO_ENABLED=0 go build -trimpath -ldflags "-s -w -X main.version=${VERSION}" -o /server ./cmd/server

FROM gcr.io/distroless/static-debian12:nonroot@sha256:afa5c872c891853ca7fcf1f12c3edb23f7eeef36189728842dd51042ff57f7ab
COPY --from=build /server /server
USER 65532:65532
EXPOSE 8080
# About 80% of app.yaml memory_cap (64m).
ENV GOMEMLIMIT=51MiB
ENTRYPOINT ["/server"]
