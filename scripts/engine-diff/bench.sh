#!/usr/bin/env bash
# No published ports, host data volumes, or access to external services.
set -euo pipefail
cd "$(dirname "$0")/../.."
name=enginetiming-$$-$RANDOM
image=$(awk '/image: hapiproject\/hapi:/ {print $2}' deploy/docker-compose.yml)
bun=oven/bun:1.4.4-alpine@sha256:4cf82f5686b196504fe119db3fcd9185b191f82ece82c40680e597228ec6070a
POSTGRES_PASSWORD=$(openssl rand -hex 24)
export POSTGRES_PASSWORD
docker network create --internal "$name" >/dev/null
cleanup() {
  docker rm -fv "$name"-{runner,hapi,engine,hapi-db,engine-db} >/dev/null 2>&1 || true
  docker network rm "$name" >/dev/null
}
trap cleanup EXIT
opts=(--network "$name" --cpus=1)
benchmark=bench.ts
case "${1-}" in
  parity) databases=(engine-db hapi-db); benchmark=parity.ts; opts+=(--pull=never) ;;
  explain|text-plan) databases=(engine-db) ;;
  ""|text) databases=(engine-db hapi-db) ;;
  *) echo "Usage: bash $0 [explain|text|text-plan|parity]" >&2; exit 1 ;;
esac
for db in "${databases[@]}"; do
  docker run -d --name "$name-$db" "${opts[@]}" --network-alias "$db" -e POSTGRES_PASSWORD \
    --tmpfs /var/lib/postgresql/data postgres:16-alpine >/dev/null
  for i in {1..60}; do
    if docker exec "$name-$db" pg_isready -h 127.0.0.1 -U postgres >/dev/null; then break; fi
    if [[ "$i" == 60 ]]; then docker logs --tail 20 "$name-$db"; exit 1; fi
    sleep 1
  done
done
docker exec "$name-engine-db" psql -U postgres -v ON_ERROR_STOP=1 -c 'create role engine_reader nologin'
export ENGINE_BENCH_MODE="${1:-standard}"
export ENGINE_BENCH_THREADS=0
if [[ $ENGINE_BENCH_MODE == parity ]]; then
  case "${2:-}" in
    --threads) ENGINE_BENCH_THREADS=1 ;;
    ""|--varied) ;;
    *) echo "Expected parity [--threads|--varied]" >&2; exit 1 ;;
  esac
fi
driver() {
  docker run "${opts[@]}" -v "$PWD/package.json:/work/package.json:ro" -v "$PWD/src:/work/src:ro" -v "$PWD/node_modules:/work/node_modules:ro" \
    -v "$PWD/scripts/engine-diff:/work/scripts/engine-diff:ro" -w /work -e POSTGRES_PASSWORD -e ENGINE_BENCH_MODE -e ENGINE_BENCH_THREADS \
    "${@:2}" --entrypoint bun "$bun" --no-env-file "scripts/engine-diff/$benchmark" "$1"
}
if [[ ${1-} == explain || ${1-} == text-plan ]]; then
  driver explain --rm --name "$name-runner"
  exit
fi
search=()
if [[ $ENGINE_BENCH_MODE == text ]]; then
  # Mirror the actual Lucene flags in the deployment, undo Compose dollar escaping.
  while read -r k v; do
    search+=(-e "${k%:}=$v")
  done < <(grep -E '^ +((spring.jpa.properties.hibernate.search|hapi.fhir.(search_index_full_text_enabled|advanced_lucene_indexing|store_resource_in_lucene_index_enabled)))' deploy/docker-compose.yml | sed 's/[$][$]/$/g; s/"//g')
  (( ${#search[@]} >= 18 ))
fi
echo "Starting $image"
docker run -d --name "$name-hapi" "${opts[@]}" --network-alias hapi "${search[@]}" \
  -e JAVA_TOOL_OPTIONS="-Xmx768m -XX:ActiveProcessorCount=2" \
  -e spring.datasource.url="jdbc:postgresql://hapi-db:5432/postgres" -e spring.datasource.username=postgres \
  -e spring.datasource.password="$POSTGRES_PASSWORD" -e spring.datasource.driverClassName=org.postgresql.Driver \
  -e spring.jpa.properties.hibernate.dialect=ca.uhn.fhir.jpa.model.dialect.HapiFhirPostgresDialect \
  -e hapi.fhir.fhir_version=R4 -e hapi.fhir.reuse_cached_search_results_millis=0 "$image" >/dev/null
ready() {
  for i in {1..180}; do
    if docker exec "$name-engine-db" wget -T 3 -qO- "http://$1:8080/fhir/metadata" >/dev/null 2>&1; then return; fi
    if [[ $(docker inspect -f '{{.State.Running}}' "$name-$1") != true ]]; then break; fi
    sleep 1
  done
  docker logs --tail 20 "$name-$1"
  exit 1
}
ready hapi
driver seed --rm --name "$name-runner"
for db in engine-db hapi-db; do docker exec "$name-$db" psql -U postgres -v ON_ERROR_STOP=1 -c ANALYZE; done
echo "Restarting HAPI after loading"
docker restart "$name-hapi" >/dev/null
driver serve -d --name "$name-engine" --network-alias engine >/dev/null
ready engine
ready hapi
if [[ $ENGINE_BENCH_MODE == parity && ( ${2:-} == --varied || $ENGINE_BENCH_THREADS == 1 ) ]]; then
  driver varied --rm --name "$name-runner"
else
  driver compare --rm --name "$name-runner"
fi
