#!/usr/bin/env bash
# Build the ordinary runtime tar. Only the probe, operator tools and shared test helpers
# are added to the disposable, read-only copy that runs in the container.
set -euo pipefail
umask 077
cd "$(dirname "$0")/.."
scratch=$(mktemp -d)
pg=
trap 'if [[ -n $pg ]]; then docker rm -fv "$pg" >/dev/null; fi; rm -r "$scratch"' EXIT
mkdir "$scratch/app"
bash scripts/engine-release.sh > "$scratch/runtime.tar"
sha=$(sha256sum "$scratch/runtime.tar" | cut -d' ' -f1)
tar -xf "$scratch/runtime.tar" -C "$scratch/app"
mkdir "$scratch/app/"{data,node_modules}
cp scripts/{engine-release-admin,engine-release-admin-source,engine-test-worker,engine-test-identity,engine-account-provision,community-case-source}.ts "$scratch/app/scripts/"
echo "Candidate $sha"
pg=$(docker run -d --pull=never --network none --tmpfs /var/lib/postgresql/data \
  -e POSTGRES_HOST_AUTH_METHOD=trust postgres:16-alpine)
for i in {1..60}; do
  if docker exec "$pg" pg_isready -q -h 127.0.0.1 -U postgres; then break; fi
  sleep .3
done
docker exec "$pg" psql -v ON_ERROR_STOP=1 -U postgres -c 'create role engine_reader nologin'
docker run --rm --pull=never --network "container:$pg" --read-only \
  --tmpfs /tmp:mode=1777 --tmpfs /app/data:mode=1777 \
  --user "$(id -u):$(id -g)" --memory=1g --memory-swap=1g -w /app -e HOME=/tmp \
  -v "$scratch/app:/app:ro" -v "$(realpath node_modules):/app/node_modules:ro" \
  oven/bun:1.4.4-alpine bun --no-env-file scripts/engine-release-admin.ts "$sha"
