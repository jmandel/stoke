#!/usr/bin/env bash
# Share the isolated database's CPU set and loopback with Bun and the driver.
# The same installed dependencies and sources are used for every worker.
set -euo pipefail
cd "$(dirname "$0")/.."
: "${STOKE_CAPACITY_CLONE:?Supply the disposable database URL on 127.0.0.1 inside the container}"
pg=${STOKE_CAPACITY_POSTGRES:?Specify the isolated PostgreSQL container}
read -r id network cpus < <(docker inspect --type container --format '{{.Id}} {{.HostConfig.NetworkMode}} {{.HostConfig.CpusetCpus}}' "$pg")
if [[ "$network" != none || -z "$cpus" ]]; then
  echo 'Use a disposable PostgreSQL container with --network none and an explicit --cpuset-cpus' >&2
  exit 2
fi
# Exclude local secrets, exports and developer state. Keep the scratch data
# directory writable and private to this run, including across worker restarts.
mounts=()
# Use the byte-for-byte output from engine-preview-policies.ts --bundle.
# Mount just this file and the independent approval, never its source tree.
if [[ -v STOKE_CAPACITY_POLICIES ]]; then
  [[ "$STOKE_CAPACITY_POLICIES" = /* && -f "$STOKE_CAPACITY_POLICIES" ]]
  mounts+=(--mount "type=bind,src=$(realpath "$STOKE_CAPACITY_POLICIES"),dst=/app/preview-policies.json,readonly"
    --mount "type=bind,src=$(realpath deploy/preview-trackers.json),dst=/app/deploy/preview-trackers.json,readonly"
    -e STOKE_CAPACITY_POLICIES=/app/preview-policies.json)
fi
for path in src client docs scripts index.html server.ts package.json tsconfig.json node_modules; do
  mounts+=(--mount "type=bind,src=$(realpath "$path"),dst=/app/$path,readonly")
done
exec docker run --rm --network "container:$id" --cpuset-cpus "$cpus" --memory=2g --memory-swap=2g \
  --read-only --tmpfs /tmp:mode=1777 --tmpfs /app/data:mode=1777 --user "$(id -u):$(id -g)" \
  -w /app -e HOME=/tmp -e STOKE_CAPACITY_CLONE -e STOKE_CAPACITY_SEED \
  -e STOKE_ENGINE_POOL_SIZE -e STOKE_ENGINE_SEARCH_LIMIT "${mounts[@]}" \
  oven/bun:1.4.4-alpine bun --no-env-file scripts/engine-capacity.ts "$@"
