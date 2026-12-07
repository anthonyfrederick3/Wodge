# Build context is the repository root:
#   docker build -f deploy/Dockerfile -t airlock .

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
RUN cargo build --release --locked -p airlock-server

# ---- runtime ---------------------------------------------------------------
FROM debian:bookworm-slim
RUN useradd --system --uid 10001 --home-dir /app --shell /usr/sbin/nologin airlock \
    && mkdir -p /app/web /data \
    && chown airlock:airlock /data
COPY --from=server /src/target/release/airlock-server /usr/local/bin/airlock-server
COPY --from=web /src/web/dist /app/web/dist

# No AIRLOCK_DEV here: the server starts sealed and is set up in the browser.
ENV AIRLOCK_ADDR=0.0.0.0:8787 \
    AIRLOCK_DATA=/data \
    AIRLOCK_WEB=/app/web/dist

USER airlock
WORKDIR /app
VOLUME /data
EXPOSE 8787
ENTRYPOINT ["/usr/local/bin/airlock-server"]
