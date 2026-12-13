#!/usr/bin/env bash
# Disposable local workspace. No destination argument or upstream credentials.
set -euo pipefail
umask 077
cd "$(dirname "$0")/.."
export TMPDIR="${STOKE_SCRATCH:-$HOME/hobby/.agent-scratch/stoke-build}"
mkdir -p "$TMPDIR"
data="${STOKE_EXPORTS:-$HOME/hobby/fhir-community-search/exports}"
event="${STOKE_TRACK_DATA:-$HOME/hobby/jirafhir/data/connectathon}"
project=stoke-workspace
export STOKE_LOCAL_PORT=8196
proxy=8798
if [[ ${1:-} == --rehearsal ]]; then
  shift
  project=stoke-rehearsal
  export STOKE_LOCAL_PORT=8197 STOKE_REHEARSAL=1
  proxy=18879
  export TMPDIR="$TMPDIR/rehearsal"
  mkdir -p "$TMPDIR"
else
  unset STOKE_REHEARSAL
fi
hapi="http://127.0.0.1:$STOKE_LOCAL_PORT/fhir"
compose() {
  docker --context default compose -p "$project" -f deploy/docker-compose.yml -f deploy/demo.override.yml -f deploy/binary-disk.yml "$@"
}
bootstrap() {
  compose up -d
  [[ "$(compose port hapi 8080)" == "127.0.0.1:$STOKE_LOCAL_PORT" ]] || exit 1
  for i in {1..120}; do
    if curl --noproxy '*' -fs -H 'Accept: application/fhir+json' "$hapi/metadata" >/dev/null; then return; fi
    sleep 2
  done
  echo 'Demo HAPI not ready' >&2
  exit 1
}
discard() {
  if (exec 3<>"/dev/tcp/127.0.0.1/$proxy") 2>/dev/null; then
    echo "Stop the demo proxy on $proxy before discarding the database." >&2
    exit 1
  fi
  echo "Discarding $project database, Binary and Lucene volumes"
  compose down --volumes
  rm -f "$TMPDIR/session-secret"
  if [[ -d "$TMPDIR/analytics/local" ]]; then mv "$TMPDIR/analytics/local" "$TMPDIR/analytics/reset-$(date +%s)-$$"; fi
}
verify() {
  local -x STOKE_VERIFICATION_DIR="${1:-}"
  bun scripts/check-workspace.ts
  bun scripts/import-jira-events.ts --check
  bun scripts/link-pss.ts "$data/jira/jira.db" --dry-run
}
case "${1:-}" in
  up) bootstrap ;;
  stop) compose stop ;;
  check) verify ;;
  feedback-options) bun scripts/import-feedback-options.ts "${@:2}" ;;
  seed-activity)
    export ANALYTICS_DB_CONTAINER="$project-db-1"
    flock -n "$TMPDIR/snapshot.lock" bun scripts/seed-activity.ts
    ;;
  analytics)
    export STOKE_ANALYTICS_DIR="$TMPDIR/analytics/local" ANALYTICS_DB_CONTAINER="$project-db-1"
    flock -n "$TMPDIR/snapshot.lock" bun scripts/analytics.ts
    ;;
  reset-demo-only) discard ;;
  serve)
    export STOKE_ANALYTICS_DIR="$TMPDIR/analytics/local"
    export PORT="$proxy" PUBLIC_URL="http://127.0.0.1:$proxy" FHIR_UPSTREAM="$hapi" STOKE_DEMO=1
    export STOKE_WARM_GROUPS="${STOKE_WARM_GROUPS-cf-fhiri,cf-fmg,cf-fhir}"
    # Recognize an existing Tailscale Serve route. Starting Stoke never opens a listener on the network.
    unset STOKE_TAILNET_URL
    if command -v tailscale >/dev/null && config=$(tailscale serve status --json 2>/dev/null); then
      host=$(bun -e '
        const cfg = await Bun.stdin.json();
        for (const [host, site] of Object.entries(cfg.Web || {})) {
          if (/^[a-z0-9.-]+\.ts\.net:\d+$/.test(host) && cfg.TCP?.[host.split(":")[1]]?.HTTPS &&
              site.Handlers?.["/"]?.Proxy === process.env.PUBLIC_URL) { console.log(host); break; }
        }' <<<"$config")
      if [[ -n "$host" ]]; then export STOKE_TAILNET_URL="https://$host"; fi
    fi
    [[ -s "$TMPDIR/session-secret" ]] || openssl rand -hex 32 > "$TMPDIR/session-secret"
    export SESSION_SECRET="$(cat "$TMPDIR/session-secret")"
    unset GITHUB_CLIENT_ID GITHUB_CLIENT_SECRET STOKE_IMPORT_SECRET
    exec bun server.ts ;;
  seed|refresh|reseed)
    if [[ -n "${STOKE_HISTORY_DB:-}" ]]; then
      [[ "${STOKE_SPACES:-}" == public && -s "$STOKE_HISTORY_DB" ]] || { echo "History needs STOKE_SPACES=public and a readable archive" >&2; exit 1; }
      sqlite3 -readonly "$STOKE_HISTORY_DB" 'SELECT page,version,status,data FROM revisions LIMIT 0' >/dev/null
    fi
    filters="${STOKE_JIRA_FILTERS:-$data/jira/jira.db.filters.json}"
    for file in "$data"/jira/jira.db "$filters" "$data"/confluence/data.db "$data"/../confluence/export-port.ts "$event"/{tracks,event,templates}.json; do
      [[ -r "$file" && -s "$file" ]] || { echo "Missing source file $file" >&2; exit 1; }
    done
    out=$(mktemp -d "$TMPDIR/seed.XXXXXX")
    echo "Local seed log directory: $out"
    report_seed() { bun scripts/seed-report.ts "$1" "$out" "$data" "$event" "$mode"; }
    mode=$1
    report_seed begin
    trap 'report_seed failed' EXIT
    marker_args=()
    if [[ -r "$data/confluence/raw.db" ]]; then marker_args=(--raw-db "$data/confluence/raw.db"); fi
    spaces=$(bun -e 'import {demoSpaces} from "./scripts/demo-target";console.log(demoSpaces.join(","))')
    bun "$data/../confluence/export-port.ts" --db "$data/confluence/data.db" --out "$out/port" --space "$spaces"
    if [[ $1 == reseed ]]; then
      discard
    fi
    bootstrap
    if [[ $1 == seed ]] && curl -fsS --noproxy '*' "$hapi/Group/cf-fhir" -o /dev/null 2>/dev/null; then
      echo 'Already seeded. Use refresh to merge or reseed to discard local data.' >&2
      exit 1
    fi
    bun scripts/conformance.ts "$hapi"
    bun scripts/migrate-workflows.ts "$hapi"
    bun scripts/conformance.ts "$hapi" --workflows-only
    bun scripts/import-connectathon.ts "$hapi" --data "$event" --layout-dir="$out/port/pages"
    STOKE_HISTORY_DB="" bun scripts/port-confluence.ts "$hapi" "${marker_args[@]}" --export "$out/port" --jira-filters "$filters" --report "$out/pages.json"
    bun scripts/mirror-jira.ts "$hapi" --db "$data/jira/jira.db" --projects FHIR,HTA,UP,PSS --mode bulk
    bun scripts/link-pss.ts "$data/jira/jira.db"
    bun scripts/import-jira-events.ts --apply
    bun scripts/demo-workflows.ts
    bun scripts/demo-admin.ts
    if [[ -n "${STOKE_FEEDBACK_OPTIONS:-}" ]]; then bun scripts/import-feedback-options.ts "$STOKE_FEEDBACK_OPTIONS"; fi
    # Resolve page links after the complete set of tracker keys and accounts is known.
    bun scripts/port-confluence.ts "$hapi" "${marker_args[@]}" --export "$out/port" --jira-filters "$filters" --report "$out/pages-linked.json"
    bun scripts/seed-ballot.ts
    bun scripts/seed-profile.ts
    bun scripts/seed-requests.ts
    verify "$out"
    report_seed finish
    trap - EXIT
    # Finish inside the parsed case even if the script was edited during a long import.
    exit 0
    ;;
  *) echo 'Usage: scripts/workspace.sh [--rehearsal] up|seed|refresh|reseed|check|feedback-options|seed-activity|analytics|serve|stop|reset-demo-only' >&2; exit 2 ;;
esac
