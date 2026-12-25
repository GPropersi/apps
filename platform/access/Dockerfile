# Access tools build. Two products come from one module:
#   - the access-user CLI, run locally by `make host-access-user` (never installed as an image on the host): stage
#     `cli-export` holds only the static binary, exported with `docker build --target cli-export --output`;
#   - the admin portal image (`--target portal`), built on the host by install-admin.sh (tag: platform-admin:<hash>).
# The stages are split so the portal build needs only portal and shared sources: the host build context holds only the
# files the installer embeds, and `make embed` names each payload by basename, so two payloads with the same basename
# in one installer stop it (cmd/access-user/main.go would collide with cmd/admin-portal/main.go). The portal stage
# therefore never copies cmd/access-user. It does copy the shared add/remove and audit code (internal/audit,
# internal/membership), which only cmd/admin-portal/mutate.go imports and which can write only the member group.
# Both base images are pinned by multi-arch index digest; the builder must equal platform/jobs/Dockerfile's
# (check-go.sh enforces it) and the distroless digest platform/status/Dockerfile's (test_admin_stack.sh enforces it).
# The COPY lists are hand-kept and never copy a directory, so nothing else can enter the build context.
FROM golang:1.26.0@sha256:fb612b7831d53a89cbc0aaa7855b69ad7b0caf603715860cf538df854d047b84 AS build
ENV GOTOOLCHAIN=local
WORKDIR /src
COPY go.mod go.sum ./
RUN --mount=type=cache,target=/go/pkg/mod go mod download
COPY internal/cfgroup/client.go internal/cfgroup/email.go internal/cfgroup/group.go internal/cfgroup/rules.go ./internal/cfgroup/
COPY internal/hostfs/fs.go internal/hostfs/hostfs.go ./internal/hostfs/

FROM build AS cli-build
ARG GOARCH
ARG VERSION=dev
COPY cmd/access-user/main.go ./cmd/access-user/
COPY internal/audit/audit.go ./internal/audit/
COPY internal/membership/membership.go ./internal/membership/
RUN --mount=type=cache,target=/go/pkg/mod --mount=type=cache,target=/root/.cache/go-build CGO_ENABLED=0 GOOS=linux GOARCH=$GOARCH go build -trimpath -ldflags "-s -w -X main.version=${VERSION}" -o /out/access-user ./cmd/access-user

FROM build AS portal-build
ARG VERSION=dev
COPY cmd/admin-portal/config.go cmd/admin-portal/guard.go cmd/admin-portal/main.go cmd/admin-portal/mutate.go cmd/admin-portal/pages.go cmd/admin-portal/result.go cmd/admin-portal/server.go ./cmd/admin-portal/
COPY cmd/admin-portal/templates/page.html ./cmd/admin-portal/templates/
COPY cmd/admin-portal/static/portal.css cmd/admin-portal/static/portal.js ./cmd/admin-portal/static/
COPY internal/platform/access.go internal/platform/support.go ./internal/platform/
COPY internal/adminset/adminset.go ./internal/adminset/
COPY internal/audit/audit.go ./internal/audit/
COPY internal/membership/membership.go ./internal/membership/
RUN --mount=type=cache,target=/go/pkg/mod --mount=type=cache,target=/root/.cache/go-build CGO_ENABLED=0 GOOS=linux go build -trimpath -ldflags "-s -w -X main.version=${VERSION}" -o /out/admin-portal ./cmd/admin-portal

FROM scratch AS cli-export
COPY --from=cli-build /out/access-user /access-user

FROM gcr.io/distroless/static-debian12:nonroot@sha256:afa5c872c891853ca7fcf1f12c3edb23f7eeef36189728842dd51042ff57f7ab AS portal
COPY --from=portal-build /out/admin-portal /admin-portal
USER 65532:65532
ENTRYPOINT ["/admin-portal"]
CMD ["serve"]
