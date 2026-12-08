# Production image for the design gateway. Build from the REPO ROOT — the
# gateway's `file:` dependencies (board-identity, chat-acl-bridge,
# chat-gateway-kit) live beside it, and a design-gateway-only context cannot see
# them:
#
#   docker build -f design-gateway/Dockerfile -t chat-design-gateway .
#
# The gateway is stateless: no database, no migrations. It holds one Penpot
# profile per Matrix user in memory (idempotent, re-provisioned on a cold
# replica) and re-grades every request against Matrix. Run behind the web
# tier's nginx on a private network; it publishes no port of its own.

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
COPY design-gateway/ ./design-gateway/
RUN cd design-gateway && npm ci && npm run build
# Dev dependencies out of every package the runtime tree carries.
RUN cd design-gateway && npm prune --omit=dev \
 && cd ../acl-bridge && npm prune --omit=dev \
 && cd ../board-identity && npm prune --omit=dev \
 && cd ../chat-gateway-kit && npm prune --omit=dev

# --- serve stage ---
FROM node:22-alpine AS serve
ENV NODE_ENV=production
WORKDIR /repo/design-gateway
# The whole pruned tree, same layout: the symlinked file: deps resolve only if
# board-identity/, acl-bridge/ and chat-gateway-kit/ sit where the links point.
COPY --from=build /repo/board-identity/ /repo/board-identity/
COPY --from=build /repo/acl-bridge/ /repo/acl-bridge/
COPY --from=build /repo/chat-gateway-kit/ /repo/chat-gateway-kit/
COPY --from=build /repo/design-gateway/node_modules/ ./node_modules/
COPY --from=build /repo/design-gateway/dist/ ./dist/
COPY --from=build /repo/design-gateway/package.json ./package.json
# The node image ships an unprivileged user; the gateway needs no root.
USER node
EXPOSE 8789
HEALTHCHECK --interval=30s --timeout=3s --start-period=10s \
  CMD wget -qO- http://127.0.0.1:8789/health >/dev/null 2>&1 || exit 1
CMD ["node", "--enable-source-maps", "dist/main.js"]
