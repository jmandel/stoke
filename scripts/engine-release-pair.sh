#!/usr/bin/env bash
# Run two actual preview packages on a disposable internal network. Supply
# the trusted deployed runtime tar and the independently recorded SHA-256.
set -euo pipefail
umask 077
[[ $# == 2 && $2 =~ ^[a-f0-9]{64}$ ]] || { echo 'Expected PREVIOUS_RUNTIME_TAR SHA256' >&2; exit 2; }
old=$(realpath "$1")
cd "$(dirname "$0")/.."
scratch=$(mktemp -d)
pg=
trap 'if [[ -n $pg ]];then docker rm -fv "$pg" >/dev/null;fi; rm -r "$scratch"' EXIT
mkdir "$scratch"/{old,new}
cp "$old" "$scratch/previous.tar"
[[ $(sha256sum "$scratch/previous.tar"|cut -d' ' -f1) == "$2" ]]
tar -xf "$scratch/previous.tar" -C "$scratch/old"
bash scripts/engine-release.sh > "$scratch/candidate.tar"
sha=$(sha256sum "$scratch/candidate.tar" |cut -d' ' -f1)
tar -xf "$scratch/candidate.tar" -C "$scratch/new"
cmp "$scratch/old/bun.lock" "$scratch/new/bun.lock"
cmp bun.lock "$scratch/new/bun.lock"
mkdir "$scratch"/{old,new}/{data,node_modules}
cp scripts/{engine-release-pair,engine-test-worker,engine-placement-check}.ts "$scratch/new/scripts/"
echo "Previous $2"
echo "Candidate $sha"
pg=$(docker run -d --network none --tmpfs /var/lib/postgresql/data -e POSTGRES_HOST_AUTH_METHOD=trust postgres:16-alpine)
for i in {1..60}; do
  if docker exec "$pg" pg_isready -q -h 127.0.0.1 -U postgres; then break;fi
  sleep .3
done
docker exec "$pg" psql -v ON_ERROR_STOP=1 -U postgres -c 'create role engine_reader nologin'
docker run --rm --network "container:$pg" --read-only --tmpfs /tmp:mode=1777 \
  --tmpfs /previous/data:mode=1777 --tmpfs /app/data:mode=1777 \
  --user "$(id -u):$(id -g)" --memory=2g --memory-swap=2g -w /app -e HOME=/tmp -e CHECK_PREVIOUS_DRAIN="${CHECK_PREVIOUS_DRAIN:-0}" \
  -v "$scratch/old:/previous:ro" -v "$scratch/new:/app:ro" \
  -v "$(realpath node_modules):/app/node_modules:ro" -v "$(realpath node_modules):/previous/node_modules:ro" \
  oven/bun:1.4.4-alpine bun --no-env-file scripts/engine-release-pair.ts "$2" "$sha"
