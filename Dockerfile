# syntax=docker/dockerfile:1
FROM rust:1.89-slim-bookworm AS build
WORKDIR /build
RUN apt-get update && apt-get install -y --no-install-recommends pkg-config \
    && rm -rf /var/lib/apt/lists/*
COPY Cargo.toml ./
COPY src ./src
RUN cargo build --release && strip target/release/account-node-daemon

FROM debian:bookworm-slim
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates curl \
    && rm -rf /var/lib/apt/lists/* \
    && useradd --system --uid 10001 --home /data account-node \
    && mkdir -p /data && chown account-node:account-node /data
COPY --from=build /build/target/release/account-node-daemon /usr/local/bin/account-node-daemon
USER account-node
ENV ACCOUNT_NODE_PORT=19733 ACCOUNT_NODE_DATA=/data/accounts.json
VOLUME ["/data"]
EXPOSE 19733
HEALTHCHECK --interval=30s --timeout=5s --retries=3 \
  CMD curl -fsS http://127.0.0.1:19733/healthz || exit 1
ENTRYPOINT ["/usr/local/bin/account-node-daemon"]
