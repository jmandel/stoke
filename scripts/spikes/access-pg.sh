#!/usr/bin/env bash
# Run only in an ephemeral, disconnected PostgreSQL instance.
set -euo pipefail
cd "$(dirname "$0")"
id=$(docker run --rm -d --network none --tmpfs /var/lib/postgresql/data:rw,size=512m -e POSTGRES_HOST_AUTH_METHOD=trust postgres:16-alpine)
trap 'docker stop -t 2 "$id" >/dev/null' EXIT
for i in {1..60}; do
  if docker exec "$id" pg_isready -h 127.0.0.1 -U postgres >/dev/null; then break; fi
  sleep 0.5
done
docker exec -i "$id" psql -Xq -U postgres -v ON_ERROR_STOP=1 < access-pg.sql
