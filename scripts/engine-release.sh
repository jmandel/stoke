#!/usr/bin/env bash
# Emit the same reproducible runtime archive for native previews. Source may
# include work in progress. No database, environment, snapshots, offline
# site installers, or test data.
set -euo pipefail
cd "$(dirname "$0")/.."
files=(
  server.ts index.html package.json bun.lock tsconfig.json
  docs/{USER_GUIDE,analytics,analytics-history,fhir-design,security-model,workflows}.md
  scripts/{search-params,engine-bridge,engine-demo,engine-inline-binaries,engine-decision-provision,engine-upgrade-meetings,engine-upgrade-perf,vendor-analytics}.ts
  scripts/engine-rebuild-task-list.sql scripts/engine-preview-transfer.sh
  deploy/{ingestion,preview-trackers,preview-jira-filters}.json
)
{
  printf '%s\0' "${files[@]}"
  find src client -type f \( -name '*.ts' -o -name '*.tsx' -o -name '*.css' -o -name '*.svg' -o -name '*.json' -o -name '*.sql' \) ! -name '*.test.*' ! -path 'src/engine/oracle/*' ! -path 'src/engine/decisions/*' ! -path 'src/e2e/*' -print0
  if [ -d docs/guide-shots ]; then find docs/guide-shots -type f -name '*.png' -print0; fi
  if [ -d public/analytics ]; then find public/analytics -type f -name '*.wasm' -print0; fi
  if [ -d dist/analytics ]; then find dist/analytics -type f -name '*.js' -print0; fi
} | LC_ALL=C sort -z | tar --format=gnu --owner=0 --group=0 --mtime='@0' --null -c -T -
