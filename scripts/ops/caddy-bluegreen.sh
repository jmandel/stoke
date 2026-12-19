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
#       3. Healthcheck http://127.0.0.1:<slot>/healthz (HTTP 200 + {"ok":true})
#          and http://127.0.0.1:<slot>/ (HTTP 200). On failure, stop candidate slot
#          and abort with zero impact to live traffic.
#       4. Validate candidate Caddy config, then atomically swap
#          /etc/caddy/stoke-upstream.caddy and reload Caddy (restoring on failure).
#       5. Verify http://127.0.0.1:8000/healthz and / through Caddy.
#       6. Toggle systemd enable/disable on stoke-engine@{8001,8002}.service so
#          reboots keep the active slot, then gracefully drain old slot (sleep
#          --drain-sec, then SIGTERM via systemctl stop so stopApplication()
#          flushes all dirty Yjs rooms via flushPersist()).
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
TRUSTED_PROXIES="${STOKE_TRUSTED_PROXIES:-private_ranges}"
STATE_FILE="${STOKE_ROOT}/active-slot"
LOCK_FILE="${STOKE_LOCK_FILE:-${STOKE_ROOT}/.bluegreen.lock}"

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

acquire_deploy_lock() {
  command -v flock >/dev/null 2>&1 || die "flock is required to serialize deploy/rollback operations"
  mkdir -p "$(dirname "$LOCK_FILE")"
  exec 9>"$LOCK_FILE"
  if ! flock -n 9; then
    die "Another blue/green deploy or rollback is already in progress (lock: ${LOCK_FILE})"
  fi
}

render_caddyfile() {
  local upstream_path="${1:-$UPSTREAM_CONF}"
  cat <<EOF
# Managed by scripts/ops/caddy-bluegreen.sh
# Admin API stays loopback-only for atomic config reloads.
{
	admin 127.0.0.1:2019
	auto_https off
	servers {
		trusted_proxies static ${TRUSTED_PROXIES}
	}
}

:${PUBLIC_PORT} {
	import ${upstream_path}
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
	header_up X-Forwarded-For {client_ip}
	header_up X-Real-IP {client_ip}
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
  local health_code health_body root_code tmp_body
  tmp_body="$(mktemp)"

  info "Healthchecking http://127.0.0.1:${port} (timeout ${timeout}s)..."
  while (( SECONDS < deadline )); do
    health_code="$(curl -sS -o "$tmp_body" -w '%{http_code}' --max-time 3 "http://127.0.0.1:${port}/healthz" 2>/dev/null || true)"
    if [[ "$health_code" == "200" ]]; then
      health_body="$(cat "$tmp_body" 2>/dev/null || true)"
      if [[ "$health_body" == *'"ok":true'* || "$health_body" == *'"ok": true'* ]]; then
        root_code="$(curl -sS -o /dev/null -w '%{http_code}' --max-time 3 "http://127.0.0.1:${port}/" 2>/dev/null || true)"
        if [[ "$root_code" == "200" ]]; then
          rm -f "$tmp_body"
          info "Healthcheck passed on :${port} (/healthz=200, /=200)."
          return 0
        fi
      fi
    elif [[ "$health_code" == "404" ]]; then
      # Compatibility fallback for pre-/healthz builds (e.g., first-deploy rollback).
      root_code="$(curl -sS -o /dev/null -w '%{http_code}' --max-time 3 "http://127.0.0.1:${port}/" 2>/dev/null || true)"
      if [[ "$root_code" == "200" ]]; then
        rm -f "$tmp_body"
        info "Healthcheck passed on :${port} (/healthz=404 legacy fallback, /=200)."
        return 0
      fi
    fi
    sleep 1
  done
  rm -f "$tmp_body"
  echo "error: Healthcheck failed on :${port} after ${timeout}s" >&2
  return 1
}

write_slot_env() {
  local slot="$1"
  local build_id="${2:-}"
  local slot_dir="${STOKE_ROOT}/slots/${slot}"
  local slot_env="${slot_dir}/slot.env"
  mkdir -p "$slot_dir"
  local tmp
  tmp="$(mktemp)"
  chmod 0600 "$tmp"
  {
    printf '# Managed per-slot environment by scripts/ops/caddy-bluegreen.sh\n'
    printf 'PORT=%s\n' "$slot"
    printf 'STOKE_TRUST_PROXY=1\n'
    if [[ -n "$build_id" ]]; then
      printf 'STOKE_BUILD_ID=%s\n' "$build_id"
    fi
  } > "$tmp"
  mv "$tmp" "$slot_env"
  info "Wrote per-slot env ${slot_env} (PORT=${slot}, STOKE_TRUST_PROXY=1${build_id:+, STOKE_BUILD_ID=${build_id}})"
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

set_enabled_slot() {
  local active_slot="$1"
  local inactive_slot active_state inactive_state
  inactive_slot="$(other_slot "$active_slot")"
  if ! run_root systemctl enable "stoke-engine@${active_slot}.service"; then
    die "Failed to enable stoke-engine@${active_slot}.service for boot; leaving stoke-engine@${inactive_slot}.service untouched."
  fi
  active_state="$(systemctl is-enabled "stoke-engine@${active_slot}.service" 2>/dev/null || true)"
  [[ "$active_state" == "enabled" ]] \
    || die "Expected stoke-engine@${active_slot}.service to be enabled after systemctl enable, got: ${active_state:-unknown}"
  if ! run_root systemctl disable "stoke-engine@${inactive_slot}.service"; then
    die "Enabled stoke-engine@${active_slot}.service, but failed to disable stoke-engine@${inactive_slot}.service."
  fi
  inactive_state="$(systemctl is-enabled "stoke-engine@${inactive_slot}.service" 2>/dev/null || true)"
  if [[ "$inactive_state" == "enabled" ]]; then
    die "Expected stoke-engine@${inactive_slot}.service to be disabled, but systemctl is-enabled still reports enabled."
  fi
  info "Updated boot enablement: enabled stoke-engine@${active_slot}.service (${active_state}), disabled stoke-engine@${inactive_slot}.service (${inactive_state:-disabled})"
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
  local tmp_up tmp_cf
  # Note: switch_caddy_upstream is called inside `if ! ...`, where Bash suppresses `set -e`.
  # Every command below is explicitly checked so no filesystem or reload failure can slip through.
  tmp_up="$(mktemp)" || return 1
  tmp_cf="$(mktemp)" || { rm -f "$tmp_up"; return 1; }
  if ! render_upstream "$target_slot" > "$tmp_up" || ! render_caddyfile "$tmp_up" > "$tmp_cf"; then
    rm -f "$tmp_up" "$tmp_cf"
    echo "error: Failed to render candidate Caddy config for slot :${target_slot}." >&2
    return 1
  fi

  # Validate candidate config BEFORE touching live UPSTREAM_CONF.
  if ! run_root caddy validate --config "$tmp_cf" --adapter caddyfile >/dev/null; then
    rm -f "$tmp_up" "$tmp_cf"
    echo "error: Caddy config validation failed for slot :${target_slot}; live config untouched." >&2
    return 1
  fi
  rm -f "$tmp_cf"

  local had_backup=0
  if [[ -f "$UPSTREAM_CONF" ]]; then
    if ! run_root cp -a "$UPSTREAM_CONF" "${UPSTREAM_CONF}.bak"; then
      rm -f "$tmp_up"
      echo "error: Failed to back up ${UPSTREAM_CONF} before cutover." >&2
      return 1
    fi
    had_backup=1
  fi

  if ! run_root install -m 0644 "$tmp_up" "${UPSTREAM_CONF}.new"; then
    rm -f "$tmp_up"
    [[ "$had_backup" -eq 1 ]] && run_root rm -f "${UPSTREAM_CONF}.bak" || true
    echo "error: Failed to install staged upstream config ${UPSTREAM_CONF}.new." >&2
    return 1
  fi
  rm -f "$tmp_up"

  if ! run_root mv -f "${UPSTREAM_CONF}.new" "$UPSTREAM_CONF"; then
    run_root rm -f "${UPSTREAM_CONF}.new" || true
    [[ "$had_backup" -eq 1 ]] && run_root rm -f "${UPSTREAM_CONF}.bak" || true
    echo "error: Failed to atomically replace ${UPSTREAM_CONF}." >&2
    return 1
  fi

  if [[ "$(current_slot)" != "$target_slot" ]]; then
    echo "error: Verification failed: ${UPSTREAM_CONF} does not select slot :${target_slot} after rename." >&2
    if [[ "$had_backup" -eq 1 ]]; then
      run_root mv -f "${UPSTREAM_CONF}.bak" "$UPSTREAM_CONF" || true
    fi
    return 1
  fi

  if ! run_root caddy reload --config "$CADDYFILE" --adapter caddyfile; then
    echo "error: Caddy reload failed for slot :${target_slot}; restoring previous ${UPSTREAM_CONF}." >&2
    if [[ "$had_backup" -eq 1 ]]; then
      if run_root mv -f "${UPSTREAM_CONF}.bak" "$UPSTREAM_CONF"; then
        run_root caddy reload --config "$CADDYFILE" --adapter caddyfile >/dev/null 2>&1 || true
      else
        echo "error: Failed to restore ${UPSTREAM_CONF}.bak after reload failure." >&2
      fi
    fi
    return 1
  fi

  if [[ "$(current_slot)" != "$target_slot" ]]; then
    echo "error: Post-reload verification failed: ${UPSTREAM_CONF} does not select slot :${target_slot}." >&2
    return 1
  fi

  if [[ "$had_backup" -eq 1 ]]; then
    run_root rm -f "${UPSTREAM_CONF}.bak" || true
  fi
  if ! printf '%s\n' "$target_slot" > "$STATE_FILE"; then
    echo "error: Failed to persist active slot :${target_slot} to ${STATE_FILE}." >&2
    return 1
  fi
  info "Atomically switched Caddy :${PUBLIC_PORT} -> 127.0.0.1:${target_slot}"
  return 0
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

  local tmp_cf tmp_up tmp_validate_cf
  tmp_cf="$(mktemp)"
  tmp_up="$(mktemp)"
  tmp_validate_cf="$(mktemp)"
  render_caddyfile > "$tmp_cf"
  render_upstream "$initial_slot" > "$tmp_up"
  render_caddyfile "$tmp_up" > "$tmp_validate_cf"

  if ! run_root caddy validate --config "$tmp_validate_cf" --adapter caddyfile; then
    rm -f "$tmp_cf" "$tmp_up" "$tmp_validate_cf"
    die "Caddy config validation failed during init; live files untouched."
  fi
  rm -f "$tmp_validate_cf"

  run_root install -m 0644 "$tmp_cf" "$CADDYFILE"
  run_root install -m 0644 "$tmp_up" "$UPSTREAM_CONF"
  rm -f "$tmp_cf" "$tmp_up"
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
      local unit_state enabled_state http_code
      unit_state="$(systemctl is-active "stoke-engine@${port}.service" 2>/dev/null || true)"
      unit_state="${unit_state:-inactive}"
      enabled_state="$(systemctl is-enabled "stoke-engine@${port}.service" 2>/dev/null || true)"
      enabled_state="${enabled_state:-disabled}"
      http_code="$(curl -sS -o /dev/null -w '%{http_code}' --max-time 2 "http://127.0.0.1:${port}/healthz" 2>/dev/null || true)"
      [[ -z "$http_code" || "$http_code" == "000" ]] && http_code="down"
      info "  Slot :${port} -> systemd=${unit_state} (${enabled_state}), /healthz=${http_code}"
    done
  else
    local unit_state http_code
    unit_state="$(systemctl is-active "$SINGLE_UNIT" 2>/dev/null || true)"
    unit_state="${unit_state:-unknown}"
    http_code="$(curl -sS -o /dev/null -w '%{http_code}' --max-time 2 "http://127.0.0.1:${PUBLIC_PORT}/healthz" 2>/dev/null || true)"
    [[ -z "$http_code" || "$http_code" == "000" ]] && http_code="down"
    info "Mode: single-slot fallback (${SINGLE_UNIT} on :${PUBLIC_PORT}; Caddy blue/green not active)"
    info "  ${SINGLE_UNIT} -> systemd=${unit_state}, /healthz=${http_code}"
  fi
}

recover_single_slot_deploy() {
  local env_backup="${1:-}"
  local health_timeout="${2:-30}"
  local rc=0
  info "Single-slot deploy failed; restoring previous app and environment..."
  if [[ -d "${STOKE_ROOT}/app-prev" ]]; then
    rm -rf "${STOKE_ROOT}/app.failed.$$"
    if [[ -d "${STOKE_ROOT}/app" ]]; then
      mv "${STOKE_ROOT}/app" "${STOKE_ROOT}/app.failed.$$" || rc=1
    fi
    if mv "${STOKE_ROOT}/app-prev" "${STOKE_ROOT}/app"; then
      rm -rf "${STOKE_ROOT}/app.failed.$$"
      info "Restored previous ${STOKE_ROOT}/app from ${STOKE_ROOT}/app-prev."
    else
      echo "error: Failed to restore ${STOKE_ROOT}/app-prev -> ${STOKE_ROOT}/app." >&2
      rc=1
    fi
  else
    echo "error: No ${STOKE_ROOT}/app-prev available to restore." >&2
    rc=1
  fi
  if [[ -n "$env_backup" && -f "$env_backup" ]]; then
    if mv "$env_backup" "${STOKE_ROOT}/engine.env"; then
      info "Restored previous ${STOKE_ROOT}/engine.env."
    else
      echo "error: Failed to restore ${STOKE_ROOT}/engine.env from ${env_backup}." >&2
      rc=1
    fi
  fi
  if ! run_root systemctl restart "$SINGLE_UNIT"; then
    echo "error: Failed to restart ${SINGLE_UNIT} during single-slot recovery." >&2
    rc=1
  elif ! healthcheck_port "$PUBLIC_PORT" "$health_timeout"; then
    echo "error: Recovered ${SINGLE_UNIT} failed healthcheck on :${PUBLIC_PORT}." >&2
    rc=1
  else
    info "Recovered previous single-slot release on :${PUBLIC_PORT}."
  fi
  return "$rc"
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

  if [[ "$dry_run" -eq 0 ]]; then
    acquire_deploy_lock
  fi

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
      info "[dry-run] 1. Acquire flock ${LOCK_FILE} and unpack ${src} -> ${STOKE_ROOT}/slots/${next}/app (+ symlink node_modules)"
      info "[dry-run] 2. Write per-slot env ${STOKE_ROOT}/slots/${next}/slot.env (PORT=${next}, STOKE_TRUST_PROXY=1${build_id:+, STOKE_BUILD_ID=${build_id}})"
      info "[dry-run] 3. systemctl restart stoke-engine@${next}.service"
      info "[dry-run] 4. Healthcheck http://127.0.0.1:${next}/healthz & / (timeout ${health_timeout}s)"
      info "[dry-run] 5. Validate temp Caddyfile, atomically swap ${UPSTREAM_CONF} -> 127.0.0.1:${next} + caddy reload"
      info "[dry-run] 6. Verify http://127.0.0.1:${PUBLIC_PORT}/healthz & / via Caddy"
      info "[dry-run] 7. Enable stoke-engine@${next}.service & disable stoke-engine@${active:-other}.service"
      if [[ -n "$active" && "$active" != "$next" ]]; then
        info "[dry-run] 8. Drain ${drain_sec}s, then systemctl stop stoke-engine@${active}.service (SIGTERM -> Yjs flushPersist)"
      fi
      return 0
    fi

    mkdir -p "${STOKE_ROOT}/slots/${next}"
    unpack_release_to "$src" "${STOKE_ROOT}/slots/${next}/app"
    write_slot_env "$next" "$build_id"

    info "Starting candidate slot stoke-engine@${next}.service..."
    run_root systemctl restart "stoke-engine@${next}.service"

    if ! healthcheck_port "$next" "$health_timeout"; then
      info "Aborting cutover: stopping unhealthy candidate slot :${next} (live traffic untouched on :${active})."
      run_root systemctl stop "stoke-engine@${next}.service" || true
      exit 1
    fi

    if ! switch_caddy_upstream "$next"; then
      info "Aborting cutover: Caddy switch failed; stopping candidate slot :${next} (live traffic untouched on :${active})."
      run_root systemctl stop "stoke-engine@${next}.service" || true
      exit 1
    fi

    if ! healthcheck_port "$PUBLIC_PORT" 10; then
      info "Public proxy check failed after switch! Rolling back Caddy to :${active}..."
      if [[ -n "$active" ]] && switch_caddy_upstream "$active"; then
        run_root systemctl stop "stoke-engine@${next}.service" || true
        die "Public proxy check failed; restored Caddy to :${active} and stopped candidate :${next}."
      else
        die "CRITICAL: Public proxy check failed AND restoring Caddy to :${active:-unknown} failed! Leaving both slots running (candidate :${next}) for manual recovery."
      fi
    fi

    set_enabled_slot "$next"
    [[ -n "$build_id" ]] && update_build_id "$build_id"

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
      [[ -n "$build_id" ]] && info "[dry-run] 3. Update STOKE_BUILD_ID=${build_id} in ${STOKE_ROOT}/engine.env (restored on healthcheck failure)"
      info "[dry-run] 4. systemctl restart ${SINGLE_UNIT} (SIGTERM -> Yjs flushPersist)"
      info "[dry-run] 5. Healthcheck http://127.0.0.1:${PUBLIC_PORT}/healthz & / (timeout ${health_timeout}s)"
      return 0
    fi

    unpack_release_to "$src" "${STOKE_ROOT}/app.next"
    rm -rf "${STOKE_ROOT}/app-prev"
    [[ -d "${STOKE_ROOT}/app" ]] && mv "${STOKE_ROOT}/app" "${STOKE_ROOT}/app-prev"
    mv "${STOKE_ROOT}/app.next" "${STOKE_ROOT}/app"

    local env_backup=""
    if [[ -n "$build_id" && -f "${STOKE_ROOT}/engine.env" ]]; then
      env_backup="$(mktemp)"
      chmod 0600 "$env_backup"
      cp -a "${STOKE_ROOT}/engine.env" "$env_backup"
      update_build_id "$build_id"
    fi

    info "Restarting ${SINGLE_UNIT}..."
    if ! run_root systemctl restart "$SINGLE_UNIT" || ! healthcheck_port "$PUBLIC_PORT" "$health_timeout"; then
      recover_single_slot_deploy "$env_backup" "$health_timeout" || true
      exit 1
    fi
    [[ -n "$env_backup" ]] && rm -f "$env_backup"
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

  if [[ "$dry_run" -eq 0 ]]; then
    acquire_deploy_lock
  fi

  if is_caddy_bluegreen_ready; then
    local active prev
    active="$(current_slot)"
    [[ -n "$active" ]] || die "Cannot determine active slot for rollback"
    prev="$(other_slot "$active")"
    [[ -f "${STOKE_ROOT}/slots/${prev}/app/server.ts" ]] || die "Previous slot :${prev} has no deployed app"

    if [[ "$dry_run" -eq 1 ]]; then
      info "[dry-run] Would acquire flock ${LOCK_FILE}, start stoke-engine@${prev}.service, healthcheck :${prev}/healthz, validate & switch Caddy :${PUBLIC_PORT} -> :${prev}, verify :${PUBLIC_PORT}/healthz, toggle systemd enablement, drain ${drain_sec}s, and stop :${active}."
      return 0
    fi

    run_root systemctl restart "stoke-engine@${prev}.service"
    if ! healthcheck_port "$prev" "$health_timeout"; then
      run_root systemctl stop "stoke-engine@${prev}.service" || true
      die "Rollback target slot :${prev} failed healthcheck; keeping :${active} live."
    fi
    if ! switch_caddy_upstream "$prev"; then
      run_root systemctl stop "stoke-engine@${prev}.service" || true
      die "Caddy switch failed during rollback; keeping :${active} live."
    fi
    if ! healthcheck_port "$PUBLIC_PORT" 10; then
      info "Public proxy check failed after rollback! Restoring Caddy to :${active}..."
      if switch_caddy_upstream "$active"; then
        run_root systemctl stop "stoke-engine@${prev}.service" || true
        die "Rollback public healthcheck failed; restored Caddy to :${active} and stopped :${prev}."
      else
        die "CRITICAL: Rollback public healthcheck failed AND restoring Caddy to :${active} failed! Leaving BOTH :${active} and :${prev} running for manual recovery."
      fi
    fi
    set_enabled_slot "$prev"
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
