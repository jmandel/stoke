#!/usr/bin/env bash
# Transfer the freshly built simulation cluster before any browser or load
# tests write to it. Never run on a serving, shared, or populated lab cluster.
set -euo pipefail
umask 077
die() { echo "$*" >&2; exit 1; }
database=${3:-}
[[ "$database" =~ ^journey_[0-9a-f]{32}$ ]] || die "Expected a fresh journey database"

inventory() {
  docker exec "$1" psql -XqAt -U postgres -d "$database" -v ON_ERROR_STOP=1 -c "
    select 1 / case when
      (select array_agg(datname::text) from pg_database where datname not in ('postgres','template0','template1')) = array[current_database()::text]
      and (select array_agg(rolname::text order by rolname) from pg_roles where rolname !~ '^pg_') = array['engine_reader','postgres']
      and not exists (select from pg_stat_activity where backend_type='client backend' and pid<>pg_backend_pid())
      and not exists (select from pg_tablespace where spcname not in ('pg_global','pg_default'))
      and not exists (select from pg_roles where rolname='engine_reader' and (rolcanlogin or rolbypassrls or rolsuper))
      and not exists (select from resource where scope in ('identity-contacts','identity-cases','identity-directory') or kind='Binary')
      and not exists (select from receipt) and not exists (select from event_consumer)
      and not exists (select from event_delivery)
      and (select bool_and(relrowsecurity) from pg_class where relname in ('resource','revision','indexed_term'))
      then 1 else 0 end;
    select current_database(),current_setting('server_version_num'),active,definition,
      (select count(*) from resource),(select count(*) from revision),
      (select count(*) from resource where kind='Task'),(select count(*) from resource where scope='authority')
    from index_state join index_build on slot=active where previous is null and building is null;"
}

case "${1:-}" in
pack)
  [[ $# = 4 && "$2" =~ ^[a-f0-9]{64}$ && "$4" = /* && ! -e "$4" ]] ||
    die "Usage: pack DEDICATED_PG_CONTAINER_ID DATABASE NEW_PRIVATE_DIRECTORY"
  pg=$2
  mkdir -m 700 "$4"
  cd "$4"
  inventory "$pg" > inventory
  [[ $(wc -l < inventory) = 2 ]]
  docker exec "$pg" sh -ec 'uname -m; postgres -V; pg_config --configure' | sha256sum > postgres.sha
  # Only the authoritative fresh reset and its simulation setup have run.
  # Preserve xid8 history and generated indexes together with the PG cluster.
  docker exec -u postgres "$pg" pg_basebackup -U postgres -X fetch -F tar --manifest-checksums=SHA256 -c fast -D - |
    zstd -q -T1 -2 > cluster.tar.zst
  inventory "$pg" | cmp - inventory
  sha256sum cluster.tar.zst inventory postgres.sha > checksums
  sha256sum checksums
  ;;
unpack)
  [[ ( $# = 6 || $# = 7 || $# = 9 ) && "$2" =~ ^stoke-preview-[a-z0-9-]+$ && "$4" = /* && "$5" =~ ^[a-f0-9]{64}$ && "$6" =~ ^sha256:[a-f0-9]{64}$ ]] ||
    die "Usage: unpack NEW_VOLUME DATABASE PRIVATE_DIRECTORY CHECKSUMS_SHA256 POSTGRES_IMAGE_ID [LOOPBACK_PORT [woodear|stoke SITE_INPUT]]"
  volume=$2 image=$6 port=${7:-}
  site=${8:-}
  if [[ $# = 9 ]]; then
    [[ "$site" == woodear || "$site" == stoke ]] || die "Unknown preview site"
    directory=$(realpath "$9")
    test -s "$directory/profiles/_index.json" || die "Expected a verified site input"
    authors="$directory/authors.zst"
    [[ -s "$authors" && ${STOKE_PREVIEW_AUTHORS_SHA:-} =~ ^[a-f0-9]{64}$ ]] ||
      die "Expected authors.zst and STOKE_PREVIEW_AUTHORS_SHA from the offline author review"
    [[ $(sha256sum < "$authors" | cut -d' ' -f1) == "$STOKE_PREVIEW_AUTHORS_SHA" ]] ||
      die "Changed Confluence author evidence"
    forms="$directory/forms.zst"
    [[ -s "$forms" && ${STOKE_PREVIEW_FORMS_SHA:-} =~ ^[a-f0-9]{64}$ &&
       $(sha256sum < "$forms" | cut -d' ' -f1) == "$STOKE_PREVIEW_FORMS_SHA" ]] ||
      die "Expected matching forms.zst and STOKE_PREVIEW_FORMS_SHA from offline ingestion"
    installer=$(realpath "$(dirname "$0")/engine-preview-admin.ts")
    test -s "$installer" || die "Use the transfer script packaged with the preview installer"
  fi
  if [[ $# -ge 7 ]]; then
    [[ $port =~ ^[1-9][0-9]{3,4}$ && $port -le 65535 ]] || die "Expected a loopback port from 1000 to 65535"
    if docker container inspect "$volume" >/dev/null 2>&1; then die "Container already exists"; fi
  fi
  cd "$4"
  echo "$5  checksums" | sha256sum --check --quiet
  sha256sum --check --quiet checksums
  docker run --rm --network none --entrypoint sh "$image" -ec 'uname -m; postgres -V; pg_config --configure' | sha256sum | cmp - postgres.sha
  if docker volume inspect "$volume" >/dev/null 2>&1; then die "Destination already exists"; fi
  options=()
  if [[ -n ${STOKE_PREVIEW_VOLUME_ROOT:-} ]]; then
    # Dedicated local data disk. Never reuse an existing directory.
    root=$STOKE_PREVIEW_VOLUME_ROOT
    [[ "$root" = /* && -d "$root" ]] || die "Use an absolute volume root"
    path="$root/$volume"
    mkdir -m 700 "$path" || die "Destination already exists or is unavailable"
    options=(--driver local --opt type=none --opt o=bind --opt "device=$path")
  fi
  docker volume create "${options[@]}" "$volume" >/dev/null
  mount="type=volume,src=$volume,dst=/var/lib/postgresql/data,volume-nocopy"
  zstd -qdc cluster.tar.zst | docker run --rm -i --network none --mount "$mount" --entrypoint sh "$image" -ec '
    cd "$PGDATA"
    test -z "$(ls -A)"
    tar -xf -
    chown -R postgres:postgres .
    chmod 700 .'
  docker run --rm --network none --mount "$mount" --user postgres --entrypoint pg_verifybackup "$image" -e /var/lib/postgresql/data
  # Local Unix socket only, with no network or published ports. Initialize
  # separate host credentials before the operator starts any application.
  # On Linux, flush the filesystem once instead of issuing an fsync
  # on each restored file. Wait for writable recovery, even on a data disk.
  pg=$(docker run -d --rm --network none --mount "$mount" "$image" -c listen_addresses= -c recovery_init_sync_method=syncfs)
  trap 'docker stop --timeout 60 "$pg" >/dev/null' EXIT
  for i in {1..1800}; do
    [[ "$(docker inspect -f '{{.State.Running}}' "$pg")" == true ]] || die "Recovery stopped"
    if docker exec "$pg" psql -U postgres -XAtqc 'select not pg_is_in_recovery()' 2>/dev/null | grep -qx t; then break; fi
    sleep 2
  done
  inventory "$pg" | cmp - inventory
  test ! -e "$volume.password"
  openssl rand -hex 32 > "$volume.password"
  printf "alter role postgres password '%s';\n" "$(cat "$volume.password")" |
    docker exec -i "$pg" psql -U postgres -Xq -v ON_ERROR_STOP=1
  if [[ -n "$port" ]]; then
    # Only a freshly verified volume is eligible. Stop the socket-only
    # recovery process before starting a separate host-local server.
    docker stop --timeout 60 "$pg" >/dev/null
    trap - EXIT
    pg=$(docker run -d --name "$volume" -p "127.0.0.1:$port:5432" \
      --memory=1280m --memory-swap=1280m --shm-size=128m --mount "$mount" \
      "$image" -c shared_buffers=256MB)
    trap 'docker stop --timeout 60 "$pg" >/dev/null' EXIT
    for i in {1..60}; do
      if docker exec "$pg" pg_isready -qh 127.0.0.1 -U postgres; then break; fi
      sleep 1
    done
    inventory "$pg" | cmp - inventory
    (set -C; printf 'STOKE_ENGINE_REHEARSAL=postgres://postgres:%s@127.0.0.1:%s/%s\n' \
      "$(cat "$volume.password")" "$port" "$database" >"$volume.env")
    if [[ -n $site ]]; then
      (set -a; source "$volume.env"; set +a
       STOKE_DEMO=1 bun --no-env-file "$(dirname "$installer")/engine-preview-collections.ts" --install
       STOKE_DEMO=1 bun --no-env-file "$installer" "$site" --install
       STOKE_DEMO=1 bun --no-env-file "$(dirname "$installer")/engine-preview-directory.ts" "$site" "$directory"
       STOKE_DEMO=1 bun --no-env-file "$(dirname "$installer")/engine-preview-links.ts" --install
       STOKE_DEMO=1 bun --no-env-file "$(dirname "$installer")/engine-preview-authors.ts" --install "$authors" "$STOKE_PREVIEW_AUTHORS_SHA"
       STOKE_DEMO=1 STOKE_CONFIFORMS="$forms" STOKE_CONFIFORMS_SHA="$STOKE_PREVIEW_FORMS_SHA" \
         bun --no-env-file "$(dirname "$installer")/confiforms/install.ts" --install-preview "$site")
    fi
    trap - EXIT
    echo "Started $volume on 127.0.0.1:$port"
  fi
  echo "Verified fresh simulation volume $volume"
  ;;
*) die "Specify pack or unpack" ;;
esac
