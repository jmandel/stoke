#!/usr/bin/env bash
# Dedicated disposable PostgreSQL instance. Do not use a workspace DSN.
set -euo pipefail
cd "$(dirname "$0")/../.."
export POSTGRES_PASSWORD=$(openssl rand -hex 24)
id=$(docker run -d --memory=1024m --memory-swap=1024m --cpus=2 -e POSTGRES_PASSWORD -p 127.0.0.1::5432 postgres:16-alpine -c shared_buffers=128MB -c fsync=off)
trap 'docker rm -fv "$id" >/dev/null' EXIT
for i in {1..60}; do
  if docker exec "$id" pg_isready -h 127.0.0.1 -U postgres >/dev/null 2>&1; then break; fi
  sleep .3
done
docker exec "$id" psql -U postgres -v ON_ERROR_STOP=1 -c 'create role engine_reader nologin'
export CONTINUATION_DB="postgres://postgres:$POSTGRES_PASSWORD@$(docker port "$id" 5432/tcp)/postgres"
unset POSTGRES_PASSWORD
bun --no-env-file scripts/engine-discovery/continuation.ts "$@"
