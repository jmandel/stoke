# Stoke engine development

Follow the [engine plan](../../docs/stoke-engine.md). HAPI still serves Stoke. This implementation is isolated from workspace traffic.

## Run it

Choose the smallest check that exercises the change. Run these from the repository root with Bun, Docker and OpenSSL.

| Check | Command |
| --- | --- |
| Selected integration tests | `bash scripts/engine-check.sh --focus src/engine/query.test.ts src/engine/service/index.test.ts` |
| Engine suite | `bash scripts/engine-check.sh` |
| 100 waves of 20 saves across two pools | `ENGINE_BURSTS=100 bash scripts/engine-check.sh --focus src/engine/contention.test.ts` |
| Suite with a large history traversal and microbenchmarks | `bash scripts/engine-check.sh --bench` |
| 72 seconds of concurrent work in 20 rooms | `bash scripts/engine-check.sh --workspace --wgm community` |
| 90-minute endurance run on a fixed build | `bash scripts/engine-check.sh --workspace --wgm quarter` |

Run endurance tests separately from the development loop. Record the starting revision. Changes made during the run need their own checks. The two WGM commands share a local port and must run separately.

The harness starts PostgreSQL 16 on a random loopback port with ephemeral credentials and a memory-backed data directory. Each integration scenario gets a fresh database. The container is removed on exit. Plain `bun test src/engine` skips database tests when the harness is absent. Never point the harness at a retained database.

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

The host supplies the actor, access revision and authorized scopes. For narrow private delegation it also supplies the allowed resource keys in `only`. The test reader uses a PostgreSQL role with row security on resources, terms and history. The harness establishes that role from a privileged connection. The [role tests](roles/README.md) exercise separate migration, reader and workflow logins. The internal seed and commit methods require a trusted host. Never accept these grants or prevalidated transactions from a client.

## Exercise the integrated paths

- `bash scripts/engine-check.sh --workspace` starts the actual Bun proxy on loopback against a new synthetic public workspace. It submits workflow actions and checks scoped agent access and revocation. Add `--browser --wiki --workbench` with Chromium and playwright-core on the Node search path to exercise two editors, publication of 20 quarters of minutes, contributor attribution and mobile reading.
- `bash scripts/engine-check.sh --workspace --restart` crashes a Chromium renderer after an offline edit reaches browser storage and kills the disposable proxy. A second author changes the recovered draft before the first reviews their local copy. The test checks all three edits against the durable Markdown. PostgreSQL and the browser profile survive this experiment.
- `bash scripts/engine-check.sh --workspace --mixed --browser --workbench` exercises the same proxy with two public Tasks and 28 restricted ones. It switches accounts in Chromium, races a desktop proposal against a phone-width resolution, drops the successful resolution reply, verifies one recorded vote after retry, creates an issue credential through the management API, checks delegated decisions, revokes membership and then revokes the token. Omit `--browser --workbench` for a fast HTTP test.
- `bash scripts/engine-diff/run.sh` compares standard searches with an isolated HAPI fixture. See the [differential report](../../scripts/engine-diff/README.md) for tie ordering and scope limitations.
- The database suite includes [archive restore](archive/) and [native analytics](analytics/). Install DuckDB CLI for the complete Parquet build and cross-file joins. Tests use a private scratch directory.

## Where the boundaries are

The [scoped service](service/) resolves credentials and membership on each request. It exercises delegated reads, workflow transitions and durable notifications. The [proxy rehearsal](proxy.ts) uses public fixtures by default. The mixed rehearsal routes direct workspace reads, searches, issue form population and workflow decisions through scoped access. Browser account changes reload the document to clear in-memory state. The identity picker is a simulation. Never connect it to sensitive data.

The mixed rehearsal accepts single-issue grants. It stores the token Basic and its Device together in the private authority scope. The owner can list and revoke grants through the management endpoint. A credential can identify its Device in Provenance without making the token record or Device note readable. The rehearsal uses a privileged fixture connection for credential management. The limited workflow login has no authority writes.

The [scoped page adapter](service/pages.ts) builds outlines and resolves embedded lists with the same reader. In the mixed fixture, a guest sees the same agenda as a committee member and only two of the 30 issues. Both the native and FHIR representations of a private Binary require access to its space. In mixed mode Markdown images and download links request local Binary bytes with the active identity. The reader releases temporary image URLs when content changes or unmounts.

Uploads, presence and co-editing still use public data. Private decisions bypass public caches and broadcasts. The [live adapter](events/README.md#open-browser-tabs) refreshes authorized tabs over the existing SSE connection, and reloads their workspace when the visible scope set changes.

The [CapabilityStatement](capability.ts) describes the read surface. The service adds the transition operation. The [wire codec](wire/) checks R4 structure and retains number tokens. Full profile and terminology validation remain open.

Search holds ordered version IDs in process for two minutes after issuing each next link, with up to one million matches or 32 MiB compressed per snapshot. Facets, includes and in-memory union sorting retain up to 100,000 matches. Exact count requests without facets skip snapshot creation. A restart requires a fresh query. History walks the immutable revision log using a visibility snapshot and keyset pagination. The [recovery tests](recovery/) cover retained versions, immutable files, definitions and pending deliveries. See the [decision fixtures](decisions/README.md) for races, retries and versioned attribution.

### Reconstruct attendance at publication

In the public workspace rehearsal, the [publication adapter](publication.ts) records source versions in the same serializable transaction as the published Composition. Read the publication's Provenance, match its versioned target, then read the historical URLs in `entity.what.reference`. The first identifies the shared draft. For each distinct weekly attendance schedule the remaining references identify the Questionnaire and its public QuestionnaireResponses. An attendee's response covers the week. Use the block's session ID to select the relevant quarter. A later correction is visible in the live panel while the publication references still retrieve the original answers.

The proxy checks permission to publish. The adapter checks the draft head again in PostgreSQL and rejects a stale source. It currently handles public weekly schedules only. The legacy inline attendance block still synchronizes Markdown and its roll together. The HAPI path still records the draft version as display text.

Run `bash scripts/engine-check.sh --workspace --browser --wiki` to exercise a form-scoped agent recording partial attendance during a two-person edit. The mixed workspace tests the same UI with a signed-in attendee because its scoped agent grants currently cover individual issues only.
