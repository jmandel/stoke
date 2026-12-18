#!/usr/bin/env bash
# Run Stoke's permanent full-stack integration suite (src/e2e/full-stack.test.ts)
# against a disposable PostgreSQL 16 container (or caller-provided ENGINE_TEST_DB).
set -euo pipefail
cd "$(dirname "$0")/.."

if [[ -n "${ENGINE_TEST_DB:-}" ]]; then
  exec bun test src/e2e/full-stack.test.ts "$@"
fi

POSTGRES_PASSWORD=$(openssl rand -hex 24)
export POSTGRES_PASSWORD
id=$(docker run -d --memory=1280m -p 127.0.0.1::5432 -e POSTGRES_PASSWORD postgres:16-alpine -c shared_buffers=256MB -c effective_cache_size=900MB -c random_page_cost=1.1 -c jit=off -c max_connections=100)
trap 'docker rm -fv "$id" >/dev/null 2>&1 || true' EXIT

for _ in {1..60}; do
  if docker exec "$id" pg_isready -h 127.0.0.1 -U postgres >/dev/null 2>&1; then break; fi
  sleep 0.3
done
docker exec "$id" pg_isready -h 127.0.0.1 -U postgres >/dev/null
docker exec "$id" psql -U postgres -c 'create role engine_reader nologin' >/dev/null

export ENGINE_TEST_DB="postgres://postgres:$POSTGRES_PASSWORD@$(docker port "$id" 5432/tcp)/postgres"
unset POSTGRES_PASSWORD
bun test src/e2e/full-stack.test.ts "$@"
