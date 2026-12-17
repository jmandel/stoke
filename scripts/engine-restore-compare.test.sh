#!/usr/bin/env bash
# Isolated synthetic native round trip. No external database URL required.
# Pass --parallel to also compare a two-worker COPY restore of the clean cut.
set -euo pipefail
umask 077
cd "$(dirname "$0")/.."
if (( $# )) && [[ $# != 1 || $1 != --parallel ]]; then
  echo "Usage: bash scripts/engine-restore-compare.test.sh [--parallel]" >&2
  exit 1
fi
POSTGRES_PASSWORD=$(openssl rand -hex 24)
export POSTGRES_PASSWORD
id=$(docker run -d --rm --memory=768m --cpus=0.8 -p 127.0.0.1::5432 -e POSTGRES_PASSWORD \
  --tmpfs /var/lib/postgresql/data postgres:16-alpine)
trap 'docker stop "$id" >/dev/null' EXIT
for i in {1..60}; do
  if docker exec "$id" pg_isready -h 127.0.0.1 -U postgres >/dev/null 2>&1; then break; fi
  sleep .3
done
sql() { docker exec -i "$id" psql -Xq -U postgres -v ON_ERROR_STOP=1 "$@"; }
sql -c 'create role engine_reader nologin' -c 'create database baseline' -c 'create database trial'
base="postgres://postgres:$POSTGRES_PASSWORD@$(docker port "$id" 5432/tcp)"
export ENGINE_TEST_DB="$base/baseline" ENGINE_COMPARE_DB="$base/trial"
unset POSTGRES_PASSWORD
scratch=$(mktemp -d)
export scratch
cleanup() {
  docker stop "$id" >/dev/null
  for dir in "$scratch/db" "$scratch/clean"; do
    if [[ -d "$dir" ]]; then
      for file in "$dir"/*; do if [[ -f "$file" ]]; then unlink "$file"; fi; done
      rmdir "$dir"
    fi
  done
  rmdir "$scratch"
}
trap cleanup EXIT
bun --no-env-file - <<'TS'
import { SQL } from "bun";
import { initialize, seed } from "./src/engine/store";
import { backup, restore } from "./src/engine/archive";
import { installEvents } from "./src/engine/events";
const a = new SQL(process.env.ENGINE_TEST_DB), b = new SQL(process.env.ENGINE_COMPARE_DB);
for (const db of [a,b]) {
  await initialize(db);
  await installEvents(db);
}
await seed(a, [
  ...Array.from({ length:513 }, (_,i) => ({ scope:i%2 ? "private" : "public",
    resource:{ resourceType:"Task", id:"t"+i, status:"draft", intent:"order" } })),
  { scope:"authority", resource:{ resourceType:"Group", id:"hidden", type:"person", actual:true,
    member:[{ entity:{ reference:"Practitioner/marker" } }] } },
  { scope:"authority", resource:{ resourceType:"Basic", id:"policy", code:{ text:"scope" } } },
  { scope:"public", resource:{ resourceType:"Basic", id:"removed", code:{ text:"old" } } },
  { scope:"private", resource:{ resourceType:"Appointment", id:"a", status:"booked",
    start:"2026-01-10T09:00:00Z", end:"2026-01-10T10:00:00Z",
    participant:[{ actor:{ reference:"Practitioner/marker" }, status:"accepted" }] } },
  { scope:"private", resource:{ resourceType:"Composition", id:"one", title:"🫛\tLine\n\\N",
    status:"final", date:"2026-01-01T00:00:00Z", type:{ coding:[{ code:"wiki-page" }] },
    author:[{ reference:"Practitioner/marker" }, { reference:"Practitioner/other" }],
    text:{ status:"generated", div:'<div xmlns="http://www.w3.org/1999/xhtml">minutes</div>' } } },
], 64);
await a.begin(async tx => {
  await tx`update resource set current_version=2,deleted=true where key='Basic/removed'`;
  await tx`insert into revision(key,version,body) values ('Basic/removed',2,null)`;
  await tx`delete from term where key='Basic/removed'`;
  await tx`insert into revision(key,scope,version,body)
    select key,scope,n,jsonb_set(body::jsonb,'{meta,versionId}',to_jsonb(n::text))::text
    from revision cross join generate_series(2,135) n where key='Task/t99'`;
  await tx`update resource set current_version=135 where key='Task/t99'`;
});
// The experimental clean loader excludes queues, so freeze that cut first.
await backup(a, process.env.scratch + "/clean");
await a.begin(async tx => {
  await tx`insert into event_consumer values ('test','test','["Task"]')`;
  await tx`insert into outbox values ('Task/t1',1)`;
});
const dir = process.env.scratch + "/db";
await backup(a, dir);
await restore(b, dir);
await b`select fold_task_counts()`;
await a.close();
await b.close();
TS

compare() { bun --no-env-file scripts/engine-restore-compare.ts; }
compare >/dev/null
# Same-count changes to private evidence, a protected posting, historical
# bytes, a listing, a queue item, a folded count and a trigger must all fail.
sql -d trial <<'SQL'
update authority_member set evidence='marker';
update indexed_term set value='marker' where key='Group/hidden' and ordinal=0;
update revision set body=body||' ' where key='Basic/removed' and version=1;
update task_listing set summary='marker' where key='Task/t1';
update task_count_delta set weight=weight+1;
update event_delivery set attempts=attempts+1;
alter table indexed_term disable trigger index_dates;
SQL
status=0
result=$(compare) || status=$?
[[ $status == 2 && $result != *marker* ]]
bun --no-env-file -e '
  import assert from "node:assert/strict";
  const {ok, checks} = JSON.parse(await Bun.stdin.text());
  assert.equal(ok, false);
  assert(checks.every(c => c.reference === c.candidate));
  assert.deepEqual(checks.filter(c => !c.match).map(c => c.table).sort(),
    ["authority_member","event_delivery","indexed_term","revision","schema","task_count_delta","task_listing"]);
' <<<"$result"
status=0
ENGINE_COMPARE_DB="$ENGINE_TEST_DB" compare >/dev/null 2>&1 || status=$?
[[ $status == 1 ]]
# The container's default database has no engine schema. Errors must remain
# distinct from parity failures and must not print connection credentials.
status=0
result=$(ENGINE_COMPARE_DB="$base/postgres" compare 2>&1) || status=$?
[[ $status == 1 && $result != *"$base"* ]]
if [[ ${1:-} == --parallel ]]; then
  pin=$(sha256sum "$scratch/clean/manifest.json" | cut -d' ' -f1)
  STOKE_COPY_CONTAINER="$id" ENGINE_TEST_DB="$base/postgres" \
    bun --no-env-file scripts/engine-restore-copy.ts "$scratch/clean" "$pin" 2 parallel
  ENGINE_TEST_DB="$base/reference" ENGINE_COMPARE_DB="$base/candidate" compare
fi
echo "Restore comparison checks passed"
