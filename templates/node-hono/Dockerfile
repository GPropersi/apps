# Image for an app built from the node-hono template. Every base image is pinned by multi-arch index digest, so the same
# pin resolves on the amd64 CI runner and the arm64 host. The node-base ref equals templates/go-react's web stage
# (platform/lint/check-node.sh asserts it); bump them together.
#
# Stages: node-base (the pinned image), deps (production dependencies only), node-dev (all dependencies; what
# test_node.sh runs), build (tsc to dist), web (Vite build), web-test (the web unit tests), final (the shipped image).
# The final stage must stay last: CI builds the default target, so a stage after it would ship.
FROM node:24.21.0-bookworm-slim@sha256:d6aa754f16b3197301076f047b5def2f02ea1dbbc2ca920407d46d7ec7f87b20 AS node-base

FROM node-base AS deps
WORKDIR /app
COPY package.json package-lock.json ./
# Cache mounts (here and below) keep the npm download cache across builds on the same builder; they never land in a
# layer, so the image content is unchanged. BuildKit only (every build path here uses it).
RUN --mount=type=cache,target=/root/.npm npm ci --omit=dev --ignore-scripts

FROM node-base AS node-dev
WORKDIR /app
COPY package.json package-lock.json ./
RUN --mount=type=cache,target=/root/.npm npm ci --ignore-scripts

# build: compiles the server to /app/dist. An explicit COPY set (never `COPY . .`), so the dev server, the tests and the
# children config cannot reach the image even if .dockerignore drifts.
FROM node-dev AS build
COPY package.json tsconfig.json tsconfig.build.json ./
COPY appplatform ./appplatform
COPY app ./app
RUN node_modules/.bin/tsc -p tsconfig.build.json

# The React page, built from the same node pin as the server stages. `npm ci --ignore-scripts` like the server stages:
# no dependency install script runs at build time.
FROM node-base AS web
WORKDIR /src/web
COPY web/package.json web/package-lock.json ./
RUN --mount=type=cache,target=/root/.npm npm ci --ignore-scripts
COPY web/ ./
# vite.config.ts writes the build to ../app/static, that is /src/app/static here; the final stage copies it to
# /app/app/static.
RUN npm run build

FROM web AS web-test
RUN npm test

# The shipped image. It MUST stay the last stage: the deploy build uses no --target. An explicit COPY set only: the
# production node_modules, the compiled dist, the built SPA, package.json (the "type": "module" flag), app.yaml and the
# migrations. Never a whole-context copy, so devserver.ts, the sources, tests/ and web/ cannot reach the image.
FROM node-base AS final
WORKDIR /app
COPY --from=deps /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
COPY --from=web /src/app/static/ ./app/static/
COPY package.json app.yaml ./
COPY app/migrations/ ./app/migrations/
# Normalise modes: COPY keeps the build context modes, and a context made under a restrictive umask (077) would leave
# /app unreadable to the unprivileged runtime user.
RUN chmod -R u=rwX,go=rX /app
ENV NODE_ENV=production HOME=/tmp
USER 65532:65532
EXPOSE 8080
# Exec form so SIGTERM reaches node; --max-old-space-size=80 keeps the heap (and RSS) well inside the 128m cap.
ENTRYPOINT ["node","--max-old-space-size=80","dist/app/server.js"]
