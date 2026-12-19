#!/usr/bin/env bash
# Idempotent systemd hardening for Stoke production engine (stoke.fhir.me).
#
# Raises MemoryMax safely for a 3.8 GiB VM running PG16 (2048m) + Bun engine
# and sets TimeoutStopSec=15 so Yjs flushPersist() and in-flight request drain
# always complete cleanly on SIGTERM before systemd sends SIGKILL.
#
# Usage:
#   scripts/ops/systemd-harden.sh [--dry-run] [--apply] [--restart] [--status]
#                                 [--install-slots]
#                                 [--unit stoke-engine-preview.service]
#                                 [--memory-max 1200M] [--memory-high 1024M]
#                                 [--timeout-stop 15]
set -euo pipefail

UNIT="stoke-engine-preview.service"
MEMORY_MAX="1200M"
MEMORY_HIGH="1024M"
TIMEOUT_STOP="15"
STOKE_USER="${STOKE_USER:-exedev}"
STOKE_GROUP="${STOKE_GROUP:-exedev}"
STOKE_ROOT="${STOKE_ROOT:-/home/exedev/stoke}"
BUN_BIN="${BUN_BIN:-/usr/local/bin/bun}"

MODE="dry-run"
DO_RESTART=0
INSTALL_SLOTS=0

die() { echo "error: $*" >&2; exit 1; }
info() { echo "[systemd-harden] $*"; }

usage() {
  sed -n '2,14p' "$0" | sed 's/^# \{0,1\}//'
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --dry-run)        MODE="dry-run"; shift ;;
    --apply)          MODE="apply"; shift ;;
    --status)         MODE="status"; shift ;;
    --restart)        DO_RESTART=1; shift ;;
    --install-slots)  INSTALL_SLOTS=1; shift ;;
    --unit)           UNIT="${2:-}"; shift 2 ;;
    --memory-max)     MEMORY_MAX="${2:-}"; shift 2 ;;
    --memory-high)    MEMORY_HIGH="${2:-}"; shift 2 ;;
    --timeout-stop)   TIMEOUT_STOP="${2:-}"; shift 2 ;;
    -h|--help)        usage; exit 0 ;;
    *)                die "Unknown argument: $1" ;;
  esac
done

[[ "$UNIT" =~ ^[A-Za-z0-9_.@-]+\.service$ ]] || die "Invalid systemd unit name: $UNIT"
[[ "$MEMORY_MAX" =~ ^[0-9]+[KMG]$ ]] || die "Invalid MemoryMax: $MEMORY_MAX"
[[ "$MEMORY_HIGH" =~ ^[0-9]+[KMG]$ ]] || die "Invalid MemoryHigh: $MEMORY_HIGH"
[[ "$TIMEOUT_STOP" =~ ^[0-9]+$ && "$TIMEOUT_STOP" -ge 5 && "$TIMEOUT_STOP" -le 120 ]] || die "Invalid TimeoutStopSec: $TIMEOUT_STOP (expected 5..120)"

DROPIN_DIR="/etc/systemd/system/${UNIT}.d"
DROPIN_FILE="${DROPIN_DIR}/10-stoke-hardening.conf"
TEMPLATE_FILE="/etc/systemd/system/stoke-engine@.service"

# Unprivileged bwrap (e.g., Ubuntu 24.04 with AppArmor userns) works under
# NoNewPrivileges=yes, whereas a setuid-root bwrap binary cannot elevate
# privileges under NoNewPrivileges=yes and would break /analytics/query.
render_no_new_privileges_line() {
  local bwrap_bin
  bwrap_bin="$(command -v bwrap 2>/dev/null || true)"
  if [[ -n "$bwrap_bin" && -u "$bwrap_bin" ]]; then
    printf '# NoNewPrivileges omitted: setuid bwrap detected at %s (required by /analytics/query)\n' "$bwrap_bin"
  else
    printf 'NoNewPrivileges=yes\n'
  fi
}

render_dropin() {
  local nnp_line
  nnp_line="$(render_no_new_privileges_line)"
  cat <<EOF
# Managed by scripts/ops/systemd-harden.sh
# Headroom budget on 3.8 GiB VM: PG16=2048M, Bun=${MEMORY_MAX} (high=${MEMORY_HIGH}), OS+Caddy=~600M.
[Service]
MemoryHigh=${MEMORY_HIGH}
MemoryMax=${MEMORY_MAX}
TimeoutStopSec=${TIMEOUT_STOP}
KillSignal=SIGTERM
KillMode=mixed
LimitNOFILE=65536
${nnp_line}
PrivateTmp=yes
ProtectControlGroups=yes
ProtectKernelTunables=yes
ProtectKernelModules=yes
InaccessiblePaths=-/var/run/docker.sock -/run/docker.sock
EOF
}

render_slot_template() {
  local nnp_line
  nnp_line="$(render_no_new_privileges_line)"
  cat <<EOF
# Managed by scripts/ops/systemd-harden.sh
# Parameterized blue/green slot unit: stoke-engine@8001.service / stoke-engine@8002.service
[Unit]
Description=Stoke production engine slot :%i (stoke.fhir.me)
After=network-online.target docker.service
Requires=docker.service

[Service]
Type=simple
User=${STOKE_USER}
Group=${STOKE_GROUP}
EnvironmentFile=${STOKE_ROOT}/engine.env
EnvironmentFile=-${STOKE_ROOT}/slots/%i/slot.env
Environment=PORT=%i
Environment=STOKE_TRUST_PROXY=1
WorkingDirectory=${STOKE_ROOT}/slots/%i/app
ExecStart=${BUN_BIN} --no-env-file server.ts
Restart=on-failure
RestartSec=4
MemoryHigh=${MEMORY_HIGH}
MemoryMax=${MEMORY_MAX}
TimeoutStopSec=${TIMEOUT_STOP}
KillSignal=SIGTERM
KillMode=mixed
LimitNOFILE=65536
${nnp_line}
PrivateTmp=yes
ProtectControlGroups=yes
ProtectKernelTunables=yes
ProtectKernelModules=yes
InaccessiblePaths=-/var/run/docker.sock -/run/docker.sock

[Install]
WantedBy=multi-user.target
EOF
}

check_engine_env_warnings() {
  local env_file="${STOKE_ROOT}/engine.env"
  [[ -r "$env_file" ]] || return 0
  local missing_slot_envs=()
  local slot
  for slot in 8001 8002; do
    [[ -f "${STOKE_ROOT}/slots/${slot}/slot.env" ]] || missing_slot_envs+=("${STOKE_ROOT}/slots/${slot}/slot.env")
  done
  local slot_note="per-slot slot.env files take highest precedence (Environment= < engine.env < slots/%i/slot.env)"
  if (( ${#missing_slot_envs[@]} > 0 )); then
    slot_note="${slot_note}; missing: ${missing_slot_envs[*]}"
  fi
  if grep -Eq '^[[:space:]]*PORT=' "$env_file"; then
    info "WARNING: ${env_file} sets PORT=, which overrides Environment=PORT=%i unless overridden by slots/%i/slot.env (${slot_note})."
  fi
  if grep -Eq '^[[:space:]]*STOKE_TRUST_PROXY=0([[:space:]]|$)' "$env_file"; then
    info "WARNING: ${env_file} sets STOKE_TRUST_PROXY=0, which overrides Environment=STOKE_TRUST_PROXY=1 unless overridden by slots/%i/slot.env (${slot_note})."
  fi
}

run_root() {
  if [[ "$(id -u)" -eq 0 ]]; then
    "$@"
  else
    sudo "$@"
  fi
}

if [[ "$MODE" == "status" ]]; then
  info "Unit: ${UNIT}"
  if command -v systemctl >/dev/null 2>&1; then
    systemctl show "$UNIT" -p ActiveState -p MainPID -p MemoryCurrent -p MemoryHigh -p MemoryMax -p TimeoutStopUSec -p DropInPaths 2>&1 || true
    if [[ -f "$TEMPLATE_FILE" ]]; then
      info "Blue/green slot template present: ${TEMPLATE_FILE}"
      systemctl is-active stoke-engine@8001.service stoke-engine@8002.service 2>&1 || true
    else
      info "Blue/green slot template not installed yet (${TEMPLATE_FILE})"
    fi
  else
    info "systemctl not available on this host"
  fi
  check_engine_env_warnings
  exit 0
fi

if [[ "$MODE" == "dry-run" ]]; then
  info "[dry-run] Would write ${DROPIN_FILE}:"
  render_dropin
  if [[ "$INSTALL_SLOTS" -eq 1 ]]; then
    echo ""
    info "[dry-run] Would write ${TEMPLATE_FILE}:"
    render_slot_template
  fi
  echo ""
  check_engine_env_warnings
  info "[dry-run] Would run: systemctl daemon-reload"
  if [[ "$DO_RESTART" -eq 1 ]]; then
    info "[dry-run] Would run: systemctl restart ${UNIT}"
  else
    info "[dry-run] Live service would NOT be restarted (pass --restart to apply immediately)."
  fi
  exit 0
fi

# --apply mode
command -v systemctl >/dev/null 2>&1 || die "systemctl is required for --apply"
check_engine_env_warnings

tmp_dropin="$(mktemp)"
trap 'rm -f "$tmp_dropin"' EXIT
render_dropin > "$tmp_dropin"

run_root mkdir -p "$DROPIN_DIR"
if [[ -f "$DROPIN_FILE" ]] && cmp -s "$tmp_dropin" "$DROPIN_FILE"; then
  info "Drop-in already up to date: ${DROPIN_FILE}"
else
  run_root install -m 0644 "$tmp_dropin" "$DROPIN_FILE"
  info "Installed drop-in: ${DROPIN_FILE}"
fi

if [[ "$INSTALL_SLOTS" -eq 1 ]]; then
  tmp_tpl="$(mktemp)"
  trap 'rm -f "$tmp_dropin" "$tmp_tpl"' EXIT
  render_slot_template > "$tmp_tpl"
  if [[ -f "$TEMPLATE_FILE" ]] && cmp -s "$tmp_tpl" "$TEMPLATE_FILE"; then
    info "Slot template already up to date: ${TEMPLATE_FILE}"
  else
    run_root install -m 0644 "$tmp_tpl" "$TEMPLATE_FILE"
    info "Installed slot template: ${TEMPLATE_FILE}"
  fi
fi

run_root systemctl daemon-reload
info "Reloaded systemd daemon."

if [[ "$DO_RESTART" -eq 1 ]]; then
  info "Restarting ${UNIT} (graceful SIGTERM with TimeoutStopSec=${TIMEOUT_STOP}s)..."
  run_root systemctl restart "$UNIT"
  systemctl show "$UNIT" -p ActiveState -p MemoryHigh -p MemoryMax -p TimeoutStopUSec
else
  info "Applied drop-in without restarting ${UNIT}. New limits take effect on next restart or blue/green cutover."
fi
