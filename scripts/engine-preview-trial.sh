#!/usr/bin/env bash
# Run a trusted command on a disposable copy of an idle, verified local reset.
# Keep the template and any serving database out of the test process.
set -euo pipefail
umask 077
[[ $# -ge 2 && $1 =~ ^[0-9a-f]{64}$ ]] ||
  { echo "Usage: engine-preview-trial.sh PG_CONTAINER_ID COMMAND [ARGS...]" >&2; exit 1; }
pg=$1
shift
port=$(docker port "$pg" 5432/tcp)
[[ $port =~ ^127\.0\.0\.1:[0-9]+$ ]]
url=${STOKE_ENGINE_REHEARSAL:?Expected the local template URL}
source_db=${url##*/}
[[ $source_db =~ ^journey_[0-9a-f]{32}$ && $url == postgres://postgres:*@"$port/$source_db" ]] ||
  { echo "Expected a journey database on the specified local PostgreSQL container" >&2; exit 1; }
admin() { docker exec "$pg" psql -Xq -U postgres -d postgres -v ON_ERROR_STOP=1 -c "$1"; }
copy="journey_$(openssl rand -hex 16)"
admin "create database $copy template $source_db strategy file_copy"
cleanup() {
  admin "drop database $copy with (force)" ||
    { echo "Cleanup failed for test copy $copy" >&2; exit 1; }
}
trap cleanup EXIT
unset STOKE_PREVIEW_ADMIN STOKE_ENGINE_DSN ENGINE_TEST_DB
export STOKE_ENGINE_REHEARSAL="${url%/*}/$copy"
export STOKE_CAPACITY_CLONE="$STOKE_ENGINE_REHEARSAL"
"$@"
