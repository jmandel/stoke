#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."
umask 077
# Each journey gets a fresh database, object directory and application.
# Keep individual logs so one failed check does not hide unrelated results.
if [[ "${1:-}" == --release ]]; then
  [[ $# == 4 && "$2" = /* && -f "$2" && "$3" =~ ^[a-f0-9]{64}$ && "$4" = /* ]] ||
    { echo "Usage: --release ABSOLUTE_RUNTIME_TAR SHA256 NEW_RESULTS_DIRECTORY" >&2; exit 1; }
  export STOKE_TEST_RELEASE="$2"
  sha=$3
  out=$4
  mkdir "$out"
  verify() { [[ "$(sha256sum <"$STOKE_TEST_RELEASE" | cut -d' ' -f1)" == "$sha" ]]; }
  verify
  status=0
  journey() {
    local name=$1
    shift
    echo "Checking $name"
    verify
    if bash scripts/engine-check.sh --workspace "$@" >"$out/$name.log" 2>&1 &&
       grep -Fxq "Testing native preview $sha" "$out/$name.log"; then
      echo "Passed $name" | tee -a "$out/results"
    else
      echo "Failed $name" | tee -a "$out/results"
      status=1
    fi
  }
  journey admin --admin --routing
  journey contacts --contacts
  journey ballots --mixed --browser --ballots
  journey pages --mixed --browser --wiki
  journey page-forms --mixed --page-form-browser
  journey restart --mixed --restart
  journey navigation --journeys
  journey responsibility --community-journey
  journey decisions --community-decision
  journey intake --community-intake
  journey routing-agent --routing-agent
  journey attachments --admin
  verify
  echo "$sha" > "$out/build"
  exit "$status"
fi
[[ $# == 0 || ( $# == 1 && ( "$1" == --transfer || "$1" == --parallel ) ) ]] || { echo "Unexpected arguments" >&2; exit 1; }
export POSTGRES_PASSWORD="$(openssl rand -hex 24)"
id=$(docker run -d --memory=900m -p 127.0.0.1::5432 -e POSTGRES_PASSWORD \
  --tmpfs /var/lib/postgresql/data postgres:16-alpine -c effective_cache_size=900MB -c random_page_cost=1.1 -c jit=off)
trap 'docker rm -fv "$id" >/dev/null' EXIT
for i in {1..60}; do
  if docker exec "$id" pg_isready -qh 127.0.0.1 -U postgres; then break; fi
  sleep .3
done
docker exec "$id" psql -U postgres -v ON_ERROR_STOP=1 -c 'create role engine_reader nologin'
export ENGINE_TEST_DB="postgres://postgres:$POSTGRES_PASSWORD@$(docker port "$id" 5432/tcp)/postgres"
unset POSTGRES_PASSWORD
# Physical transfer tests require a dedicated cluster, so do them before
# other fixtures can create extra databases in it.
if [[ "${1:-}" == --parallel ]]; then export STOKE_TEST_PARALLEL_PG="$id"; fi
if [[ "${1:-}" == --transfer ]]; then
  export STOKE_TEST_TRANSFER_PG="$id"
  bun --no-env-file test scripts/engine-preview.test.ts -t 'fresh PG16 native restore'
else
  bun --no-env-file test scripts/engine-preview.test.ts scripts/engine-preview-admin.test.ts scripts/engine-preview-site.test.ts scripts/engine-preview-policies.test.ts scripts/engine-restore-projections.test.ts
fi
