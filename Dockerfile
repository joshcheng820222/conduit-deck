FROM node:22-alpine AS frontend-builder
WORKDIR /src/frontend
COPY frontend/package.json frontend/package-lock.json ./
RUN npm ci
COPY frontend/ ./
RUN npm run build

FROM rust:1-bookworm AS rust-builder
WORKDIR /src
COPY Cargo.toml Cargo.lock ./
COPY crates/ ./crates/
COPY scripts/ss-rust.sh ./scripts/ss-rust.sh
RUN cargo build --release -p conduit-deck-panel -p conduit-deck-node

FROM debian:bookworm-slim
RUN apt-get update \
    && apt-get install -y --no-install-recommends ca-certificates curl \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /app
COPY --from=rust-builder /src/target/release/conduit-deck-panel /app/conduit-deck-panel
COPY --from=rust-builder /src/target/release/conduit-deck-node /app/downloads/conduit-deck-node-linux-amd64
COPY --from=frontend-builder /src/frontend/dist /app/frontend/dist
COPY scripts/install-node.sh /app/scripts/install-node.sh
COPY scripts/ss-rust.sh /app/scripts/ss-rust.sh
RUN chmod +x /app/conduit-deck-panel /app/downloads/conduit-deck-node-linux-amd64 /app/scripts/install-node.sh /app/scripts/ss-rust.sh \
    && ln -sf conduit-deck-node-linux-amd64 /app/downloads/relay-desk-node-linux-amd64 \
    && mkdir -p /data

ENV LISTEN_ADDR=0.0.0.0:18900 \
    DB_PATH=/data/conduit-deck.db \
    STATIC_DIR=/app/frontend/dist \
    DOWNLOADS_DIR=/app/downloads \
    INSTALL_SCRIPT_PATH=/app/scripts/install-node.sh \
    SS_RUST_SCRIPT_PATH=/app/scripts/ss-rust.sh \
    RUST_LOG=info

EXPOSE 18900
VOLUME ["/data"]
CMD ["/app/conduit-deck-panel"]
