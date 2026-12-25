# Fake Cloudflare Access image for a platform test instance (tag: platform-test-access:<source hash>). Built where the
# test instance is built and shipped to the host; it serves a fake team's certs document and mints short-lived tokens.
# Both base images are pinned by multi-arch index digest, so the same pin resolves on amd64 and the arm64 Pi; the builder
# digest must equal platform/jobs/Dockerfile's and its tag platform/jobs/GO_VERSION (check-go.sh enforces both).
# The COPY list is hand-kept and never copies a directory, so nothing else can enter the build context. The binary
# uses the standard library only; go.mod's requires exist for the verifier test and are never loaded by this build.
FROM golang:1.26.0@sha256:fb612b7831d53a89cbc0aaa7855b69ad7b0caf603715860cf538df854d047b84 AS build
ARG VERSION=dev
ENV GOTOOLCHAIN=local
WORKDIR /src
COPY go.mod go.sum ./
COPY fakeaccess.go main.go ./
RUN --mount=type=cache,target=/go/pkg/mod --mount=type=cache,target=/root/.cache/go-build CGO_ENABLED=0 go build -trimpath -ldflags "-s -w -X main.version=${VERSION}" -o /fakeaccess .

FROM gcr.io/distroless/static-debian12:nonroot@sha256:afa5c872c891853ca7fcf1f12c3edb23f7eeef36189728842dd51042ff57f7ab
COPY --from=build /fakeaccess /fakeaccess
USER 65532:65532
EXPOSE 443/tcp
ENTRYPOINT ["/fakeaccess"]
