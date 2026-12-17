#!/usr/bin/env bash
# Build from the clean, offline preview database. Never reuse a site's old catalog.
set -euo pipefail
umask 077
[[ $# = 2 && "$2" = /* && ! -e "$2" ]] || {
  echo 'Usage: engine-preview-analytics.sh ISSUE_COVERAGE_JSON NEW_ABSOLUTE_DIRECTORY' >&2
  exit 1
}
: "${STOKE_ENGINE_DSN:?Set the isolated native preview database URL}"
jq -e '.ok and .expected == .matched and (.byTracker|length > 0) and all(.byTracker[]; .ok)' "$1" >/dev/null
mkdir -m 700 "$2"
# Coverage enumerates every project. Workload groups only the rows that exist.
expected=$(jq -c '[.byTracker[] | {tracker, issues: (.matched + .legacyExtras)} | select(.issues != 0)] | sort_by(.tracker)' "$1")
cd "$(dirname "$0")/.."
STOKE_ANALYTICS_DIR="$2" bun --no-env-file scripts/analytics.ts --engine
cd "$2/$(cat "$2/current")"
test -s catalog.json && test -s tables.db || exit 1
actual=$(duckdb -batch -no-init -bail -readonly -json tables.db -c "
  SET threads=1;
  SELECT CASE WHEN count(*)=count(DISTINCT i.issue_key) AND count(*)=count(DISTINCT i.id)
    AND count(*)=(SELECT sum(issues) FROM workload)
    AND count(i.responsible_unit)=count(u.id)
    THEN true ELSE error('Issue, group or workload counts disagree') END AS valid
    FROM issues i LEFT JOIN units u ON i.responsible_unit='Organization/'||u.id;
  SELECT tracker, sum(issues)::BIGINT AS issues FROM workload GROUP BY tracker ORDER BY tracker;" |
  jq -sc 'last')
[[ "$actual" = "$expected" ]] || {
  echo 'Analytics tracker totals disagree with the reviewed issue coverage' >&2
  exit 1
}
echo "$actual"
