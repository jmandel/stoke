#!/usr/bin/env bash
# Repeatable acceptance run against the disposable rehearsal stack only.
set -eu
umask 077
cd "$(dirname "$0")/.."
root="$HOME/hobby/.agent-scratch"
mkdir -p "$root"
export TMPDIR=$(mktemp -d "$root/j.XXXXXX")
echo "Local diagnostics in $TMPDIR"
node -e 'require("playwright-core")'
curl -fsS --noproxy '*' http://127.0.0.1:18879/fhir/Group/cf-fhiri -o /dev/null
curl -fsS --noproxy '*' http://127.0.0.1:8197/fhir/Group/cf-fhiri -o /dev/null
failures=0
check() {
  local name=$1
  local label=$name
  if [[ ${2:-} == --batch ]]; then label=$name-batch; fi
  if [[ ${2:-} == --stale ]]; then label=$name-stale; fi
  if [[ ${2:-} == --access ]]; then label=$name-access; fi
  shift
  local start=$SECONDS
  if timeout 180 node "scripts/check-$name.cjs" --rehearsal "$@" >"$TMPDIR/$label.log" 2>&1; then
    echo "PASS $label $((SECONDS-start))s"
  else
    echo "FAIL $label $((SECONDS-start))s"
    failures=$((failures+1))
  fi
}
check search
check triage --motion
check triage --batch
check triage --stale
check triage --access
check issue-history
check coedit
check threads
check mentions
check placement
check membership
check attendance
check agent-minutes
check agent-selection
check quarters --mobile
check submission --fmg
check review
check ballot
check track-grid
check event
check polls
check create
check issue-comments
check follow
check form-inbox
exit "$failures"
