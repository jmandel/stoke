# Stoke Production Operations & DR Runbook

This runbook covers host hardening, atomic single-slot releases, daily PostgreSQL 16 backups, and Cloudflare Edge CDN caching with strict auth-bypass rules for `stoke.fhir.me` (`stoke-fhir-me.exe.xyz`).

---

## 1. Live Production Host Inventory (`stoke-fhir-me.exe.xyz`)

| Component | Observed Configuration | Notes |
| --- | --- | --- |
| **OS / Kernel** | Ubuntu 24.04 (`x86_64`, `7.0.0-1018-exe`) | Passwordless `sudo` available for `exedev` |
| **Memory** | `3.8 GiB` RAM, `0 B` swap (~`2.5 GiB` available) | PG16 container capped at `2048m`; Bun engine raised to `MemoryMax=1200M` (`MemoryHigh=1024M`) |
| **Disk** | `40G` `/` (`21G` used, `17G` free, 56%) | `/home/exedev/stoke/objects` = `242M` |
| **Systemd unit** | `/etc/systemd/system/stoke-engine-preview.service` | Single-slot Bun engine on `0.0.0.0:8000`; set `STOKE_TRUST_PROXY=1` in `/home/exedev/stoke/engine.env` when fronted by a loopback proxy |
| **PostgreSQL 16** | Docker `stoke-pg16` (`postgres:16-alpine`, PG 16.16) | `--memory=2048m`, DB `stoke` (`13 GB`), role `postgres`, `archive_mode=off` |
| **Backups** | Daily compressed `pg_dump` (~24h RPO) | Managed by `scripts/ops/pg-backup.sh` + optional off-host `pull-sync` |

---

## 2. Systemd & Graceful Flush Hardening

Stoke handles `SIGTERM` in [`server.ts`](../server.ts) (`stopApplication()`) via [`src/serverDrain.ts`](../src/serverDrain.ts): it stops admitting new requests, closes SSE streams, awaits `liveRef.docs.stop()` (which flushes all dirty Yjs rooms via `flushPersist()` and closes document WebSockets with code `1012`), drains active HTTP handlers, and closes PostgreSQL pools.

[`scripts/ops/systemd-harden.sh`](../scripts/ops/systemd-harden.sh) installs an idempotent drop-in at `/etc/systemd/system/stoke-engine-preview.service.d/10-stoke-hardening.conf`:

- `MemoryHigh=1024M` / `MemoryMax=1200M` — safe headroom alongside `2048m` PG16 on a `3.8 GiB` VM.
- `TimeoutStopSec=15`, `KillSignal=SIGTERM`, `KillMode=mixed` — guarantees `flushPersist()` and request drain finish cleanly before `SIGKILL`.
- `LimitNOFILE=65536`, `PrivateTmp=yes`, `Protect*`, hidden Docker socket, and conditional `NoNewPrivileges=yes` (automatically omitted if `bwrap` is setuid so `/analytics/query` never breaks).

```bash
bash scripts/ops/systemd-harden.sh --dry-run
bash scripts/ops/systemd-harden.sh --apply
bash scripts/ops/systemd-harden.sh --status
```

---

## 3. Atomic Single-Slot Deploys (`scripts/engine-release.sh`)

[`scripts/engine-release.sh`](../scripts/engine-release.sh) preserves its exact no-argument deterministic tar-emitter behavior (`scripts/engine-release.sh | sha256sum`) and provides `deploy`, `rollback`, and `status` subcommands:

1. Builds the reproducible release archive locally and computes `STOKE_BUILD_ID` (first 16 hex chars of SHA-256).
2. Acquires `/home/exedev/stoke/.deploy.lock` (`flock`), unpacks into `app.next`, verifies `server.ts`, and symlinks `node_modules`.
3. Backs up `engine.env` (`0600`) to `engine.env.prev`, updates `STOKE_BUILD_ID`, rotates `app` → `app-prev`, and moves `app.next` → `app`.
4. Restarts `stoke-engine-preview.service` and requires **both** `GET http://127.0.0.1:8000/healthz` (`"ok":true`) and `GET http://127.0.0.1:8000/` (HTTP 200). On failure, automatically restores `app-prev` and `engine.env.prev` and restarts.

```bash
bash scripts/engine-release.sh deploy --dry-run
bash scripts/engine-release.sh deploy stoke-fhir-me.exe.xyz
bash scripts/engine-release.sh status stoke-fhir-me.exe.xyz
bash scripts/engine-release.sh rollback stoke-fhir-me.exe.xyz
```

---

## 4. Daily Compressed PostgreSQL 16 Backups (`scripts/ops/pg-backup.sh`)

[`scripts/ops/pg-backup.sh`](../scripts/ops/pg-backup.sh) has zero external dependencies beyond `docker` and `sha256sum`. It runs with `umask 077`, dumps `pg_dump --format=custom --compress=6` + `pg_dumpall --globals-only` inside `stoke-pg16` to temporary files, verifies `gzip -t` and `pg_restore --list` before atomic `mv` + `.sha256` generation, pre-prunes old sets before checking free disk (`STOKE_MIN_FREE_MB=4096`, always retaining the newest daily set), and rotates paired daily + weekly Sunday snapshots.

```bash
bash scripts/ops/pg-backup.sh run --dry-run
bash scripts/ops/pg-backup.sh run
bash scripts/ops/pg-backup.sh install-timer
# Off-host pull-sync (uses --ignore-existing, never --delete):
bash scripts/ops/pg-backup.sh pull-sync stoke-fhir-me.exe.xyz /var/backups/stoke-mirror --include-objects
```

> [!NOTE]
> The `13 GB` database compresses to ~`2–3 GB` in custom format (`-Z 6`). On a `40G` VM, set `STOKE_KEEP_DAILY=3` and `STOKE_KEEP_WEEKLY=1` until off-host `pull-sync` is active. Daily dumps provide ~24h RPO; if `< 60s` WAL-G PITR is adopted later, recover the reference script from git history (`18b5f16`).
> When restoring an older archive that contains legacy `public`-scoped `Subscription` rows, run [`src/engine/access/subscription-scope.sql`](../src/engine/access/subscription-scope.sql) before starting Stoke (startup fails closed until all `Subscription` rows live in `system:subscription`).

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

```bash
BASE="https://stoke.fhir.me"
curl -sSI "$BASE/api/space/FMG/home" | grep -iE '^(HTTP/|cache-control:|vary:|cf-cache-status:|etag:)'
curl -sSI -H 'Cookie: stoke_session=smoke-test' "$BASE/api/space/FMG/home" | grep -iE '^(HTTP/|cache-control:|cf-cache-status:)'
curl -sSI -H 'Authorization: Bearer smoke-test' "$BASE/api/space/FMG/home" | grep -iE '^(HTTP/|cache-control:|cf-cache-status:)'
curl -sSI -H 'X-Stoke-Acting-As: admin' "$BASE/api/space/FMG/home" | grep -iE '^(HTTP/|cache-control:|cf-cache-status:)'
curl -sSI -X POST "$BASE/fhir/Task/_search" | grep -iE '^(HTTP/|cf-cache-status:)'
curl -sSI "$BASE/ops/stats" | grep -iE '^(HTTP/|cache-control:|cf-cache-status:)'
```

---

## 6. Production Activation Checklist (`stoke-fhir-me.exe.xyz`)

1. **Harden systemd (`MemoryMax=1200M`, `TimeoutStopSec=15`) — zero downtime:**
   ```bash
   ssh stoke-fhir-me.exe.xyz 'bash -s -- --apply' < scripts/ops/systemd-harden.sh
   ```
2. **Activate daily PG16 backups (`pg-backup.sh`) — zero downtime:**
   ```bash
   scp scripts/ops/pg-backup.sh stoke-fhir-me.exe.xyz:/home/exedev/stoke/pg-backup.sh
   ssh stoke-fhir-me.exe.xyz 'STOKE_KEEP_DAILY=3 STOKE_KEEP_WEEKLY=1 bash /home/exedev/stoke/pg-backup.sh install-timer'
   ssh stoke-fhir-me.exe.xyz 'STOKE_KEEP_DAILY=3 STOKE_KEEP_WEEKLY=1 bash /home/exedev/stoke/pg-backup.sh run'
   ```
3. **Deploy via atomic single-slot swap:**
   ```bash
   bash scripts/engine-release.sh deploy stoke-fhir-me.exe.xyz
   ```
4. **Enable Cloudflare Edge CDN & Auth-Bypass Rules (Section 5.2) and verify with Section 5.3 `curl` checks.**
