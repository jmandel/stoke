#!/usr/bin/env bash
# Emit the reproducible runtime archive for native previews (default / `pack`),
# or run single-slot atomic deploy / rollback / status on the target host.
#
# Usage:
#   scripts/engine-release.sh                     # emit deterministic tar archive on stdout
#   scripts/engine-release.sh pack                # same as no-arg
#   scripts/engine-release.sh deploy [HOST] [--dry-run] [--build-id ID] [--health-timeout 30]
#   scripts/engine-release.sh rollback [HOST] [--dry-run] [--health-timeout 30]
#   scripts/engine-release.sh status [HOST]
set -euo pipefail
cd "$(dirname "$0")/.."

DEFAULT_HOST="${STOKE_DEPLOY_HOST:-stoke-fhir-me.exe.xyz}"
UNIT="${STOKE_UNIT:-stoke-engine-preview.service}"
STOKE_ROOT="${STOKE_ROOT:-/home/exedev/stoke}"
PORT="${STOKE_PORT:-8000}"
DEPLOY_TMP_TAR=""
cleanup_tmp() { [[ -n "${DEPLOY_TMP_TAR:-}" ]] && rm -f "$DEPLOY_TMP_TAR"; DEPLOY_TMP_TAR=""; }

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
  local host="$DEFAULT_HOST" dry_run=0 build_id="" health_timeout=30
  [[ $# -gt 0 && "$1" != --* ]] && { host="$1"; shift; }
  while [[ $# -gt 0 ]]; do
    case "$1" in
      --dry-run)        dry_run=1; shift ;;
      --build-id)       build_id="${2:-}"; shift 2 ;;
      --health-timeout) health_timeout="${2:-}"; shift 2 ;;
      *)                echo "error: unknown deploy flag: $1" >&2; exit 1 ;;
    esac
  done

  DEPLOY_TMP_TAR="$(mktemp /tmp/stoke-release.XXXXXX.tar)"
  trap cleanup_tmp EXIT
  emit_archive > "$DEPLOY_TMP_TAR"
  local full_sha tar_size
  full_sha="$(sha256sum "$DEPLOY_TMP_TAR" | awk '{print $1}')"
  [[ -z "$build_id" ]] && build_id="${full_sha:0:16}"
  tar_size="$(du -h "$DEPLOY_TMP_TAR" | awk '{print $1}')"
  echo "[engine-release] Archive built: build_id=${build_id} sha256=${full_sha} size=${tar_size}"

  if [[ "$dry_run" -eq 1 ]]; then
    echo "[engine-release] [dry-run] Would deploy build_id=${build_id} to ${host}:${STOKE_ROOT}/app (${UNIT}, timeout=${health_timeout}s)"
    cleanup_tmp; trap - EXIT; return 0
  fi

  local remote_tar="/tmp/stoke-release-${build_id}.tar"
  scp -q "$DEPLOY_TMP_TAR" "${host}:${remote_tar}"
  ssh "$host" bash -s -- "$remote_tar" "$build_id" "$STOKE_ROOT" "$UNIT" "$PORT" "$health_timeout" <<'REMOTE'
set -euo pipefail
tar_file="$1" build_id="$2" root="$3" unit="$4" port="$5" timeout="$6"
trap 'rm -f "$tar_file"' EXIT
exec 9>"${root}/.deploy.lock"
flock -w 30 9 || { echo "error: another deploy is in progress" >&2; exit 1; }

healthcheck() {
  local deadline=$((SECONDS + timeout))
  while (( SECONDS < deadline )); do
    if curl -fsS --max-time 3 "http://127.0.0.1:${port}/healthz" 2>/dev/null | grep -q '"ok":true' \
       && [[ "$(curl -sS --max-time 3 -o /dev/null -w '%{http_code}' "http://127.0.0.1:${port}/" 2>/dev/null)" == "200" ]]; then
      return 0
    fi
    sleep 1
  done
  return 1
}

set_build_id() {
  local file="$1" id="$2"
  local tmp="${file}.tmp.$$"
  { grep -v '^STOKE_BUILD_ID=' "$file" || true; printf 'STOKE_BUILD_ID=%s\n' "$id"; } > "$tmp"
  install -m 0600 "$tmp" "$file"
  rm -f "$tmp"
}

rm -rf "${root}/app.next" && mkdir -p "${root}/app.next"
tar -xf "$tar_file" -C "${root}/app.next"
[[ -f "${root}/app.next/server.ts" ]] || { echo "error: archive missing server.ts" >&2; rm -rf "${root}/app.next"; exit 1; }
[[ -d "${root}/node_modules" ]] && ln -sfn "${root}/node_modules" "${root}/app.next/node_modules"

env_file="${root}/engine.env"
env_bak="${root}/engine.env.prev"
prev_build_id=""
if [[ -f "$env_file" ]]; then
  install -m 0600 "$env_file" "$env_bak"
  prev_build_id="$(sed -n 's/^STOKE_BUILD_ID=//p' "$env_file" | tail -n 1)"
  set_build_id "$env_file" "$build_id"
fi

rm -rf "${root}/app-prev"
[[ -d "${root}/app" ]] && mv "${root}/app" "${root}/app-prev"
mv "${root}/app.next" "${root}/app"

if ! sudo systemctl restart "$unit" || ! healthcheck; then
  echo "[engine-release] Deploy healthcheck failed; rolling back to app-prev..." >&2
  rm -rf "${root}/app"
  [[ -d "${root}/app-prev" ]] && mv "${root}/app-prev" "${root}/app"
  if [[ -f "$env_file" && -n "$prev_build_id" ]]; then
    set_build_id "$env_file" "$prev_build_id"
  elif [[ -f "$env_bak" ]]; then
    install -m 0600 "$env_bak" "$env_file"
  fi
  if ! sudo systemctl restart "$unit" || ! healthcheck; then
    echo "[engine-release] CRITICAL: rollback healthcheck ALSO failed on ${unit}!" >&2
  fi
  exit 1
fi
echo "[engine-release] Deployed build_id=${build_id} cleanly on ${unit}"
REMOTE
  cleanup_tmp; trap - EXIT
}

cmd_rollback() {
  local host="$DEFAULT_HOST" dry_run=0 health_timeout=30
  [[ $# -gt 0 && "$1" != --* ]] && { host="$1"; shift; }
  while [[ $# -gt 0 ]]; do
    case "$1" in
      --dry-run)        dry_run=1; shift ;;
      --health-timeout) health_timeout="${2:-}"; shift 2 ;;
      *)                echo "error: unknown rollback flag: $1" >&2; exit 1 ;;
    esac
  done
  [[ "$dry_run" -eq 1 ]] && { echo "[engine-release] [dry-run] Would swap ${STOKE_ROOT}/app <-> app-prev on ${host} and restart ${UNIT}"; return 0; }
  ssh "$host" bash -s -- "$STOKE_ROOT" "$UNIT" "$PORT" "$health_timeout" <<'REMOTE'
set -euo pipefail
root="$1" unit="$2" port="$3" timeout="$4"
exec 9>"${root}/.deploy.lock"
flock -w 30 9 || { echo "error: another deploy is in progress" >&2; exit 1; }
[[ -d "${root}/app-prev" ]] || { echo "error: no app-prev directory to roll back to" >&2; exit 1; }
rm -rf "${root}/app.failed"
mv "${root}/app" "${root}/app.failed"
mv "${root}/app-prev" "${root}/app"
mv "${root}/app.failed" "${root}/app-prev"
if [[ -f "${root}/engine.env" && -f "${root}/engine.env.prev" ]]; then
  prev_id="$(sed -n 's/^STOKE_BUILD_ID=//p' "${root}/engine.env.prev" | tail -n 1)"
  if [[ -n "$prev_id" ]]; then
    tmp="${root}/engine.env.tmp.$$"
    { grep -v '^STOKE_BUILD_ID=' "${root}/engine.env" || true; printf 'STOKE_BUILD_ID=%s\n' "$prev_id"; } > "$tmp"
    install -m 0600 "$tmp" "${root}/engine.env"
    rm -f "$tmp"
  fi
fi
sudo systemctl restart "$unit"
deadline=$((SECONDS + timeout))
while (( SECONDS < deadline )); do
  if curl -fsS --max-time 3 "http://127.0.0.1:${port}/healthz" 2>/dev/null | grep -q '"ok":true' \
     && [[ "$(curl -sS --max-time 3 -o /dev/null -w '%{http_code}' "http://127.0.0.1:${port}/" 2>/dev/null)" == "200" ]]; then
    echo "[engine-release] Rollback healthy on ${unit}"
    exit 0
  fi
  sleep 1
done
echo "error: rollback healthcheck failed" >&2; exit 1
REMOTE
}

cmd_status() {
  local host="${1:-$DEFAULT_HOST}"
  ssh "$host" "systemctl is-active ${UNIT}; grep '^STOKE_BUILD_ID=' ${STOKE_ROOT}/engine.env 2>/dev/null || true; curl -fsS http://127.0.0.1:${PORT}/healthz && echo ''"
}

case "${1:-pack}" in
  pack)     emit_archive ;;
  deploy)   shift; cmd_deploy "$@" ;;
  rollback) shift; cmd_rollback "$@" ;;
  status)   shift; cmd_status "$@" ;;
  -h|--help) sed -n '2,10p' "$0" | sed 's/^# \{0,1\}//' ;;
  *)        echo "error: unknown subcommand '$1' (expected pack|deploy|rollback|status)" >&2; exit 1 ;;
esac
