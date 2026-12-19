#!/usr/bin/env bash
# Emit the same reproducible runtime archive for native previews (default / `pack`),
# or orchestrate zero-downtime blue/green deployment (`deploy` / `rollback` / `status`)
# via scripts/ops/caddy-bluegreen.sh (with single-slot fallback when Caddy is not active).
#
# Source may include work in progress. No database, environment, snapshots, offline
# site installers, or test data are included in the runtime archive.
#
# Usage:
#   scripts/engine-release.sh                     # emit deterministic tar archive on stdout
#   scripts/engine-release.sh pack                # same as no-arg
#   scripts/engine-release.sh deploy [HOST] [--dry-run] [--build-id ID] [--drain-sec 5] [--health-timeout 30] [--force-single-slot]
#   scripts/engine-release.sh rollback [HOST] [--dry-run] [--drain-sec 5]
#   scripts/engine-release.sh status [HOST]
set -euo pipefail
cd "$(dirname "$0")/.."

DEFAULT_HOST="${STOKE_DEPLOY_HOST:-stoke-fhir-me.exe.xyz}"
DEPLOY_TMP_TAR=""

cleanup_deploy_tmp() {
  if [[ -n "${DEPLOY_TMP_TAR:-}" ]]; then
    rm -f "$DEPLOY_TMP_TAR"
    DEPLOY_TMP_TAR=""
  fi
}

emit_archive() {
  local files=(
    server.ts index.html package.json bun.lock tsconfig.json
    docs/{USER_GUIDE,analytics,analytics-history,fhir-design,security-model,workflows}.md
    scripts/{search-params,engine-bridge,engine-demo,engine-inline-binaries,engine-decision-provision,engine-upgrade-meetings,engine-upgrade-perf,vendor-analytics}.ts
    scripts/engine-rebuild-task-list.sql scripts/engine-preview-transfer.sh
    deploy/{ingestion,preview-trackers,preview-jira-filters}.json
  )
  {
    printf '%s\0' "${files[@]}"
    find src client -type f \( -name '*.ts' -o -name '*.tsx' -o -name '*.css' -o -name '*.svg' -o -name '*.json' -o -name '*.sql' \) ! -name '*.test.*' ! -path 'src/engine/oracle/*' ! -path 'src/engine/decisions/*' ! -path 'src/e2e/*' -print0
    if [ -d scripts/ops ]; then find scripts/ops -type f -name '*.sh' -print0; fi
    if [ -d docs/guide-shots ]; then find docs/guide-shots -type f -name '*.png' -print0; fi
    if [ -d public/analytics ]; then find public/analytics -type f -name '*.wasm' -print0; fi
    if [ -d dist/analytics ]; then find dist/analytics -type f -name '*.js' -print0; fi
  } | LC_ALL=C sort -z | tar --format=gnu --owner=0 --group=0 --mtime='@0' --null -c -T -
}

cmd_deploy() {
  local host="$DEFAULT_HOST"
  local dry_run=0 build_id="" drain_sec=5 health_timeout=30 force_single=0

  if [[ $# -gt 0 && "$1" != --* ]]; then
    host="$1"
    shift
  fi
  while [[ $# -gt 0 ]]; do
    case "$1" in
      --dry-run)           dry_run=1; shift ;;
      --build-id)          build_id="${2:-}"; shift 2 ;;
      --drain-sec)         drain_sec="${2:-}"; shift 2 ;;
      --health-timeout)    health_timeout="${2:-}"; shift 2 ;;
      --force-single-slot) force_single=1; shift ;;
      *)                   echo "error: unknown deploy flag: $1" >&2; exit 1 ;;
    esac
  done

  DEPLOY_TMP_TAR="$(mktemp /tmp/stoke-release.XXXXXX.tar)"
  trap cleanup_deploy_tmp EXIT

  emit_archive > "$DEPLOY_TMP_TAR"
  local full_sha
  full_sha="$(sha256sum "$DEPLOY_TMP_TAR" | awk '{print $1}')"
  if [[ -z "$build_id" ]]; then
    build_id="${full_sha:0:16}"
  fi
  local tar_size
  tar_size="$(du -h "$DEPLOY_TMP_TAR" | awk '{print $1}')"

  echo "[engine-release] Archive built: build_id=${build_id} sha256=${full_sha} size=${tar_size}"

  local remote_args=(--build-id "$build_id" --drain-sec "$drain_sec" --health-timeout "$health_timeout")
  [[ "$force_single" -eq 1 ]] && remote_args+=(--force-single-slot)
  [[ "$dry_run" -eq 1 ]] && remote_args+=(--dry-run)

  if [[ "$dry_run" -eq 1 ]]; then
    echo "[engine-release] [dry-run] Target host: ${host}"
    echo "[engine-release] [dry-run] Would upload archive to /tmp/stoke-release-${build_id}.tar and run:"
    echo "[engine-release] [dry-run]   bash scripts/ops/caddy-bluegreen.sh deploy /tmp/stoke-release-${build_id}.tar ${remote_args[*]}"
    echo "[engine-release] [dry-run] Local bluegreen dry-run preview:"
    bash scripts/ops/caddy-bluegreen.sh deploy "$DEPLOY_TMP_TAR" "${remote_args[@]}"
    cleanup_deploy_tmp
    trap - EXIT
    return 0
  fi

  local remote_tar="/tmp/stoke-release-${build_id}.tar"
  local remote_bg="/tmp/stoke-caddy-bluegreen-${build_id}.sh"
  echo "[engine-release] Uploading release archive and blue/green runner to ${host}..."
  scp -q "$DEPLOY_TMP_TAR" "${host}:${remote_tar}"
  scp -q scripts/ops/caddy-bluegreen.sh "${host}:${remote_bg}"

  local q_tar q_bg
  q_tar="$(printf '%q' "$remote_tar")"
  q_bg="$(printf '%q' "$remote_bg")"
  ssh "$host" "trap 'rm -f ${q_tar} ${q_bg}' EXIT; bash ${q_bg} deploy ${q_tar} $(printf '%q ' "${remote_args[@]}")"
  cleanup_deploy_tmp
  trap - EXIT
}

cmd_rollback() {
  local host="$DEFAULT_HOST"
  local dry_run=0 drain_sec=5
  if [[ $# -gt 0 && "$1" != --* ]]; then
    host="$1"
    shift
  fi
  while [[ $# -gt 0 ]]; do
    case "$1" in
      --dry-run)   dry_run=1; shift ;;
      --drain-sec) drain_sec="${2:-}"; shift 2 ;;
      *)           echo "error: unknown rollback flag: $1" >&2; exit 1 ;;
    esac
  done
  local remote_args=(--drain-sec "$drain_sec")
  [[ "$dry_run" -eq 1 ]] && remote_args+=(--dry-run)
  if [[ "$dry_run" -eq 1 ]]; then
    echo "[engine-release] [dry-run] Would run rollback on ${host}: caddy-bluegreen.sh rollback ${remote_args[*]}"
    return 0
  fi
  ssh "$host" "bash -s -- rollback $(printf '%q ' "${remote_args[@]}")" < scripts/ops/caddy-bluegreen.sh
}

cmd_status() {
  local host="${1:-$DEFAULT_HOST}"
  ssh "$host" "bash -s -- status" < scripts/ops/caddy-bluegreen.sh
}

case "${1:-pack}" in
  pack)     emit_archive ;;
  deploy)   shift; cmd_deploy "$@" ;;
  rollback) shift; cmd_rollback "$@" ;;
  status)   shift; cmd_status "$@" ;;
  -h|--help) sed -n '2,14p' "$0" | sed 's/^# \{0,1\}//' ;;
  *)        echo "error: unknown subcommand '$1' (expected pack|deploy|rollback|status)" >&2; exit 1 ;;
esac
