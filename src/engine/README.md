# Stoke engine development

Follow the [engine plan](../../docs/stoke-engine.md). HAPI still serves Stoke. This implementation is isolated from workspace traffic.

## Run it

From the repository root with Bun, Docker and OpenSSL, run `bash scripts/engine-check.sh --bench`. The script starts PostgreSQL 16 on a random loopback port with ephemeral credentials and a memory-backed data directory. Each integration scenario gets a fresh database. The container is removed on exit. Omit `--bench` for tests only. Plain `bun test src/engine` skips database tests when the harness is absent. Never point the test harness at a retained database.

The [benchmark](../../scripts/engine-bench.ts) shows the FHIRPath origins of selected search values and times three queries with exact totals, 2,000 synthetic Tasks, 1,000 visible matches and a 50-row window. It reports a first execution and 20 subsequent samples. This is a single-client embedded API test. It includes SQL, scope setup, snapshot creation and hydration. It excludes HTTP and rendering.

## Inspect a match

```ts
import { extractLocated } from "./src/engine/metadata"
import { records } from "./src/engine/oracle"
const task = records.find(x => x.resource.id === "review")!.resource
console.log(extractLocated(task).filter(t => t.code === "owner"))
```

With an initialized disposable database and trusted access context, use the same reader directly or pass a Request to its HTTP adapter.

```ts
const engine = new Engine(db, "http://localhost/fhir")
const access = { actor: "viewer", epoch: "1", scopes: ["public"] }
const page = await engine.search(access, "Task?_sort=-authored-on&_include=Task:owner&_count=2")
const response = await engine.handle(new Request(page.link[0].url), access)
```

The host supplies the actor, access revision and authorized scopes. For narrow private delegation it also supplies the allowed resource keys in `only`. The test reader uses a PostgreSQL role with row security on resources, terms and history. The harness establishes that role from a privileged connection. Split migration, writer and reader credentials before connecting a real service. The internal seed and commit methods require a trusted host. Never accept these grants or prevalidated transactions from a client.

## Exercise the integrated paths

- `bash scripts/engine-check.sh --workspace` starts the actual Bun proxy on loopback against a new synthetic public workspace. It submits workflow actions and checks scoped agent access and revocation. Add `--browser --wiki` with Chromium and playwright-core on the Node search path to exercise two editors, publication of 20 quarters of minutes, contributor attribution and mobile reading.
- `bash scripts/engine-diff/run.sh` compares standard searches with an isolated HAPI fixture. See the [differential report](../../scripts/engine-diff/README.md) for tie ordering and scope limitations.
- The database suite includes [archive restore](archive/) and [native analytics](analytics/). Install DuckDB CLI for the complete Parquet build and cross-file joins. Tests use a private scratch directory.

## Evidence and remaining work

| Stage | Verified | Open |
| --- | --- | --- |
| Search | [Independent cases](oracle/cases.json) cover 22 scoped searches. HAPI agreed on sets and totals in 18 comparable cases. Three permuted equal dates. PostgreSQL tests cover hidden additions, reverse joins, repeat grouping, numeric ranges, pinned includes and revoked continuations | Live policy integration, large scans, facets, and text ranking |
| Decisions | [Workflow fixtures](decisions/README.md) cover contested resolution, rollback, retries, reopening, revoting, versioned attribution and reconnection. Transaction tests cover conditional create, deletion and stale dependencies | Check actual authorization and workflow dependencies atomically, complete profile validation and test process failure |
| Everyday work | Isolated browser, agent, history polling and public analytics paths run against PostgreSQL | Mixed-scope proxy, file storage, durable event delivery and cross-tracker rehearsal |
| Operational proof | Portable history round trip, reindex and embedded query benchmark | Identical load comparison, cold starts, failure recovery and 90-minute WGM rehearsal |
| Decision | HAPI remains authoritative | Review evidence against the acceptance criteria |

The pinned metadata projection includes 120 R4 and 28 Stoke search definitions. The query compiler accepts a smaller subset. The wire codec checks R4 structure and retains number tokens. Terminology and profile invariants need additional validation. Search and history cursors retain ordered version IDs in process for two minutes, with at most 100,000 matches per snapshot. A restart requires a fresh query. The [CapabilityStatement](capability.ts) describes the read surface. Only the disposable public rehearsal mounts the write adapter.
