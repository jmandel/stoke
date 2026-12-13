#!/usr/bin/env bash
# Synthetic writes on the disposable rehearsal database only. No host argument.
set -euo pipefail
umask 077
cd "$(dirname "$0")/.."
[[ $# == 1 && ( $1 == pair || $1 == community || $1 == sustained || $1 == quarter ) ]] || { echo 'Expected pair, community, sustained or quarter' >&2; exit 2; }
export TMPDIR="$HOME/hobby/.agent-scratch/stoke-build/rehearsal"
mkdir -p "$TMPDIR"
exec 3>"$TMPDIR/wgm-local.lock"
flock -n 3 || { echo "Another rehearsal workload is running" >&2; exit 1; }
[[ $(docker --context default port stoke-rehearsal-hapi-1 8080/tcp) == 127.0.0.1:8197 ]] || exit 1
upstream=http://127.0.0.1:8197/fhir
proxy=http://127.0.0.1:18880
curl --noproxy '*' --max-time 10 -fsS "$upstream/Group/cf-fhiri" -o /dev/null
if (exec 4<>/dev/tcp/127.0.0.1/18880) 2>/dev/null; then echo 'Port 18880 in use' >&2; exit 1; fi
log=$(mktemp "$TMPDIR/wgm-local.XXXXXX")
echo "Proxy log at $log" >&2
env -i PATH="$PATH" HOME="$HOME" TMPDIR="$TMPDIR" PORT=18880 NODE_ENV=production STOKE_DEMO=1 \
  STOKE_DEMO_BIND=127.0.0.1 PUBLIC_URL="$proxy" FHIR_UPSTREAM="$upstream" \
  STOKE_BINARY_SWEEP=off bun --no-env-file server.ts >"$log" 2>&1 &
pid=$!
trap 'kill "$pid" 2>/dev/null || true; wait "$pid" || true' EXIT
for i in {1..80}; do
  kill -0 "$pid"
  if grep -qF "Stoke on :18880 -> $upstream " "$log"; then break; fi
  sleep .25
done
grep -qF "Stoke on :18880 -> $upstream " "$log"
curl --noproxy '*' --max-time 5 -fsS "$proxy/ops/stats" -o /dev/null
limit=360
if [[ $1 == quarter ]]; then limit=6300; fi
env -i PATH="$PATH" HOME="$HOME" TMPDIR="$TMPDIR" STOKE_WGM_REHEARSAL="$pid" \
  BUN_CONFIG_MAX_HTTP_REQUESTS=640 timeout "${limit}s" bun --no-env-file scripts/load-wgm.ts "$1"
