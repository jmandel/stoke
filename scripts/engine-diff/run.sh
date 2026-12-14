#!/usr/bin/env bash
# No host port for HAPI. The engine has a separate, ephemeral loopback database.
set -euo pipefail
cd "$(dirname "$0")"
name=enginediff-$$-$RANDOM
app=$name-app
db=$name-pg
engine=$name-engine
image=$(awk '/image: hapiproject\/hapi:/ {print $2}' ../../deploy/docker-compose.yml)
docker network create --internal "$name" >/dev/null
cleanup() {
  docker rm -fv "$app" "$db" "$engine" >/dev/null 2>&1 || true
  docker network rm "$name" >/dev/null
}
trap cleanup EXIT
POSTGRES_PASSWORD=$(openssl rand -hex 24)
export POSTGRES_PASSWORD
docker run -d --name "$engine" -p 127.0.0.1::5432 -e POSTGRES_PASSWORD --tmpfs /var/lib/postgresql/data postgres:16-alpine >/dev/null
docker run -d --name "$db" --network "$name" -e POSTGRES_PASSWORD --tmpfs /var/lib/postgresql/data postgres:16-alpine >/dev/null
docker run -d --name "$app" --network "$name" -e JAVA_TOOL_OPTIONS="-Xmx768m -XX:ActiveProcessorCount=3" \
  -e spring.datasource.url="jdbc:postgresql://$db:5432/postgres" -e spring.datasource.username=postgres \
  -e spring.datasource.password="$POSTGRES_PASSWORD" -e spring.datasource.driverClassName=org.postgresql.Driver \
  -e spring.jpa.properties.hibernate.dialect=ca.uhn.fhir.jpa.model.dialect.HapiFhirPostgresDialect \
  -e hapi.fhir.enforce_referential_integrity_on_write=false -e hapi.fhir.enforce_referential_integrity_on_delete=false \
  -e hapi.fhir.fhir_version=R4 -e hapi.fhir.reuse_cached_search_results_millis=0 "$image" >/dev/null
for i in {1..100}; do
  if docker exec "$db" wget -T 3 -qO- "http://$app:8080/fhir/metadata" >/dev/null 2>&1; then
    docker exec "$engine" psql -U postgres -v ON_ERROR_STOP=1 -c 'create role engine_reader nologin'
    bun diff.ts "$db" "$app" "$(docker port "$engine" 5432/tcp)"
    exit
  fi
  sleep 1
done
docker logs --tail 12 "$app"
exit 1
