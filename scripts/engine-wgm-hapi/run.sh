#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/../.."
case "${1-}" in
  pair|community|distinct|sustained|quarter) [[ $# == 1 ]] || exit 2 ;;
  *) echo "Expected pair, community, distinct, sustained or quarter" >&2; exit 2 ;;
esac
WGM_PASSWORD=$(openssl rand -hex 24)
export WGM_PASSWORD
project="stoke-wgm-$(openssl rand -hex 12)"
compose=(docker --context default compose --env-file /dev/null -p "$project" -f deploy/docker-compose.yml -f scripts/engine-wgm-hapi/isolated.yml)
cleanup() {
  "${compose[@]}" down --volumes --timeout 5
}
trap cleanup EXIT
"${compose[@]}" config --images
"${compose[@]}" up -d hapi
for _ in {1..180}; do
  if "${compose[@]}" exec -T db wget -q -T 3 -O /dev/null http://hapi:8080/fhir/metadata 2>/dev/null; then
    "${compose[@]}" run --rm --no-deps -T runner "$1"
    exit
  fi
  sleep 1
done
"${compose[@]}" logs --tail=25 hapi
exit 1
