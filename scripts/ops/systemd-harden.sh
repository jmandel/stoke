#!/usr/bin/env bash
# Idempotent systemd hardening drop-in for Stoke (stoke-engine-preview.service).
# Usage:
#   scripts/ops/systemd-harden.sh [--dry-run] [--apply] [--restart] [--status]
#     [--unit stoke-engine-preview.service] [--memory-max 1200M] [--memory-high 1024M] [--timeout-stop 15]
set -euo pipefail

UNIT="stoke-engine-preview.service"
MEMORY_MAX="1200M" MEMORY_HIGH="1024M" TIMEOUT_STOP="15"
MODE="dry-run" DO_RESTART=0

die() { echo "error: $*" >&2; exit 1; }
run_root() { if [[ "$(id -u)" -eq 0 ]]; then "$@"; else sudo "$@"; fi; }

while [[ $# -gt 0 ]]; do
  case "$1" in
    --dry-run)      MODE="dry-run"; shift ;;
    --apply)        MODE="apply"; shift ;;
    --status)       MODE="status"; shift ;;
    --restart)      DO_RESTART=1; shift ;;
    --unit)         UNIT="${2:-}"; shift 2 ;;
    --memory-max)   MEMORY_MAX="${2:-}"; shift 2 ;;
    --memory-high)  MEMORY_HIGH="${2:-}"; shift 2 ;;
    --timeout-stop) TIMEOUT_STOP="${2:-}"; shift 2 ;;
    -h|--help)      sed -n '2,5p' "$0" | sed 's/^# \{0,1\}//'; exit 0 ;;
    *)              die "Unknown argument: $1" ;;
  esac
done

[[ "$UNIT" =~ ^[A-Za-z0-9_.@-]+\.service$ ]] || die "Invalid unit: $UNIT"
[[ "$MEMORY_MAX" =~ ^[0-9]+[KMG]$ && "$MEMORY_HIGH" =~ ^[0-9]+[KMG]$ ]] || die "Invalid memory limit"
[[ "$TIMEOUT_STOP" =~ ^[0-9]+$ && "$TIMEOUT_STOP" -ge 5 && "$TIMEOUT_STOP" -le 120 ]] || die "Invalid timeout: $TIMEOUT_STOP"

DROPIN="/etc/systemd/system/${UNIT}.d/10-stoke-hardening.conf"

render_dropin() {
  local bwrap nnp="NoNewPrivileges=yes"
  bwrap="$(command -v bwrap 2>/dev/null || true)"
  [[ -n "$bwrap" && -u "$bwrap" ]] && nnp="# NoNewPrivileges omitted: setuid bwrap at ${bwrap} (/analytics/query)"
  cat <<EOF
# Managed by scripts/ops/systemd-harden.sh
[Service]
MemoryHigh=${MEMORY_HIGH}
MemoryMax=${MEMORY_MAX}
TimeoutStopSec=${TIMEOUT_STOP}
KillSignal=SIGTERM
KillMode=mixed
LimitNOFILE=65536
${nnp}
PrivateTmp=yes
ProtectControlGroups=yes
ProtectKernelTunables=yes
ProtectKernelModules=yes
InaccessiblePaths=-/var/run/docker.sock -/run/docker.sock
EOF
}

if [[ "$MODE" == "status" ]]; then
  systemctl show "$UNIT" -p ActiveState -p MainPID -p MemoryCurrent -p MemoryHigh -p MemoryMax -p TimeoutStopUSec -p DropInPaths
  exit 0
fi
if [[ "$MODE" == "dry-run" ]]; then
  echo "[systemd-harden] [dry-run] Would write ${DROPIN}:"
  render_dropin
  exit 0
fi

tmp="$(mktemp)"; trap 'rm -f "$tmp"' EXIT
render_dropin > "$tmp"
run_root mkdir -p "$(dirname "$DROPIN")"
run_root install -m 0644 "$tmp" "$DROPIN"
run_root systemctl daemon-reload
[[ "$DO_RESTART" -eq 1 ]] && run_root systemctl restart "$UNIT"
echo "[systemd-harden] Installed ${DROPIN} (restarted=${DO_RESTART})"
