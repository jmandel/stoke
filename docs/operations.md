# Stoke Production Operations, DR & Blue/Green Runbook

This runbook covers host hardening, zero-downtime blue/green releases, PostgreSQL 16 backup and Point-in-Time Recovery (PITR), and Cloudflare Edge CDN caching with strict auth-bypass rules for `stoke.fhir.me` (`stoke-fhir-me.exe.xyz`).

---

## 1. Live Production Host Inventory (`stoke-fhir-me.exe.xyz`)

Read-only baseline captured on `stoke-fhir-me.exe.xyz`:

| Component | Observed Configuration | Notes |
| --- | --- | --- |
| **OS / Kernel** | Ubuntu 24.04 (`x86_64`, `7.0.0-1018-exe`) | Passwordless `sudo` available for `exedev` |
| **Memory** | `3.8 GiB` RAM, `0 B` swap (~`2.5 GiB` available) | PG16 container capped at `2048m`; Bun engine at `650M` → raise to `1200M` (`MemoryHigh=1024M`) |
| **Disk** | `40G` `/` (`21G` used, `17G` free, 56%) | `/home/exedev/stoke/objects` = `242M` |
| **Systemd unit** | `/etc/systemd/system/stoke-engine-preview.service` | Currently `MemoryMax=650M`, no drop-ins, no explicit `TimeoutStopSec` |
| **Listening ports** | `0.0.0.0:8000` (`bun`), `127.0.0.1:55433` (`stoke-pg16`) | `127.0.0.1:9999` & `:33521` are exe.dev proxy/host listeners |
| **Reverse proxy** | `caddy` not installed; `nginx` installed (`inactive`) | Ready to install Caddy on `:8000` fronting `:8001`/`:8002` |
| **PostgreSQL 16** | Docker `stoke-pg16` (`postgres:16-alpine`, PG 16.16) | `--memory=2048m`, DB `stoke` (`13 GB`), role `postgres`, `wal_level=replica`, `archive_mode=off` |
| **Backups / PITR** | No crontab, no backup timers, no `wal-g`, no R2 env vars | Activate `pg-backup.sh` immediately; add R2 env vars for `pg-pitr-setup.sh` |

---

## 2. Systemd & Graceful Flush Hardening

Stoke handles `SIGTERM` in [`server.ts`](../server.ts) (`stopApplication()`) via [`src/serverDrain.ts`](../src/serverDrain.ts): it stops admitting new requests, closes SSE streams, awaits `liveRef.docs.stop()` (which flushes all dirty Yjs rooms via `flushPersist()` and closes document WebSockets with code `1012`), drains active HTTP handlers, and closes PostgreSQL pools.

[`scripts/ops/systemd-harden.sh`](../scripts/ops/systemd-harden.sh) installs an idempotent drop-in at `/etc/systemd/system/stoke-engine-preview.service.d/10-stoke-hardening.conf` (and optionally the blue/green template `/etc/systemd/system/stoke-engine@.service`):

- `MemoryHigh=1024M` / `MemoryMax=1200M` — gives Bun ~`2x` headroom over the previous `650M` ceiling while staying safely inside the `3.8 GiB` VM alongside `2048m` PG16 and ~`600M` OS/Caddy headroom.
- `TimeoutStopSec=15`, `KillSignal=SIGTERM`, `KillMode=mixed` — guarantees `flushPersist()` and request drain finish cleanly before systemd escalates to `SIGKILL`.
- `LimitNOFILE=65536` — avoids file-descriptor exhaustion under WGM surges (SSE + WebSockets + PG pool).

```bash
# Preview drop-in without modifying systemd
bash scripts/ops/systemd-harden.sh --dry-run --install-slots

# Apply drop-in + blue/green slot template (does NOT restart live service)
bash scripts/ops/systemd-harden.sh --apply --install-slots

# Verify effective unit settings
bash scripts/ops/systemd-harden.sh --status
```

---

## 3. Zero-Downtime Blue/Green Deploys (`Caddy` + `engine-release.sh`)

[`scripts/ops/caddy-bluegreen.sh`](../scripts/ops/caddy-bluegreen.sh) manages two backend slots (`stoke-engine@8001.service` and `stoke-engine@8002.service`) behind Caddy on `:8000` (with `flush_interval -1` for unbuffered `/live` SSE and native WebSocket upgrade support for `/live/doc/*`).

[`scripts/engine-release.sh`](../scripts/engine-release.sh) preserves its exact no-argument deterministic tar-emitter behavior (`scripts/engine-release.sh | sha256sum`) and adds `deploy`, `rollback`, and `status` subcommands:

1. Builds the reproducible release archive locally and computes `STOKE_BUILD_ID` (first 16 hex chars of SHA-256).
2. Streams the archive to the inactive slot (`:8001` or `:8002`) and symlinks `/home/exedev/stoke/node_modules`.
3. Starts `stoke-engine@<slot>.service` and healthchecks **both** `GET http://127.0.0.1:<slot>/healthz` (HTTP 200 + JSON `{"ok":true}`, with legacy `/` fallback when rolling back to pre-`/healthz` builds) and `GET http://127.0.0.1:<slot>/` (HTTP 200). If healthcheck fails, the candidate slot is stopped and live traffic is untouched.
4. Atomically writes `/etc/caddy/stoke-upstream.caddy`, validates the Caddyfile, and runs `caddy reload` (0 ms 502s).
5. Verifies `http://127.0.0.1:8000/healthz` and `/` through Caddy, waits `--drain-sec` (default `5s`), and stops the old slot via `SIGTERM` so Yjs flushes cleanly.
6. **Automatic single-slot fallback:** If Caddy is not installed or not active yet, `caddy-bluegreen.sh deploy` cleanly swaps `/home/exedev/stoke/app` (preserving `app-prev`) and restarts `stoke-engine-preview.service`.

```bash
# Dry-run release packaging & blue/green plan locally (no SSH, no changes)
bash scripts/engine-release.sh deploy --dry-run

# Execute deploy to stoke-fhir-me.exe.xyz
bash scripts/engine-release.sh deploy stoke-fhir-me.exe.xyz

# Check active slot & health
bash scripts/engine-release.sh status stoke-fhir-me.exe.xyz

# Instant rollback to previous slot (or app-prev in single-slot mode)
bash scripts/engine-release.sh rollback stoke-fhir-me.exe.xyz
```

---

## 4. PostgreSQL 16 Backup & PITR

### 4.1 Immediate Daily Compressed `pg_dump` (`scripts/ops/pg-backup.sh`)

Zero external dependencies beyond `docker` and `sha256sum`. Runs `pg_dump --format=custom --compress=6` + `pg_dumpall --globals-only` inside `stoke-pg16`, verifies readability via `pg_restore --list`, writes `.sha256` manifests, enforces a free-disk guard (`STOKE_MIN_FREE_MB=4096`), and rotates `7` daily + `4` weekly Sunday snapshots in `/home/exedev/stoke/backups/pg/`.

```bash
# Dry-run backup locally or on prod
bash scripts/ops/pg-backup.sh run --dry-run

# Run an immediate backup + verification on prod
bash scripts/ops/pg-backup.sh run

# Install daily 03:15 UTC systemd timer (stoke-pg-backup.timer)
bash scripts/ops/pg-backup.sh install-timer

# Optional off-host pull-sync from Woodear or a backup host (no SSH keys stored on prod!)
bash scripts/ops/pg-backup.sh pull-sync stoke-fhir-me.exe.xyz /var/backups/stoke-mirror --include-objects
```

> [!NOTE]
> The `13 GB` database compresses to roughly `2–3 GB` in custom format (`-Z 6`). On the `40G` VM (`17G` free), set `STOKE_KEEP_DAILY=3` and `STOKE_KEEP_WEEKLY=1` until off-host pull-sync or R2 PITR is active, so local backups stay under ~`8–10 GB`.

### 4.2 `< 60 s` RPO PITR to Cloudflare R2 (`scripts/ops/pg-pitr-setup.sh`)

[`scripts/ops/pg-pitr-setup.sh`](../scripts/ops/pg-pitr-setup.sh) configures continuous WAL archiving (`archive_mode=on`, `archive_timeout=60s`, `wal-g wal-push`) and daily base backups (`wal-g backup-push` + `delete retain FULL 14`) into a Cloudflare R2 bucket.

Required R2 environment variables (in environment or `/etc/stoke/wal-g.env` owned by postgres uid:gid, mode `0400`):

```bash
export WALG_S3_PREFIX="s3://stoke-pg-pitr/prod"
export AWS_ENDPOINT="https://<cloudflare-account-id>.r2.cloudflarestorage.com"
export AWS_ACCESS_KEY_ID="<r2-access-key-id>"
export AWS_SECRET_ACCESS_KEY="<r2-secret-access-key>"
# Defaults automatically set by pg-pitr-setup.sh:
# AWS_REGION=auto
# AWS_S3_FORCE_PATH_STYLE=true
# WALG_COMPRESSION_METHOD=zstd
```

Activation & quarterly restore drill:

```bash
# 1. Check prerequisites & current PG WAL settings
bash scripts/ops/pg-pitr-setup.sh check

# 2. Preview WAL-G installation & ALTER SYSTEM changes
bash scripts/ops/pg-pitr-setup.sh install --dry-run

# 3. Apply WAL-G installation (requires R2 vars above)
bash scripts/ops/pg-pitr-setup.sh install --apply

# 4. Planned maintenance window: recreate stoke-pg16 with read-only WAL-G mounts
#    (-v /usr/local/lib/stoke/wal-g:/usr/local/bin/wal-g:ro -v /etc/stoke/wal-g.env:/etc/stoke/wal-g.env:ro)
#    and push initial base backup:
bash scripts/ops/pg-pitr-setup.sh base-backup

# 5. Quarterly throwaway-container PITR restore test (never touches live stoke-pg16!)
bash scripts/ops/pg-pitr-setup.sh restore-test
# Or verify recovery to a specific UTC timestamp:
bash scripts/ops/pg-pitr-setup.sh restore-test --target-time "2026-12-19 18:00:00+00"
```

---

## 5. Cloudflare Edge CDN & Auth-Bypass Runbook

### 5.1 Stoke Origin `Cache-Control` & `Vary` Matrix

Verified against live `stoke.fhir.me` and route handlers in `src/server/`:

| Surface | Anonymous `Cache-Control` | Authenticated `Cache-Control` | `Vary` Header |
| --- | --- | --- | --- |
| Immutable bundles (`/assets/*`, `/fonts/*`) | `public, max-age=31536000, immutable` | Same | `Accept-Encoding` |
| Public SSR pages (`/meetings`, `/s/*`, `/pages/*`, etc.) | `public, max-age=0, s-maxage=30, stale-while-revalidate=300` | `private, no-store` / SPA shell | `Cookie, Authorization, X-Stoke-Acting-As` |
| SPA shell (`/`), `index.html` | `no-cache` (ETag revalidated) | `no-cache` | `Accept-Encoding` |
| `GET /api/shell`, `GET /api/meetings/index` | `public, max-age=60, stale-while-revalidate=300` | `private, no-cache` (or `private, no-store` for GitHub session) | `Cookie, Authorization, X-Stoke-Acting-As, Accept-Encoding` |
| `GET /api/space/:key/home` | `public, max-age=30, stale-while-revalidate=120` | `private, no-store` | `Cookie, Authorization, X-Stoke-Acting-As, Accept-Encoding` |
| `GET /fhir/*` (public scopes) | `public, max-age=15, stale-while-revalidate=60` | `private, no-store` | `Cookie, Authorization, X-Stoke-Acting-As, Accept-Encoding` |
| `/ops/*`, `/auth/*`, `/live*`, mutations | `no-store` / `private, no-store` | `private, no-store` | — |

### 5.2 Cloudflare Cache Rules (Mandatory Auth-Bypass)

> [!CAUTION]
> Cloudflare Free and Pro tiers do **not** vary edge cache keys on `Cookie`, `Authorization`, or `X-Stoke-Acting-As` even when the origin sends `Vary: Cookie, Authorization, X-Stoke-Acting-As`. You **must** deploy Rule 1 (Bypass) **before** Rule 2 (Eligible for Cache) to prevent cross-user cache poisoning.

Configure in **Cloudflare Dashboard → Caching → Cache Rules** (exact order):

#### Rule 1: `Stoke — Bypass Authenticated, Mutating & Live Traffic` (Priority 1)

- **When incoming requests match (Custom filter expression):**
  ```text
  (http.request.method ne "GET" and http.request.method ne "HEAD")
  or (http.cookie contains "stoke_session=")
  or (len(http.request.headers["authorization"]) > 0)
  or (len(http.request.headers["x-stoke-acting-as"]) > 0)
  or (starts_with(http.request.uri.path, "/ops/"))
  or (starts_with(http.request.uri.path, "/auth/"))
  or (starts_with(http.request.uri.path, "/live"))
  ```
- **Then:** Cache eligibility → **Bypass cache**.

#### Rule 2: `Stoke — Cache Anonymous Public Responses (Respect Origin)` (Priority 2)

- **When incoming requests match (Custom filter expression):**
  ```text
  (http.request.method eq "GET" or http.request.method eq "HEAD")
  and not (http.cookie contains "stoke_session=")
  and (len(http.request.headers["authorization"]) eq 0)
  and (len(http.request.headers["x-stoke-acting-as"]) eq 0)
  ```
- **Then:**
  - Cache eligibility → **Eligible for cache**
  - Edge TTL → **Use cache-control header if present, bypass cache if not**
  - Browser TTL → **Respect origin TTL**
  - Serve stale content while revalidating → **Enabled** (honors Stoke's `stale-while-revalidate=60/120/300`)

### 5.3 Post-Activation `curl` Verification Suite

Run after proxying `stoke.fhir.me` through Cloudflare (orange-cloud DNS):

```bash
BASE="https://stoke.fhir.me"

# 1. Anonymous public API: first request MISS/REVALIDATED, second request HIT
curl -sSI "$BASE/api/space/FMG/home" | grep -iE '^(HTTP/|cache-control:|vary:|cf-cache-status:|etag:)'
curl -sSI "$BASE/api/space/FMG/home" | grep -iE '^(HTTP/|cache-control:|vary:|cf-cache-status:|etag:)'

# 2. Session cookie MUST BYPASS edge cache and return private, no-store
curl -sSI -H 'Cookie: stoke_session=smoke-test' "$BASE/api/space/FMG/home" \
  | grep -iE '^(HTTP/|cache-control:|cf-cache-status:)'
# Expected: cf-cache-status: BYPASS

# 3. Bearer Authorization header MUST BYPASS edge cache
curl -sSI -H 'Authorization: Bearer smoke-test' "$BASE/api/space/FMG/home" \
  | grep -iE '^(HTTP/|cache-control:|cf-cache-status:)'
# Expected: cf-cache-status: BYPASS

# 4. Demo actor header MUST BYPASS edge cache
curl -sSI -H 'X-Stoke-Acting-As: admin' "$BASE/api/space/FMG/home" \
  | grep -iE '^(HTTP/|cache-control:|cf-cache-status:)'
# Expected: cf-cache-status: BYPASS

# 5. Non-GET requests and operator-only /ops/stats MUST BYPASS edge cache
curl -sSI -X POST "$BASE/fhir/Task/_search" | grep -iE '^(HTTP/|cf-cache-status:)'
curl -sSI "$BASE/ops/stats" | grep -iE '^(HTTP/|cache-control:|cf-cache-status:)'
# Expected: cf-cache-status: BYPASS (and 403/no-store for public operator-only /ops/stats)
```

---

## 6. Exact Production Activation Checklist (`stoke-fhir-me.exe.xyz`)

Execute in order during a low-traffic window (steps 1, 2, and 4 require zero downtime; step 3 and step 5 have a one-time ~5 s cutover):

1. **Harden systemd (`MemoryMax=1200M`, `TimeoutStopSec=15`) — zero downtime:**
   ```bash
   ssh stoke-fhir-me.exe.xyz 'bash -s -- --apply --install-slots' < scripts/ops/systemd-harden.sh
   ```
2. **Activate immediate daily PG16 backups (`pg-backup.sh`) — zero downtime:**
   ```bash
   scp scripts/ops/pg-backup.sh stoke-fhir-me.exe.xyz:/home/exedev/stoke/pg-backup.sh
   ssh stoke-fhir-me.exe.xyz 'STOKE_KEEP_DAILY=3 STOKE_KEEP_WEEKLY=1 bash /home/exedev/stoke/pg-backup.sh install-timer'
   ssh stoke-fhir-me.exe.xyz 'STOKE_KEEP_DAILY=3 STOKE_KEEP_WEEKLY=1 bash /home/exedev/stoke/pg-backup.sh run'
   ```
3. **One-time Caddy blue/green bootstrap (`:8000` → `:8001`/`:8002`) — ~3 s one-time cutover, 0 ms 502s thereafter:**
   ```bash
   # Install official Caddy apt package on Ubuntu 24.04
   ssh stoke-fhir-me.exe.xyz 'sudo apt-get update && sudo apt-get install -y caddy && sudo systemctl stop caddy'
   # Initialize /etc/caddy/Caddyfile, /etc/caddy/stoke-upstream.caddy, and slot dirs
   ssh stoke-fhir-me.exe.xyz 'bash -s -- init --initial-slot 8001' < scripts/ops/caddy-bluegreen.sh
   # Seed slot :8001 from current /home/exedev/stoke/app, start :8001, healthcheck, then swap :8000 to Caddy
   ssh stoke-fhir-me.exe.xyz '
     cp -a /home/exedev/stoke/app /home/exedev/stoke/slots/8001/app
     sudo systemctl enable --now stoke-engine@8001.service
     curl -fsS http://127.0.0.1:8001/healthz >/dev/null
     sudo systemctl disable --now stoke-engine-preview.service
     sudo systemctl enable --now caddy
     curl -fsS http://127.0.0.1:8000/healthz >/dev/null
   '
   # All subsequent releases are zero-downtime:
   bash scripts/engine-release.sh deploy stoke-fhir-me.exe.xyz
   ```
4. **Enable Cloudflare Edge CDN & Auth-Bypass Rules — zero downtime:**
   - Add Rules 1 & 2 from Section 5.2 in Cloudflare Dashboard.
   - Switch `stoke.fhir.me` DNS record to Proxied (orange cloud) and run the Section 5.3 `curl` verification suite.
5. **Activate `< 60 s` RPO WAL-G → Cloudflare R2 PITR (once R2 bucket & API token are created):**
   - Export `WALG_S3_PREFIX`, `AWS_ENDPOINT`, `AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY` on `stoke-fhir-me.exe.xyz`.
   - Run `bash scripts/ops/pg-pitr-setup.sh install --apply` (stages WAL-G binary, `wal-g.env`, and `wal_level`/`archive_timeout`/`archive_command` without enabling `archive_mode=on` until container mounts are live).
   - During a brief maintenance window, recreate `stoke-pg16` with `-v /usr/local/lib/stoke/wal-g:/usr/local/bin/wal-g:ro -v /etc/stoke/wal-g.env:/etc/stoke/wal-g.env:ro` (preserving `--mount` on `stoke-pg16-data` and `--memory=2048m` + existing PG `-c` flags).
   - Re-run `bash scripts/ops/pg-pitr-setup.sh install --apply` (verifies container mounts + R2 access and sets `archive_mode=on`), restart `stoke-pg16` once to activate archiving, then run `bash scripts/ops/pg-pitr-setup.sh base-backup` and validate end-to-end with `bash scripts/ops/pg-pitr-setup.sh restore-test`.
