#!/usr/bin/env bash
# Isolated benchmark. No existing volumes or databases are ever reused.
set -euo pipefail
umask 077
cd "$(dirname "$0")/.."
export POSTGRES_PASSWORD=$(openssl rand -hex 24)
mount=(--tmpfs /var/lib/postgresql/data)
if [[ ${STOKE_COPY_STORAGE:-memory} == disk ]]; then mount=(); fi
id=$(docker run -d --memory=2300m --memory-swap=2300m -p 127.0.0.1::5432 -e POSTGRES_PASSWORD \
  "${mount[@]}" postgres:16-alpine -c shared_buffers=192MB -c maintenance_work_mem=128MB)
trap 'docker rm -fv "$id" >/dev/null' EXIT
for i in {1..60};do if docker exec "$id" pg_isready -qh 127.0.0.1 -U postgres;then break;fi;sleep .3;done
docker exec "$id" psql -U postgres -v ON_ERROR_STOP=1 -c 'create role engine_reader nologin'
export ENGINE_TEST_DB="postgres://postgres:$POSTGRES_PASSWORD@$(docker port "$id" 5432/tcp)/postgres"
unset POSTGRES_PASSWORD
STOKE_COPY_CONTAINER=$id bun --no-env-file scripts/engine-restore-copy.ts "$@"
base=${ENGINE_TEST_DB%/*}
ENGINE_TEST_DB="$base/reference" ENGINE_COMPARE_DB="$base/candidate" bun --no-env-file scripts/engine-restore-compare.ts
