#!/usr/bin/env bash
# Disposable local workspace. No destination argument or upstream credentials.
set -euo pipefail
umask 077
cd "$(dirname "$0")/.."
export TMPDIR="${STOKE_SCRATCH:-$HOME/hobby/.agent-scratch/stoke-build}"
mkdir -p "$TMPDIR"
mapfile -t paths < <(bun --no-env-file -e 'import config from "./deploy/ingestion.json";import {resolve} from "node:path";
const data=resolve(process.env.STOKE_EXPORTS || config.exports.root);
for(const path of [data,resolve(config.overlays.root,"connectathon"),resolve(data,config.exports.community),resolve(data,config.exports.calls)]) console.log(path)')
data="${paths[0]}"
event="${STOKE_TRACK_DATA:-${paths[1]}}"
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
  bun scripts/link-pss.ts "${paths[2]}" --dry-run
}
archive="${STOKE_ARCHIVE:-$data/../.archive}"
collector="$data/../archive/collect.cjs"
export STOKE_ARCHIVE="$archive" STOKE_EXPORTS="$data" COMMUNITY_DB="${paths[2]}"
case "${1:-}" in
  archive)
    mkdir -p "$archive"
    exec 7>"$archive/collect.lock"
    flock -n 7 || { echo 'Archive collection already running' >&2; exit 1; }
    request=$(mktemp -d "$TMPDIR/request.XXXXXX")
    trap 'find "$request" -depth -delete' EXIT
    bun scripts/demo-release.ts request "$data" "$archive" "$request"
    node "$collector" "$request"
    ;;
  coverage)
    check=$(mktemp -d "$TMPDIR/coverage.XXXXXX")
    trap 'find "$check" -depth -delete' EXIT
    bun scripts/demo-release.ts coverage "$data" "$archive" "$check"
    ;;
  prepare)
    exec 8>"$TMPDIR/prepare.lock"
    flock -n 8 || exit 1
    build=$(mktemp -d "$TMPDIR/prepare.XXXXXX")
    trap 'find "$build" -depth -delete' EXIT
    bun scripts/demo-release.ts prepare "$data" "$archive" "$build" "$TMPDIR/prepared"
    if [[ -d "$TMPDIR/prepared" ]]; then
      [[ -f "$TMPDIR/prepared/coverage.json" && ! -L "$TMPDIR/prepared" ]] || exit 1
      find "$TMPDIR/prepared" -depth -delete
    fi
    mv "$build" "$TMPDIR/prepared"
    trap - EXIT
    echo "Private release inputs: $TMPDIR/prepared"
    ;;
  up) bootstrap ;;
  stop) compose stop ;;
  check) verify ;;
  feedback-options) bun scripts/import-feedback-options.ts "${@:2}" ;;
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
    exporter="$data/../confluence/export-port.ts"
    for file in "$COMMUNITY_DB" "$exporter" "$event"/{tracks,event,templates}.json; do
      [[ -r "$file" && -s "$file" ]] || { echo "Missing source file $file" >&2; exit 1; }
    done
    exec 8>"$TMPDIR/seed.lock"
    flock -n 8 || { echo "Another seed is running" >&2; exit 1; }
    out=$(mktemp -d "$TMPDIR/seed.XXXXXX")
    finish_seed() {
      local code=$?
      if [[ $code != 0 && ${STOKE_KEEP_FAILED_SEED:-} == 1 ]]; then echo "Private failed run: $out";return;fi
      if [[ -s "$out/summary.json" ]]; then
        report_seed failed || true
        mv "$out/summary.json" "$TMPDIR/last-seed.json"
      fi
      if [[ "$out" == "$TMPDIR"/seed.?????? && ! -L "$out" ]]; then
        find "$out" -depth -delete
      fi
    }
    trap finish_seed EXIT
    # A seed needs a fixed read snapshot while the collectors keep writing.
    bun scripts/seed-snapshot.ts "${STOKE_SEED_SOURCE:-$COMMUNITY_DB}" "$out/community.db"
    data="$out"
    export STOKE_EXPORTS="$data"
    filters="$out/filters.json"
    bun -e 'import {Database} from "bun:sqlite";const db=new Database(Bun.argv[1],{readonly:true});console.log(JSON.stringify(Object.fromEntries(db.query("select id,jql from filters where jql is not null").all().map(r=>[r.id,r.jql]))))' "$data/community.db" > "$filters"
    export STOKE_JIRA_FILTERS="$filters"
    echo "Seed summary: $TMPDIR/last-seed.json"
    if [[ ${STOKE_SPACES:-} == public ]]; then
      STOKE_SEED_BLOBS="$COMMUNITY_DB" bun scripts/demo-release.ts prepare "$data" "$archive" "$out/release"
      filters="$out/release/filters.json"
      export STOKE_JIRA_FILTERS="$filters" STOKE_HISTORY_DB="$out/release/history.db"
      export STOKE_IMAGE_INDEX="$out/release/images.json" STOKE_DOWNLOAD_INDEX="$out/release/downloads.json"
    fi
    report_seed() { bun scripts/seed-report.ts "$1" "$out" "$data" "$event" "$mode" "$exporter"; }
    mode=$1
    report_seed begin
    marker_args=()
    if [[ -r "$data/community.db" ]]; then marker_args=(--raw-db "$data/community.db"); fi
    spaces=$(bun -e 'import {demoSpaces} from "./scripts/demo-target";console.log(demoSpaces.join(","))')
    bun "$exporter" --db "$data/community.db" --out "$out/port" --space "$spaces"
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
    projects=$(bun -e 'import config from "./deploy/ingestion.json"; console.log(config.content.jira.projects.join(","))')
    bun scripts/mirror-jira.ts "$hapi" --db "$data/community.db" --projects "$projects" --mode bulk
    bun scripts/link-pss.ts "$data/community.db"
    bun scripts/import-jira-events.ts --apply
    bun scripts/demo-workflows.ts
    bun scripts/demo-admin.ts
    calls="${STOKE_PUBLIC_CALL_IDS:-${paths[3]}}"
    if [[ -f "$calls" ]]; then
      bun scripts/import-calls.ts "$hapi" --db "$COMMUNITY_DB" --public-ids "$calls"
    elif [[ -n ${STOKE_PUBLIC_CALL_IDS:-} ]] || curl -fsS "$hapi/Basic/calendar-directory" -o /dev/null 2>/dev/null; then
      echo "Calendar visibility check missing. Run bun run calls:refresh in fhir-community-search." >&2
      exit 1
    else
      echo "No calendar export found. Skipping calendar seed."
    fi
    if [[ -n "${STOKE_FEEDBACK_OPTIONS:-}" ]]; then bun scripts/import-feedback-options.ts "$STOKE_FEEDBACK_OPTIONS"; fi
    # Resolve page links after the complete set of tracker keys and accounts is known.
    bun scripts/port-confluence.ts "$hapi" "${marker_args[@]}" --export "$out/port" --jira-filters "$filters" --report "$out/pages-linked.json"
    if [[ ${STOKE_SPACES:-} == public ]]; then
      bun scripts/load-revision-index.ts < "$out/release/revision-index.json"
    fi
    bun scripts/seed-ballot.ts
    bun scripts/seed-profile.ts
    bun scripts/seed-requests.ts
    verify "$out"
    report_seed finish
    # Finish inside the parsed case even if the script was edited during a long import.
    exit 0
    ;;
  *) echo 'Usage: scripts/workspace.sh [--rehearsal] archive|coverage|prepare|up|seed|refresh|reseed|check|feedback-options|analytics|serve|stop|reset-demo-only' >&2; exit 2 ;;
esac
