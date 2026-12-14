#!/usr/bin/env bash
# Use a fresh private directory outside the repository.
set -euo pipefail
umask 077
base=${1:?supply community exports directory}
out=${2:?supply new benchmark directory}
here=$(cd "$(dirname "$0")" && pwd)
mkdir -m 700 "$out"
for script in calendar export; do
  bun "$here/$script.ts" "$base" "$out/$script.ndjson.gz"
done
cp "$here"/{README.md,queries.json} "$out/"
(cd "$out" && sha256sum calendar.ndjson.gz export.ndjson.gz queries.json README.md > SHA256SUMS)
