# syntax=docker/dockerfile:1
# =============================================================================
# anticloud Rust backend: release images (RUST_MIGRATION.md R0.6).
#
# One build compiles all three binaries; pick the image with --target:
#   api    : anticloud-api on distroless (no shell), non-root
#   worker : anticloud-worker on Debian slim + preview tools, uid 1001
#   cli    : anticloud-cli on distroless, non-root
#
# Build context is backend/ (docker-compose.yml: `context: ./backend`).
# cargo-chef caches the dependency layer, so source-only changes rebuild fast.
# SQLX_OFFLINE: compile-time query checks read the committed .sqlx/ data,
# no database is reachable during the build.
# =============================================================================

FROM rust:1.100-bookworm AS chef
RUN apt-get update \
 && apt-get install -y --no-install-recommends clang cmake pkg-config \
 && rm -rf /var/lib/apt/lists/*
RUN cargo install cargo-chef --locked
WORKDIR /app
ENV SQLX_OFFLINE=true
# Optional cap on parallel rustc processes (`--build-arg CARGO_BUILD_JOBS=4`) for
# machines that share their memory with other work; unset = one per CPU.
ARG CARGO_BUILD_JOBS

FROM chef AS planner
COPY . .
RUN cargo chef prepare --recipe-path recipe.json

FROM chef AS builder
ARG CARGO_BUILD_JOBS
COPY --from=planner /app/recipe.json recipe.json
RUN cargo chef cook --release --locked --recipe-path recipe.json
COPY . .
RUN cargo build --release --locked --bins

FROM gcr.io/distroless/cc-debian12:nonroot AS api
COPY --from=builder /app/target/release/anticloud-api /usr/local/bin/anticloud-api
USER nonroot
EXPOSE 8080
ENTRYPOINT ["/usr/local/bin/anticloud-api"]

FROM debian:bookworm-slim AS worker
# Same tool set as the TS worker image: poppler (PDF), ffmpeg (video frames), fonts.
RUN apt-get update \
 && apt-get install -y --no-install-recommends poppler-utils ffmpeg fonts-dejavu-core fontconfig ca-certificates \
 && rm -rf /var/lib/apt/lists/* \
 && groupadd --system --gid 1001 anticloud \
 && useradd --system --uid 1001 --gid anticloud --no-create-home --shell /usr/sbin/nologin anticloud
COPY --from=builder /app/target/release/anticloud-worker /usr/local/bin/anticloud-worker
USER 1001:1001
ENTRYPOINT ["/usr/local/bin/anticloud-worker"]

FROM gcr.io/distroless/cc-debian12:nonroot AS cli
COPY --from=builder /app/target/release/anticloud-cli /usr/local/bin/anticloud-cli
USER nonroot
ENTRYPOINT ["/usr/local/bin/anticloud-cli"]
