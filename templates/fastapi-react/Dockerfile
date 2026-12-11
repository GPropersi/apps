# fastapi-react image, stages so far: uv, py-base, deps, py-test. The `final` stage is added in Step 13 and MUST stay the
# LAST stage in this file: the deploy build uses no --target, so whatever stage is last is what ships.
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
RUN uv sync --frozen --no-dev

# Runtime plus the dev group (pytest), for the Python tests.
FROM py-base AS py-test
COPY --from=uv /uv /bin/uv
ENV UV_PROJECT_ENVIRONMENT=/venv UV_PYTHON_DOWNLOADS=never UV_PYTHON=/usr/local/bin/python3 UV_LINK_MODE=copy
WORKDIR /build
COPY pyproject.toml uv.lock ./
RUN uv sync --frozen
