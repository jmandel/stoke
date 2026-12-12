#!/usr/bin/env bash
# Disposable local workspace. No destination argument or upstream credentials.
set -euo pipefail
umask 077
cd "$(dirname "$0")/.."
export TMPDIR="${STOKE_SCRATCH:-$HOME/hobby/.agent-scratch/stoke-build}"
mkdir -p "$TMPDIR"
data="${STOKE_EXPORTS:-$HOME/hobby/fhir-community-search/exports}"
event="${STOKE_TRACK_DATA:-$HOME/hobby/jirafhir/data/connectathon}"
hapi=http://127.0.0.1:8196/fhir
compose() {
  docker compose -p stoke-workspace -f deploy/docker-compose.yml -f deploy/demo.override.yml "$@"
}
bootstrap() {
  compose up -d
  [[ "$(compose port hapi 8080)" == "127.0.0.1:8196" ]] || exit 1
  for i in {1..120}; do
    if curl --noproxy '*' -fs -H 'Accept: application/fhir+json' "$hapi/metadata" >/dev/null; then return; fi
    sleep 2
  done
  echo 'Demo HAPI not ready' >&2
  exit 1
}
case "${1:-}" in
  up) bootstrap ;;
  stop) compose stop ;;
  reset-demo-only) compose down --volumes ;;
  serve)
    export PORT=8798 PUBLIC_URL=http://127.0.0.1:8798 FHIR_UPSTREAM="$hapi" STOKE_DEMO=1
    [[ -s "$TMPDIR/session-secret" ]] || openssl rand -hex 32 > "$TMPDIR/session-secret"
    export SESSION_SECRET="$(cat "$TMPDIR/session-secret")"
    unset GITHUB_CLIENT_ID GITHUB_CLIENT_SECRET STOKE_IMPORT_SECRET
    exec bun server.ts ;;
  seed)
    [[ -r "$data/jira/jira.db" && -r "$data/confluence/data.db" && -r "$event/tracks.json" ]]
    bootstrap
    out=$(mktemp -d "$TMPDIR/seed.XXXXXX")
    echo "Local seed log directory: $out"
    if curl -fsS --noproxy '*' "$hapi/Group/cf-fhir" -o /dev/null 2>/dev/null; then
      echo 'Already seeded. Use reset-demo-only for a fresh disposable instance.' >&2
      exit 1
    fi
    bun scripts/conformance.ts "$hapi"
    bun scripts/migrate-workflows.ts "$hapi"
    bun scripts/import-connectathon.ts "$hapi" --data "$event"
    bun "$data/../confluence/export-port.ts" --db "$data/confluence/data.db" --out "$out/port" --space FHIRI,FMG
    bun scripts/port-confluence.ts "$hapi" --export "$out/port" --jira-filters "$data/jira/jira.db.filters.json" --report "$out/pages.json"
    bun scripts/mirror-jira.ts "$hapi" --db "$data/jira/jira.db" --projects FHIR,HTA,UP,PSS --mode bulk
    bun scripts/link-pss.ts "$data/jira/jira.db"
    bun scripts/demo-workflows.ts
    # Resolve page links after the complete set of tracker keys and accounts is known.
    bun scripts/port-confluence.ts "$hapi" --export "$out/port" --jira-filters "$data/jira/jira.db.filters.json" --report "$out/pages-linked.json"
    bun scripts/seed-profile.ts
    bun scripts/seed-requests.ts
    ;;
  *) echo 'Usage: scripts/workspace.sh up|seed|serve|stop|reset-demo-only' >&2; exit 2 ;;
esac
