#!/usr/bin/env bash
# Zero-downtime blue/green deployment & Caddy reverse-proxy manager for Stoke.
#
# Architecture:
#   - Caddy listens on :8000 (the exe.dev / public origin port) and proxies to
#     the active backend slot on 127.0.0.1:8001 (blue) or 127.0.0.1:8002 (green).
#   - On deploy:
#       1. Unpack release archive into inactive slot (/home/exedev/stoke/slots/<port>/app)
#          and symlink shared node_modules.
#       2. Start stoke-engine@<slot>.service.
#       3. Healthcheck http://127.0.0.1:<slot>/ops/stats (HTTP 200 + JSON readCache)
#          and http://127.0.0.1:<slot>/ (HTTP 200). On failure, stop candidate slot
#          and abort with zero impact to live traffic.
#       4. Atomically swap /etc/caddy/stoke-upstream.caddy and reload Caddy
#          (zero dropped connections / 0 ms 502s).
#       5. Verify http://127.0.0.1:8000/ops/stats through Caddy.
#       6. Gracefully drain old slot (sleep --drain-sec, then SIGTERM via systemctl stop
#          so stopApplication() flushes all dirty Yjs rooms via flushPersist()).
#   - Single-slot fallback:
#       When Caddy is not installed or not configured with /etc/caddy/stoke-upstream.caddy,
#       falls back cleanly to atomic directory swap (/home/exedev/stoke/app + app-prev)
#       and restart of stoke-engine-preview.service.
#
# Usage:
#   scripts/ops/caddy-bluegreen.sh init [--dry-run] [--initial-slot 8001]
#   scripts/ops/caddy-bluegreen.sh status
#   scripts/ops/caddy-bluegreen.sh deploy <release.tar|release_dir> [--build-id ID]
#                                         [--drain-sec 5] [--health-timeout 30]
#                                         [--force-single-slot] [--dry-run]
#   scripts/ops/caddy-bluegreen.sh rollback [--dry-run] [--drain-sec 5] [--health-timeout 30]
set -euo pipefail

STOKE_ROOT="${STOKE_ROOT:-/home/exedev/stoke}"
STOKE_USER="${STOKE_USER:-exedev}"
STOKE_GROUP="${STOKE_GROUP:-exedev}"
PUBLIC_PORT="${STOKE_PUBLIC_PORT:-8000}"
BLUE_PORT="${STOKE_BLUE_PORT:-8001}"
GREEN_PORT="${STOKE_GREEN_PORT:-8002}"
SINGLE_UNIT="${STOKE_SINGLE_UNIT:-stoke-engine-preview.service}"
CADDYFILE="${STOKE_CADDYFILE:-/etc/caddy/Caddyfile}"
UPSTREAM_CONF="${STOKE_UPSTREAM_CONF:-/etc/caddy/stoke-upstream.caddy}"
STATE_FILE="${STOKE_ROOT}/active-slot"

die() { echo "error: $*" >&2; exit 1; }
info() { echo "[bluegreen] $*"; }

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

render_caddyfile() {
  cat <<EOF
# Managed by scripts/ops/caddy-bluegreen.sh
# Admin API stays loopback-only for atomic config reloads.
{
	admin 127.0.0.1:2019
	auto_https off
}

:${PUBLIC_PORT} {
	import ${UPSTREAM_CONF}
}
EOF
}

render_upstream() {
  local slot="$1"
  cat <<EOF
# Active Stoke slot (managed atomically by scripts/ops/caddy-bluegreen.sh)
reverse_proxy 127.0.0.1:${slot} {
	# Unbuffered streaming for /live SSE and real-time Yjs WebSocket upgrades.
	flush_interval -1
	header_up Host {http.request.host}
	header_up X-Real-IP {http.request.remote.host}
	header_up X-Forwarded-Proto {http.request.scheme}
	transport http {
		dial_timeout 5s
		read_timeout 0
		write_timeout 0
	}
}
EOF
}

is_caddy_bluegreen_ready() {
  command -v caddy >/dev/null 2>&1 \
    && [[ -f "$CADDYFILE" ]] \
    && [[ -f "$UPSTREAM_CONF" ]] \
    && command -v systemctl >/dev/null 2>&1 \
    && systemctl is-active --quiet caddy 2>/dev/null
}

current_slot() {
  if [[ -f "$UPSTREAM_CONF" ]]; then
    local found
    found="$(grep -Eo "127\.0\.0\.1:(${BLUE_PORT}|${GREEN_PORT})" "$UPSTREAM_CONF" | head -n1 | cut -d: -f2 || true)"
    if [[ "$found" == "$BLUE_PORT" || "$found" == "$GREEN_PORT" ]]; then
      echo "$found"
      return 0
    fi
  fi
  if [[ -f "$STATE_FILE" ]]; then
    local saved
    saved="$(tr -d '[:space:]' < "$STATE_FILE")"
    if [[ "$saved" == "$BLUE_PORT" || "$saved" == "$GREEN_PORT" ]]; then
      echo "$saved"
      return 0
    fi
  fi
  echo ""
}

other_slot() {
  local active="$1"
  if [[ "$active" == "$BLUE_PORT" ]]; then
    echo "$GREEN_PORT"
  else
    echo "$BLUE_PORT"
  fi
}

healthcheck_port() {
  local port="$1"
  local timeout="${2:-30}"
  local deadline=$((SECONDS + timeout))
  local stats_body root_code

  info "Healthchecking http://127.0.0.1:${port} (timeout ${timeout}s)..."
  while (( SECONDS < deadline )); do
    if stats_body="$(curl -fsS --max-time 3 "http://127.0.0.1:${port}/ops/stats" 2>/dev/null)"; then
      if [[ "$stats_body" == *'"readCache"'* ]]; then
        root_code="$(curl -sS -o /dev/null -w '%{http_code}' --max-time 3 "http://127.0.0.1:${port}/" 2>/dev/null || echo 000)"
        if [[ "$root_code" == "200" ]]; then
          info "Healthcheck passed on :${port} (/ops/stats=200 + readCache, /=200)."
          return 0
        fi
      fi
    fi
    sleep 1
  done
  echo "error: Healthcheck failed on :${port} after ${timeout}s" >&2
  return 1
}

update_build_id() {
  local build_id="$1"
  local env_file="${STOKE_ROOT}/engine.env"
  [[ -n "$build_id" && -f "$env_file" ]] || return 0
  local tmp
  tmp="$(mktemp)"
  chmod 0600 "$tmp"
  if grep -q '^STOKE_BUILD_ID=' "$env_file"; then
    sed "s|^STOKE_BUILD_ID=.*|STOKE_BUILD_ID=${build_id}|" "$env_file" > "$tmp"
  else
    cat "$env_file" > "$tmp"
    printf '\nSTOKE_BUILD_ID=%s\n' "$build_id" >> "$tmp"
  fi
  mv "$tmp" "$env_file"
  info "Updated STOKE_BUILD_ID=${build_id} in ${env_file}"
}

unpack_release_to() {
  local src="$1"
  local dest="$2"
  local staging="${dest}.staging.$$"
  rm -rf "$staging"
  mkdir -p "$staging"
  if [[ -d "$src" ]]; then
    cp -a "${src}/." "$staging/"
  elif [[ -f "$src" ]]; then
    case "$src" in
      *.tar.gz|*.tgz) tar -xzf "$src" -C "$staging" ;;
      *.tar.zst)      zstd -dc "$src" | tar -xf - -C "$staging" ;;
      *)              tar -xf "$src" -C "$staging" ;;
    esac
  else
    rm -rf "$staging"
    die "Release source does not exist: $src"
  fi
  [[ -f "${staging}/server.ts" ]] || { rm -rf "$staging"; die "Release missing server.ts"; }
  if [[ -d "${STOKE_ROOT}/node_modules" && ! -e "${staging}/node_modules" ]]; then
    ln -s "${STOKE_ROOT}/node_modules" "${staging}/node_modules"
  fi
  rm -rf "$dest"
  mv "$staging" "$dest"
}

switch_caddy_upstream() {
  local target_slot="$1"
  local tmp
  tmp="$(mktemp)"
  render_upstream "$target_slot" > "$tmp"
  run_root install -m 0644 "$tmp" "${UPSTREAM_CONF}.new"
  rm -f "$tmp"
  run_root mv -f "${UPSTREAM_CONF}.new" "$UPSTREAM_CONF"
  run_root caddy validate --config "$CADDYFILE" --adapter caddyfile >/dev/null
  run_root caddy reload --config "$CADDYFILE" --adapter caddyfile
  printf '%s\n' "$target_slot" > "$STATE_FILE"
  info "Atomically switched Caddy :${PUBLIC_PORT} -> 127.0.0.1:${target_slot}"
}

cmd_init() {
  local dry_run=0
  local initial_slot="$BLUE_PORT"
  while [[ $# -gt 0 ]]; do
    case "$1" in
      --dry-run)      dry_run=1; shift ;;
      --initial-slot) initial_slot="${2:-}"; shift 2 ;;
      *)              die "Unknown init flag: $1" ;;
    esac
  done
  [[ "$initial_slot" == "$BLUE_PORT" || "$initial_slot" == "$GREEN_PORT" ]] || die "Initial slot must be ${BLUE_PORT} or ${GREEN_PORT}"

  if [[ "$dry_run" -eq 1 ]]; then
    info "[dry-run] Would write ${CADDYFILE}:"
    render_caddyfile
    echo ""
    info "[dry-run] Would write ${UPSTREAM_CONF}:"
    render_upstream "$initial_slot"
    echo ""
    info "[dry-run] Would create ${STOKE_ROOT}/slots/{${BLUE_PORT},${GREEN_PORT}} and install stoke-engine@.service via systemd-harden.sh --install-slots"
    return 0
  fi

  command -v caddy >/dev/null 2>&1 || die "caddy binary not found. Install Caddy first (see docs/operations.md)."
  mkdir -p "${STOKE_ROOT}/slots/${BLUE_PORT}" "${STOKE_ROOT}/slots/${GREEN_PORT}"
  run_root mkdir -p "$(dirname "$CADDYFILE")" "$(dirname "$UPSTREAM_CONF")"

  local tmp_cf tmp_up
  tmp_cf="$(mktemp)"
  tmp_up="$(mktemp)"
  trap 'rm -f "$tmp_cf" "$tmp_up"' RETURN
  render_caddyfile > "$tmp_cf"
  render_upstream "$initial_slot" > "$tmp_up"

  run_root install -m 0644 "$tmp_cf" "$CADDYFILE"
  run_root install -m 0644 "$tmp_up" "$UPSTREAM_CONF"
  run_root caddy validate --config "$CADDYFILE" --adapter caddyfile
  printf '%s\n' "$initial_slot" > "$STATE_FILE"

  local script_dir
  script_dir="$(cd "$(dirname "$0")" && pwd)"
  if [[ -x "${script_dir}/systemd-harden.sh" ]]; then
    bash "${script_dir}/systemd-harden.sh" --apply --install-slots
  fi

  info "Initialized Caddy config (${CADDYFILE}) and slot directories (${STOKE_ROOT}/slots/{${BLUE_PORT},${GREEN_PORT}})."
  info "Next: seed slot ${initial_slot}, start stoke-engine@${initial_slot}.service, stop ${SINGLE_UNIT}, and enable/start caddy."
}

cmd_status() {
  if is_caddy_bluegreen_ready; then
    local active
    active="$(current_slot)"
    info "Mode: blue/green (Caddy active on :${PUBLIC_PORT})"
    info "Active slot: :${active:-unknown}"
    for port in "$BLUE_PORT" "$GREEN_PORT"; do
      local unit_state http_code
      unit_state="$(systemctl is-active "stoke-engine@${port}.service" 2>/dev/null || echo inactive)"
      http_code="$(curl -sS -o /dev/null -w '%{http_code}' --max-time 2 "http://127.0.0.1:${port}/ops/stats" 2>/dev/null || echo down)"
      info "  Slot :${port} -> systemd=${unit_state}, /ops/stats=${http_code}"
    done
  else
    local unit_state http_code
    unit_state="$(systemctl is-active "$SINGLE_UNIT" 2>/dev/null || echo unknown)"
    http_code="$(curl -sS -o /dev/null -w '%{http_code}' --max-time 2 "http://127.0.0.1:${PUBLIC_PORT}/ops/stats" 2>/dev/null || echo down)"
    info "Mode: single-slot fallback (${SINGLE_UNIT} on :${PUBLIC_PORT}; Caddy blue/green not active)"
    info "  ${SINGLE_UNIT} -> systemd=${unit_state}, /ops/stats=${http_code}"
  fi
}

cmd_deploy() {
  local src="${1:-}"
  [[ -n "$src" ]] || die "Usage: caddy-bluegreen.sh deploy <release.tar|release_dir> [options]"
  shift

  local build_id="" drain_sec=5 health_timeout=30 force_single=0 dry_run=0
  while [[ $# -gt 0 ]]; do
    case "$1" in
      --build-id)          build_id="${2:-}"; shift 2 ;;
      --drain-sec)         drain_sec="${2:-}"; shift 2 ;;
      --health-timeout)    health_timeout="${2:-}"; shift 2 ;;
      --force-single-slot) force_single=1; shift ;;
      --dry-run)           dry_run=1; shift ;;
      *)                   die "Unknown deploy flag: $1" ;;
    esac
  done

  [[ "$drain_sec" =~ ^[0-9]+$ ]] || die "Invalid --drain-sec: $drain_sec"
  [[ "$health_timeout" =~ ^[0-9]+$ ]] || die "Invalid --health-timeout: $health_timeout"

  local mode="single-slot"
  if [[ "$force_single" -eq 0 ]] && is_caddy_bluegreen_ready; then
    mode="bluegreen"
  fi

  if [[ "$mode" == "bluegreen" ]]; then
    local active next
    active="$(current_slot)"
    next="$(other_slot "${active:-$GREEN_PORT}")"
    info "Blue/green deploy: active=:${active:-none} -> candidate=:${next} (source=${src})"

    if [[ "$dry_run" -eq 1 ]]; then
      info "[dry-run] 1. Unpack ${src} -> ${STOKE_ROOT}/slots/${next}/app (+ symlink node_modules)"
      [[ -n "$build_id" ]] && info "[dry-run] 2. Update STOKE_BUILD_ID=${build_id} in ${STOKE_ROOT}/engine.env"
      info "[dry-run] 3. systemctl restart stoke-engine@${next}.service"
      info "[dry-run] 4. Healthcheck http://127.0.0.1:${next}/ops/stats & / (timeout ${health_timeout}s)"
      info "[dry-run] 5. Atomic swap ${UPSTREAM_CONF} -> 127.0.0.1:${next} + caddy validate + caddy reload"
      info "[dry-run] 6. Verify http://127.0.0.1:${PUBLIC_PORT}/ops/stats via Caddy"
      if [[ -n "$active" && "$active" != "$next" ]]; then
        info "[dry-run] 7. Drain ${drain_sec}s, then systemctl stop stoke-engine@${active}.service (SIGTERM -> Yjs flushPersist)"
      fi
      return 0
    fi

    mkdir -p "${STOKE_ROOT}/slots/${next}"
    unpack_release_to "$src" "${STOKE_ROOT}/slots/${next}/app"
    [[ -n "$build_id" ]] && update_build_id "$build_id"

    info "Starting candidate slot stoke-engine@${next}.service..."
    run_root systemctl restart "stoke-engine@${next}.service"

    if ! healthcheck_port "$next" "$health_timeout"; then
      info "Aborting cutover: stopping unhealthy candidate slot :${next} (live traffic untouched on :${active})."
      run_root systemctl stop "stoke-engine@${next}.service" || true
      exit 1
    fi

    switch_caddy_upstream "$next"
    if ! healthcheck_port "$PUBLIC_PORT" 10; then
      info "Public proxy check failed after switch! Rolling back Caddy to :${active}..."
      [[ -n "$active" ]] && switch_caddy_upstream "$active"
      run_root systemctl stop "stoke-engine@${next}.service" || true
      exit 1
    fi

    if [[ -n "$active" && "$active" != "$next" ]]; then
      info "Draining old slot :${active} for ${drain_sec}s before graceful SIGTERM..."
      sleep "$drain_sec"
      run_root systemctl stop "stoke-engine@${active}.service" || true
      info "Old slot :${active} stopped cleanly (Yjs flushPersist + drain complete)."
    fi
    info "Zero-downtime deploy complete. Active slot: :${next}"
  else
    info "Single-slot fallback deploy (${SINGLE_UNIT} on :${PUBLIC_PORT}, source=${src})"
    if [[ "$dry_run" -eq 1 ]]; then
      info "[dry-run] 1. Unpack ${src} -> ${STOKE_ROOT}/app.next (+ symlink node_modules)"
      info "[dry-run] 2. Rotate ${STOKE_ROOT}/app -> ${STOKE_ROOT}/app-prev, move app.next -> app"
      [[ -n "$build_id" ]] && info "[dry-run] 3. Update STOKE_BUILD_ID=${build_id} in ${STOKE_ROOT}/engine.env"
      info "[dry-run] 4. systemctl restart ${SINGLE_UNIT} (SIGTERM -> Yjs flushPersist)"
      info "[dry-run] 5. Healthcheck http://127.0.0.1:${PUBLIC_PORT}/ops/stats & / (timeout ${health_timeout}s)"
      return 0
    fi

    unpack_release_to "$src" "${STOKE_ROOT}/app.next"
    rm -rf "${STOKE_ROOT}/app-prev"
    [[ -d "${STOKE_ROOT}/app" ]] && mv "${STOKE_ROOT}/app" "${STOKE_ROOT}/app-prev"
    mv "${STOKE_ROOT}/app.next" "${STOKE_ROOT}/app"
    [[ -n "$build_id" ]] && update_build_id "$build_id"

    info "Restarting ${SINGLE_UNIT}..."
    run_root systemctl restart "$SINGLE_UNIT"
    healthcheck_port "$PUBLIC_PORT" "$health_timeout"
    info "Single-slot deploy complete on :${PUBLIC_PORT}."
  fi
}

cmd_rollback() {
  local dry_run=0 drain_sec=5 health_timeout=30
  while [[ $# -gt 0 ]]; do
    case "$1" in
      --dry-run)        dry_run=1; shift ;;
      --drain-sec)      drain_sec="${2:-}"; shift 2 ;;
      --health-timeout) health_timeout="${2:-}"; shift 2 ;;
      *)                die "Unknown rollback flag: $1" ;;
    esac
  done

  if is_caddy_bluegreen_ready; then
    local active prev
    active="$(current_slot)"
    [[ -n "$active" ]] || die "Cannot determine active slot for rollback"
    prev="$(other_slot "$active")"
    [[ -f "${STOKE_ROOT}/slots/${prev}/app/server.ts" ]] || die "Previous slot :${prev} has no deployed app"

    if [[ "$dry_run" -eq 1 ]]; then
      info "[dry-run] Would start stoke-engine@${prev}.service, healthcheck :${prev}, switch Caddy :${PUBLIC_PORT} -> :${prev}, drain ${drain_sec}s, and stop :${active}."
      return 0
    fi

    run_root systemctl restart "stoke-engine@${prev}.service"
    healthcheck_port "$prev" "$health_timeout"
    switch_caddy_upstream "$prev"
    sleep "$drain_sec"
    run_root systemctl stop "stoke-engine@${active}.service" || true
    info "Rolled back Caddy :${PUBLIC_PORT} from :${active} -> :${prev}."
  else
    [[ -f "${STOKE_ROOT}/app-prev/server.ts" ]] || die "No ${STOKE_ROOT}/app-prev available for single-slot rollback"
    if [[ "$dry_run" -eq 1 ]]; then
      info "[dry-run] Would swap ${STOKE_ROOT}/app-prev -> ${STOKE_ROOT}/app and restart ${SINGLE_UNIT}."
      return 0
    fi
    mv "${STOKE_ROOT}/app" "${STOKE_ROOT}/app.failed.$$"
    mv "${STOKE_ROOT}/app-prev" "${STOKE_ROOT}/app"
    rm -rf "${STOKE_ROOT}/app.failed.$$"
    run_root systemctl restart "$SINGLE_UNIT"
    healthcheck_port "$PUBLIC_PORT" "$health_timeout"
    info "Single-slot rollback complete on :${PUBLIC_PORT}."
  fi
}

case "${1:-}" in
  init)     shift; cmd_init "$@" ;;
  status)   shift; cmd_status "$@" ;;
  deploy)   shift; cmd_deploy "$@" ;;
  rollback) shift; cmd_rollback "$@" ;;
  -h|--help|"") usage; exit 0 ;;
  *)        die "Unknown command: $1 (expected init|status|deploy|rollback)" ;;
esac
