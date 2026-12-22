#!/bin/sh
# =============================================================================
# docker-entrypoint.sh — web server startup wrapper
#
# The web server no longer applies schema migrations: the one-shot
# anticloud-migrate service (`anticloud-cli db migrate`) owns the schema, and
# anticloud-api waits for it (RUST_MIGRATION.md R13.3). RUN_MIGRATIONS is
# ignored.
# =============================================================================
set -e

echo "[entrypoint] Starting: $*"
exec "$@"
