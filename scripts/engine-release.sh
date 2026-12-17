#!/usr/bin/env bash
# Emit the same reproducible runtime archive for native previews. Source may
# include work in progress. No database, environment, snapshots or test data.
set -euo pipefail
cd "$(dirname "$0")/.."
files=(
  server.ts index.html package.json bun.lock tsconfig.json
  docs/{analytics,analytics-history,fhir-design,security-model,workflows}.md
  scripts/{search-params,engine-bridge,engine-demo,engine-inline-binaries,engine-tree,engine-presence}.ts
  scripts/confiforms/{install,package,restore,history,sessions,proposals}.ts scripts/confiforms/session-pages.json
  scripts/engine-rebuild-task-list.sql scripts/engine-preview-transfer.sh
  deploy/{ingestion,preview-trackers,preview-jira-filters}.json
  scripts/{engine-preview-collections,engine-preview-authors,engine-preview-links,engine-preview-admin,engine-preview-directory,engine-preview-feedback,engine-decision-provision}.ts
)
{
  printf '%s\0' "${files[@]}"
  find src client -type f \( -name '*.ts' -o -name '*.tsx' -o -name '*.css' -o -name '*.svg' -o -name '*.json' -o -name '*.sql' \) ! -name '*.test.*' ! -path 'src/engine/oracle/*' ! -path 'src/engine/decisions/*' -print0
} | LC_ALL=C sort -z | tar --format=gnu --owner=0 --group=0 --mtime='@0' --null -c -T -
