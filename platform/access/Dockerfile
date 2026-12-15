# access-user CLI build, run locally by `make host-access-user` (never installed as an image on the host). Stage
# `cli-export` holds only the static binary, exported with `docker build --target cli-export --output`.
# The builder is pinned by multi-arch index digest and must equal platform/jobs/Dockerfile's (check-go.sh enforces it).
# The COPY list below is hand-kept and never copies a directory, so nothing else can enter the build context.
FROM golang:1.26.0@sha256:fb612b7831d53a89cbc0aaa7855b69ad7b0caf603715860cf538df854d047b84 AS build
ENV GOTOOLCHAIN=local
ARG GOARCH
ARG VERSION=dev
WORKDIR /src
COPY go.mod go.sum ./
RUN go mod download
COPY cmd/access-user/main.go ./cmd/access-user/
COPY internal/cfgroup/client.go internal/cfgroup/email.go internal/cfgroup/group.go internal/cfgroup/rules.go ./internal/cfgroup/
COPY internal/hostfs/fs.go internal/hostfs/hostfs.go ./internal/hostfs/
COPY internal/audit/audit.go ./internal/audit/
COPY internal/membership/membership.go ./internal/membership/
RUN CGO_ENABLED=0 GOOS=linux GOARCH=$GOARCH go build -trimpath -ldflags "-s -w -X main.version=${VERSION}" -o /out/access-user ./cmd/access-user

FROM scratch AS cli-export
COPY --from=build /out/access-user /access-user
