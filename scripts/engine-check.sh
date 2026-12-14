#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."
export TMPDIR="$HOME/hobby/.agent-scratch/engine"
mkdir -p "$TMPDIR"
POSTGRES_PASSWORD=$(openssl rand -hex 24)
export POSTGRES_PASSWORD
id=$(docker run -d -p 127.0.0.1::5432 -e POSTGRES_PASSWORD --tmpfs /var/lib/postgresql/data postgres:16-alpine)
trap 'docker rm -fv "$id" >/dev/null' EXIT
for i in {1..60}; do
 if docker exec "$id" pg_isready -h 127.0.0.1 -U postgres >/dev/null 2>&1; then break; fi
 sleep .3
done
docker exec "$id" pg_isready -h 127.0.0.1 -U postgres
docker exec "$id" psql -U postgres -c 'create role engine_reader nologin'
export ENGINE_TEST_DB="postgres://postgres:$POSTGRES_PASSWORD@$(docker port "$id" 5432/tcp)/postgres"
unset POSTGRES_PASSWORD
if [[ "${1:-}" == --filter ]]; then bun scripts/engine-filter-bench.ts; exit; fi
if [[ "${1:-}" == --discovery ]]; then bun scripts/engine-discovery/run.ts "${2:?supply discovery directory}"; exit; fi
if [[ "${1:-}" == --workspace ]]; then shift; bun scripts/engine-workspace.ts "$@"; exit; fi
if [[ "${1:-}" == --bench ]]; then export ENGINE_HISTORY_SCALE=1; fi
if [[ "${1:-}" == --focus ]]; then
  shift
  (( $# )) || { echo "Specify at least one engine test file" >&2; exit 2; }
  for file in "$@"; do
    [[ "$file" == src/engine/*.test.ts && -f "$file" && "$file" != *..* ]] || { echo "Invalid engine test path: $file" >&2; exit 2; }
  done
  bun test "$@"
  exit
fi
bun test src/engine
if [[ "${1:-}" == --bench ]]; then bun scripts/engine-bench.ts; fi
