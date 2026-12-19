#!/usr/bin/env bash
# Zero-external-dependency daily compressed PostgreSQL 16 backup + retention
# rotation + optional Woodear / off-host pull-sync for Stoke (stoke.fhir.me).
#
# Runs pg_dump inside the existing `stoke-pg16` container (custom format, level 6),
# verifies archive readability via `pg_restore --list`, records SHA-256 checksums,
# and rotates old daily/weekly snapshots with a free-disk safety guard.
#
# Usage:
#   scripts/ops/pg-backup.sh run [--dry-run] [--out-dir DIR] [--keep-daily 7] [--keep-weekly 4]
#   scripts/ops/pg-backup.sh verify <dump-file>
#   scripts/ops/pg-backup.sh install-timer [--dry-run] [--on-calendar "*-*-* 03:15:00 UTC"] [--keep-daily 7] [--keep-weekly 4]
#   scripts/ops/pg-backup.sh pull-sync <remote-host> <local-dest> [--include-objects] [--bwlimit 20000] [--dry-run]
set -euo pipefail
umask 077

PG_CONTAINER="${STOKE_PG_CONTAINER:-stoke-pg16}"
PG_USER="${STOKE_PG_USER:-postgres}"
PG_DB="${STOKE_PG_DB:-stoke}"
BACKUP_DIR="${STOKE_BACKUP_DIR:-/home/exedev/stoke/backups/pg}"
OBJECTS_DIR="${STOKE_OBJECTS_DIR:-/home/exedev/stoke/objects}"
KEEP_DAILY="${STOKE_KEEP_DAILY:-7}"
KEEP_WEEKLY="${STOKE_KEEP_WEEKLY:-4}"
MIN_FREE_MB="${STOKE_MIN_FREE_MB:-4096}"
STOKE_USER="${STOKE_USER:-exedev}"

# Script-level temp file cleanup state (safe under `set -u` in EXIT traps)
BACKUP_TMP_DUMP=""
BACKUP_TMP_GLOBALS=""

die() { echo "error: $*" >&2; exit 1; }
info() { echo "[pg-backup] $*"; }

usage() {
  sed -n '2,13p' "$0" | sed 's/^# \{0,1\}//'
}

run_root() {
  if [[ "$(id -u)" -eq 0 ]]; then
    "$@"
  else
    sudo "$@"
  fi
}

cleanup_backup_tmps() {
  [[ -n "${BACKUP_TMP_DUMP:-}" ]] && rm -f "$BACKUP_TMP_DUMP"
  [[ -n "${BACKUP_TMP_GLOBALS:-}" ]] && rm -f "$BACKUP_TMP_GLOBALS"
  BACKUP_TMP_DUMP=""
  BACKUP_TMP_GLOBALS=""
}

avail_mb_for() {
  local dir="$1"
  local probe="$dir"
  while [[ ! -d "$probe" && "$probe" != "/" ]]; do
    probe="$(dirname "$probe")"
  done
  df -Pm "$probe" | awk 'NR==2 {print $4}'
}

check_free_space() {
  local dir="$1"
  local probe="$dir"
  while [[ ! -d "$probe" && "$probe" != "/" ]]; do
    probe="$(dirname "$probe")"
  done
  local avail_mb
  avail_mb="$(avail_mb_for "$probe")"
  if [[ -z "$avail_mb" || "$avail_mb" -lt "$MIN_FREE_MB" ]]; then
    die "Insufficient disk space on ${probe}: ${avail_mb:-0} MB free < required ${MIN_FREE_MB} MB (override via STOKE_MIN_FREE_MB)"
  fi
  info "Disk space OK on ${probe}: ${avail_mb} MB free (threshold ${MIN_FREE_MB} MB)"
}

# Extract shared timestamp from a daily dump path: <dir>/<PG_DB>-<stamp>.dump -> <stamp>
dump_timestamp() {
  local base
  base="$(basename "$1")"
  base="${base#"${PG_DB}-"}"
  printf '%s\n' "${base%.dump}"
}

# Remove a completed daily backup set (dump + matching globals + checksums) together.
prune_daily_set() {
  local dump_path="$1"
  local dry_run="${2:-0}"
  local dir ts globals_path
  dir="$(dirname "$dump_path")"
  ts="$(dump_timestamp "$dump_path")"
  globals_path="${dir}/globals-${ts}.sql.gz"
  if [[ "$dry_run" -eq 1 ]]; then
    info "[dry-run] Would prune old daily backup set: ${dump_path} (+ matching globals-${ts}.sql.gz)"
  else
    rm -f "$dump_path" "${dump_path}.sha256" "$globals_path" "${globals_path}.sha256"
    info "Pruned old daily backup set: ${dump_path}"
  fi
}

# Rotate daily backup sets by shared timestamp so a retained dump always keeps its matching globals.
rotate_daily_sets() {
  local dir="$1"
  local keep="$2"
  local dry_run="${3:-0}"
  [[ -d "$dir" ]] || return 0

  mapfile -t dumps < <(find "$dir" -maxdepth 1 -type f -name "${PG_DB}-*.dump" | sort -r)
  local count="${#dumps[@]}"
  if (( count > keep )); then
    for (( i=keep; i<count; i++ )); do
      prune_daily_set "${dumps[$i]}" "$dry_run"
    done
  fi

  # Remove any orphaned globals whose matching dump no longer exists (never touches retained sets).
  mapfile -t globals < <(find "$dir" -maxdepth 1 -type f -name "globals-*.sql.gz" | sort -r)
  for gf in "${globals[@]}"; do
    local gbase gts matching_dump
    gbase="$(basename "$gf")"
    gts="${gbase#globals-}"
    gts="${gts%.sql.gz}"
    matching_dump="${dir}/${PG_DB}-${gts}.dump"
    if [[ ! -f "$matching_dump" ]]; then
      if [[ "$dry_run" -eq 1 ]]; then
        info "[dry-run] Would prune orphaned globals archive: ${gf}"
      else
        rm -f "$gf" "${gf}.sha256"
        info "Pruned orphaned globals archive: ${gf}"
      fi
    fi
  done
}

# Prune old backups before the free-space check so low disk space cannot
# permanently deadlock backups. Always retains at least the newest daily backup set.
pre_prune_for_space() {
  local daily_dir="$1"
  local weekly_dir="$2"

  # 1. Enforce configured retention first (leaving at least 1 newest daily backup set).
  rotate_daily_sets "$daily_dir" "$KEEP_DAILY" 0
  if [[ "$KEEP_WEEKLY" -gt 0 ]]; then
    rotate_dir "$weekly_dir" "${PG_DB}-*.dump" "$KEEP_WEEKLY" 0
  fi

  # 2. If still below MIN_FREE_MB, prune oldest weekly then oldest daily backup sets
  #    (keeping dump + matching globals + checksums paired), returning immediately
  #    once sufficient free space is recovered and always retaining the newest daily set.
  local avail_mb
  avail_mb="$(avail_mb_for "$BACKUP_DIR")"
  if [[ -n "$avail_mb" && "$avail_mb" -lt "$MIN_FREE_MB" ]]; then
    info "Low disk space (${avail_mb} MB < ${MIN_FREE_MB} MB); pruning oldest backups before dump (always retaining newest daily set)..."
    if [[ -d "$weekly_dir" ]]; then
      mapfile -t weekly_files < <(find "$weekly_dir" -maxdepth 1 -type f -name "${PG_DB}-*.dump" | sort)
      for wf in "${weekly_files[@]}"; do
        rm -f "$wf" "${wf}.sha256"
        info "Emergency-pruned old weekly backup: ${wf}"
        avail_mb="$(avail_mb_for "$BACKUP_DIR")"
        [[ -n "$avail_mb" && "$avail_mb" -ge "$MIN_FREE_MB" ]] && return 0
      done
    fi
    if [[ -d "$daily_dir" ]]; then
      mapfile -t daily_files < <(find "$daily_dir" -maxdepth 1 -type f -name "${PG_DB}-*.dump" | sort)
      local dcount="${#daily_files[@]}"
      # Keep index (dcount - 1) — the newest verified daily backup set (dump + matching globals).
      for (( i=0; i < dcount - 1; i++ )); do
        local df_old="${daily_files[$i]}"
        prune_daily_set "$df_old" 0
        avail_mb="$(avail_mb_for "$BACKUP_DIR")"
        [[ -n "$avail_mb" && "$avail_mb" -ge "$MIN_FREE_MB" ]] && return 0
      done
    fi
  fi
}

rotate_dir() {
  local dir="$1"
  local pattern="$2"
  local keep="$3"
  local dry_run="$4"
  [[ -d "$dir" ]] || return 0
  mapfile -t files < <(find "$dir" -maxdepth 1 -type f -name "$pattern" | sort -r)
  local count="${#files[@]}"
  if (( count <= keep )); then
    return 0
  fi
  for (( i=keep; i<count; i++ )); do
    local f="${files[$i]}"
    if [[ "$dry_run" -eq 1 ]]; then
      info "[dry-run] Would prune old backup: ${f}"
    else
      rm -f "$f" "${f}.sha256"
      info "Pruned old backup: ${f}"
    fi
  done
}

cmd_verify() {
  local dump_file="${1:-}"
  [[ -f "$dump_file" ]] || die "Dump file not found: $dump_file"
  if [[ -f "${dump_file}.sha256" ]]; then
    (cd "$(dirname "$dump_file")" && sha256sum --check --quiet "$(basename "${dump_file}.sha256")")
    info "SHA-256 verified: ${dump_file}"
  fi
  command -v docker >/dev/null 2>&1 || die "docker required to verify custom-format dump via ${PG_CONTAINER}"
  local toc_lines
  toc_lines="$(docker exec -i "$PG_CONTAINER" pg_restore --list < "$dump_file" | wc -l)"
  [[ "$toc_lines" -gt 10 ]] || die "pg_restore --list returned unexpectedly few entries (${toc_lines})"
  info "pg_restore --list verified (${toc_lines} TOC lines): ${dump_file}"
}

cmd_run() {
  local dry_run=0
  while [[ $# -gt 0 ]]; do
    case "$1" in
      --dry-run)     dry_run=1; shift ;;
      --out-dir)     BACKUP_DIR="${2:-}"; shift 2 ;;
      --keep-daily)  KEEP_DAILY="${2:-}"; shift 2 ;;
      --keep-weekly) KEEP_WEEKLY="${2:-}"; shift 2 ;;
      *)             die "Unknown run flag: $1" ;;
    esac
  done

  [[ "$KEEP_DAILY" =~ ^[0-9]+$ && "$KEEP_DAILY" -ge 1 ]] || die "Invalid --keep-daily: $KEEP_DAILY"
  [[ "$KEEP_WEEKLY" =~ ^[0-9]+$ ]] || die "Invalid --keep-weekly: $KEEP_WEEKLY"

  local stamp dow daily_dir weekly_dir dump_file globals_file
  stamp="$(date -u +%Y%m%dT%H%M%SZ)"
  dow="$(date -u +%u)" # 7 = Sunday
  daily_dir="${BACKUP_DIR}/daily"
  weekly_dir="${BACKUP_DIR}/weekly"
  dump_file="${daily_dir}/${PG_DB}-${stamp}.dump"
  globals_file="${daily_dir}/globals-${stamp}.sql.gz"

  if [[ "$dry_run" -eq 1 ]]; then
    info "[dry-run] Container=${PG_CONTAINER} DB=${PG_DB} User=${PG_USER}"
    info "[dry-run] Would pre-prune old dumps (always retaining newest verified dump) before checking >= ${MIN_FREE_MB} MB free in ${BACKUP_DIR}"
    info "[dry-run] Would dump globals -> ${globals_file}"
    info "[dry-run] Would run: docker exec ${PG_CONTAINER} pg_dump -U ${PG_USER} -d ${PG_DB} -Fc -Z 6 --no-owner > ${dump_file}.tmp"
    info "[dry-run] Would verify via pg_restore --list + sha256sum"
    [[ "$dow" == "7" && "$KEEP_WEEKLY" -gt 0 ]] && info "[dry-run] Sunday detected: would hard-link weekly copy into ${weekly_dir}"
    info "[dry-run] Would retain ${KEEP_DAILY} daily + ${KEEP_WEEKLY} weekly backups"
    return 0
  fi

  command -v docker >/dev/null 2>&1 || die "docker not found"
  docker inspect -f '{{.State.Running}}' "$PG_CONTAINER" 2>/dev/null | grep -qx true \
    || die "Container ${PG_CONTAINER} is not running"

  mkdir -p "$daily_dir" "$weekly_dir"
  pre_prune_for_space "$daily_dir" "$weekly_dir"
  check_free_space "$BACKUP_DIR"

  BACKUP_TMP_DUMP="${dump_file}.tmp.$$"
  BACKUP_TMP_GLOBALS="${globals_file}.tmp.$$"
  trap cleanup_backup_tmps EXIT

  info "Dumping cluster globals -> ${BACKUP_TMP_GLOBALS}..."
  docker exec "$PG_CONTAINER" pg_dumpall -U "$PG_USER" --globals-only | gzip -6 > "$BACKUP_TMP_GLOBALS"
  gzip -t "$BACKUP_TMP_GLOBALS" || die "Globals gzip verification failed"

  info "Dumping database ${PG_DB} (custom format, compression=6) -> ${BACKUP_TMP_DUMP}..."
  docker exec "$PG_CONTAINER" pg_dump -U "$PG_USER" -d "$PG_DB" --format=custom --compress=6 --no-owner > "$BACKUP_TMP_DUMP"

  info "Verifying dump readability with pg_restore --list..."
  local toc_lines
  toc_lines="$(docker exec -i "$PG_CONTAINER" pg_restore --list < "$BACKUP_TMP_DUMP" | wc -l)"
  [[ "$toc_lines" -gt 10 ]] || die "Dump verification failed (${toc_lines} TOC lines)"

  # Promote globals + dump to final filenames only after verification succeeds.
  mv "$BACKUP_TMP_GLOBALS" "$globals_file"
  BACKUP_TMP_GLOBALS=""
  mv "$BACKUP_TMP_DUMP" "$dump_file"
  BACKUP_TMP_DUMP=""
  trap - EXIT
  (cd "$daily_dir" && sha256sum "$(basename "$globals_file")" > "$(basename "$globals_file").sha256")
  (cd "$daily_dir" && sha256sum "$(basename "$dump_file")" > "$(basename "$dump_file").sha256")

  local dump_size
  dump_size="$(du -h "$dump_file" | awk '{print $1}')"
  info "Backup complete: ${dump_file} (${dump_size}, ${toc_lines} TOC lines)"

  if [[ "$dow" == "7" && "$KEEP_WEEKLY" -gt 0 ]]; then
    ln -f "$dump_file" "${weekly_dir}/$(basename "$dump_file")"
    ln -f "${dump_file}.sha256" "${weekly_dir}/$(basename "$dump_file").sha256"
    info "Linked weekly Sunday snapshot in ${weekly_dir}"
  fi

  rotate_daily_sets "$daily_dir" "$KEEP_DAILY" 0
  if [[ "$KEEP_WEEKLY" -gt 0 ]]; then
    rotate_dir "$weekly_dir" "${PG_DB}-*.dump" "$KEEP_WEEKLY" 0
  fi
}

cmd_pull_sync() {
  local remote_host="${1:-}"
  local local_dest="${2:-}"
  [[ -n "$remote_host" && -n "$local_dest" ]] || die "Usage: pg-backup.sh pull-sync <remote-host> <local-dest> [--include-objects] [--bwlimit 20000] [--dry-run]"
  shift 2

  local include_objects=0 bwlimit=20000 dry_run=0
  while [[ $# -gt 0 ]]; do
    case "$1" in
      --include-objects) include_objects=1; shift ;;
      --bwlimit)         bwlimit="${2:-}"; shift 2 ;;
      --dry-run)         dry_run=1; shift ;;
      *)                 die "Unknown pull-sync flag: $1" ;;
    esac
  done

  command -v rsync >/dev/null 2>&1 || die "rsync is required for pull-sync"
  # Intentionally omit --delete/--delete-delay and include --ignore-existing so a
  # compromised production host cannot wipe or overwrite existing off-host backups;
  # manage off-host retention independently.
  local rsync_flags=(-aH --partial --ignore-existing --bwlimit="$bwlimit")
  [[ "$dry_run" -eq 1 ]] && rsync_flags+=(--dry-run --itemize-changes)

  if [[ "$dry_run" -eq 1 ]]; then
    info "[dry-run] Would sync ${remote_host}:${BACKUP_DIR}/ -> ${local_dest}/pg/"
    [[ "$include_objects" -eq 1 ]] && info "[dry-run] Would sync ${remote_host}:${OBJECTS_DIR}/ -> ${local_dest}/objects/"
    return 0
  fi

  mkdir -p "${local_dest}/pg"
  info "Pulling PG backups from ${remote_host}:${BACKUP_DIR}/ -> ${local_dest}/pg/ (bwlimit=${bwlimit} KB/s)..."
  rsync "${rsync_flags[@]}" "${remote_host}:${BACKUP_DIR}/" "${local_dest}/pg/"

  if [[ "$include_objects" -eq 1 ]]; then
    mkdir -p "${local_dest}/objects"
    info "Pulling binary objects from ${remote_host}:${OBJECTS_DIR}/ -> ${local_dest}/objects/..."
    rsync "${rsync_flags[@]}" "${remote_host}:${OBJECTS_DIR}/" "${local_dest}/objects/"
  fi
  info "Off-host pull-sync complete: ${local_dest}"
}

cmd_install_timer() {
  local dry_run=0 on_calendar="*-*-* 03:15:00 UTC"
  while [[ $# -gt 0 ]]; do
    case "$1" in
      --dry-run)     dry_run=1; shift ;;
      --on-calendar) on_calendar="${2:-}"; shift 2 ;;
      --keep-daily)  KEEP_DAILY="${2:-}"; shift 2 ;;
      --keep-weekly) KEEP_WEEKLY="${2:-}"; shift 2 ;;
      *)             die "Unknown install-timer flag: $1" ;;
    esac
  done

  [[ "$KEEP_DAILY" =~ ^[0-9]+$ && "$KEEP_DAILY" -ge 1 ]] || die "Invalid --keep-daily: $KEEP_DAILY"
  [[ "$KEEP_WEEKLY" =~ ^[0-9]+$ ]] || die "Invalid --keep-weekly: $KEEP_WEEKLY"

  local script_path
  script_path="$(cd "$(dirname "$0")" && pwd)/$(basename "$0")"
  local svc_path="/etc/systemd/system/stoke-pg-backup.service"
  local tmr_path="/etc/systemd/system/stoke-pg-backup.timer"

  local svc_content tmr_content
  svc_content="[Unit]
Description=Stoke PostgreSQL 16 daily compressed backup
After=docker.service
Requires=docker.service

[Service]
Type=oneshot
User=${STOKE_USER}
Group=${STOKE_USER}
Environment=STOKE_KEEP_DAILY=${KEEP_DAILY}
Environment=STOKE_KEEP_WEEKLY=${KEEP_WEEKLY}
Environment=STOKE_MIN_FREE_MB=${MIN_FREE_MB}
Environment=STOKE_BACKUP_DIR=${BACKUP_DIR}
ExecStart=/usr/bin/env bash ${script_path} run
Nice=10
IOSchedulingClass=best-effort
IOSchedulingPriority=6
"
  tmr_content="[Unit]
Description=Daily timer for Stoke PostgreSQL 16 backup

[Timer]
OnCalendar=${on_calendar}
RandomizedDelaySec=15m
Persistent=true

[Install]
WantedBy=timers.target
"

  if [[ "$dry_run" -eq 1 ]]; then
    info "[dry-run] Would write ${svc_path}:"
    printf '%s\n' "$svc_content"
    info "[dry-run] Would write ${tmr_path}:"
    printf '%s\n' "$tmr_content"
    info "[dry-run] Would run: systemctl daemon-reload && systemctl enable --now stoke-pg-backup.timer"
    return 0
  fi

  local tmp_svc tmp_tmr
  tmp_svc="$(mktemp)"
  tmp_tmr="$(mktemp)"
  printf '%s' "$svc_content" > "$tmp_svc"
  printf '%s' "$tmr_content" > "$tmp_tmr"

  run_root install -m 0644 "$tmp_svc" "$svc_path"
  run_root install -m 0644 "$tmp_tmr" "$tmr_path"
  rm -f "$tmp_svc" "$tmp_tmr"
  run_root systemctl daemon-reload
  run_root systemctl enable --now stoke-pg-backup.timer
  info "Installed and enabled stoke-pg-backup.timer (${on_calendar}, keep_daily=${KEEP_DAILY}, keep_weekly=${KEEP_WEEKLY})."
}

case "${1:-}" in
  run)           shift; cmd_run "$@" ;;
  verify)        shift; cmd_verify "$@" ;;
  pull-sync)     shift; cmd_pull_sync "$@" ;;
  install-timer) shift; cmd_install_timer "$@" ;;
  -h|--help|"")  usage; exit 0 ;;
  *)             die "Unknown command: $1 (expected run|verify|pull-sync|install-timer)" ;;
esac
