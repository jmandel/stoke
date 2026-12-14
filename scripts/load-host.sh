#!/usr/bin/env bash
# Deploy the committed application to the isolated load host. Never load .env
# files, transfer local data or change the public test service on port 8000.
set -euo pipefail
cd "$(dirname "$0")/.."
target=stoke-load.exe.xyz
remote() { ssh -o BatchMode=yes -o ConnectTimeout=15 -o ServerAliveInterval=10 -o ServerAliveCountMax=3 "$target" "$@"; }
action=${1:-deploy}
if [[ $action != check ]]; then
  [[ $(remote hostname) == stoke-load ]] || { echo "Wrong test VM" >&2; exit 1; }
fi
case "$action" in
  stop|status) remote "systemctl --user $action stoke-workspace-load.service --no-pager"; exit;;
  check|deploy|stage|start) ;;
  *) echo "Usage: $0 [check|stage|start|deploy|stop|status]" >&2; exit 2;;
esac
revision=$(git rev-parse --verify --end-of-options "${STOKE_LOAD_COMMIT:-HEAD}^{commit}")
if [[ $action != start ]]; then
  mkdir -p "$HOME/hobby/.agent-scratch"
  export TMPDIR="$HOME/hobby/.agent-scratch"
  stage=$(mktemp -d "$TMPDIR/load-stage.XXXXXXXX")
  trap 'rm -rf -- "$stage"' EXIT
  git archive "$revision" server.ts index.html tsconfig.json package.json bun.lock client src docs/fhir-design.md docs/security-model.md docs/workflows.md scripts/search-params.ts LICENSE | tar -x -C "$stage"
  printf '%s\n' "$revision" > "$stage/BUILD"
  (
    cd "$stage"
    bun install --ignore-scripts --frozen-lockfile
    # Resolve local imports before starting the remote service. The agent
    # guide uses a Markdown document and generated search parameter module.
    bun build --target=bun --packages=external server.ts --outdir=.preflight/server >/dev/null
    bun build --target=browser index.html --outdir=.preflight/client >/dev/null
    rm -rf .preflight
  )
  [[ $action != check ]] || exit 0
  remote "umask 077; mkdir -p ~/stoke-workspace-load/releases/$revision ~/hobby/.agent-scratch/stoke-workspace-load"
  dedup=()
  if remote 'test -d ~/stoke-workspace-load/current'; then dedup=(--link-dest=../../current); fi
  rsync -az --exclude='node_modules/.cache/' "${dedup[@]}" -e 'ssh -o BatchMode=yes' "$stage/" "$target:stoke-workspace-load/releases/$revision/"
  [[ $action != stage ]] || exit 0
fi
remote "bash -se -- $revision" <<'REMOTE'
set -euo pipefail
umask 077
root="$HOME/stoke-workspace-load"
cd "$root/releases/$1"
[[ $(cat BUILD) == "$1" && $(hostname) == stoke-load ]]
curl -fsS --max-time 20 'http://127.0.0.1:8080/fhir/Task?_summary=count' -o /dev/null
unit=stoke-workspace-load.service
# Keep authentication local to this test proxy and reuse across revisions.
if [[ ! -s "$root/session" ]]; then
  openssl rand -hex 32 > "$root/session"
fi
cat > "$root/run" <<'RUN'
#!/usr/bin/env bash
set -euo pipefail
root="$HOME/stoke-workspace-load"
cd "$root/current"
exec env -i HOME="$root" PATH=/usr/local/bin:/usr/bin:/bin \
  TMPDIR="$HOME/hobby/.agent-scratch/stoke-workspace-load" \
  STOKE_DEMO=1 STOKE_WARM_GROUPS=cf-fhiri,cf-fmg,cf-fhir NODE_ENV=production STOKE_BINARY_SWEEP=off \
  SESSION_SECRET="$(cat "$root/session")" PORT=8799 \
  PUBLIC_URL=http://127.0.0.1:8799 FHIR_UPSTREAM=http://127.0.0.1:8080/fhir \
  /usr/local/bin/bun server.ts
RUN
if systemctl --user is-active --quiet "$unit"; then
  systemctl --user stop "$unit"
fi
ln -sfn "releases/$1" "$root/current"
systemd-run --user --collect --unit="$unit" /bin/bash "$root/run"
for _ in {1..45}; do
  systemctl --user is-active --quiet "$unit" || break
  if curl -fsS --max-time 2 http://127.0.0.1:8799/ops/stats -o /dev/null 2>/dev/null; then
    ss -H -ltn 'sport = :8799' | grep -F '127.0.0.1:8799'
    echo "Stoke $1 on stoke-load loopback"
    exit 0
  fi
  sleep 1
done
echo "Load proxy did not start" >&2
exit 1
REMOTE
