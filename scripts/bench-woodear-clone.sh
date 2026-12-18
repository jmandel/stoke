#!/usr/bin/env bash
# Safe Disposable Woodear PG16 Clone & WGM Benchmark Runner.
#
# Clones a running PG16 container (default: stoke-preview-ef1580b24c8206b4) using
# strictly read-only streaming pg_basebackup (or :ro volume copy) into a fresh
# disposable Docker volume + container on an ephemeral loopback port (default: 55519)
# capped at 1280m RAM. NEVER writes a single byte to the source container or volume!
# Always tears down and deletes the disposable clone container and volume on EXIT.
#
# Also supports --smoke mode against an ephemeral seeded PG16 container (port 55518)
# so CI and local devs can verify all WGM surge, slow-client, and soak paths in ~20s.
#
# Usage:
#   scripts/bench-woodear-clone.sh --smoke [options] [-- extra bench-mixed-load.ts args]
#   scripts/bench-woodear-clone.sh [options] [-- extra bench-mixed-load.ts args]
#
# Options:
#   --smoke                     Fast ~20s verification against ephemeral seeded PG16 (port 55518)
#   --source <container>        Source PG16 Docker container (default: stoke-preview-ef1580b24c8206b4)
#   --port <port>               Ephemeral loopback port for clone/smoke PG16 (default: 55519; smoke: 55518)
#   --memory <limit>            Docker memory/swap cap for clone PG16 (default: 1280m)
#   --clone-method <mode>       basebackup (default, online-safe read-only) | volume-copy (requires stopped source or --allow-online-volume-copy)
#   --allow-online-volume-copy  Allow :ro volume-copy while source container is running
#   --verify-backup             Run pg_verifybackup on cloned PGDATA before starting PG
#   --pg-flag <k=v>             Extra Postgres -c flag (repeatable, e.g. --pg-flag work_mem=16MB)
#   --upgrade-cmd <cmd>         Optional shell command run with STOKE_ENGINE_DSN=<clone-dsn> before bench
#   --scenario <name>           Benchmark scenario: wgm-surge (default) | mixed
#   --duration <sec>            Steady-state duration in seconds (default: 30; smoke: 12)
#   --sse <n>                   Concurrent /fhir/$stream SSE clients (default: 60)
#   --ws <n>                    Concurrent /ws/doc/* WS co-editors (default: 10)
#   --slow-sse <n>              Slow-LTE /fhir/$stream clients (default: 10)
#   --slow-pdf <n>              Slow-LTE Binary PDF clients (default: 4)
#   --out <path>                Structured JSON report path (default: $TMPDIR/stoke-bench-reports/wgm-bench-*.json)
#   -h, --help                  Show this help

set -euo pipefail
umask 077

ROOT_DIR="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT_DIR"

SMOKE=0
SOURCE_CONTAINER="stoke-preview-ef1580b24c8206b4"
CLONE_PORT=""
PG_MEMORY="1280m"
CLONE_METHOD="basebackup"
ALLOW_ONLINE_VOLUME_COPY=0
VERIFY_BACKUP=0
UPGRADE_CMD=""
SCENARIO="wgm-surge"
DURATION=""
SSE=60
WS=10
SLOW_SSE=10
SLOW_PDF=4
REPORT_OUT=""
PG_EXTRA_FLAGS=()
EXTRA_BENCH_ARGS=()

die() {
  echo "[bench-woodear-clone] ERROR: $*" >&2
  exit 1
}

log() {
  echo "[bench-woodear-clone] $*" >&2
}

usage() {
  sed -n '2,35p' "$0" | sed 's/^# \{0,1\}//'
  exit 0
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --smoke) SMOKE=1; shift ;;
    --source) SOURCE_CONTAINER="${2:-}"; shift 2 ;;
    --port) CLONE_PORT="${2:-}"; shift 2 ;;
    --memory) PG_MEMORY="${2:-}"; shift 2 ;;
    --clone-method) CLONE_METHOD="${2:-}"; shift 2 ;;
    --allow-online-volume-copy) ALLOW_ONLINE_VOLUME_COPY=1; shift ;;
    --verify-backup) VERIFY_BACKUP=1; shift ;;
    --pg-flag) PG_EXTRA_FLAGS+=("-c" "${2:-}"); shift 2 ;;
    --upgrade-cmd) UPGRADE_CMD="${2:-}"; shift 2 ;;
    --scenario) SCENARIO="${2:-}"; shift 2 ;;
    --duration) DURATION="${2:-}"; shift 2 ;;
    --sse) SSE="${2:-}"; shift 2 ;;
    --ws) WS="${2:-}"; shift 2 ;;
    --slow-sse) SLOW_SSE="${2:-}"; shift 2 ;;
    --slow-pdf) SLOW_PDF="${2:-}"; shift 2 ;;
    --out) REPORT_OUT="${2:-}"; shift 2 ;;
    -h|--help) usage ;;
    --) shift; EXTRA_BENCH_ARGS+=("$@"); break ;;
    *) die "Unknown option: $1 (pass extra bench-mixed-load.ts flags after --)" ;;
  esac
done

TS="$(date -u +%Y%m%dT%H%M%SZ)"
RAND_HEX="$(head -c 4 /dev/urandom | od -An -tx1 | tr -d ' \n')"
REPORT_DIR="${STOKE_BENCH_REPORT_DIR:-${TMPDIR:-/tmp}/stoke-bench-reports}"
mkdir -p "$REPORT_DIR"

if [[ "$SMOKE" -eq 1 ]]; then
  PORT="${CLONE_PORT:-55518}"
  DUR="${DURATION:-12}"
  OUT="${REPORT_OUT:-$REPORT_DIR/wgm-bench-smoke-${TS}.json}"
  [[ "$PORT" != "55432" && "$PORT" != "8798" ]] || die "Refusing to use live Woodear port $PORT"
  mkdir -p "$(dirname "$OUT")"
  log "Running fast --smoke verification (ephemeral seeded PG16 on 127.0.0.1:${PORT}, duration=${DUR}s)..."
  log "JSON report will be saved to: $OUT"
  exec bun scripts/bench-mixed-load.ts \
    --scenario "$SCENARIO" \
    --scale small \
    --duration "$DUR" \
    --sse "$SSE" \
    --ws "$WS" \
    --slow-sse "$SLOW_SSE" \
    --slow-pdf "$SLOW_PDF" \
    --pg-port "$PORT" \
    --soak \
    --json "$OUT" \
    "${EXTRA_BENCH_ARGS[@]}"
fi

# ---------------------------------------------------------------------------
# Full Disposable Clone Mode (Read-Only Source -> Ephemeral Clone Volume/Container)
# ---------------------------------------------------------------------------
PORT="${CLONE_PORT:-55519}"
DUR="${DURATION:-30}"
OUT="${REPORT_OUT:-$REPORT_DIR/wgm-bench-clone-${TS}.json}"

[[ "$PORT" =~ ^[1-9][0-9]{3,4}$ && "$PORT" -le 65535 ]] || die "Invalid --port: $PORT"
[[ "$PORT" != "55432" && "$PORT" != "8798" ]] || die "Refusing to touch live Woodear port $PORT"
[[ "$CLONE_METHOD" == "basebackup" || "$CLONE_METHOD" == "volume-copy" ]] || die "Invalid --clone-method: $CLONE_METHOD"
[[ -n "$SOURCE_CONTAINER" ]] || die "--source container name required"
command -v docker >/dev/null || die "docker CLI not found"
command -v bun >/dev/null || die "bun CLI not found"

if ! docker container inspect "$SOURCE_CONTAINER" >/dev/null 2>&1; then
  die "Source PG16 container '$SOURCE_CONTAINER' not found"
fi

if (exec 3<>"/dev/tcp/127.0.0.1/$PORT") 2>/dev/null; then
  exec 3>&- 3<&-
  die "Loopback port 127.0.0.1:$PORT is already in use"
fi

IMAGE="$(docker inspect --format '{{.Image}}' "$SOURCE_CONTAINER")"
SRC_RUNNING="$(docker inspect --format '{{.State.Running}}' "$SOURCE_CONTAINER")"
CLONE_VOL="stoke-bench-clone-vol-${TS,,}-${RAND_HEX}"
CLONE_NAME="stoke-bench-clone-${TS,,}-${RAND_HEX}"
CLONE_PASS="$(head -c 20 /dev/urandom | od -An -tx1 | tr -d ' \n')"

cleanup() {
  local rc=$?
  set +e
  if docker container inspect "$CLONE_NAME" >/dev/null 2>&1; then
    log "Tearing down disposable clone container $CLONE_NAME..."
    docker rm -fv "$CLONE_NAME" >/dev/null 2>&1
  fi
  if docker volume inspect "$CLONE_VOL" >/dev/null 2>&1; then
    log "Deleting disposable clone volume $CLONE_VOL..."
    docker volume rm -f "$CLONE_VOL" >/dev/null 2>&1
  fi
  exit "$rc"
}
trap cleanup EXIT INT TERM

mkdir -p "$(dirname "$OUT")"

log "Creating disposable volume $CLONE_VOL (source=$SOURCE_CONTAINER, method=$CLONE_METHOD, image=${IMAGE:0:19})..."
docker volume create "$CLONE_VOL" >/dev/null
CLONE_MOUNT="type=volume,src=$CLONE_VOL,dst=/var/lib/postgresql/data,volume-nocopy"

if [[ "$CLONE_METHOD" == "basebackup" ]]; then
  [[ "$SRC_RUNNING" == "true" ]] || die "Source container '$SOURCE_CONTAINER' must be running for basebackup (or use --clone-method volume-copy)"
  log "Streaming read-only pg_basebackup from $SOURCE_CONTAINER into $CLONE_VOL (ZERO writes to source)..."
  docker exec -u postgres "$SOURCE_CONTAINER" \
    pg_basebackup -U postgres -X fetch -F tar --manifest-checksums=SHA256 -c fast -D - \
    | docker run --rm -i --network none --mount "$CLONE_MOUNT" --entrypoint sh "$IMAGE" -ec '
        cd "$PGDATA"
        test -z "$(ls -A)"
        tar -xf -
        chown -R postgres:postgres .
        chmod 700 .'
  if [[ "$VERIFY_BACKUP" -eq 1 ]]; then
    log "Verifying backup checksums with pg_verifybackup..."
    docker run --rm --network none --mount "$CLONE_MOUNT" --user postgres --entrypoint pg_verifybackup "$IMAGE" -e /var/lib/postgresql/data
  fi
else
  if [[ "$SRC_RUNNING" == "true" && "$ALLOW_ONLINE_VOLUME_COPY" -ne 1 ]]; then
    die "Source container is running; use default --clone-method basebackup for online-consistent clones (or pass --allow-online-volume-copy)"
  fi
  SRC_VOL="$(docker inspect --format '{{range .Mounts}}{{if eq .Destination "/var/lib/postgresql/data"}}{{.Name}}{{end}}{{end}}' "$SOURCE_CONTAINER")"
  [[ -n "$SRC_VOL" ]] || die "Could not determine named PGDATA volume for $SOURCE_CONTAINER"
  log "Copying volume $SRC_VOL (:ro) into disposable volume $CLONE_VOL..."
  docker run --rm --network none \
    --mount "type=volume,src=$SRC_VOL,dst=/src,readonly" \
    --mount "type=volume,src=$CLONE_VOL,dst=/dst,volume-nocopy" \
    --entrypoint sh "$IMAGE" -ec '
      cp -a /src/. /dst/
      rm -f /dst/postmaster.pid
      chown -R postgres:postgres /dst
      chmod 700 /dst'
fi

log "Starting disposable PG16 clone $CLONE_NAME on 127.0.0.1:${PORT} (memory=${PG_MEMORY})..."
docker run -d \
  --name "$CLONE_NAME" \
  --memory="$PG_MEMORY" \
  --memory-swap="$PG_MEMORY" \
  -p "127.0.0.1:${PORT}:5432" \
  --mount "$CLONE_MOUNT" \
  "$IMAGE" \
  postgres \
  -c shared_buffers=256MB \
  -c effective_cache_size=1GB \
  -c work_mem=8MB \
  -c maintenance_work_mem=64MB \
  -c max_connections=100 \
  -c random_page_cost=1.1 \
  -c "log_line_prefix=%m [%p] %e " \
  -c log_lock_waits=on \
  -c deadlock_timeout=50ms \
  "${PG_EXTRA_FLAGS[@]}" >/dev/null

log "Waiting for disposable clone recovery & readiness..."
READY=0
for _ in $(seq 1 240); do
  [[ "$(docker inspect -f '{{.State.Running}}' "$CLONE_NAME")" == "true" ]] || {
    docker logs --tail 40 "$CLONE_NAME" >&2 || true
    die "Clone container $CLONE_NAME exited prematurely"
  }
  if docker exec "$CLONE_NAME" psql -U postgres -XAtqc 'select not pg_is_in_recovery()' 2>/dev/null | grep -qx t; then
    READY=1
    break
  fi
  sleep 0.5
done
[[ "$READY" -eq 1 ]] || die "Timed out waiting for clone $CLONE_NAME recovery"

# Set fresh ephemeral password strictly inside the disposable clone
docker exec "$CLONE_NAME" psql -U postgres -v ON_ERROR_STOP=1 -Xqc "alter user postgres with password '${CLONE_PASS}';" >/dev/null

# Auto-detect the application database name inside the clone
DB_NAME="$(docker exec "$CLONE_NAME" psql -U postgres -XAtqc "select datname from pg_database where datname not in ('postgres','template0','template1') order by datname limit 1")"
[[ -n "$DB_NAME" ]] || die "No application database found inside cloned cluster"

# Ensure engine_reader role exists on the clone (no-op if already present)
docker exec "$CLONE_NAME" psql -U postgres -d "$DB_NAME" -Xqc "do \$\$ begin if not exists (select 1 from pg_roles where rolname='engine_reader') then create role engine_reader nologin; end if; end \$\$;" >/dev/null

CLONE_DSN="postgres://postgres:${CLONE_PASS}@127.0.0.1:${PORT}/${DB_NAME}"
log "Disposable clone ready: container=$CLONE_NAME db=$DB_NAME port=$PORT"

if [[ -n "$UPGRADE_CMD" ]]; then
  log "Running --upgrade-cmd against disposable clone..."
  STOKE_ENGINE_DSN="$CLONE_DSN" bash -lc "$UPGRADE_CMD"
fi

log "Running bench-mixed-load.ts --no-seed (scenario=$SCENARIO, duration=${DUR}s) -> $OUT"
bun scripts/bench-mixed-load.ts \
  --dsn "$CLONE_DSN" \
  --container "$CLONE_NAME" \
  --no-seed \
  --scenario "$SCENARIO" \
  --duration "$DUR" \
  --sse "$SSE" \
  --ws "$WS" \
  --slow-sse "$SLOW_SSE" \
  --slow-pdf "$SLOW_PDF" \
  --soak \
  --json "$OUT" \
  "${EXTRA_BENCH_ARGS[@]}"

log "Benchmark complete! Structured JSON report saved to: $OUT"
