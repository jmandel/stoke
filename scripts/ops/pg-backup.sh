#!/usr/bin/env bash
# Daily compressed PostgreSQL 16 backup, paired rotation, and off-host pull-sync.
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
TMP_DUMP="" TMP_GLOBALS=""

die() { echo "error: $*" >&2; exit 1; }
info() { echo "[pg-backup] $*"; }
run_root() { if [[ "$(id -u)" -eq 0 ]]; then "$@"; else sudo "$@"; fi; }
cleanup_tmps() { rm -f "${TMP_DUMP:-}" "${TMP_GLOBALS:-}"; TMP_DUMP="" TMP_GLOBALS=""; }

avail_mb() {
  local p="$1"; while [[ ! -d "$p" && "$p" != "/" ]]; do p="$(dirname "$p")"; done
  df -Pm "$p" | awk 'NR==2 {print $4}'
}

prune_set() {
  local dump="$1" dir ts
  dir="$(dirname "$dump")"; ts="$(basename "$dump")"; ts="${ts#"${PG_DB}-"}"; ts="${ts%.dump}"
  rm -f "$dump" "${dump}.sha256" "${dir}/globals-${ts}.sql.gz" "${dir}/globals-${ts}.sql.gz.sha256"
}

rotate_backups() {
  local daily="$1" weekly="$2"
  if [[ -d "$daily" ]]; then
    mapfile -t ds < <(find "$daily" -maxdepth 1 -type f -name "${PG_DB}-*.dump" | sort -r)
    for (( i=KEEP_DAILY; i<${#ds[@]}; i++ )); do prune_set "${ds[$i]}"; done
    mapfile -t gs < <(find "$daily" -maxdepth 1 -type f -name "globals-*.sql.gz" | sort -r)
    for g in "${gs[@]}"; do
      local ts; ts="$(basename "$g")"; ts="${ts#globals-}"; ts="${ts%.sql.gz}"
      [[ -f "${daily}/${PG_DB}-${ts}.dump" ]] || rm -f "$g" "${g}.sha256"
    done
  fi
  if [[ -d "$weekly" && "$KEEP_WEEKLY" -gt 0 ]]; then
    mapfile -t ws < <(find "$weekly" -maxdepth 1 -type f -name "${PG_DB}-*.dump" | sort -r)
    for (( i=KEEP_WEEKLY; i<${#ws[@]}; i++ )); do rm -f "${ws[$i]}" "${ws[$i]}.sha256"; done
  fi
}

pre_prune_for_space() {
  local daily="$1" weekly="$2"
  rotate_backups "$daily" "$weekly"
  # Pre-dump only: if still low on space, prune oldest weekly then oldest daily (always retaining newest daily set).
  if [[ "$(avail_mb "$BACKUP_DIR")" -lt "$MIN_FREE_MB" ]]; then
    if [[ -d "$weekly" ]]; then
      mapfile -t ws < <(find "$weekly" -maxdepth 1 -type f -name "${PG_DB}-*.dump" | sort)
      for w in "${ws[@]}"; do
        rm -f "$w" "${w}.sha256"
        if [[ "$(avail_mb "$BACKUP_DIR")" -ge "$MIN_FREE_MB" ]]; then return 0; fi
      done
    fi
    if [[ -d "$daily" ]]; then
      mapfile -t ds < <(find "$daily" -maxdepth 1 -type f -name "${PG_DB}-*.dump" | sort)
      for (( i=0; i<${#ds[@]}-1; i++ )); do
        prune_set "${ds[$i]}"
        if [[ "$(avail_mb "$BACKUP_DIR")" -ge "$MIN_FREE_MB" ]]; then return 0; fi
      done
    fi
  fi
  return 0
}

cmd_verify() {
  local f="${1:-}"; [[ -f "$f" ]] || die "Dump file not found: $f"
  [[ -f "${f}.sha256" ]] && (cd "$(dirname "$f")" && sha256sum --check --quiet "$(basename "${f}.sha256")")
  local toc; toc="$(docker exec -i "$PG_CONTAINER" pg_restore --list < "$f" | wc -l)"
  [[ "$toc" -gt 10 ]] || die "pg_restore --list returned only ${toc} lines"
  info "Verified ${f} (${toc} TOC lines)"
}

cmd_run() {
  local dry_run=0
  while [[ $# -gt 0 ]]; do
    case "$1" in
      --dry-run)     dry_run=1; shift ;;
      --out-dir)     BACKUP_DIR="${2:-}"; shift 2 ;;
      --keep-daily)  KEEP_DAILY="${2:-}"; shift 2 ;;
      --keep-weekly) KEEP_WEEKLY="${2:-}"; shift 2 ;;
      *)             die "Unknown flag: $1" ;;
    esac
  done
  [[ "$KEEP_DAILY" =~ ^[0-9]+$ && "$KEEP_DAILY" -ge 1 ]] || die "Invalid --keep-daily"
  [[ "$KEEP_WEEKLY" =~ ^[0-9]+$ ]] || die "Invalid --keep-weekly"

  local stamp dow daily weekly dump globals
  stamp="$(date -u +%Y%m%dT%H%M%SZ)"; dow="$(date -u +%u)"
  daily="${BACKUP_DIR}/daily"; weekly="${BACKUP_DIR}/weekly"
  dump="${daily}/${PG_DB}-${stamp}.dump"; globals="${daily}/globals-${stamp}.sql.gz"
  if [[ "$dry_run" -eq 1 ]]; then
    info "[dry-run] Would dump ${PG_CONTAINER}/${PG_DB} -> ${dump} (+ ${globals}), retain ${KEEP_DAILY}d/${KEEP_WEEKLY}w"
    return 0
  fi

  docker inspect -f '{{.State.Running}}' "$PG_CONTAINER" 2>/dev/null | grep -qx true || die "Container ${PG_CONTAINER} not running"
  mkdir -p "$daily" "$weekly"
  pre_prune_for_space "$daily" "$weekly"
  local free; free="$(avail_mb "$BACKUP_DIR")"
  [[ "$free" -ge "$MIN_FREE_MB" ]] || die "Low disk space: ${free} MB < ${MIN_FREE_MB} MB"

  TMP_DUMP="${dump}.tmp.$$"; TMP_GLOBALS="${globals}.tmp.$$"
  trap cleanup_tmps EXIT
  docker exec "$PG_CONTAINER" pg_dumpall -U "$PG_USER" --globals-only | gzip -6 > "$TMP_GLOBALS"
  gzip -t "$TMP_GLOBALS" || die "Globals gzip verification failed"
  docker exec "$PG_CONTAINER" pg_dump -U "$PG_USER" -d "$PG_DB" --format=custom --compress=6 --no-owner > "$TMP_DUMP"
  local toc; toc="$(docker exec -i "$PG_CONTAINER" pg_restore --list < "$TMP_DUMP" | wc -l)"
  [[ "$toc" -gt 10 ]] || die "Dump verification failed (${toc} TOC lines)"

  mv "$TMP_GLOBALS" "$globals"; TMP_GLOBALS=""
  mv "$TMP_DUMP" "$dump"; TMP_DUMP=""
  trap - EXIT
  (cd "$daily" && sha256sum "$(basename "$globals")" > "$(basename "$globals").sha256" && sha256sum "$(basename "$dump")" > "$(basename "$dump").sha256")
  if [[ "$dow" == "7" && "$KEEP_WEEKLY" -gt 0 ]]; then
    ln -f "$dump" "${weekly}/$(basename "$dump")"
    ln -f "${dump}.sha256" "${weekly}/$(basename "$dump").sha256"
  fi
  rotate_backups "$daily" "$weekly"
  info "Backup complete: ${dump} ($(du -h "$dump" | awk '{print $1}'), ${toc} TOC lines)"
}

cmd_pull_sync() {
  local remote="${1:-}" dest="${2:-}" include_objects=0 bwlimit=20000 dry_run=0
  [[ -n "$remote" && -n "$dest" ]] || die "Usage: pg-backup.sh pull-sync <remote-host> <local-dest> [--include-objects] [--bwlimit 20000] [--dry-run]"
  shift 2
  while [[ $# -gt 0 ]]; do
    case "$1" in
      --include-objects) include_objects=1; shift ;;
      --bwlimit)         bwlimit="${2:-}"; shift 2 ;;
      --dry-run)         dry_run=1; shift ;;
      *)                 die "Unknown flag: $1" ;;
    esac
  done
  # Never pass --delete; --ignore-existing prevents a compromised host from overwriting off-host backups.
  local flags=(-aH --partial --ignore-existing --bwlimit="$bwlimit")
  [[ "$dry_run" -eq 1 ]] && { info "[dry-run] Would rsync ${remote}:${BACKUP_DIR}/ -> ${dest}/pg/"; return 0; }
  mkdir -p "${dest}/pg"
  rsync "${flags[@]}" "${remote}:${BACKUP_DIR}/" "${dest}/pg/"
  if [[ "$include_objects" -eq 1 ]]; then
    mkdir -p "${dest}/objects"
    rsync "${flags[@]}" "${remote}:${OBJECTS_DIR}/" "${dest}/objects/"
  fi
  info "Pull-sync complete: ${dest}"
}

cmd_install_timer() {
  local dry_run=0 on_calendar="*-*-* 03:15:00 UTC"
  while [[ $# -gt 0 ]]; do
    case "$1" in
      --dry-run)     dry_run=1; shift ;;
      --on-calendar) on_calendar="${2:-}"; shift 2 ;;
      --keep-daily)  KEEP_DAILY="${2:-}"; shift 2 ;;
      --keep-weekly) KEEP_WEEKLY="${2:-}"; shift 2 ;;
      *)             die "Unknown flag: $1" ;;
    esac
  done
  local script_path; script_path="$(cd "$(dirname "$0")" && pwd)/$(basename "$0")"
  local svc="[Unit]
Description=Stoke PostgreSQL 16 daily compressed backup
After=docker.service
Requires=docker.service
[Service]
Type=oneshot
User=${STOKE_USER}
Group=${STOKE_USER}
Environment=STOKE_KEEP_DAILY=${KEEP_DAILY} STOKE_KEEP_WEEKLY=${KEEP_WEEKLY} STOKE_MIN_FREE_MB=${MIN_FREE_MB} STOKE_BACKUP_DIR=${BACKUP_DIR}
ExecStart=/usr/bin/env bash ${script_path} run
Nice=10
IOSchedulingClass=best-effort
IOSchedulingPriority=6
"
  local tmr="[Unit]
Description=Daily timer for Stoke PostgreSQL 16 backup
[Timer]
OnCalendar=${on_calendar}
RandomizedDelaySec=15m
Persistent=true
[Install]
WantedBy=timers.target
"
  [[ "$dry_run" -eq 1 ]] && { printf '%s\n---\n%s\n' "$svc" "$tmr"; return 0; }
  local ts tt; ts="$(mktemp)" tt="$(mktemp)"
  printf '%s' "$svc" > "$ts"; printf '%s' "$tmr" > "$tt"
  run_root install -m 0644 "$ts" /etc/systemd/system/stoke-pg-backup.service
  run_root install -m 0644 "$tt" /etc/systemd/system/stoke-pg-backup.timer
  rm -f "$ts" "$tt"
  run_root systemctl daemon-reload
  run_root systemctl enable --now stoke-pg-backup.timer
  info "Installed stoke-pg-backup.timer (${on_calendar})"
}

case "${1:-}" in
  run)           shift; cmd_run "$@" ;;
  verify)        shift; cmd_verify "$@" ;;
  pull-sync)     shift; cmd_pull_sync "$@" ;;
  install-timer) shift; cmd_install_timer "$@" ;;
  -h|--help|"")  sed -n '2,7p' "$0" | sed 's/^# \{0,1\}//' ;;
  *)             die "Unknown command: $1" ;;
esac
