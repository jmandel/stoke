#!/usr/bin/env bash
# Disposable isolated HAPI with no host port. Needs Docker, JDK 21+, Python 3 and unzip.
set -euo pipefail
cd "$(dirname "$0")"
base=${TMPDIR:-"$HOME/hobby/.agent-scratch/hapi-authz"}
mkdir -p "$base"
tmp=$(mktemp -d "$base/partition.XXXXXXXX")
name=partition-$$-$RANDOM
db=$name-db
app=$name-hapi
image=$(awk '/image: hapiproject\/hapi:/ {print $2}' ../../../deploy/docker-compose.yml)
docker network create --internal "$name" >/dev/null
cleanup() {
  docker rm -fv "$app" "$db" "$name-image" >/dev/null 2>&1 || true
  docker network rm "$name" >/dev/null
  rm -r "$tmp"
}
trap cleanup EXIT
docker create --name "$name-image" "$image" >/dev/null
docker cp "$name-image:/app/main.war" "$tmp/main.war"
unzip -q "$tmp/main.war" 'WEB-INF/lib/*' -d "$tmp"
mkdir -p "$tmp/classes"
"${JAVAC:-javac}" --release 21 -proc:none -cp "$tmp/WEB-INF/lib/*" -d "$tmp/classes" SpikeScope.java
chmod -R a+rX "$tmp/classes"
docker run -d --network "$name" --name "$db" -e POSTGRES_USER=spike -e POSTGRES_PASSWORD=test \
  --tmpfs /var/lib/postgresql/data postgres:16-alpine -c log_statement=all >/dev/null
docker run -d --network "$name" --name "$app" -e JAVA_TOOL_OPTIONS="-Xmx768m -XX:ActiveProcessorCount=3" \
  -e spring.datasource.url="jdbc:postgresql://$db:5432/spike" -e spring.datasource.username=spike \
  -e spring.datasource.password=test -e spring.datasource.driverClassName=org.postgresql.Driver \
  -e spring.jpa.properties.hibernate.dialect=ca.uhn.fhir.jpa.model.dialect.HapiFhirPostgresDialect \
  -e hapi.fhir.partitioning.allow_references_across_partitions=true -e hapi.fhir.partitioning.request_tenant_partitioning_mode=false \
  -e hapi.fhir.custom-interceptor-classes=spike.SpikeScope \
  -v "$tmp/classes:/app/extra-classes:ro" \
  -e hapi.fhir.fhir_version=R4 -e hapi.fhir.reuse_cached_search_results_millis=0 "$image" >/dev/null
for attempt in {1..100}; do
  if docker exec "$db" wget -T 3 -qO- --header="X-Spike-Identity: public" \
      "http://$app:8080/fhir/metadata" >/dev/null 2>&1; then
    python3 check.py "$db" "$app"
    exit
  fi
  sleep 1
done
docker logs --tail 20 "$app"
exit 1
