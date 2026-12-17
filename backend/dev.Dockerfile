# Rust toolbox for local development (RUST_MIGRATION.md §8). The host needs only Docker:
# cargo, clippy, rustfmt, sqlx-cli and the C toolchain for bundled native crates
# (libwebp, ring) live here. Production images are built by backend/Dockerfile.
FROM rust:1.100-bookworm

RUN apt-get update \
 && apt-get install -y --no-install-recommends clang cmake pkg-config poppler-utils ffmpeg fonts-dejavu-core fontconfig \
 && rm -rf /var/lib/apt/lists/*

RUN rustup component add rustfmt clippy \
 && cargo install sqlx-cli --locked --no-default-features --features rustls,postgres

WORKDIR /work/backend
