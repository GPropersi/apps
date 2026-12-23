# fastapi-react image, stages: uv, py-base, deps, py-test, web (Vite build), web-test (the web unit tests:
# `docker build --target web-test`), final. The `final` stage MUST stay the LAST stage in this file: the deploy build
# uses no --target, so whatever stage is last is what ships.
# The uv and py-base references are read from these stage aliases by make app-lock, test_lock.sh, prewarm.sh and
# platform/lint/check-python.sh, so there is one pin each. Bump them together with requires-python in pyproject.toml.
FROM ghcr.io/astral-sh/uv:0.13.14@sha256:c27ad011934a5ce853963fef628d402706dac38f6621bf9ccdae416e8fb225e8 AS uv

FROM python:3.13.18-slim-bookworm@sha256:f0fa218d5b06f9b9235024fa061cde2cb141f726de52134471053d2d9b5324a3 AS py-base

# Runtime dependencies only, installed from the committed uv.lock into /venv.
FROM py-base AS deps
COPY --from=uv /uv /bin/uv
ENV UV_PROJECT_ENVIRONMENT=/venv UV_PYTHON_DOWNLOADS=never UV_PYTHON=/usr/local/bin/python3 UV_LINK_MODE=copy
WORKDIR /build
COPY pyproject.toml uv.lock ./
# Cache mounts (here and below) keep the uv and npm download caches across builds on the same builder; they never land
# in a layer (UV_LINK_MODE=copy: /venv holds copies, not links into the cache), so the image content is unchanged.
# BuildKit only (every build path here uses it).
RUN --mount=type=cache,target=/root/.cache/uv uv sync --frozen --no-dev

# Runtime plus the dev group (pytest), for the Python tests.
FROM py-base AS py-test
COPY --from=uv /uv /bin/uv
ENV UV_PROJECT_ENVIRONMENT=/venv UV_PYTHON_DOWNLOADS=never UV_PYTHON=/usr/local/bin/python3 UV_LINK_MODE=copy
WORKDIR /build
COPY pyproject.toml uv.lock ./
RUN --mount=type=cache,target=/root/.cache/uv uv sync --frozen

# The React page. The node image pin equals go-react's.
FROM node:24.21.0-bookworm-slim@sha256:d6aa754f16b3197301076f047b5def2f02ea1dbbc2ca920407d46d7ec7f87b20 AS web
WORKDIR /src/web
COPY web/package.json web/package-lock.json ./
RUN --mount=type=cache,target=/root/.npm npm ci
COPY web/ ./
# vite.config.ts writes the build to ../app/static, that is /src/app/static here.
RUN npm run build

FROM web AS web-test
RUN npm test

# The shipped image. It MUST stay the last stage: the deploy build uses no --target. Only app/, appplatform/ and app.yaml
# are copied (never devserver.py or any tests/), the SPA build lands in app/static, and every .py under /app and /venv is
# compiled here because PYTHONDONTWRITEBYTECODE=1 and the read-only rootfs mean nothing is compiled at runtime.
FROM py-base AS final
COPY --from=deps /venv /venv
WORKDIR /app
COPY app/ ./app/
COPY appplatform/ ./appplatform/
COPY app.yaml ./
COPY --from=web /src/app/static/ ./app/static/
# Normalise modes: COPY keeps the build context's modes, and a context made under a restrictive umask (077) would leave
# /app unreadable to the unprivileged runtime user.
RUN chmod -R u=rwX,go=rX /app && python -m compileall -q /app /venv
ENV PYTHONDONTWRITEBYTECODE=1 PYTHONUNBUFFERED=1 MALLOC_ARENA_MAX=2 PATH=/venv/bin:$PATH
USER 65532:65532
EXPOSE 8080
# --no-access-log: uvicorn's access log prints the query string, which must never reach the logs (app.main logs method,
# path, status and duration itself).
ENTRYPOINT ["uvicorn", "app.main:asgi", "--host", "0.0.0.0", "--port", "8080", "--workers", "1", "--no-server-header", "--no-access-log", "--timeout-graceful-shutdown", "10"]
