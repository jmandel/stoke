#!/usr/bin/env bash
# Emit the committed application only. No workspace data or local settings.
set -euo pipefail
cd "$(git rev-parse --show-toplevel)"
commit=$(git rev-parse --verify "${1:-HEAD}^{commit}")
git archive --format=tar "$commit" -- \
  client src index.html package.json bun.lock tsconfig.json server.ts 'docs/*.md' \
  scripts/{analytics,load-revision-index,search-params,check-conformance,reference,import-feedback-options,demo-admin,demo-target,public-spaces}.ts \
  deploy/{ingestion.json,binary-disk.yml,docker-compose.yml,public.override.yml,stoke-analytics.service,stoke-analytics.timer}
