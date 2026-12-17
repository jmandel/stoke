#!/usr/bin/env bash
# Run through engine-check.sh --public-load in a disposable PG16 container.
set -euo pipefail
sql() { docker exec -i "$1" psql -XqAt -U postgres -v ON_ERROR_STOP=1 "${@:2}"; }
id=$1
load() { sql "$id" "$@" <scripts/engine-public-load.sql; }
reject() {
  local message=$1 output
  shift
  if output=$(load "$@" 2>&1) || ! grep -Fq "$message" <<<"$output"; then
    echo "Expected release guard to fail with $message. Got $output" >&2
    exit 1
  fi
}
bun -e 'import {SQL} from "bun"; import {initialize} from "./src/engine/store";
 const db=new SQL(process.env.ENGINE_TEST_DB); await initialize(db); await db.close();'
sql "$id" <<'SQL'
create table incoming(seq bigserial, key text, version int default 1,
 recorded timestamptz default now(), body text, terms text default '[]');
SQL
# A public Jira issue in Draft is a valid parent. Keep security and
# unpublished editing drafts separate from issue workflow state.
issue='{"resourceType":"Task","id":"safe","meta":{"versionId":"1","lastUpdated":"2026-01-01T00:00:00Z"},"identifier":[{"system":"https://stoke.exe.xyz/fhir/sid/issue-key","value":"BALDEF-1"}],"status":"draft","intent":"order"}'
convert() { bun --no-env-file scripts/engine-public-load.ts; }
convert <<<"$issue" | sql "$id" -c "copy incoming(key,version,recorded,body,terms) from stdin with(format csv,delimiter E'\\x1f',quote E'\\x1e')"
for blocked in "${issue/Task/Composition}" "${issue/identifier/other}" "${issue/\"versionId\"/\"security\":[{\"code\":\"R\"}],\"versionId\"}"; do
  if convert <<<"$blocked" >/dev/null 2>&1; then echo 'Unexpected draft accepted' >&2; exit 1; fi
done
for record in \
  'QuestionnaireResponse/q {"subject":{"reference":"Task/hidden"}}' \
  'Communication/c {"partOf":[{"reference":"Task/hidden"}]}' \
  'Provenance/p {"target":[{"reference":"Task/safe"},{"reference":"Task/hidden/_history/1"}]}' \
  'Provenance/p {"target":[{"reference":"Task/safe/_history/2"}]}' \
  'Provenance/p {"target":[{"reference":"Task/safe/_history/01"}]}' \
  'Provenance/p {"target":[{"reference":"Task/safe"}],"entity":[{"what":{"reference":"QuestionnaireResponse/q"}}]}' \
  'Provenance/p {"target":[]}' ; do
  sql "$id" -c "insert into incoming(key,body) values('${record%% *}','${record#* }')"
  reject 'unresolved or ineligible owner'
  sql "$id" -c "delete from incoming where key <> 'Task/safe'"
done
[[ $(sql "$id" -c "select (select count(*) from resource)+(select count(*) from revision)+(select count(*) from indexed_term)") = 0 ]]
sql "$id" <<'SQL'
insert into incoming(key,version,body) values
 ('QuestionnaireResponse/q',2,'{"subject":{"reference":"Task/safe"}}'),
 ('Provenance/p',1,'{"target":[{"reference":"Task/safe/_history/1"},{"reference":"QuestionnaireResponse/q"}]}');
SQL
load
[[ $(sql "$id" -c 'select count(*) from resource') = 3 ]]
load -v audit_only=1
# A private or deleted parent cannot vouch for a public child. Keep the
# public control on disk while rejecting later dependent batches.
sql "$id" <<'SQL'
begin;
insert into resource(key,kind,scope,current_version,deleted) values
 ('Task/private','Task','private',1,false), ('Task/deleted','Task','public',2,true);
insert into revision(key,scope,version,body) values
 ('Task/private','private',1,'{}'), ('Task/deleted','public',1,'{}'), ('Task/deleted','public',2,null);
commit;
SQL
for owner in Task/private Task/deleted/_history/1 ; do
  sql "$id" <<SQL
truncate incoming restart identity;
insert into incoming(key,body) values ('QuestionnaireResponse/second','{"subject":{"reference":"$owner"}}');
SQL
  reject 'unresolved or ineligible owner'
done
sql "$id" <<'SQL'
insert into revision(key,scope,version,body)
values('QuestionnaireResponse/q','public',1,'{"subject":{"reference":"Task/hidden"}}');
SQL
reject 'unresolved or ineligible owner' -v audit_only=1
echo "Public load owner checks passed"
