#!/usr/bin/env bash
# Trace HAPI search SQL in a disposable isolated database. Requires Docker, GNU date and Python 3.
set -euo pipefail
name=stoke-authz-$$-${RANDOM}
db=$name-pg
app=$name-hapi
image=$(awk '/image: hapiproject\/hapi:/ {print $2}' "$(dirname "$0")/../../deploy/docker-compose.yml")
docker network create --internal "$name" >/dev/null
cleanup() {
  docker rm -fv "$app" "$db" >/dev/null 2>&1 || true
  docker network rm "$name" >/dev/null
}
trap cleanup EXIT
docker run -d --network "$name" --name "$db" -e POSTGRES_USER=spike -e POSTGRES_PASSWORD=test \
  --tmpfs /var/lib/postgresql/data postgres:16-alpine -c log_statement=all >/dev/null
docker run -d --network "$name" --name "$app" -e JAVA_TOOL_OPTIONS="-Xmx768m -XX:ActiveProcessorCount=3" \
  -e spring.datasource.url="jdbc:postgresql://$db:5432/spike" -e spring.datasource.username=spike \
  -e spring.datasource.password=test -e spring.datasource.driverClassName=org.postgresql.Driver \
  -e spring.jpa.properties.hibernate.dialect=ca.uhn.fhir.jpa.model.dialect.HapiFhirPostgresDialect \
  -e hapi.fhir.fhir_version=R4 -e hapi.fhir.reuse_cached_search_results_millis=0 "$image" >/dev/null
base=http://$app:8080/fhir
request() {
  local path=$1
  shift
  docker exec "$db" wget -T 10 -qO- --header='Accept: application/fhir+json' "$@" "$base/$path"
}
for attempt in {1..100}; do
  if request metadata >/dev/null 2>&1; then break; fi
  sleep 1
done
request metadata >/dev/null
create() {
  request "$1" --header='Content-Type: application/fhir+json' --post-data="$2" |
    python3 -c 'import json,sys; print(json.load(sys.stdin)["id"])'
}
owner=$(create Practitioner '{"resourceType":"Practitioner","name":[{"family":"Proof"}]}')
for i in 1 2 3 4; do
  task=$(create Task '{"resourceType":"Task","intent":"order","status":"requested","meta":{"security":[{"system":"urn:demo","code":"k'$((i%2))'"}]},"owner":{"reference":"Practitioner/'"$owner"'"}}')
done
trace() {
  local since
  since=$(date -u +%Y-%m-%dT%H:%M:%S.%NZ)
  echo "$1"
  request "$1" | python3 -c 'import json,sys
x=json.load(sys.stdin)
if x["resourceType"]=="Bundle":
    result=(x["total"],len(x["entry"]))
    print("total, rows", result)
    assert result==tuple(map(int,sys.argv[1:]))
else:
    assert x["resourceType"]=="Task"
' "${@:2}"
  docker logs --since "$since" "$db" 2>&1 | grep -Ei 'select .*from hfj_(spidx_token|res_link|resource |res_ver )|insert into hfj_search_result' |
    sed -E 's/select [a-z0-9_]+\.[^ ]{150,} from /select ... from /Ig' | cut -c1-550
}
trace 'Task?status=requested' 4 4
trace 'Task?status=requested&_total=accurate&_count=2' 4 2
trace 'Task?owner:Practitioner.family=Proof' 4 4
trace 'Task?_security=urn:demo%7Ck1' 2 2
trace 'Task?status=requested&_security=urn:demo%7Ck1&_total=accurate&_count=1' 2 1
trace "Task/$task"
trace "Task/$task/_history/1"
