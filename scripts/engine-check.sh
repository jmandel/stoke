#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."
export TMPDIR="$HOME/hobby/.agent-scratch/engine"
mkdir -p "$TMPDIR"
POSTGRES_PASSWORD=$(openssl rand -hex 24)
export POSTGRES_PASSWORD
image=postgres:16-alpine
if [[ "${1:-}" == --passages ]]; then
  image=pgvector/pgvector@sha256:e6d8e5e37ceb25639628e11ca011b90ff6f2b7beb9c2698b2575f3b0038a4c30
fi
pg_options=(-c effective_cache_size=900MB -c random_page_cost=1.1 -c jit=off)
if [[ "${1:-}" == --restore-bench ]]; then pg_options+=(-c shared_buffers=32MB); fi
id=$(docker run -d -p 127.0.0.1::5432 -e POSTGRES_PASSWORD --tmpfs /var/lib/postgresql/data "$image" "${pg_options[@]}")
trap 'docker rm -fv "$id" >/dev/null' EXIT
for i in {1..60}; do
 if docker exec "$id" pg_isready -h 127.0.0.1 -U postgres >/dev/null 2>&1; then break; fi
 sleep .3
done
docker exec "$id" pg_isready -h 127.0.0.1 -U postgres
docker exec "$id" psql -U postgres -c 'create role engine_reader nologin'
export ENGINE_TEST_DB="postgres://postgres:$POSTGRES_PASSWORD@$(docker port "$id" 5432/tcp)/postgres"
unset POSTGRES_PASSWORD
if [[ "${1:-}" == --preview-filing ]]; then shift; bun --no-env-file scripts/engine-preview-filing.ts "$@"; exit; fi
if [[ "${1:-}" == --restore-bench ]]; then shift; bun --no-env-file scripts/engine-restore-bench.ts "$@"; exit; fi
if [[ "${1:-}" == --passages ]]; then shift; bun scripts/engine-discovery/passages.ts "$@"; exit; fi
if [[ "${1:-}" == --ballot-race ]]; then bun --no-env-file scripts/engine-ballot-race.ts; exit; fi
if [[ "${1:-}" == --ballot-reads ]]; then bun scripts/engine-ballot-reads.ts; exit; fi
if [[ "${1:-}" == --advertised ]]; then bun scripts/engine-r4-advertised.ts; exit; fi
if [[ "${1:-}" == --calendar ]]; then bun scripts/engine-calendar-bench.ts; exit; fi
if [[ "${1:-}" == --text-writes ]]; then shift; bun scripts/engine-text-write-bench.ts "$@"; exit; fi
if [[ "${1:-}" == --access ]]; then shift; bun scripts/engine-access-bench.ts "$@"; exit; fi
if [[ "${1:-}" == --terms ]]; then bun scripts/engine-term-bench.ts; exit; fi
if [[ "${1:-}" == --filter ]]; then bun scripts/engine-filter-bench.ts; exit; fi
if [[ "${1:-}" == --discovery ]]; then bun scripts/engine-discovery/run.ts "${2:?supply discovery directory}"; exit; fi
if [[ "${1:-}" == --public-load ]]; then bash scripts/engine-public-load.test.sh "$id"; exit; fi
if [[ "${1:-}" == --publication ]]; then shift; bun --no-env-file scripts/engine-publication-probe.ts "$@"; exit; fi
if [[ "${1:-}" == --community-policies ]]; then shift; umask 077; bun --no-env-file scripts/engine-community-policies.ts "$@"; exit; fi
if [[ "${1:-}" == --comment-replay ]]; then shift; umask 077; bun --no-env-file scripts/engine-comment-replay.ts "$@"; exit; fi
if [[ "${1:-}" == --community-recovery ]]; then shift; umask 077; bun --no-env-file scripts/engine-community-recovery.ts "$@"; exit; fi
if [[ "${1:-}" == --community-snapshot ]]; then
  shift
  umask 077
  bun --no-env-file scripts/engine-community-snapshot.ts "$@"
  exit
fi
if [[ "${1:-}" == --workspace ]]; then shift; bun scripts/engine-workspace.ts "$@"; exit; fi
if [[ "${1:-}" == --bench ]]; then export ENGINE_HISTORY_SCALE=1; fi
if [[ "${1:-}" == --focus ]]; then
  shift
  (( $# )) || { echo "Specify at least one engine test file" >&2; exit 2; }
  for file in "$@"; do
    [[ ( "$file" == src/demoDirectory.test.ts || "$file" == src/demoProfiles.test.ts || "$file" == src/engine/*.test.ts || "$file" == src/community/*.test.ts || "$file" == scripts/confiforms/*.test.ts || "$file" == scripts/engine-preview-site.test.ts || "$file" == scripts/engine-preview-admin.test.ts || "$file" == scripts/community-packet-check.test.ts || "$file" == scripts/community-intake-pg.test.ts || "$file" == scripts/engine-community-recovery.test.ts ) && -f "$file" && "$file" != *..* ]] || { echo "Invalid engine test path: $file" >&2; exit 2; }
  done
  bun test "$@"
  exit
fi
bun test src/engine src/community
if [[ "${1:-}" == --bench ]]; then bun scripts/engine-bench.ts; fi
