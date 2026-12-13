#!/usr/bin/env bash
# Independent of the demo and load projects. Keep state for restart checks.
set -euo pipefail
umask 077
cd "$(dirname "$0")/.."
work="$HOME/hobby/.agent-scratch/stoke-binary-lab"
mkdir -p "$work"
export TMPDIR="$work"
case "${1:-}" in
  disk)
    project=stoke-disk-test
    port=18271
    printf 'services:\n  hapi:\n    ports: !override ["127.0.0.1:18271:8080"]\n' > "$work/disk.yml"
    config=(-f deploy/binary-disk.yml -f "$work/disk.yml")
    ;;
  rustfs)
    project=stoke-s3-test
    port=18273
    if [[ ! -f "$work/keys" ]]; then
      printf 'LAB_KEY=%s\nLAB_SECRET=%s\n' "$(openssl rand -hex 9)" "$(openssl rand -hex 22)" > "$work/keys"
    fi
    set -a
    source "$work/keys"
    set +a
    export LAB_CLASSES="$work/classes"
    config=(-f deploy/rustfs/lab.yml)
    ;;
  *) echo 'Usage: scripts/binary-lab.sh disk|rustfs [stop]' >&2; exit 2;;
esac
compose() {
  docker --context default compose -p "$project" -f deploy/docker-compose.yml "${config[@]}" "$@"
}
case ${2:-} in
  stop) compose stop; exit ;;
  restore) [[ $1 == disk ]] || { echo "Restore needs the disk lab" >&2; exit 2; } ;;
  "") ;;
  *) echo "Unknown lab action" >&2; exit 2 ;;
esac
if [[ $1 == rustfs ]]; then
  # Compile against the exact server distribution. No separate SDK or Maven download.
  image=$(compose config --format json | jq -r .services.hapi.image)
  mkdir -p "$LAB_CLASSES"
  chmod 755 "$LAB_CLASSES"
  jar=$(docker --context default create "$image")
  trap 'docker --context default rm "$jar" >/dev/null' EXIT
  docker --context default cp "$jar:/app/main.war" "$work/main.war"
  docker --context default run --rm --network none --user "$(id -u):$(id -g)" \
    -v "$work:/build" -v "$PWD/deploy/rustfs:/src:ro" -w /build eclipse-temurin:21-jdk-noble \
    sh -ec 'mkdir -p /build/sdk; cd /build/sdk; jar xf ../main.war WEB-INF/lib; javac -proc:none -cp "WEB-INF/lib/*" -d ../classes /src/StokeObjectStore.java'
  compose up -d rustfs
  bucket() {
    curl --noproxy '*' -fsS --retry-connrefused --retry-delay 1 --retry 15 \
      --aws-sigv4 aws:amz:us-east-1:s3 -u "$LAB_KEY:$LAB_SECRET" "$@"
  }
  endpoint=http://127.0.0.1:18272/stoke
  for i in {1..40}; do
    if curl --noproxy "*" -fs http://127.0.0.1:18272/health >/dev/null; then break; fi
    sleep 1
  done
  bucket -I "$endpoint" >/dev/null 2>&1 || bucket -X PUT "$endpoint"
fi
wait_for_hapi() {
  for i in {1..120}; do
    if curl -fs --noproxy '*' "http://127.0.0.1:$port/fhir/metadata" >/dev/null; then return; fi
    sleep 2
  done
  return 1
}
if [[ ${2:-} == restore ]]; then
  # The source is always the dedicated disk fixture. Read it before stopping
  # writers, then start an independent copy on the same loopback port.
  [[ $(compose ps --status running -q hapi) ]]
  bun scripts/check-binary-storage.ts disk read
  compose stop hapi
  compose stop db
  source_project=$project
  project="stoke-recovery-$(openssl rand -hex 10)"
  trap 'compose down -v' EXIT
  compose create db hapi
  for volume in pgdata binary-data hapi-lucene; do
    src="${source_project}_$volume"
    dest="${project}_$volume"
    docker --context default volume inspect "$src" "$dest" >/dev/null
    docker --context default run --rm --network none \
      --mount "type=volume,src=$src,dst=/snapshot,readonly" \
      --mount "type=volume,src=$dest,dst=/restored" \
      --entrypoint sh postgres:16-alpine -ec 'cp -a /snapshot/. /restored/'
  done
  compose up -d db hapi
  wait_for_hapi
  bun scripts/check-binary-storage.ts disk read
  echo "Restored all three volumes in an isolated stack. Original disk lab stopped."
  exit
fi
compose up -d db
if [[ $1 == disk ]]; then compose run -T --rm --no-deps binary-init; fi
compose up -d --force-recreate --no-deps hapi

wait_for_hapi
bun scripts/check-binary-storage.ts "$1" seed
compose restart hapi
wait_for_hapi
bun scripts/check-binary-storage.ts "$1" read
if [[ $1 == rustfs ]]; then
  bucket "$endpoint?list-type=2" | grep -q '<Size>64017</Size>'
else
  compose run -T --rm --no-deps --entrypoint sh binary-init -ec 'find /objects -name "*.bin" -size 64017c | grep -q .'
fi
