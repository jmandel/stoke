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
#   STOKE_WALG_SHA256       Required SHA-256 hex digest when downloading WAL-G tarball
#   STOKE_WALG_URL          Optional override URL for a musl/static wal-g tarball
#   STOKE_PG_UID=70         UID of postgres user inside PG container (70 on Alpine, 999 on Debian)
#   STOKE_PG_GID=70         GID of postgres user inside PG container
#
# Note on libc compatibility:
#   postgres:16-alpine uses musl libc, while upstream wal-g-pg-ubuntu-22.04-* releases
#   are dynamically linked against glibc. Use a musl/static wal-g binary (pre-installed at
#   STOKE_WALG_BIN or via STOKE_WALG_URL + STOKE_WALG_SHA256) or switch STOKE_PG_IMAGE
#   to postgres:16-bookworm (with STOKE_PG_UID=999 STOKE_PG_GID=999). `install` verifies
#   `wal-g --version` inside STOKE_PG_IMAGE before enabling archive_mode=on.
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
PG_UID="${STOKE_PG_UID:-70}"
PG_GID="${STOKE_PG_GID:-70}"
WALG_ENV_FILE="${STOKE_WALG_ENV:-/etc/stoke/wal-g.env}"
WALG_BIN_HOST="${STOKE_WALG_BIN:-/usr/local/lib/stoke/wal-g}"
WALG_VERSION="${STOKE_WALG_VERSION:-v3.0.5}"
WALG_URL="${STOKE_WALG_URL:-}"
WALG_SHA256="${STOKE_WALG_SHA256:-}"
WALG_RETAIN_FULL="${WALG_RETAIN_FULL:-14}"
WALG_ARCHIVE_TIMEOUT="${WALG_ARCHIVE_TIMEOUT:-60}"
STOKE_USER="${STOKE_USER:-exedev}"

# Script-level cleanup state (safe under `set -u` in EXIT traps)
INSTALL_TMP_DIR=""
RESTORE_TEST_CONTAINER=""
RESTORE_TEST_TMP_DATA=""

die() { echo "error: $*" >&2; exit 1; }
info() { echo "[pg-pitr] $*"; }

usage() {
  sed -n '2,32p' "$0" | sed 's/^# \{0,1\}//'
}

run_root() {
  if [[ "$(id -u)" -eq 0 ]]; then
    "$@"
  else
    sudo "$@"
  fi
}

cleanup_install_tmp() {
  if [[ -n "${INSTALL_TMP_DIR:-}" && -d "$INSTALL_TMP_DIR" ]]; then
    rm -rf "$INSTALL_TMP_DIR"
    INSTALL_TMP_DIR=""
  fi
}

cleanup_restore_test() {
  if [[ -n "${RESTORE_TEST_CONTAINER:-}" ]]; then
    docker rm -f "$RESTORE_TEST_CONTAINER" >/dev/null 2>&1 || true
    RESTORE_TEST_CONTAINER=""
  fi
  if [[ -n "${RESTORE_TEST_TMP_DATA:-}" && -d "$RESTORE_TEST_TMP_DATA" ]]; then
    if ! rm -rf "$RESTORE_TEST_TMP_DATA" 2>/dev/null; then
      # Files created inside the container are owned by postgres (uid 70); clear via container.
      docker run --rm -v "${RESTORE_TEST_TMP_DATA}:/cleanup" --entrypoint sh "$PG_IMAGE" \
        -c 'rm -rf /cleanup/* /cleanup/.[!.]* /cleanup/..?*' >/dev/null 2>&1 || true
      rm -rf "$RESTORE_TEST_TMP_DATA" 2>/dev/null || true
    fi
    RESTORE_TEST_TMP_DATA=""
  fi
}

load_env_if_present() {
  local f="$1"
  if [[ -f "$f" && -r "$f" ]]; then
    set -a
    # shellcheck disable=SC1090
    source "$f"
    set +a
  fi
}

verify_walg_in_image() {
  local bin_path="$1"
  info "Verifying WAL-G binary compatibility inside ${PG_IMAGE}..."
  local ver
  if ! ver="$(docker run --rm --entrypoint /usr/local/bin/wal-g \
      -v "${bin_path}:/usr/local/bin/wal-g:ro" \
      "$PG_IMAGE" --version 2>&1)"; then
    die "WAL-G binary (${bin_path}) failed to execute inside ${PG_IMAGE} (likely glibc vs Alpine musl mismatch). Output: ${ver}. Provide a static/musl wal-g binary or use STOKE_PG_IMAGE=postgres:16-bookworm."
  fi
  info "WAL-G verified inside ${PG_IMAGE}: ${ver}"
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

sh_quote() {
  local val="$1"
  printf "'%s'" "${val//\'/\'\\\'\'}"
}

render_walg_env() {
  cat <<EOF
# Managed by scripts/ops/pg-pitr-setup.sh (owned by ${PG_UID}:${PG_GID}, mode 0400)
WALG_S3_PREFIX=$(sh_quote "${WALG_S3_PREFIX:-s3://stoke-pg-pitr/prod}")
AWS_ENDPOINT=$(sh_quote "${AWS_ENDPOINT:-https://<account-id>.r2.cloudflarestorage.com}")
AWS_REGION=$(sh_quote "${AWS_REGION:-auto}")
AWS_S3_FORCE_PATH_STYLE=$(sh_quote "${AWS_S3_FORCE_PATH_STYLE:-true}")
AWS_ACCESS_KEY_ID=$(sh_quote "${AWS_ACCESS_KEY_ID:-<set-me>}")
AWS_SECRET_ACCESS_KEY=$(sh_quote "${AWS_SECRET_ACCESS_KEY:-<set-me>}")
WALG_COMPRESSION_METHOD=$(sh_quote "${WALG_COMPRESSION_METHOD:-zstd}")
PGUSER=$(sh_quote "${PG_USER}")
PGDATABASE=$(sh_quote "${PG_DB}")
PGHOST='/var/run/postgresql'
EOF
}

validate_target_time() {
  local ts="$1"
  # 1. Strict lexical ISO-8601 / PostgreSQL timestamp check (prevents config injection).
  [[ "$ts" =~ ^([0-9]{4})-([0-9]{2})-([0-9]{2})(([[:space:]T])([0-9]{2}):([0-9]{2}):([0-9]{2})(\.[0-9]+)?(Z|([+-])([0-9]{2})(:?([0-9]{2}))?|[[:space:]]+[A-Za-z_/+0-9-]+)?)?$ ]] \
    || die "Invalid --target-time format: ${ts} (expected ISO/PostgreSQL timestamp, e.g. '2026-01-15 12:34:56+00')"

  local year="${BASH_REMATCH[1]}"
  local month="${BASH_REMATCH[2]}"
  local day="${BASH_REMATCH[3]}"
  local hour="${BASH_REMATCH[6]:-}"
  local minute="${BASH_REMATCH[7]:-}"
  local second="${BASH_REMATCH[8]:-}"
  local tz_hour="${BASH_REMATCH[12]:-}"
  local tz_min="${BASH_REMATCH[14]:-}"

  # 2. Numeric range checks (base-10 to avoid octal interpretation on 08/09).
  (( 10#$month >= 1 && 10#$month <= 12 )) || die "Invalid month in --target-time: ${ts}"
  (( 10#$day >= 1 && 10#$day <= 31 )) || die "Invalid day in --target-time: ${ts}"
  if [[ -n "$hour" ]]; then
    (( 10#$hour >= 0 && 10#$hour <= 23 )) || die "Invalid hour in --target-time: ${ts}"
    (( 10#$minute >= 0 && 10#$minute <= 59 )) || die "Invalid minute in --target-time: ${ts}"
    (( 10#$second >= 0 && 10#$second <= 59 )) || die "Invalid second in --target-time: ${ts}"
  fi
  if [[ -n "$tz_hour" ]]; then
    (( 10#$tz_hour >= 0 && 10#$tz_hour <= 14 )) || die "Invalid timezone offset hour in --target-time: ${ts}"
    if [[ -n "$tz_min" ]]; then
      (( 10#$tz_min >= 0 && 10#$tz_min <= 59 )) || die "Invalid timezone offset minute in --target-time: ${ts}"
    fi
  fi

  # 3. Semantic calendar + full timestamp validation via GNU date.
  local roundtrip_date
  roundtrip_date="$(date -u -d "${year}-${month}-${day}" '+%Y-%m-%d' 2>/dev/null || true)"
  [[ "$roundtrip_date" == "${year}-${month}-${day}" ]] \
    || die "Impossible calendar date in --target-time: ${ts}"
  date -u -d "$ts" >/dev/null 2>&1 \
    || die "Semantically invalid --target-time: ${ts}"
}

cmd_check() {
  while [[ $# -gt 0 ]]; do
    case "$1" in
      --env-file) WALG_ENV_FILE="${2:-}"; shift 2 ;;
      *)          die "Unknown check flag: $1" ;;
    esac
  done

  load_env_if_present "$WALG_ENV_FILE"
  info "Env file: ${WALG_ENV_FILE} ($( [[ -f "$WALG_ENV_FILE" ]] && echo present || echo absent ), readable_on_host=$( [[ -r "$WALG_ENV_FILE" ]] && echo yes || echo no ))"
  info "WAL-G host binary: ${WALG_BIN_HOST} ($( [[ -x "$WALG_BIN_HOST" ]] && echo present || echo absent ))"

  local pg_running=0
  if command -v docker >/dev/null 2>&1 && docker inspect -f '{{.State.Running}}' "$PG_CONTAINER" 2>/dev/null | grep -qx true; then
    pg_running=1
  fi

  local missing=()
  if [[ -f "$WALG_ENV_FILE" && ! -r "$WALG_ENV_FILE" && "$pg_running" -eq 1 ]]; then
    info "Checking R2 credentials inside ${PG_CONTAINER} as postgres (host file is mode 0400 for uid ${PG_UID}):"
    local container_status
    container_status="$(docker exec -u postgres "$PG_CONTAINER" sh -c '
      if [ ! -r /etc/stoke/wal-g.env ]; then
        echo "UNREADABLE"
        exit 0
      fi
      set -a; . /etc/stoke/wal-g.env; set +a
      for v in WALG_S3_PREFIX AWS_ENDPOINT AWS_ACCESS_KEY_ID AWS_SECRET_ACCESS_KEY; do
        eval "val=\${$v:-}"
        if [ -n "$val" ]; then
          echo "$v=set"
        else
          echo "$v=MISSING"
        fi
      done
    ' 2>/dev/null || echo "UNREADABLE")"
    if [[ "$container_status" == "UNREADABLE" ]]; then
      info "  /etc/stoke/wal-g.env is NOT mounted or NOT readable by postgres inside ${PG_CONTAINER}"
      missing=(WALG_S3_PREFIX AWS_ENDPOINT AWS_ACCESS_KEY_ID AWS_SECRET_ACCESS_KEY)
    else
      while IFS= read -r line; do
        [[ -z "$line" ]] && continue
        info "  ${line}"
        if [[ "$line" == *=MISSING ]]; then
          missing+=("${line%%=*}")
        fi
      done <<< "$container_status"
    fi
  else
    for v in WALG_S3_PREFIX AWS_ENDPOINT AWS_ACCESS_KEY_ID AWS_SECRET_ACCESS_KEY; do
      if [[ -n "${!v:-}" ]]; then
        info "  ${v}=set"
      else
        info "  ${v}=MISSING"
        missing+=("$v")
      fi
    done
  fi

  if [[ "$pg_running" -eq 1 ]]; then
    info "Container ${PG_CONTAINER} WAL settings:"
    docker exec "$PG_CONTAINER" psql -U "$PG_USER" -d "$PG_DB" -tAc \
      "SELECT '  ' || name || '=' || setting || CASE WHEN pending_restart THEN ' (pending_restart)' ELSE '' END FROM pg_settings WHERE name IN ('wal_level','archive_mode','archive_command','archive_timeout','max_wal_senders') ORDER BY name;"
    if docker exec "$PG_CONTAINER" test -x /usr/local/bin/wal-g 2>/dev/null; then
      local cver
      if cver="$(docker exec -u postgres "$PG_CONTAINER" /usr/local/bin/wal-g --version 2>&1)"; then
        info "Container WAL-G: ${cver}"
      else
        info "Container WAL-G: FAILED to execute (${cver})"
      fi
    else
      info "Container WAL-G: not mounted at /usr/local/bin/wal-g"
    fi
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
    info "[dry-run] 1. Verify/download wal-g-pg (${WALG_VERSION}) with SHA-256 verification (STOKE_WALG_SHA256) -> ${WALG_BIN_HOST}"
    info "[dry-run]    Verify \`wal-g --version\` executes inside ${PG_IMAGE} (catches glibc vs Alpine musl mismatch)."
    info "[dry-run] 2. Create $(dirname "$WALG_ENV_FILE") (mode 0755) and write ${WALG_ENV_FILE} (owner ${PG_UID}:${PG_GID}, mode 0400)"
    info "[dry-run] 3. Configure PostgreSQL archive settings in ${PG_CONTAINER} via \`docker exec -i\` + verify pg_file_settings:"
    info "             ALTER SYSTEM SET wal_level = 'replica';"
    info "             ALTER SYSTEM SET archive_timeout = '${WALG_ARCHIVE_TIMEOUT}s';"
    info "             ALTER SYSTEM SET archive_command = \"${archive_cmd}\";"
    info "             (ALTER SYSTEM SET archive_mode = 'on' is ONLY persisted once ${PG_CONTAINER} has both WAL-G mounts and container-side R2 connectivity passes.)"
    info "[dry-run] 4. Recreate ${PG_CONTAINER} with bind mounts:"
    info "             -v ${WALG_BIN_HOST}:/usr/local/bin/wal-g:ro"
    info "             -v ${WALG_ENV_FILE}:/etc/stoke/wal-g.env:ro"
    info "[dry-run]    Then re-run \`install --apply\` (or flip archive_mode='on') and restart ${PG_CONTAINER} once to activate archiving."
    info "[dry-run] 5. Install stoke-pg-pitr-basebackup.timer (daily 02:30 UTC -> base-backup + retain FULL ${WALG_RETAIN_FULL})."
    info "[dry-run] Pass --apply with R2 env vars (and STOKE_WALG_SHA256 if downloading) to perform installation."
    return 0
  fi

  require_r2_vars
  command -v docker >/dev/null 2>&1 || die "docker not found"
  command -v curl >/dev/null 2>&1 || die "curl not found"
  command -v sha256sum >/dev/null 2>&1 || die "sha256sum not found"

  # 1. Install wal-g-pg binary on host (mounted read-only into PG container)
  if [[ ! -x "$WALG_BIN_HOST" ]]; then
    [[ -n "$WALG_SHA256" ]] || die "Refusing unverified download: set STOKE_WALG_SHA256=<expected-tarball-sha256> (or pre-install a verified musl/static wal-g binary at ${WALG_BIN_HOST})."
    [[ "$WALG_SHA256" =~ ^[0-9a-fA-F]{64}$ ]] || die "Invalid STOKE_WALG_SHA256 format (expected 64 hex chars): ${WALG_SHA256}"

    local arch asset url
    if [[ -n "$WALG_URL" ]]; then
      url="$WALG_URL"
    else
      arch="$(uname -m)"
      case "$arch" in
        x86_64|amd64) asset="wal-g-pg-ubuntu-22.04-amd64.tar.gz" ;;
        aarch64|arm64) asset="wal-g-pg-ubuntu-22.04-aarch64.tar.gz" ;;
        *) die "Unsupported architecture for wal-g release: $arch" ;;
      esac
      if [[ "$PG_IMAGE" == *alpine* ]]; then
        info "Warning: ${PG_IMAGE} uses musl libc; upstream ${asset} is glibc-linked and may fail inside Alpine unless STOKE_WALG_URL points to a musl/static build or STOKE_PG_IMAGE is Debian-based."
      fi
      url="https://github.com/wal-g/wal-g/releases/download/${WALG_VERSION}/${asset}"
    fi

    INSTALL_TMP_DIR="$(mktemp -d)"
    trap cleanup_install_tmp EXIT
    info "Downloading ${url}..."
    curl -fsSL "$url" -o "${INSTALL_TMP_DIR}/walg.tar.gz"

    info "Verifying SHA-256 digest of downloaded WAL-G archive..."
    if ! printf '%s  %s\n' "$WALG_SHA256" "${INSTALL_TMP_DIR}/walg.tar.gz" | sha256sum --check --status; then
      local actual_sha
      actual_sha="$(sha256sum "${INSTALL_TMP_DIR}/walg.tar.gz" | awk '{print $1}')"
      die "SHA-256 mismatch for ${url}: expected ${WALG_SHA256}, got ${actual_sha}"
    fi
    info "SHA-256 verified."

    tar -xzf "${INSTALL_TMP_DIR}/walg.tar.gz" -C "$INSTALL_TMP_DIR"
    local extracted
    extracted="$(find "$INSTALL_TMP_DIR" -maxdepth 2 -type f \( -name 'wal-g-pg-*' -o -name 'wal-g' \) | head -n1)"
    [[ -n "$extracted" ]] || die "Could not locate extracted wal-g binary"
    chmod 0755 "$extracted"

    # Verify the binary actually executes inside PG_IMAGE (catches glibc-on-musl) BEFORE installing.
    verify_walg_in_image "$extracted"

    run_root install -d -m 0755 "$(dirname "$WALG_BIN_HOST")"
    run_root install -m 0755 "$extracted" "$WALG_BIN_HOST"
    cleanup_install_tmp
    trap - EXIT
    info "Installed ${WALG_BIN_HOST}"
  else
    info "WAL-G binary already present: ${WALG_BIN_HOST}"
    verify_walg_in_image "$WALG_BIN_HOST"
  fi

  # 2. Write /etc/stoke/wal-g.env (dir 0755, file owned by postgres uid:gid mode 0400)
  local tmp_env
  tmp_env="$(mktemp)"
  render_walg_env > "$tmp_env"
  run_root install -d -m 0755 "$(dirname "$WALG_ENV_FILE")"
  run_root install -o "$PG_UID" -g "$PG_GID" -m 0400 "$tmp_env" "$WALG_ENV_FILE"
  rm -f "$tmp_env"
  info "Wrote ${WALG_ENV_FILE} (owner ${PG_UID}:${PG_GID}, mode 0400)"

  # 3. Configure PostgreSQL ALTER SYSTEM (only persist archive_mode=on when WAL-G mounts + R2 access are verified inside the container)
  local archive_mode_enabled=0
  if docker inspect -f '{{.State.Running}}' "$PG_CONTAINER" 2>/dev/null | grep -qx true; then
    local container_walg_ready=0
    if docker exec -u postgres "$PG_CONTAINER" sh -ec '
      test -x /usr/local/bin/wal-g && test -r /etc/stoke/wal-g.env \
        && set -a && . /etc/stoke/wal-g.env && set +a \
        && /usr/local/bin/wal-g --version >/dev/null \
        && /usr/local/bin/wal-g st ls >/dev/null
    ' >/dev/null 2>&1; then
      container_walg_ready=1
    fi

    if [[ "$container_walg_ready" -eq 1 ]]; then
      docker exec -i "$PG_CONTAINER" psql -U "$PG_USER" -d "$PG_DB" -v ON_ERROR_STOP=1 <<SQL
ALTER SYSTEM SET wal_level = 'replica';
ALTER SYSTEM SET archive_mode = 'on';
ALTER SYSTEM SET archive_timeout = '${WALG_ARCHIVE_TIMEOUT}s';
ALTER SYSTEM SET archive_command = \$walg\$${archive_cmd}\$walg\$;
SQL
      local configured_count
      configured_count="$(docker exec "$PG_CONTAINER" psql -U "$PG_USER" -d "$PG_DB" -tAc \
        "SELECT count(*) FROM pg_file_settings WHERE sourcefile LIKE '%postgresql.auto.conf' AND error IS NULL AND name IN ('wal_level','archive_mode','archive_timeout','archive_command');")"
      [[ "$configured_count" == "4" ]] || die "ALTER SYSTEM verification failed: expected 4 valid entries in pg_file_settings, found ${configured_count:-0}"
      archive_mode_enabled=1
      info "Verified container-side WAL-G mounts + R2 access and persisted 4/4 ALTER SYSTEM settings (including archive_mode=on):"
    else
      docker exec -i "$PG_CONTAINER" psql -U "$PG_USER" -d "$PG_DB" -v ON_ERROR_STOP=1 <<SQL
ALTER SYSTEM SET wal_level = 'replica';
ALTER SYSTEM SET archive_timeout = '${WALG_ARCHIVE_TIMEOUT}s';
ALTER SYSTEM SET archive_command = \$walg\$${archive_cmd}\$walg\$;
SQL
      local configured_count
      configured_count="$(docker exec "$PG_CONTAINER" psql -U "$PG_USER" -d "$PG_DB" -tAc \
        "SELECT count(*) FROM pg_file_settings WHERE sourcefile LIKE '%postgresql.auto.conf' AND error IS NULL AND name IN ('wal_level','archive_timeout','archive_command');")"
      [[ "$configured_count" == "3" ]] || die "ALTER SYSTEM verification failed: expected 3 valid entries in pg_file_settings, found ${configured_count:-0}"
      info "WAL-G mounts or container-side R2 check not yet active in ${PG_CONTAINER}; persisted wal_level/archive_timeout/archive_command WITHOUT enabling archive_mode=on (prevents WAL pile-up on unexpected restarts)."
    fi
    docker exec "$PG_CONTAINER" psql -U "$PG_USER" -d "$PG_DB" -tAc \
      "SELECT '  ' || name || '=' || setting || CASE WHEN pending_restart THEN ' (pending_restart)' ELSE '' END FROM pg_settings WHERE name IN ('wal_level','archive_mode','archive_timeout','archive_command') ORDER BY name;"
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

  if [[ "$archive_mode_enabled" -eq 1 ]]; then
    info "WAL-G PITR configured with archive_mode=on. Next step:"
    info "  If archive_mode shows (pending_restart), restart ${PG_CONTAINER} once during a maintenance window, then run:"
    info "    bash ${script_path} base-backup"
  else
    info "WAL-G PITR staged safely (archive_mode NOT yet turned on). Next steps (during planned maintenance window):"
    info "  1. Recreate ${PG_CONTAINER} with -v ${WALG_BIN_HOST}:/usr/local/bin/wal-g:ro -v ${WALG_ENV_FILE}:/etc/stoke/wal-g.env:ro"
    info "  2. Re-run \`bash ${script_path} install --apply\` to verify mounts + R2 access and flip archive_mode=on"
    info "     (or run: docker exec -i ${PG_CONTAINER} psql -U ${PG_USER} -d ${PG_DB} -c \"ALTER SYSTEM SET archive_mode = 'on';\")"
    info "  3. Restart ${PG_CONTAINER} once to activate archive_mode=on, then run: bash ${script_path} base-backup"
  fi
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

  if [[ "$dry_run" -eq 1 ]]; then
    info "[dry-run] Would validate /etc/stoke/wal-g.env inside ${PG_CONTAINER} as postgres"
    info "[dry-run] Would run inside ${PG_CONTAINER}: wal-g backup-push \$PGDATA"
    info "[dry-run] Would run inside ${PG_CONTAINER}: wal-g delete retain FULL ${WALG_RETAIN_FULL} --confirm"
    return 0
  fi

  command -v docker >/dev/null 2>&1 || die "docker not found"
  docker inspect -f '{{.State.Running}}' "$PG_CONTAINER" 2>/dev/null | grep -qx true \
    || die "Container ${PG_CONTAINER} is not running"

  # Validate credentials inside the container as postgres (host exedev does not need read access to wal-g.env).
  docker exec -u postgres "$PG_CONTAINER" sh -ec '
    test -r /etc/stoke/wal-g.env || { echo "error: /etc/stoke/wal-g.env is not readable by postgres inside container" >&2; exit 1; }
    set -a; . /etc/stoke/wal-g.env; set +a
    for v in WALG_S3_PREFIX AWS_ENDPOINT AWS_ACCESS_KEY_ID AWS_SECRET_ACCESS_KEY; do
      eval "val=\${$v:-}"
      test -n "$val" || { echo "error: missing $v in /etc/stoke/wal-g.env" >&2; exit 1; }
    done
  '

  info "Pushing WAL-G base backup from ${PG_CONTAINER}..."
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

  if [[ -n "$target_time" ]]; then
    validate_target_time "$target_time"
  fi

  local test_name="stoke-pitr-restore-test-$$"

  if [[ "$dry_run" -eq 1 ]]; then
    info "[dry-run] Quarterly throwaway-container PITR restore test:"
    info "[dry-run]   1. Create ephemeral temp PGDATA dir + container ${test_name} (${PG_IMAGE})"
    info "[dry-run]   2. Run wal-g backup-fetch \$PGDATA LATEST using ${WALG_ENV_FILE} inside container"
    info "[dry-run]   3. Write recovery.signal + restore_command='wal-g wal-fetch \"%f\" \"%p\"'"
    [[ -n "$target_time" ]] && info "[dry-run]      with recovery_target_time='${target_time}' (inside container before chown)"
    info "[dry-run]   4. Boot throwaway PG (socket-only, no published ports), wait for pg_is_in_recovery()=false"
    info "[dry-run]   5. Query resource/revision counts & latest revision timestamp"
    info "[dry-run]   6. Destroy throwaway container and temp PGDATA dir (live ${PG_CONTAINER} untouched)"
    return 0
  fi

  command -v docker >/dev/null 2>&1 || die "docker not found"
  [[ -x "$WALG_BIN_HOST" ]] || die "WAL-G binary not found at ${WALG_BIN_HOST}"
  [[ -f "$WALG_ENV_FILE" ]] || die "WAL-G env file not found at ${WALG_ENV_FILE}"

  RESTORE_TEST_CONTAINER="$test_name"
  RESTORE_TEST_TMP_DATA="$(mktemp -d /tmp/stoke-pitr-test.XXXXXX)"
  trap cleanup_restore_test EXIT

  info "Fetching latest WAL-G base backup into throwaway dir ${RESTORE_TEST_TMP_DATA}..."
  docker run --rm \
    -e "TARGET_TIME=${target_time}" \
    -v "${RESTORE_TEST_TMP_DATA}:/var/lib/postgresql/data" \
    -v "${WALG_BIN_HOST}:/usr/local/bin/wal-g:ro" \
    -v "${WALG_ENV_FILE}:/etc/stoke/wal-g.env:ro" \
    --entrypoint sh "$PG_IMAGE" -ec '
      set -a; . /etc/stoke/wal-g.env; set +a
      for v in WALG_S3_PREFIX AWS_ENDPOINT AWS_ACCESS_KEY_ID AWS_SECRET_ACCESS_KEY; do
        eval "val=\${$v:-}"
        test -n "$val" || { echo "error: missing $v in /etc/stoke/wal-g.env" >&2; exit 1; }
      done
      /usr/local/bin/wal-g backup-fetch /var/lib/postgresql/data LATEST
      touch /var/lib/postgresql/data/recovery.signal
      cat >> /var/lib/postgresql/data/postgresql.auto.conf <<CONF
restore_command = '\''sh -c "set -a; . /etc/stoke/wal-g.env; set +a; /usr/local/bin/wal-g wal-fetch %f %p"'\''
recovery_target_action = '\''promote'\''
CONF
      if [ -n "${TARGET_TIME:-}" ]; then
        printf "recovery_target_time = '\''%s'\''\n" "$TARGET_TIME" >> /var/lib/postgresql/data/postgresql.auto.conf
      fi
      chown -R postgres:postgres /var/lib/postgresql/data
      chmod 700 /var/lib/postgresql/data
    '

  info "Starting throwaway PG16 container ${RESTORE_TEST_CONTAINER} (listen_addresses='' socket-only)..."
  docker run -d --name "$RESTORE_TEST_CONTAINER" \
    --memory=1024m \
    -v "${RESTORE_TEST_TMP_DATA}:/var/lib/postgresql/data" \
    -v "${WALG_BIN_HOST}:/usr/local/bin/wal-g:ro" \
    -v "${WALG_ENV_FILE}:/etc/stoke/wal-g.env:ro" \
    "$PG_IMAGE" -c listen_addresses= -c archive_mode=off >/dev/null

  info "Waiting for WAL replay & promotion..."
  local recovered=0
  for _ in $(seq 1 300); do
    if [[ "$(docker inspect -f '{{.State.Running}}' "$RESTORE_TEST_CONTAINER" 2>/dev/null || echo false)" != "true" ]]; then
      docker logs --tail 40 "$RESTORE_TEST_CONTAINER" >&2 || true
      die "Throwaway PG container exited during recovery"
    fi
    if docker exec "$RESTORE_TEST_CONTAINER" psql -U "$PG_USER" -d "$PG_DB" -tAc "SELECT NOT pg_is_in_recovery()" 2>/dev/null | grep -qx t; then
      recovered=1
      break
    fi
    sleep 2
  done
  [[ "$recovered" -eq 1 ]] || die "Timed out waiting for PITR promotion"

  info "PITR promotion succeeded! Running integrity queries..."
  docker exec "$RESTORE_TEST_CONTAINER" psql -U "$PG_USER" -d "$PG_DB" -v ON_ERROR_STOP=1 -c "
    SELECT current_database() AS db,
           (SELECT count(*) FROM resource) AS resources,
           (SELECT count(*) FROM revision) AS revisions,
           (SELECT count(*) FROM resource WHERE kind = 'Task') AS tasks,
           now() AS verified_at;
  "
  info "PASS: Quarterly PITR restore test completed cleanly (tearing down throwaway container)."
  cleanup_restore_test
  trap - EXIT
}

case "${1:-}" in
  check)        shift; cmd_check "$@" ;;
  install)      shift; cmd_install "$@" ;;
  base-backup)  shift; cmd_base_backup "$@" ;;
  restore-test) shift; cmd_restore_test "$@" ;;
  -h|--help|"") usage; exit 0 ;;
  *)            die "Unknown command: $1 (expected check|install|base-backup|restore-test)" ;;
esac
