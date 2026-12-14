#!/usr/bin/env bash
# Disposable PostgreSQL with tmpfs or a temporary Docker volume. No application DSN or host mounts.
set -euo pipefail
cd "$(dirname "$0")/.."
case "${1:-smoke}" in smoke|full) ;; *) echo "usage: bash scripts/engine-scale.sh [smoke|full] [memory|disk]" >&2; exit 2;; esac
mkdir -p "$HOME/hobby/.agent-scratch/engine"
export TMPDIR
TMPDIR=$(mktemp -d "$HOME/hobby/.agent-scratch/engine/scale.XXXXXXXX")
id=""
cleanup() {
  if [[ -n "${id:-}" ]]; then docker rm -fv "$id" >/dev/null; fi
  rm -rf -- "$TMPDIR"
}
trap cleanup EXIT
export POSTGRES_PASSWORD
POSTGRES_PASSWORD=$(openssl rand -hex 24)
export SCALE_STORAGE=${2:-memory}
case "$SCALE_STORAGE" in
  memory) storage=(--tmpfs /var/lib/postgresql/data:size=3500000000) ;;
  disk)
    # The image declares an anonymous PGDATA volume. Remove it with the container.
    storage=()
    available=$(docker run --rm --pull=never postgres:16-alpine df -Pk /var/lib/postgresql/data | awk 'END {print $4}')
    (( available > 8500000 )) || { echo 'Insufficient free space for disk run' >&2; exit 2; }
    ;;
  *) echo "storage must be memory or disk" >&2; exit 2;;
esac
id=$(docker run -d --pull=never -p 127.0.0.1::5432 -e POSTGRES_PASSWORD \
  "${storage[@]}" --log-opt max-size=2m --log-opt max-file=1 \
  postgres:16-alpine -c track_commit_timestamp=on -c max_wal_size=256MB -c min_wal_size=64MB)
for i in {1..60}; do
  if docker exec "$id" pg_isready -h 127.0.0.1 -U postgres >/dev/null 2>&1; then break; fi
  sleep .3
done
docker exec "$id" psql -U postgres -v ON_ERROR_STOP=1 -c 'create role engine_reader nologin' >/dev/null
export SCALE_URL="postgres://postgres:$POSTGRES_PASSWORD@$(docker port "$id" 5432/tcp)/postgres"
unset POSTGRES_PASSWORD
# Per-file limit for the only large archive file (revision.ndjson).
ulimit -f 850000
bun --no-env-file scripts/engine-scale.ts "${1:-smoke}"
docker exec "$id" sh -c 'df -k /var/lib/postgresql/data; cat /sys/fs/cgroup/memory.peak 2>/dev/null || true' >&2
