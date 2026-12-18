#!/usr/bin/env bash
# Run Stoke's Differential & Metamorphic FHIR Search Correctness Oracle
# against ONE disposable PostgreSQL 16 container (--memory 512m, port 55710)
# or a caller-provided ENGINE_TEST_DB.
set -euo pipefail
cd "$(dirname "$0")/.."

if [[ -n "${ENGINE_TEST_DB:-}" ]]; then
  exec bun test src/engine/oracle/diff-oracle.test.ts "$@"
fi

POSTGRES_PASSWORD=$(openssl rand -hex 24)
export POSTGRES_PASSWORD
PG_PORT="${ORACLE_PG_PORT:-55710}"
CONTAINER_NAME="stoke-diff-oracle-${PG_PORT}-$$"

id=$(docker run -d \
  --name "$CONTAINER_NAME" \
  --memory=512m \
  -p "127.0.0.1:${PG_PORT}:5432" \
  -e POSTGRES_PASSWORD \
  postgres:16-alpine \
  -c shared_buffers=128MB \
  -c effective_cache_size=384MB \
  -c random_page_cost=1.1 \
  -c jit=off \
  -c max_connections=64)
trap 'docker rm -fv "$id" >/dev/null 2>&1 || true' EXIT

for _ in {1..60}; do
  if docker exec "$id" pg_isready -h 127.0.0.1 -U postgres >/dev/null 2>&1; then break; fi
  sleep 0.25
done
docker exec "$id" pg_isready -h 127.0.0.1 -U postgres >/dev/null
docker exec "$id" psql -U postgres -c 'create role engine_reader nologin' >/dev/null

export ENGINE_TEST_DB="postgres://postgres:${POSTGRES_PASSWORD}@$(docker port "$id" 5432/tcp | head -n 1)/postgres"
unset POSTGRES_PASSWORD
bun test src/engine/oracle/diff-oracle.test.ts "$@"
