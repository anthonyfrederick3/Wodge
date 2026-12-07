# Build context is the repository root:
#   docker build -f deploy/Dockerfile -t astronote .

# ---- front end -------------------------------------------------------------
FROM node:22-alpine AS web
WORKDIR /src/web
COPY web/package.json web/package-lock.json ./
RUN npm ci
COPY web/ ./
RUN npm run build

# ---- server ----------------------------------------------------------------
# Same Debian release as the final image, so the C library matches.
FROM rust:1-bookworm AS server
WORKDIR /src
COPY Cargo.toml Cargo.lock ./
COPY server/ server/
RUN cargo build --release --locked -p astronote-server

# ---- runtime ---------------------------------------------------------------
FROM debian:bookworm-slim
RUN useradd --system --uid 10001 --home-dir /app --shell /usr/sbin/nologin astronote \
    && mkdir -p /app/web /data \
    && chown astronote:astronote /data
COPY --from=server /src/target/release/astronote-server /usr/local/bin/astronote-server
COPY --from=web /src/web/dist /app/web/dist

# No ASTRONOTE_DEV here: the server starts sealed and is set up in the browser.
ENV ASTRONOTE_ADDR=0.0.0.0:8787 \
    ASTRONOTE_DATA=/data \
    ASTRONOTE_WEB=/app/web/dist

USER astronote
WORKDIR /app
VOLUME /data
EXPOSE 8787
ENTRYPOINT ["/usr/local/bin/astronote-server"]
