# Production image for the jam board sync relay. Build from the REPO ROOT —
# the relay's `file:` dependencies (board-identity, chat-acl-bridge,
# chat-gateway-kit) live beside it, and a jam-sync-only context cannot see them:
#
#   docker build -f jam-sync/Dockerfile -t chat-jam-sync .
#   docker run --rm -p 8787:8787 \
#     -e DATABASE_URL=… -e JAM_SYNC_HOMESERVER_URL=… -e JAM_SYNC_SERVICE_TOKEN=… \
#     chat-jam-sync
#
# The entrypoint applies every file in migrations/ in order BEFORE listening
# and refuses to start if any fails (src/main.ts) — no separate migrate step,
# and no window where the service accepts connections against an empty schema.
# Run ONE replica with a recreate rollout (D7): see deploy/docker-compose.jam.yml.

# --- build stage ---
FROM node:22-alpine AS build
WORKDIR /repo
# The two local packages first, built in dependency order. npm installs `file:`
# dependencies as symlinks, so these directories are part of the runtime tree —
# they keep the same paths in the serve stage below.
COPY board-identity/ ./board-identity/
RUN cd board-identity && npm ci && npm run build
COPY acl-bridge/ ./acl-bridge/
RUN cd acl-bridge && npm ci && npm run build
COPY chat-gateway-kit/ ./chat-gateway-kit/
RUN cd chat-gateway-kit && npm ci && npm run build
COPY jam-sync/ ./jam-sync/
RUN cd jam-sync && npm ci && npm run build
# Dev dependencies out of every package the runtime tree carries.
RUN cd jam-sync && npm prune --omit=dev \
 && cd ../acl-bridge && npm prune --omit=dev \
 && cd ../board-identity && npm prune --omit=dev \
 && cd ../chat-gateway-kit && npm prune --omit=dev

# --- serve stage ---
FROM node:22-alpine AS serve
ENV NODE_ENV=production
WORKDIR /repo/jam-sync
# The whole pruned tree, same layout: the symlinked file: deps resolve only if
# board-identity/, acl-bridge/ and chat-gateway-kit/ sit where the links point.
COPY --from=build /repo/board-identity/ /repo/board-identity/
COPY --from=build /repo/acl-bridge/ /repo/acl-bridge/
COPY --from=build /repo/chat-gateway-kit/ /repo/chat-gateway-kit/
COPY --from=build /repo/jam-sync/node_modules/ ./node_modules/
COPY --from=build /repo/jam-sync/dist/ ./dist/
COPY --from=build /repo/jam-sync/package.json ./package.json
# Migrations ride beside dist — main.ts resolves ../migrations from dist/main.js.
COPY --from=build /repo/jam-sync/migrations/ ./migrations/
# The node image ships an unprivileged user; the relay needs no root and 8787
# needs no privilege.
USER node
EXPOSE 8787
HEALTHCHECK --interval=30s --timeout=3s --start-period=10s \
  CMD wget -qO- http://127.0.0.1:8787/health >/dev/null 2>&1 || exit 1
CMD ["node", "--enable-source-maps", "dist/main.js"]
