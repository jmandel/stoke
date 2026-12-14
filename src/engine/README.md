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

## Evidence and remaining work

| Stage | Verified | Open |
| --- | --- | --- |
| Search | [Independent cases](oracle/cases.json) cover 22 scoped searches with ties, shared people, joins and delegated access. Integration tests exercise the HTTP adapter, invalidated cursors and 100 extra invisible Tasks | Scope resolution from actual policies, general query semantics, large scans, facets, full text, stable include versions and differential runs on identical HAPI inputs |
| Decisions | [Real workflow fixtures](decisions/README.md) exercise one contested resolution, rollback on invalid final resource, stale version, retry, reopen, revote, precise targets and reconnection | Trusted live authorization and definition rechecks, general transaction planning, deletion, profile validation, outbox delivery and process crash recovery |
| Everyday work | Existing client still uses HAPI | Connect an isolated client and scoped agents, exercise forms, live drafts, files, queries and exports |
| Operational proof | Disposable correctness and timing harness | Reindex, restore, parity, concurrent load and WGM rehearsal |
| Decision | No change of authority | Review evidence against the acceptance criteria |

The pinned metadata projection includes 120 R4 and 28 Stoke search definitions. The query compiler accepts a smaller subset. The wire codec validates R4 structure and retains number tokens. Terminology, profile invariants and clinical validation remain separate. Current cursors retain ordered version IDs in memory for two minutes and reject sets over 100,000. Included resources are resolved at retrieval. The current history route caps responses at 1,000 versions. Neither a shared service nor production authentication is enabled by this harness.
