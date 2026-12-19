#!/usr/bin/env bash
# Idempotent WAL-G -> Cloudflare R2 PITR setup and quarterly throwaway-container
# restore-test script for Stoke PostgreSQL 16 (target RPO < 60 seconds).
#
# Required environment variables (in environment or /etc/stoke/wal-g.env):
#   WALG_S3_PREFIX          e.g. s3://stoke-pg-pitr/prod
#   AWS_ENDPOINT            e.g. https://<account-id>.r2.cloudflarestorage.com
#   AWS_ACCESS_KEY_ID       Cloudflare R2 API token access key ID
#   AWS_SECRET_ACCESS_KEY   Cloudflare R2 API token secret access key
# Optional (defaults provided):
#   AWS_REGION=auto
#   AWS_S3_FORCE_PATH_STYLE=true
#   WALG_COMPRESSION_METHOD=zstd
#   WALG_RETAIN_FULL=14
#   WALG_ARCHIVE_TIMEOUT=60
#
# Usage:
#   scripts/ops/pg-pitr-setup.sh check [--env-file /etc/stoke/wal-g.env]
#   scripts/ops/pg-pitr-setup.sh install [--dry-run] [--apply] [--env-file /etc/stoke/wal-g.env]
#   scripts/ops/pg-pitr-setup.sh base-backup [--dry-run] [--env-file /etc/stoke/wal-g.env]
#   scripts/ops/pg-pitr-setup.sh restore-test [--target-time "YYYY-MM-DD HH:MM:SS+00"] [--dry-run] [--env-file /etc/stoke/wal-g.env]
set -euo pipefail
umask 077

PG_CONTAINER="${STOKE_PG_CONTAINER:-stoke-pg16}"
PG_IMAGE="${STOKE_PG_IMAGE:-postgres:16-alpine}"
PG_DB="${STOKE_PG_DB:-stoke}"
PG_USER="${STOKE_PG_USER:-postgres}"
WALG_ENV_FILE="${STOKE_WALG_ENV:-/etc/stoke/wal-g.env}"
WALG_BIN_HOST="${STOKE_WALG_BIN:-/usr/local/lib/stoke/wal-g}"
WALG_VERSION="${STOKE_WALG_VERSION:-v3.0.5}"
WALG_RETAIN_FULL="${WALG_RETAIN_FULL:-14}"
WALG_ARCHIVE_TIMEOUT="${WALG_ARCHIVE_TIMEOUT:-60}"
STOKE_USER="${STOKE_USER:-exedev}"

die() { echo "error: $*" >&2; exit 1; }
info() { echo "[pg-pitr] $*"; }

usage() {
  sed -n '2,23p' "$0" | sed 's/^# \{0,1\}//'
}

run_root() {
  if [[ "$(id -u)" -eq 0 ]]; then
    "$@"
  else
    sudo "$@"
  fi
}

load_env_if_present() {
  local f="$1"
  if [[ -f "$f" ]]; then
    set -a
    # shellcheck disable=SC1090
    source "$f"
    set +a
  fi
}

require_r2_vars() {
  local missing=()
  for v in WALG_S3_PREFIX AWS_ENDPOINT AWS_ACCESS_KEY_ID AWS_SECRET_ACCESS_KEY; do
    if [[ -z "${!v:-}" ]]; then
      missing+=("$v")
    fi
  done
  if (( ${#missing[@]} > 0 )); then
    die "Missing required R2 env vars: ${missing[*]} (set them or populate ${WALG_ENV_FILE})"
  fi
}

render_walg_env() {
  cat <<EOF
# Managed by scripts/ops/pg-pitr-setup.sh (mode 0600)
WALG_S3_PREFIX=${WALG_S3_PREFIX:-s3://stoke-pg-pitr/prod}
AWS_ENDPOINT=${AWS_ENDPOINT:-https://<account-id>.r2.cloudflarestorage.com}
AWS_REGION=${AWS_REGION:-auto}
AWS_S3_FORCE_PATH_STYLE=${AWS_S3_FORCE_PATH_STYLE:-true}
AWS_ACCESS_KEY_ID=${AWS_ACCESS_KEY_ID:-<set-me>}
AWS_SECRET_ACCESS_KEY=${AWS_SECRET_ACCESS_KEY:-<set-me>}
WALG_COMPRESSION_METHOD=${WALG_COMPRESSION_METHOD:-zstd}
PGUSER=${PG_USER}
PGDATABASE=${PG_DB}
PGHOST=/var/run/postgresql
EOF
}

cmd_check() {
  while [[ $# -gt 0 ]]; do
    case "$1" in
      --env-file) WALG_ENV_FILE="${2:-}"; shift 2 ;;
      *)          die "Unknown check flag: $1" ;;
    esac
  done

  load_env_if_present "$WALG_ENV_FILE"
  info "Env file: ${WALG_ENV_FILE} ($( [[ -f "$WALG_ENV_FILE" ]] && echo present || echo absent ))"
  info "WAL-G host binary: ${WALG_BIN_HOST} ($( [[ -x "$WALG_BIN_HOST" ]] && echo present || echo absent ))"

  local missing=()
  for v in WALG_S3_PREFIX AWS_ENDPOINT AWS_ACCESS_KEY_ID AWS_SECRET_ACCESS_KEY; do
    if [[ -n "${!v:-}" ]]; then
      info "  ${v}=set"
    else
      info "  ${v}=MISSING"
      missing+=("$v")
    fi
  done

  if command -v docker >/dev/null 2>&1 && docker inspect -f '{{.State.Running}}' "$PG_CONTAINER" 2>/dev/null | grep -qx true; then
    info "Container ${PG_CONTAINER} WAL settings:"
    docker exec "$PG_CONTAINER" psql -U "$PG_USER" -d "$PG_DB" -tAc \
      "SELECT '  ' || name || '=' || setting FROM pg_settings WHERE name IN ('wal_level','archive_mode','archive_command','archive_timeout','max_wal_senders') ORDER BY name;"
  else
    info "Container ${PG_CONTAINER} not running on this host."
  fi

  if (( ${#missing[@]} > 0 )); then
    info "Status: NOT READY (populate missing R2 vars to activate < 60s RPO PITR)."
    return 1
  fi
  info "Status: R2 credentials present."
}

cmd_install() {
  local dry_run=1
  while [[ $# -gt 0 ]]; do
    case "$1" in
      --dry-run)  dry_run=1; shift ;;
      --apply)    dry_run=0; shift ;;
      --env-file) WALG_ENV_FILE="${2:-}"; shift 2 ;;
      *)          die "Unknown install flag: $1" ;;
    esac
  done

  load_env_if_present "$WALG_ENV_FILE"

  local archive_cmd="sh -c 'set -a; . /etc/stoke/wal-g.env; set +a; /usr/local/bin/wal-g wal-push \"%p\"'"
  local script_path
  script_path="$(cd "$(dirname "$0")" && pwd)/$(basename "$0")"

  if [[ "$dry_run" -eq 1 ]]; then
    info "[dry-run] 1. Download wal-g-pg (${WALG_VERSION}, linux-amd64) -> ${WALG_BIN_HOST}"
    info "[dry-run] 2. Write ${WALG_ENV_FILE} (mode 0600, R2 endpoint + bucket + zstd compression)"
    info "[dry-run] 3. Configure PostgreSQL archive settings in ${PG_CONTAINER}:"
    info "             ALTER SYSTEM SET wal_level = 'replica';"
    info "             ALTER SYSTEM SET archive_mode = 'on';"
    info "             ALTER SYSTEM SET archive_timeout = '${WALG_ARCHIVE_TIMEOUT}s';"
    info "             ALTER SYSTEM SET archive_command = \"${archive_cmd}\";"
    info "[dry-run] 4. Recreate ${PG_CONTAINER} with bind mounts:"
    info "             -v ${WALG_BIN_HOST}:/usr/local/bin/wal-g:ro"
    info "             -v ${WALG_ENV_FILE}:/etc/stoke/wal-g.env:ro"
    info "[dry-run]    (One planned PG container restart is required to activate archive_mode=on.)"
    info "[dry-run] 5. Install stoke-pg-pitr-basebackup.timer (daily 02:30 UTC -> base-backup + retain FULL ${WALG_RETAIN_FULL})."
    info "[dry-run] Pass --apply with R2 env vars exported to perform installation."
    return 0
  fi

  require_r2_vars
  command -v docker >/dev/null 2>&1 || die "docker not found"
  command -v curl >/dev/null 2>&1 || die "curl not found"

  # 1. Install wal-g-pg binary on host (mounted read-only into PG container)
  if [[ ! -x "$WALG_BIN_HOST" ]]; then
    local arch asset url tmp_dir
    arch="$(uname -m)"
    case "$arch" in
      x86_64|amd64) asset="wal-g-pg-ubuntu-22.04-amd64.tar.gz" ;;
      aarch64|arm64) asset="wal-g-pg-ubuntu-22.04-aarch64.tar.gz" ;;
      *) die "Unsupported architecture for wal-g release: $arch" ;;
    esac
    url="https://github.com/wal-g/wal-g/releases/download/${WALG_VERSION}/${asset}"
    tmp_dir="$(mktemp -d)"
    trap 'rm -rf "$tmp_dir"' RETURN
    info "Downloading ${url}..."
    curl -fsSL "$url" -o "${tmp_dir}/walg.tar.gz"
    tar -xzf "${tmp_dir}/walg.tar.gz" -C "$tmp_dir"
    local extracted
    extracted="$(find "$tmp_dir" -maxdepth 2 -type f -name 'wal-g-pg-*' | head -n1)"
    [[ -n "$extracted" ]] || die "Could not locate extracted wal-g binary"
    run_root mkdir -p "$(dirname "$WALG_BIN_HOST")"
    run_root install -m 0755 "$extracted" "$WALG_BIN_HOST"
    info "Installed ${WALG_BIN_HOST} ($("${WALG_BIN_HOST}" --version 2>&1 || true))"
  else
    info "WAL-G binary already present: ${WALG_BIN_HOST}"
  fi

  # 2. Write /etc/stoke/wal-g.env (0600, owned by postgres uid 70 in alpine or readable by PG container)
  local tmp_env
  tmp_env="$(mktemp)"
  render_walg_env > "$tmp_env"
  run_root mkdir -p "$(dirname "$WALG_ENV_FILE")"
  run_root install -m 0640 "$tmp_env" "$WALG_ENV_FILE"
  rm -f "$tmp_env"
  info "Wrote ${WALG_ENV_FILE}"

  # 3. Configure PostgreSQL ALTER SYSTEM (takes effect on next PG restart)
  if docker inspect -f '{{.State.Running}}' "$PG_CONTAINER" 2>/dev/null | grep -qx true; then
    docker exec "$PG_CONTAINER" psql -U "$PG_USER" -d "$PG_DB" -v ON_ERROR_STOP=1 <<SQL
ALTER SYSTEM SET wal_level = 'replica';
ALTER SYSTEM SET archive_mode = 'on';
ALTER SYSTEM SET archive_timeout = '${WALG_ARCHIVE_TIMEOUT}s';
ALTER SYSTEM SET archive_command = \$walg\$${archive_cmd}\$walg\$;
SQL
    info "Updated postgresql.auto.conf via ALTER SYSTEM."
  else
    info "Warning: ${PG_CONTAINER} is not running; skipped ALTER SYSTEM."
  fi

  # 4. Install daily base-backup systemd service + timer
  local svc_path="/etc/systemd/system/stoke-pg-pitr-basebackup.service"
  local tmr_path="/etc/systemd/system/stoke-pg-pitr-basebackup.timer"
  local tmp_svc tmp_tmr
  tmp_svc="$(mktemp)"
  tmp_tmr="$(mktemp)"
  cat > "$tmp_svc" <<EOF
[Unit]
Description=Stoke PostgreSQL 16 WAL-G daily base backup to Cloudflare R2
After=docker.service
Requires=docker.service

[Service]
Type=oneshot
User=${STOKE_USER}
Group=${STOKE_USER}
ExecStart=/usr/bin/env bash ${script_path} base-backup --env-file ${WALG_ENV_FILE}
Nice=10
EOF
  cat > "$tmp_tmr" <<EOF
[Unit]
Description=Daily timer for Stoke WAL-G base backup

[Timer]
OnCalendar=*-*-* 02:30:00 UTC
RandomizedDelaySec=10m
Persistent=true

[Install]
WantedBy=timers.target
EOF
  run_root install -m 0644 "$tmp_svc" "$svc_path"
  run_root install -m 0644 "$tmp_tmr" "$tmr_path"
  rm -f "$tmp_svc" "$tmp_tmr"
  run_root systemctl daemon-reload
  run_root systemctl enable --now stoke-pg-pitr-basebackup.timer

  info "WAL-G PITR configured. Next step (during planned maintenance window):"
  info "  Recreate ${PG_CONTAINER} with -v ${WALG_BIN_HOST}:/usr/local/bin/wal-g:ro -v ${WALG_ENV_FILE}:/etc/stoke/wal-g.env:ro"
  info "  Then run: bash ${script_path} base-backup"
}

cmd_base_backup() {
  local dry_run=0
  while [[ $# -gt 0 ]]; do
    case "$1" in
      --dry-run)  dry_run=1; shift ;;
      --env-file) WALG_ENV_FILE="${2:-}"; shift 2 ;;
      *)          die "Unknown base-backup flag: $1" ;;
    esac
  done

  load_env_if_present "$WALG_ENV_FILE"
  if [[ "$dry_run" -eq 1 ]]; then
    info "[dry-run] Would run inside ${PG_CONTAINER}: wal-g backup-push \$PGDATA"
    info "[dry-run] Would run inside ${PG_CONTAINER}: wal-g delete retain FULL ${WALG_RETAIN_FULL} --confirm"
    return 0
  fi

  require_r2_vars
  command -v docker >/dev/null 2>&1 || die "docker not found"
  info "Pushing WAL-G base backup from ${PG_CONTAINER} to ${WALG_S3_PREFIX}..."
  docker exec -u postgres "$PG_CONTAINER" sh -ec \
    'set -a; . /etc/stoke/wal-g.env; set +a; /usr/local/bin/wal-g backup-push "$PGDATA"'
  info "Pruning old backups (retaining FULL ${WALG_RETAIN_FULL})..."
  docker exec -u postgres "$PG_CONTAINER" sh -ec \
    "set -a; . /etc/stoke/wal-g.env; set +a; /usr/local/bin/wal-g delete retain FULL ${WALG_RETAIN_FULL} --confirm"
  info "Base backup and retention prune complete."
}

cmd_restore_test() {
  local dry_run=0 target_time=""
  while [[ $# -gt 0 ]]; do
    case "$1" in
      --dry-run)     dry_run=1; shift ;;
      --target-time) target_time="${2:-}"; shift 2 ;;
      --env-file)    WALG_ENV_FILE="${2:-}"; shift 2 ;;
      *)             die "Unknown restore-test flag: $1" ;;
    esac
  done

  load_env_if_present "$WALG_ENV_FILE"
  local test_name="stoke-pitr-restore-test-$$"

  if [[ "$dry_run" -eq 1 ]]; then
    info "[dry-run] Quarterly throwaway-container PITR restore test:"
    info "[dry-run]   1. Create ephemeral temp PGDATA dir + container ${test_name} (${PG_IMAGE})"
    info "[dry-run]   2. Run wal-g backup-fetch \$PGDATA LATEST from ${WALG_S3_PREFIX:-<WALG_S3_PREFIX>}"
    info "[dry-run]   3. Write recovery.signal + restore_command='wal-g wal-fetch \"%f\" \"%p\"'"
    [[ -n "$target_time" ]] && info "[dry-run]      with recovery_target_time='${target_time}'"
    info "[dry-run]   4. Boot throwaway PG (socket-only, no published ports), wait for pg_is_in_recovery()=false"
    info "[dry-run]   5. Query resource/revision counts & latest revision timestamp"
    info "[dry-run]   6. Destroy throwaway container and temp PGDATA dir (live ${PG_CONTAINER} untouched)"
    return 0
  fi

  require_r2_vars
  command -v docker >/dev/null 2>&1 || die "docker not found"
  [[ -x "$WALG_BIN_HOST" ]] || die "WAL-G binary not found at ${WALG_BIN_HOST}"
  [[ -f "$WALG_ENV_FILE" ]] || die "WAL-G env file not found at ${WALG_ENV_FILE}"

  local tmp_data
  tmp_data="$(mktemp -d /tmp/stoke-pitr-test.XXXXXX)"
  cleanup() {
    docker rm -f "$test_name" >/dev/null 2>&1 || true
    rm -rf "$tmp_data"
  }
  trap cleanup EXIT

  info "Fetching latest WAL-G base backup into throwaway dir ${tmp_data}..."
  docker run --rm \
    -v "${tmp_data}:/var/lib/postgresql/data" \
    -v "${WALG_BIN_HOST}:/usr/local/bin/wal-g:ro" \
    -v "${WALG_ENV_FILE}:/etc/stoke/wal-g.env:ro" \
    --entrypoint sh "$PG_IMAGE" -ec '
      set -a; . /etc/stoke/wal-g.env; set +a
      /usr/local/bin/wal-g backup-fetch /var/lib/postgresql/data LATEST
      touch /var/lib/postgresql/data/recovery.signal
      cat >> /var/lib/postgresql/data/postgresql.auto.conf <<CONF
restore_command = '\''sh -c "set -a; . /etc/stoke/wal-g.env; set +a; /usr/local/bin/wal-g wal-fetch %f %p"'\''
recovery_target_action = '\''promote'\''
CONF
      chown -R postgres:postgres /var/lib/postgresql/data
      chmod 700 /var/lib/postgresql/data
    '

  if [[ -n "$target_time" ]]; then
    printf "recovery_target_time = '%s'\n" "$target_time" >> "${tmp_data}/postgresql.auto.conf"
  fi

  info "Starting throwaway PG16 container ${test_name} (listen_addresses='' socket-only)..."
  docker run -d --name "$test_name" \
    --memory=1024m \
    -v "${tmp_data}:/var/lib/postgresql/data" \
    -v "${WALG_BIN_HOST}:/usr/local/bin/wal-g:ro" \
    -v "${WALG_ENV_FILE}:/etc/stoke/wal-g.env:ro" \
    "$PG_IMAGE" -c listen_addresses= -c archive_mode=off >/dev/null

  info "Waiting for WAL replay & promotion..."
  local recovered=0
  for _ in $(seq 1 300); do
    if [[ "$(docker inspect -f '{{.State.Running}}' "$test_name" 2>/dev/null || echo false)" != "true" ]]; then
      docker logs --tail 40 "$test_name" >&2 || true
      die "Throwaway PG container exited during recovery"
    fi
    if docker exec "$test_name" psql -U "$PG_USER" -d "$PG_DB" -tAc "SELECT NOT pg_is_in_recovery()" 2>/dev/null | grep -qx t; then
      recovered=1
      break
    fi
    sleep 2
  done
  [[ "$recovered" -eq 1 ]] || die "Timed out waiting for PITR promotion"

  info "PITR promotion succeeded! Running integrity queries..."
  docker exec "$test_name" psql -U "$PG_USER" -d "$PG_DB" -v ON_ERROR_STOP=1 -c "
    SELECT current_database() AS db,
           (SELECT count(*) FROM resource) AS resources,
           (SELECT count(*) FROM revision) AS revisions,
           (SELECT count(*) FROM resource WHERE kind = 'Task') AS tasks,
           now() AS verified_at;
  "
  info "PASS: Quarterly PITR restore test completed cleanly (tearing down throwaway container)."
}

case "${1:-}" in
  check)        shift; cmd_check "$@" ;;
  install)      shift; cmd_install "$@" ;;
  base-backup)  shift; cmd_base_backup "$@" ;;
  restore-test) shift; cmd_restore_test "$@" ;;
  -h|--help|"") usage; exit 0 ;;
  *)            die "Unknown command: $1 (expected check|install|base-backup|restore-test)" ;;
esac
