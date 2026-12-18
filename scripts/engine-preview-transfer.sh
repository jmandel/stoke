#!/usr/bin/env bash
# Transfer a freshly built PostgreSQL 16 simulation cluster before any browser or
# load tests write to it. Never run on a serving, shared, or populated lab cluster.
# Site-specific overlays (directory, authors, ConfiForms, Whova, admin) run on
# the private build host BEFORE `pack --site woodear|stoke`; `unpack` performs
# pure PG cluster restore with zero intermediate .zst bundles or site installers.
set -euo pipefail
umask 077
die() { echo "$*" >&2; exit 1; }

inventory() {
  local pg=$1 database=$2 site=${3:-}
  local scope_guard leak_guard
  if [[ -z "$site" ]]; then
    scope_guard="and not exists (select from resource where scope in ('identity-contacts','identity-cases','identity-directory') or kind='Binary')"
    leak_guard=""
  elif [[ "$site" == woodear ]]; then
    scope_guard="and not exists (select from resource where scope='identity-contacts' or (scope='identity-cases' and not (kind='Basic' and key in ('Basic/identity-fields','Basic/identity-flow','Basic/identity-review'))))"
    leak_guard=""
  elif [[ "$site" == stoke ]]; then
    # Fail-closed public leak gate before shipping cluster.tar.zst to stoke.exe.xyz:
    # - explicit scope allowlist: ONLY ('public','authority','identity-directory'), plus the 3 static
    #   Basic tracker/workflow/fieldset definitions in identity-cases (zero cases/Tasks/QRs),
    #   enforced across BOTH resource and ALL historical/deleted revision rows
    # - scan ALL revision rows (including historical and deleted, not just current_version)
    # - forbid any unredacted email/phone ContactPoint in identity-directory Lists AND Practitioner.telecom
    # - forbid any source author or tel: valueUri on archived ConfiForms QuestionnaireResponse/cfm-*
    # - forbid any Zoom/Teams/Webex/Meet/GoTo/BlueJeans virtual-endpoint or passcode leaks in Whova resources
    scope_guard="
      and not exists (
        select 1 from resource
        where scope not in ('public','authority','identity-directory')
          and not (scope='identity-cases' and kind='Basic' and key in ('Basic/identity-fields','Basic/identity-flow','Basic/identity-review'))
      )
      and not exists (
        select 1 from revision
        where scope not in ('public','authority','identity-directory')
          and not (scope='identity-cases' and key in ('Basic/identity-fields','Basic/identity-flow','Basic/identity-review'))
      )"
    leak_guard="
      and not exists (
        select 1 from revision v
        where v.scope='identity-directory' and v.key like 'List/%' and v.body is not null
          and exists (
            select 1
            from jsonb_array_elements(coalesce(v.body::jsonb->'entry','[]'::jsonb)) e,
                 jsonb_array_elements(coalesce(e->'extension','[]'::jsonb)) x
            where x->'valueContactPoint'->>'system' in ('email','phone')
              and coalesce(x->'valueContactPoint'->>'value','') <> 'REDACTED'
          )
      )
      and not exists (
        select 1 from revision v
        where v.key like 'Practitioner/%' and v.body is not null
          and exists (
            select 1
            from jsonb_array_elements(coalesce(v.body::jsonb->'telecom','[]'::jsonb)) t
            where (t->>'system' in ('email','phone') and coalesce(t->>'value','') <> 'REDACTED')
               or coalesce(t->>'value','') ~* '^(mailto|tel):'
          )
      )
      and not exists (
        select 1 from revision v
        where v.key like 'QuestionnaireResponse/cfm-%' and v.body is not null
          and ((v.body::jsonb ? 'author') or v.body ~* '\"valueUri\"\\s*:\\s*\"\\s*(tel|mailto):')
      )
      and not exists (
        select 1 from revision v
        where v.body is not null
          and (
            v.key like 'Appointment/whova-%'
            or v.key like 'Basic/whova-%'
            or v.key like 'Basic/meeting-%'
            or v.key like 'DocumentReference/whova-%'
            or v.key like 'Location/whova-%'
            or v.key like 'List/whova-%'
            or v.key like 'Organization/whova-%'
            or v.key like 'OrganizationAffiliation/whova-%'
          )
          and (
            v.body ~* '(zoom\\.us|zoomgov\\.com|webex\\.[a-z]+|teams\\.microsoft\\.[a-z]+|teams\\.live\\.com|meet\\.google\\.com|goto(meeting|webinar)\\.com|chime\\.aws|bluejeans\\.com)/'
            or v.body ~* 'StructureDefinition/(meeting-)?virtual-endpoint'
            or v.body ~* '([?&]|&amp;|%3f|%26)(pwd|password|passcode)(=|%3d)(?!REDACTED)'
          )
      )"
  else
    die "Unknown transfer site: $site"
  fi
  docker exec "$pg" psql -XqAt -U postgres -d "$database" -v ON_ERROR_STOP=1 -c "
    select 1 / case when
      (select array_agg(datname::text) from pg_database where datname not in ('postgres','template0','template1')) = array[current_database()::text]
      and (select array_agg(rolname::text order by rolname) from pg_roles where rolname !~ '^pg_') = array['engine_reader','postgres']
      and not exists (select from pg_stat_activity where backend_type='client backend' and pid<>pg_backend_pid())
      and not exists (select from pg_tablespace where spcname not in ('pg_global','pg_default'))
      and not exists (select from pg_roles where rolname='engine_reader' and (rolcanlogin or rolbypassrls or rolsuper))
      $scope_guard
      $leak_guard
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
  shift
  site=""
  if [[ "${1:-}" == --site ]]; then
    site=${2:-}
    [[ "$site" == woodear || "$site" == stoke ]] || die "Expected --site woodear|stoke"
    shift 2
  fi
  [[ $# = 3 && "$1" =~ ^[a-f0-9]{64}$ && "$2" =~ ^journey_[0-9a-f]{32}$ && "$3" = /* && ! -e "$3" ]] ||
    die "Usage: pack [--site woodear|stoke] DEDICATED_PG_CONTAINER_ID DATABASE NEW_PRIVATE_DIRECTORY"
  pg=$1 database=$2 out=$3
  mkdir -m 700 "$out"
  cd "$out"
  inventory "$pg" "$database" "$site" > inventory
  [[ $(wc -l < inventory) = 2 ]]
  docker exec "$pg" sh -ec 'uname -m; postgres -V; pg_config --configure' | sha256sum > postgres.sha
  # Preserve xid8 history and generated indexes together with the PG cluster.
  docker exec -u postgres "$pg" pg_basebackup -U postgres -X fetch -F tar --manifest-checksums=SHA256 -c fast -D - |
    zstd -q -T1 -2 > cluster.tar.zst
  inventory "$pg" "$database" "$site" | cmp - inventory
  files=(cluster.tar.zst inventory postgres.sha)
  if [[ -n "$site" ]]; then
    printf '%s\n' "$site" > site
    files+=(site)
  fi
  sha256sum "${files[@]}" > checksums
  sha256sum checksums
  ;;
unpack)
  [[ ( $# = 6 || $# = 7 ) && "$2" =~ ^stoke-preview-[a-z0-9-]+$ && "$3" =~ ^journey_[0-9a-f]{32}$ && "$4" = /* && "$5" =~ ^[a-f0-9]{64}$ && "$6" =~ ^sha256:[a-f0-9]{64}$ ]] ||
    die "Usage: unpack NEW_VOLUME DATABASE PRIVATE_DIRECTORY CHECKSUMS_SHA256 POSTGRES_IMAGE_ID [LOOPBACK_PORT]"
  volume=$2 database=$3 image=$6 port=${7:-}
  if [[ $# -eq 7 ]]; then
    [[ $port =~ ^[1-9][0-9]{3,4}$ && $port -le 65535 ]] || die "Expected a loopback port from 1000 to 65535"
    if docker container inspect "$volume" >/dev/null 2>&1; then die "Container already exists"; fi
  fi
  cd "$4"
  echo "$5  checksums" | sha256sum --check --quiet
  sha256sum --check --quiet checksums
  site=""
  if [[ -f site ]]; then
    grep -Eq '  site$' checksums || die "Unverified site metadata"
    site=$(cat site)
    [[ "$site" == woodear || "$site" == stoke ]] || die "Unknown site metadata"
  fi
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
  pg=$(docker run -d --rm --network none --mount "$mount" "$image" -c listen_addresses= -c recovery_init_sync_method=syncfs)
  trap 'docker stop --timeout 60 "$pg" >/dev/null' EXIT
  for i in {1..1800}; do
    [[ "$(docker inspect -f '{{.State.Running}}' "$pg")" == true ]] || die "Recovery stopped"
    if docker exec "$pg" psql -U postgres -XAtqc 'select not pg_is_in_recovery()' 2>/dev/null | grep -qx t; then break; fi
    sleep 2
  done
  inventory "$pg" "$database" "$site" | cmp - inventory
  test ! -e "$volume.password"
  openssl rand -hex 32 > "$volume.password"
  printf "alter role postgres password '%s';\n" "$(cat "$volume.password")" |
    docker exec -i "$pg" psql -U postgres -Xq -v ON_ERROR_STOP=1
  if [[ -n "$port" ]]; then
    docker stop --timeout 60 "$pg" >/dev/null
    trap - EXIT
    pg=$(docker run -d --name "$volume" -p "127.0.0.1:$port:5432" \
      --memory=1280m --memory-swap=1280m --shm-size=128m --mount "$mount" \
      "$image" -c shared_buffers=256MB -c effective_cache_size=900MB -c random_page_cost=1.1 -c jit=off)
    trap 'docker stop --timeout 60 "$pg" >/dev/null' EXIT
    for i in {1..60}; do
      if docker exec "$pg" pg_isready -qh 127.0.0.1 -U postgres; then break; fi
      sleep 1
    done
    inventory "$pg" "$database" "$site" | cmp - inventory
    (set -C; printf 'STOKE_ENGINE_REHEARSAL=postgres://postgres:%s@127.0.0.1:%s/%s\n' \
      "$(cat "$volume.password")" "$port" "$database" >"$volume.env")
    trap - EXIT
    echo "Started $volume on 127.0.0.1:$port"
  fi
  echo "Verified fresh simulation volume $volume"
  ;;
*) die "Specify pack or unpack" ;;
esac
