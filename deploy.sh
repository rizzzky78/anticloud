#!/usr/bin/env bash
# =============================================================================
# anticloud — redeploy the web app and the Rust backend on this host
#
# Final topology (RUST_MIGRATION.md R13.3): anticloud-gateway (Caddy, the only
# published port) in front of anticloud-production (Next.js, Dockerfile target
# `runner`) and anticloud-api, plus anticloud-worker-rs and the one-shot
# anticloud-migrate (backend/Dockerfile targets `api`, `worker`, `cli`). Each
# build is tagged with its commit so a rollback is a retag, not a rebuild.
# Releases are swapped in a worker-aware order:
#
#   git pull -> compose build -> [schema migrate] -> stop worker
#            -> recreate api -> health gate -> recreate app -> health gate
#            -> recreate worker -> stability gate -> gateway up -> prune images
#
# Migrations are additive only (RUST_MIGRATION.md §12.2), so they run before
# any swap while the old code still serves. The worker stops before the new API
# goes live because the new API may enqueue job types or payloads the old worker
# does not know. Stopping is safe: queued jobs wait in Redis and an in-flight
# job is re-queued when the new worker boots. The API swaps before the app, so
# a new page never calls an endpoint the running API lacks.
#
# Repeat work is skipped at every layer, so a redeploy costs only what changed:
#   - same commit: the images tagged with it are reused; nothing is built
#   - new commit: Docker's layer cache rebuilds only what the change touches
#     (bun install only when package.json / bun.lock change, and then only new
#     packages are downloaded; next build is incremental; docs, plans and tests
#     are outside the build context)
#   - a service whose image AND resolved config (.env included) are unchanged
#     keeps its running container: no restart, no health wait
#   - the base image is never re-pulled, and the build cache is never pruned
#     (`docker builder prune` would throw that speed away)
#
# By default the script deploys the latest branch tip to every service. On a
# terminal it shows that plan and offers to customise it first (opt-in).
#
# Usage:
#   bash deploy.sh                    # latest, all services; offers to customise
#   bash deploy.sh -y                 # same, never prompts (also without a TTY)
#   bash deploy.sh -y --sha a1b2c3d   # pin / roll back to a revision
#   bash deploy.sh -y --only worker   # redeploy the worker alone
#
# Options:
#   --sha <commit>    Deploy this commit-ish (branch, tag or SHA) instead of the
#                     branch tip. Images already tagged with it are reused.
#   --only <svc>      all (default) | app | api | worker
#   --schema <mode>   migrate (default) | none
#                       migrate: anticloud-cli db migrate in a one-off
#                       anticloud-migrate container of the NEW image, before
#                       any swap (idempotent: a no-op when nothing is pending)
#   --rebuild         Build even when images for the revision already exist
#   --recreate        Recreate the containers even when nothing changed
#   --no-cache        Build without the docker layer cache
#   --no-pull         Skip git fetch / pull and deploy the tree as-is
#   --keep <n>        Commit-tagged images kept per service (default: 5)
#   --no-prune        Keep every image
#   --skip-health     Do not wait on the app/API health or worker stability gates
#   -y, --yes         Never prompt
#   -h, --help        Show this help
#
# Environment:
#   HEALTH_TIMEOUT    Seconds to wait for the app or API to turn healthy (default: 180)
#   WORKER_SETTLE     Seconds the worker must stay up without a restart (default: 20)
#   COMPOSE_FILE      Honoured by docker compose itself (e.g. an override file)
# =============================================================================

set -Eeuo pipefail

SELF="$(readlink -f "$0")"
ORIGINAL_ARGS=("$@")

# Service keys in docker-compose.yml; the container and image repository
# carry the same names.
APP_SVC="anticloud-production"
API_SVC="anticloud-api"
WORKER_SVC="anticloud-worker-rs"
MIGRATE_SVC="anticloud-migrate"
GATEWAY_SVC="anticloud-gateway"
# The TS worker of the pre-R13 topology; stopped (and kept) if still running.
LEGACY_WORKER="anticloud-worker"
ENV_FILE=".env"

TARGET_REF=""
ONLY="all"
SCHEMA="migrate"
FORCE_BUILD=0
FORCE_RECREATE=0
NO_CACHE=0
DO_PULL=1
KEEP=5
DO_PRUNE=1
DO_HEALTH=1
ASSUME_YES=0
HEALTH_TIMEOUT="${HEALTH_TIMEOUT:-180}"
WORKER_SETTLE="${WORKER_SETTLE:-20}"

while [[ $# -gt 0 ]]; do
  case "$1" in
    --sha|--commit) TARGET_REF="${2:?--sha needs a commit-ish}"; shift ;;
    --only) ONLY="${2:?--only needs all, app, api or worker}"; shift ;;
    --schema) SCHEMA="${2:?--schema needs migrate or none}"; shift ;;
    --rebuild) FORCE_BUILD=1 ;;
    --recreate) FORCE_RECREATE=1 ;;
    --no-cache) NO_CACHE=1 ;;
    --no-pull) DO_PULL=0 ;;
    --keep) KEEP="${2:?--keep needs a number}"; shift ;;
    --no-prune) DO_PRUNE=0 ;;
    --skip-health) DO_HEALTH=0 ;;
    -y|--yes) ASSUME_YES=1 ;;
    -h|--help) sed -n '2,/^# ==*$/p' "$SELF" | sed 's/^# \{0,1\}//'; exit 0 ;;
    *) echo "unknown option: $1 (try --help)" >&2; exit 2 ;;
  esac
  shift
done

# Presentation. Colour only on an interactive terminal without NO_COLOR, so the
# same script reads well under `tee deploy.log` or cron.
if [[ -t 1 && -z "${NO_COLOR:-}" && "${TERM:-dumb}" != dumb ]]; then
  B=$'\033[1m'; D=$'\033[2m'; R=$'\033[0m'
  RED=$'\033[31m'; GRN=$'\033[32m'; YLW=$'\033[33m'; CYN=$'\033[36m'
else
  B=""; D=""; R=""; RED=""; GRN=""; YLW=""; CYN=""
fi

STEP_NAMES=()
STEP_SECS=()
STEP_T0=0
CURRENT="startup"
DEPLOY_T0="$(date +%s)"

end_step() {
  if (( ${#STEP_NAMES[@]} > ${#STEP_SECS[@]} )); then
    STEP_SECS+=("$(( $(date +%s) - STEP_T0 ))")
  fi
}
step() {
  end_step
  CURRENT="$1"
  STEP_NAMES+=("$1")
  STEP_T0="$(date +%s)"
  printf '\n%s==>%s %s%s%s\n' "$CYN" "$R" "$B" "$1" "$R"
}
info() { printf '    %s%-10s%s %s\n' "$D" "$1" "$R" "$2"; }
note() { printf '    %s%s%s\n' "$D" "$*" "$R"; }
ok()   { printf '    %sok%s  %s\n' "$GRN" "$R" "$*"; }
warn() { printf '    %s!   %s%s\n' "$YLW" "$*" "$R"; }

WORKER_STOPPED=0
WORKER_UP=0
PREV_TAG=""

die() {
  printf '\n%sFAILED%s during: %s\n' "$RED$B" "$R" "$CURRENT" >&2
  local line
  for line in "$@"; do printf '    %s%s%s\n' "$RED" "$line" "$R" >&2; done
  if (( WORKER_STOPPED && ! WORKER_UP )); then
    warn "the worker is stopped (its old container is kept); jobs queue in Redis until one runs"
    warn "resume the old worker:  docker start $WORKER_SVC"
  fi
  [[ -n "$PREV_TAG" ]] && warn "roll back:  bash deploy.sh -y --only $ONLY --sha $PREV_TAG" || true
  exit 1
}
trap 'die "command failed at line $LINENO"' ERR

compose() { docker compose --env-file "$ENV_FILE" "$@"; }

# Last assignment of KEY in the env file, without sourcing it (values such as
# EMAIL_FROM="Anticloud <a@b>" are not valid shell). Strips CR and quotes.
env_get() {
  { sed -n "s/^[[:space:]]*$1[[:space:]]*=[[:space:]]*//p" "$ENV_FILE" || true; } \
    | tail -n1 | tr -d '\r' \
    | sed -e 's/[[:space:]]*$//' -e 's/^"\(.*\)"$/\1/' -e "s/^'\(.*\)'$/\1/"
}

# Commit tag of the image a container runs (container name = image repo).
running_tag() {
  local id
  id="$(docker inspect -f '{{.Image}}' "$1" 2>/dev/null)" || return 0
  docker image inspect -f '{{range .RepoTags}}{{println .}}{{end}}' "$id" 2>/dev/null \
    | { grep "^$1:" || true; } | cut -d: -f2 | { grep -vx latest || true; } | head -n1
}

has_svc() { [[ " ${SERVICES[*]} " == *" $1 "* ]]; }
will_recreate() { [[ " ${RECREATE[*]} " == *" $1 "* ]]; }

# A container is current when it runs the :latest image AND was created from
# the compose config as it resolves now (env_file contents included), which is
# exactly what `compose up` compares. Anything else needs a new container.
is_current() {
  [[ "$(docker inspect -f '{{.State.Running}}' "$1" 2>/dev/null)" == true ]] || return 1
  [[ "$(docker inspect -f '{{.Image}}' "$1")" == "$(docker image inspect -f '{{.Id}}' "$1:latest")" ]] || return 1
  [[ "$(docker inspect -f '{{index .Config.Labels "com.docker.compose.config-hash"}}' "$1")" \
    == "$(compose config --hash "$1" | awk '{ print $2 }')" ]]
}

# Prints what is wrong with the plan, nothing when it is valid.
config_error() {
  [[ "$ONLY" =~ ^(all|app|api|worker)$ ]] || echo "--only must be all, app, api or worker (got: $ONLY)"
  [[ "$SCHEMA" =~ ^(migrate|none)$ ]] || echo "--schema must be migrate or none (got: $SCHEMA)"
  [[ "$KEEP" =~ ^[0-9]+$ ]] || echo "--keep must be a number (got: $KEEP)"
  return 0
}

# What a container runs: its commit tag, "untagged", or "not deployed".
describe() {
  docker inspect "$1" >/dev/null 2>&1 || { echo "not deployed"; return 0; }
  local tag; tag="$(running_tag "$1")"
  echo "${tag:-untagged image} ($(docker inspect -f '{{.State.Status}}' "$1"))"
}

# Prompts read the terminal directly, so they work even when stdin is piped.
ask() {
  local reply=""
  read -r -p "    $2 [$3]: " reply </dev/tty || true
  printf -v "$1" '%s' "${reply:-$3}"
}
confirm() {
  local reply="" hint="y/N"
  [[ "$2" == y ]] && hint="Y/n"
  read -r -p "    $1 [$hint]: " reply </dev/tty || true
  reply="${reply:-$2}"
  [[ "${reply,,}" == y* ]]
}
yn() { (( $1 )) && echo y || echo n; }

print_plan() {
  info "revision" "${TARGET_REF:-latest ($BRANCH tip)}"
  info "services" "$ONLY"
  info "schema" "$SCHEMA"
  info "build" "$( (( NO_CACHE )) && echo 'no layer cache' || echo 'layer cache' )$( (( FORCE_BUILD )) && echo ', forced' || true )"
  info "containers" "$( (( FORCE_RECREATE )) && echo 'always recreate' || echo 'recreate only what changed' )"
  info "prune" "$( (( DO_PRUNE )) && echo "keep $KEEP per service" || echo off )"
  info "gates" "$( (( DO_HEALTH )) && echo "app/api health ${HEALTH_TIMEOUT}s, worker ${WORKER_SETTLE}s" || echo skipped )"
}

# 1. Preflight: tooling, env file, port. Installs nothing.
step "Preflight"
cd "$(dirname "$SELF")"
command -v git >/dev/null || die "git not found on PATH"
command -v docker >/dev/null || die "docker not found on PATH"
docker compose version >/dev/null 2>&1 || die "docker compose v2 plugin not available"
docker info >/dev/null 2>&1 || die "cannot reach the docker daemon (is it running, is this user in the 'docker' group?)"
cd "$(git rev-parse --show-toplevel)"

[[ -f "$ENV_FILE" ]] || die "$ENV_FILE not found: cp .env.example .env and fill in the secrets"
missing=()
placeholder=()
for var in DATABASE_URL REDIS_URL BETTER_AUTH_SECRET BETTER_AUTH_URL APP_URL CRON_SECRET \
  MINIO_ENDPOINT MINIO_ACCESS_KEY MINIO_SECRET_KEY MINIO_BUCKET INTERNAL_API_SECRET; do
  val="$(env_get "$var")"
  if [[ -z "$val" ]]; then missing+=("$var"); elif [[ "$val" == *change_me* ]]; then placeholder+=("$var"); fi
done
(( ${#missing[@]} == 0 )) || die "empty in $ENV_FILE: ${missing[*]}"
(( ${#placeholder[@]} == 0 )) || die "still the .env.example placeholder in $ENV_FILE: ${placeholder[*]}"

APP_PORT="$(env_get APP_PORT)"
APP_PORT="${APP_PORT:-3070}"
APP_URL="$(env_get APP_URL)"
BRANCH="$(git symbolic-ref --quiet --short HEAD || git rev-parse --short=12 HEAD)"
DIRTY=0
[[ -n "$(git status --porcelain)" ]] && DIRTY=1 || true

info "repo" "$PWD"
info "checkout" "$BRANCH$( (( DIRTY )) && echo ' (dirty)' || true )"
info "docker" "$(docker version --format '{{.Server.Version}}' 2>/dev/null || echo '?')"
info "app" "$(describe "$APP_SVC")"
info "api" "$(describe "$API_SVC")"
info "worker" "$(describe "$WORKER_SVC")"
info "gateway" "$(describe "$GATEWAY_SVC")"
ok "host is ready"

# 2. Configuration. Defaults (plus any flags) are the plan; on a terminal the
#    operator may opt in to change it before anything happens.
step "Configuration"
err="$(config_error)"
[[ -z "$err" ]] || die "$err"
print_plan
if (( ! ASSUME_YES )) && [[ -t 0 && -t 1 ]]; then
  if confirm "Customise this deploy?" n; then
    ask TARGET_REF "Revision: commit, tag or branch" "${TARGET_REF:-latest}"
    [[ "$TARGET_REF" == latest ]] && TARGET_REF=""
    until ask ONLY "Services: all | app | api | worker" "$ONLY"; [[ "$ONLY" =~ ^(all|app|api|worker)$ ]]; do warn "pick all, app, api or worker"; done
    until ask SCHEMA "Schema: migrate | none" "$SCHEMA"; [[ "$SCHEMA" =~ ^(migrate|none)$ ]]; do warn "pick migrate or none"; done
    if confirm "Build without the layer cache?" "$(yn "$NO_CACHE")"; then NO_CACHE=1; else NO_CACHE=0; fi
    if confirm "Rebuild even if images for the revision exist?" "$(yn "$FORCE_BUILD")"; then FORCE_BUILD=1; else FORCE_BUILD=0; fi
    if confirm "Recreate containers even if nothing changed?" "$(yn "$FORCE_RECREATE")"; then FORCE_RECREATE=1; else FORCE_RECREATE=0; fi
    if confirm "Prune old images afterwards?" "$(yn "$DO_PRUNE")"; then
      DO_PRUNE=1
      until ask KEEP "Images to keep per service" "$KEEP"; [[ "$KEEP" =~ ^[0-9]+$ ]]; do warn "enter a number"; done
    else
      DO_PRUNE=0
    fi
    if confirm "Wait on the health / stability gates?" "$(yn "$DO_HEALTH")"; then DO_HEALTH=1; else DO_HEALTH=0; fi
    printf '\n'
    print_plan
  fi
  confirm "Deploy with this plan?" y || { note "aborted, nothing changed"; exit 0; }
fi

case "$ONLY" in
  all) SERVICES=("$APP_SVC" "$API_SVC" "$WORKER_SVC") ;;
  app) SERVICES=("$APP_SVC") ;;
  api) SERVICES=("$API_SVC") ;;
  worker) SERVICES=("$WORKER_SVC") ;;
esac
# The migrations ship in the anticloud-migrate image (backend/Dockerfile target cli).
BUILD_SERVICES=("${SERVICES[@]}")
[[ "$SCHEMA" == migrate ]] && BUILD_SERVICES+=("$MIGRATE_SVC") || true
PREV_TAG="$(running_tag "${SERVICES[0]}" || true)"

# Another container publishing APP_PORT would only fail at the gateway's `up`,
# after the services were already swapped. The gateway owns it; a pre-R13 app
# container may still hold it until its swap drops the port.
owner="$(docker ps --filter "publish=$APP_PORT" --format '{{.Names}}' \
  | { grep -vx -e "$GATEWAY_SVC" -e "$APP_SVC" || true; })"
[[ -z "$owner" ]] || die "host port $APP_PORT is already published by: $owner" "pick a free APP_PORT in $ENV_FILE"

# 3. Revision. Latest fast-forwards the branch; a pinned revision is resolved
#    and only checked out (detached) when its images must be built.
CHECKED_OUT=0
if [[ -n "$TARGET_REF" ]]; then
  step "Resolving $TARGET_REF"
  if (( DO_PULL )); then
    git fetch --tags --prune --quiet || die "git fetch failed (retry with --no-pull to use local refs only)"
  fi
  TARGET_SHA="$(git rev-parse --verify --quiet "${TARGET_REF}^{commit}")" \
    || die "'$TARGET_REF' is not a commit known to this repository"
  TAG="$(git rev-parse --short=12 "$TARGET_SHA")"
elif (( DO_PULL )); then
  step "Pulling latest"
  (( DIRTY )) && warn "working tree is dirty; --ff-only may refuse to pull" || true
  SELF_BEFORE="$(git hash-object "$SELF")"
  git pull --ff-only
  # bash reads a script lazily: a pull that rewrote deploy.sh would leave this
  # run executing a mix of old and new. Restart with the chosen plan instead.
  if [[ "$(git hash-object "$SELF")" != "$SELF_BEFORE" ]]; then
    warn "deploy.sh changed: restarting with the updated script"
    args=(--no-pull -y --only "$ONLY" --schema "$SCHEMA" --keep "$KEEP")
    (( NO_CACHE )) && args+=(--no-cache) || true
    (( FORCE_BUILD )) && args+=(--rebuild) || true
    (( FORCE_RECREATE )) && args+=(--recreate) || true
    (( DO_PRUNE )) || args+=(--no-prune)
    (( DO_HEALTH )) || args+=(--skip-health)
    exec bash "$SELF" "${args[@]}"
  fi
  TAG="$(git rev-parse --short=12 HEAD)"
else
  step "Using the working tree as-is"
  TAG="$(git rev-parse --short=12 HEAD)"
fi
if [[ -z "$TARGET_REF" && -n "$(git status --porcelain)" ]]; then
  TAG="${TAG}-dirty"
  warn "building from a dirty working tree; tagging as $TAG (never reused)"
fi
info "commit" "$TAG"
info "subject" "$(git log -1 --pretty=%s "${TARGET_SHA:-HEAD}")"

# Topology guard (RUST_MIGRATION.md §12.1). From R12 on (the revision ships
# lib/api/client.ts) the web app reads its data from the Rust API, so that
# revision deploys only when its own compose file enables the gateway and the
# Rust services (the `rust` profile is removed at the R13 cutover). Earlier
# revisions, i.e. a rollback to pre-R12 images, deploy as before.
REV="${TARGET_SHA:-HEAD}"
if git cat-file -e "$REV:lib/api/client.ts" 2>/dev/null; then
  enabled="$(git show "$REV:docker-compose.yml" \
    | compose --project-directory . -f - config --services 2>&1)" \
    || die "docker compose could not read docker-compose.yml @ $TAG:" "$enabled"
  absent=()
  for svc in anticloud-gateway anticloud-api anticloud-worker-rs; do
    grep -qx "$svc" <<<"$enabled" || absent+=("$svc")
  done
  (( ${#absent[@]} == 0 )) || die \
    "this revision needs the Rust stack, but docker-compose.yml does not enable: ${absent[*]}" \
    "deploying it on the old topology would break the app; see RUST_MIGRATION.md R13 (cutover)"
  ok "Rust stack enabled in docker-compose.yml"
fi

# 4. Images. Reuse the ones already tagged with this commit (rollback, or a
#    re-run after a failed gate); runtime config comes from .env, so an image
#    never needs rebuilding for an env change.
REUSE=1
(( FORCE_BUILD )) && REUSE=0
[[ "$TAG" == *-dirty ]] && REUSE=0
for svc in "${BUILD_SERVICES[@]}"; do
  docker image inspect "$svc:$TAG" >/dev/null 2>&1 || REUSE=0
done

if (( REUSE )); then
  step "Reusing images @ $TAG"
  for svc in "${BUILD_SERVICES[@]}"; do docker tag "$svc:$TAG" "$svc:latest"; done
  ok "retagged ${BUILD_SERVICES[*]} as latest"
else
  if [[ -n "$TARGET_REF" ]]; then
    (( DIRTY )) && die "working tree is dirty; a detached checkout would block on or discard it" \
      "commit or stash first, then: bash deploy.sh --sha $TARGET_REF" || true
    git checkout --quiet --detach "$TARGET_SHA"
    CHECKED_OUT=1
    warn "HEAD is detached at $TAG; return later with: git checkout $BRANCH"
  fi
  step "Building ${BUILD_SERVICES[*]} @ $TAG"
  note "the running containers keep serving during the build"
  build_args=()
  (( NO_CACHE )) && build_args+=(--no-cache) || true
  compose build "${build_args[@]}" "${BUILD_SERVICES[@]}"
  for svc in "${BUILD_SERVICES[@]}"; do docker tag "$svc:latest" "$svc:$TAG"; done
  ok "tagged ${BUILD_SERVICES[*]} as :$TAG and :latest"
fi

# 5. Schema (default on): additive migrations, from the NEW anticloud-migrate image,
#    before anything is swapped; the running code keeps working on the result.
if [[ "$SCHEMA" == migrate ]]; then
  step "Applying migrations ($MIGRATE_SVC)"
  compose run --rm --no-deps -T "$MIGRATE_SVC" \
    || die "anticloud-cli db migrate failed; nothing was swapped" \
      "inspect: docker compose run --rm --no-deps $MIGRATE_SVC db migrate"
  ok "schema is up to date"
fi

# Which containers actually change. A docs-only commit, or a web-only change
# for the backend, rebuilds to the identical image and is left running.
RECREATE=()
for svc in "${SERVICES[@]}"; do
  if (( FORCE_RECREATE )) || ! is_current "$svc"; then
    RECREATE+=("$svc")
  else
    info "${svc#anticloud-}" "unchanged, left running"
  fi
done
if (( ${#RECREATE[@]} == 0 )); then
  compose up -d --no-deps "$GATEWAY_SVC" >/dev/null
  end_step
  trap - ERR
  printf '\n%salready up to date @ %s%s in %ss\n' "$GRN$B" "$TAG" "$R" "$(( $(date +%s) - DEPLOY_T0 ))"
  note "image and config unchanged for: ${SERVICES[*]}; nothing was restarted"
  note "force a restart with --recreate"
  (( CHECKED_OUT )) && warn "HEAD is detached at $TAG; return with: git checkout $BRANCH" || true
  exit 0
fi

# 6. The pre-R13 TS worker would keep consuming the shared queue with old code.
#    Stop it once; its container is kept for a rollback (RUST_MIGRATION.md R13 §3).
if [[ "$(docker inspect -f '{{.State.Running}}' "$LEGACY_WORKER" 2>/dev/null)" == true ]]; then
  step "Stopping the legacy TS worker"
  docker stop "$LEGACY_WORKER" >/dev/null
  note "kept as a stopped container; remove it with: docker rm $LEGACY_WORKER"
fi

# Stop the old Rust worker before a new API can enqueue jobs it does not know.
if will_recreate "$WORKER_SVC" && docker inspect "$WORKER_SVC" >/dev/null 2>&1; then
  step "Stopping the worker"
  compose stop "$WORKER_SVC"
  WORKER_STOPPED=1
  note "queued jobs wait in Redis; an in-flight job is re-queued when the new worker boots"
fi

# Wait for a container's compose healthcheck: GET / for the app, /readyz for the API.
wait_healthy() {
  local svc="$1" label="$2" deadline started status state health restarts next_report=15
  step "Waiting for the $label to turn healthy (timeout ${HEALTH_TIMEOUT}s)"
  deadline=$(( SECONDS + HEALTH_TIMEOUT ))
  started=$SECONDS
  status="starting"
  while (( SECONDS < deadline )); do
    IFS='|' read -r state health restarts < <(docker inspect \
      -f '{{.State.Status}}|{{if .State.Health}}{{.State.Health.Status}}{{end}}|{{.RestartCount}}' \
      "$svc" 2>/dev/null || echo "missing||0")
    status="${health:-$state}"
    [[ "$state" =~ ^(exited|dead|missing)$ ]] && status="$state"
    (( restarts > 0 )) && status="crash-looping"
    [[ "$status" =~ ^(healthy|unhealthy|exited|dead|missing|crash-looping)$ ]] && break
    if (( SECONDS - started >= next_report )); then
      note "$status after $(( SECONDS - started ))s"
      next_report=$(( next_report + 15 ))
    fi
    sleep 3
  done
  if [[ "$status" != healthy ]]; then
    printf '\n    %slast 80 log lines%s\n' "$RED" "$R"
    compose logs --tail=80 --no-log-prefix "$svc" || true
    die "the $label is '$status', not healthy after $(( SECONDS - started ))s"
  fi
  ok "the $label is healthy after $(( SECONDS - started ))s"
}

# 7. API swap + health gate, then the app, so new pages never call a missing endpoint.
if will_recreate "$API_SVC"; then
  step "Recreating the API"
  compose up -d --no-deps --force-recreate "$API_SVC"
  (( DO_HEALTH )) && wait_healthy "$API_SVC" "API" || true
fi
if will_recreate "$APP_SVC"; then
  step "Recreating the app"
  compose up -d --no-deps --force-recreate "$APP_SVC"
  (( DO_HEALTH )) && wait_healthy "$APP_SVC" "app" || true
fi

# 8. Worker swap + stability gate. It has no healthcheck or port, so "stable"
#    means running for WORKER_SETTLE seconds without exiting or restarting.
if will_recreate "$WORKER_SVC"; then
  step "Recreating the worker"
  compose up -d --no-deps --force-recreate "$WORKER_SVC"
  WORKER_UP=1

  if (( DO_HEALTH )); then
    step "Watching the worker for ${WORKER_SETTLE}s"
    until_t=$(( SECONDS + WORKER_SETTLE ))
    status="running"
    while (( SECONDS < until_t )); do
      IFS='|' read -r state restarts < <(docker inspect -f '{{.State.Status}}|{{.RestartCount}}' \
        "$WORKER_SVC" 2>/dev/null || echo "missing|0")
      status="$state"
      (( restarts > 0 )) && status="crash-looping"
      [[ "$status" == running ]] || break
      sleep 2
    done
    if [[ "$status" != running ]]; then
      printf '\n    %slast 80 log lines%s\n' "$RED" "$R"
      compose logs --tail=80 --no-log-prefix "$WORKER_SVC" || true
      die "the worker is '$status'"
    fi
    ok "the worker is running and consuming the queue"
  fi
fi

# Gateway: a stock Caddy image, never built here. `up` creates it on the first
# deploy (once the app has dropped its port) and recreates it only when its
# config (Caddyfile mount, APP_PORT) changed.
step "Gateway ($GATEWAY_SVC)"
compose up -d --no-deps "$GATEWAY_SVC"
ok "the gateway serves :$APP_PORT"

# 9. Keep the newest KEEP commit-tagged images per service, never the one just
#    deployed or the one it replaced (the rollback target).
if (( DO_PRUNE )); then
  step "Pruning old images (keeping $KEEP per service)"
  removed=0
  for svc in "${BUILD_SERVICES[@]}"; do
    mapfile -t old < <(docker images "$svc" --format '{{.CreatedAt}}'$'\t''{{.Tag}}' \
      | { grep -v -e '<none>' -e $'\tlatest$' || true; } \
      | sort -r | tail -n "+$(( KEEP + 1 ))" | cut -f2)
    for tag in "${old[@]}"; do
      [[ -n "$tag" && "$tag" != "$TAG" && "$tag" != "$PREV_TAG" ]] || continue
      if docker image rm "$svc:$tag" >/dev/null 2>&1; then
        note "removed $svc:$tag"
        removed=$(( removed + 1 ))
      fi
    done
  done
  ok "removed $removed image(s)"
fi

end_step
trap - ERR

# Summary
printf '\n%sdeployed %s @ %s%s in %ss\n' "$GRN$B" "${RECREATE[*]:-schema only}" "$TAG" "$R" "$(( $(date +%s) - DEPLOY_T0 ))"
for i in "${!STEP_NAMES[@]}"; do
  printf '    %s%4ss%s  %s\n' "$D" "${STEP_SECS[$i]:-0}" "$R" "${STEP_NAMES[$i]}"
done
printf '\n'
info "url" "${APP_URL:-http://<host>:$APP_PORT}"
has_svc "$APP_SVC" && info "app logs" "docker logs -f $APP_SVC" || true
has_svc "$API_SVC" && info "api logs" "docker logs -f $API_SVC" || true
has_svc "$WORKER_SVC" && info "worker logs" "docker logs -f $WORKER_SVC" || true
if [[ -n "$PREV_TAG" && "$PREV_TAG" != "$TAG" ]]; then
  info "rollback" "bash deploy.sh -y --only $ONLY --sha $PREV_TAG"
fi
(( CHECKED_OUT )) && warn "HEAD is detached at $TAG; return with: git checkout $BRANCH" || true
printf '\n'
