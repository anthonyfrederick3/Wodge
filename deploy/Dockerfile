# Production image for the Chat web client: build the static bundle, then serve
# it from an unprivileged (non-root) nginx with the hardened config in
# deploy/nginx.conf.
#
# The board surfaces are `file:../board-kit/packages/*` dependencies — OUTSIDE
# this repo — so the Chat context alone cannot resolve them (the audit-era
# repo-root-only command died the moment board-kit became a dependency). They
# arrive through a BuildKit NAMED CONTEXT instead, which keeps this repo's
# .dockerignore governing the main context and transfers only the copied
# board-kit paths. Build from the Chat repo root, board-kit checked out beside:
#
#   docker build --build-context board-kit=../board-kit \
#     -f deploy/Dockerfile -t chat-web .
#   docker run --rm -p 8080:8080 chat-web
#
# The two checkouts must be at REVISIONS that agree. board-kit.pin records the
# expected board-kit commit; run `scripts/check-board-kit-pin.sh` before this
# build — it fails loudly on drift or a dirty tree. (The Dockerfile itself can't
# verify it: the build context carries no .git, so enforcement lives in the build
# command, not here.) Publishing board-kit to a registry is the heavier durable
# fix, parked with the registry-destination decision (deploy/README.md "Releases").
#
# Pin the connect-src homeserver in deploy/nginx.conf first (see deploy/README.md).

# --- build stage ---
FROM node:22-alpine AS build
# board-kit at the path the file: dependencies point to (`../board-kit` from
# /app). Sources only — it ships no build step — and package.json/lockfile for
# any tooling that wants the workspace shape.
COPY --from=board-kit packages/ /board-kit/packages/
COPY --from=board-kit package.json /board-kit/package.json
WORKDIR /app
# The WHOLE repo BEFORE npm ci — deliberately giving up the copy-the-lockfile-
# first layer-cache optimization. The dependency tree includes in-repo file:
# packages (board-identity, packages/*), and npm ci SILENTLY PRUNES a file:
# dependency whose target directory is absent at install time: the cached-
# layer pattern shipped an image missing @chat/*, board-identity, and every
# package reachable only through them, discovered as a wall of TS2307 at
# build. Correctness over cache: this image is built per release, not per
# save. (.dockerignore keeps node_modules, dist and service state out.)
COPY . .
RUN npm ci
# board-kit's sources ascend for their imports (react, @board-kit/*) and find
# nothing above /board-kit in this image — locally the beside-checkout has its
# own install. One symlink gives them Chat's tree, which is also exactly what
# the bundler resolves them against; no second install, no second react.
RUN ln -s /app/node_modules /board-kit/node_modules
RUN npm run build

# --- serve stage ---
# nginx-unprivileged runs as a non-root user and listens on 8080 by default.
FROM nginxinc/nginx-unprivileged:1.27-alpine AS serve
COPY deploy/nginx.conf /etc/nginx/conf.d/default.conf
COPY --from=build /app/dist /usr/share/nginx/html
# nginx-unprivileged already runs as uid 101; make it EXPLICIT so the image
# self-documents its non-root runtime and satisfies Trivy DS-0002.
USER 101
EXPOSE 8080
HEALTHCHECK --interval=30s --timeout=3s --start-period=5s \
  CMD wget -qO- http://127.0.0.1:8080/ >/dev/null 2>&1 || exit 1
