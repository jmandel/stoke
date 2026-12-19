# <img src="src/logo.svg" width="32" height="32" alt=""> Stoke

Stoke is a local demonstration of an HL7 workspace built with React, Zustand, Bun and FHIR R4. The native engine stores FHIR resources in PostgreSQL. HAPI remains available as a reference backend. Spaces contain trees of wiki pages. Trackers manage issues across spaces. Forms appear where a workflow, template or sign-up calls for one.

[User guide](docs/USER_GUIDE.md) · [Delivery and open work](docs/stoke-delivery.md) · [Product plan](docs/product-plan.md) · [Architecture and trust boundaries](docs/workspace-architecture.md) · [Analytics and Parquet exports](docs/analytics.md) · [Activity data sources](docs/analytics-history.md)

## Run the workspace

Install Bun and Docker with Compose. The full demo uses private local source extracts that are excluded from Git. By default it reads `~/hobby/fhir-community-search/exports` and `~/hobby/jirafhir/data/connectathon`. Override the paths with `STOKE_EXPORTS` and `STOKE_TRACK_DATA`. The Confluence exporter must be alongside the exports at `../confluence/export-port.ts`.

```sh
bun install
scripts/workspace.sh seed
scripts/workspace.sh serve
```

Open [Stoke on localhost](http://127.0.0.1:8798). The server binds to loopback. Demo users can exercise imported workflows without an official group roster. Use only with disposable local data.

## Reload data

For the two native previews, use the [shared ingestion and review guide](docs/ingestion.md). The commands below manage the local workspace.

Stop the foreground proxy with Ctrl+C before rebuilding. Start it again with `scripts/workspace.sh serve`.

| Command | Effect |
| --- | --- |
| `scripts/workspace.sh archive` | Resume [private source collection](docs/confluence-history.md) for the demo. |
| `scripts/workspace.sh coverage` | Check history, files and saved filter coverage offline. |
| `scripts/workspace.sh prepare` | Preview the reviewed demo inputs locally. |
| `scripts/workspace.sh seed` | Start the local services and import into an empty workspace. |
| `scripts/workspace.sh refresh` | Merge the exports into the existing workspace. Skip open wiki drafts, locally published pages and Jira issues that diverged locally. Import-managed definitions may change. |
| **`scripts/workspace.sh reseed`** | **Delete all demo data** including drafts, accounts, local edits and history. Recreate Postgres and Lucene volumes, rotate the session secret, import from scratch and audit the result. A failed rebuild after deletion requires another import. |
| `scripts/workspace.sh check` | Compare issue IDs, states, dispositions, PSS parent links, page IDs, spaces, parents, track associations, ballot links and original Jira moves against the source. |
| `bun scripts/check-jira-history.ts` | Also scan every imported creation, comment timestamp and status destination. This deeper read-only check takes several minutes. |
| `scripts/workspace.sh stop` and `scripts/workspace.sh up` | Stop and resume HAPI and Postgres with the same data. |
| `scripts/workspace.sh reset-demo-only` | Discard the local demo without importing. |

The default Docker Compose project is `stoke-workspace` with HAPI on loopback port 8196. Use `scripts/workspace.sh --rehearsal reseed` for a second project with its own volumes and session secret. Use the same flag before `serve` or `check` to work with that instance. The rehearsal uses HAPI port 8197 and proxy port 18879. Import reports under `~/hobby/.agent-scratch/stoke-build` are private and survive resets. Browser preferences also survive.

Each seed, refresh or reseed replaces the private `last-seed.json` in its workspace scratch directory. The temporary import tree is removed on exit. It records the source SHA-256 fingerprints, converter revision, selected spaces, page grades and Jira table counts without copying page titles or queries. A run reaches `verified` after workspace checks and matching input fingerprints at both ends. Changed inputs fail verification after import and do not roll back writes. Check the summary timestamp before relying on it after an interruption. If a clean build stops during Jira replay, run `reseed` again on that disposable instance. The importer holds forward references for a final pass, and `refresh` can skip a partially linked issue whose source timestamp already matches.

## Explore the demo

- Open the [calendar](http://127.0.0.1:8798/calendar) or [FHIR-I calls](http://127.0.0.1:8798/s/FHIRI/calendar). See [personal calendars, feeds and FHIR mapping](docs/calendar.md).

- Try [FHIR issues](http://127.0.0.1:8798/issues), [FHIR Infrastructure](http://127.0.0.1:8798/s/FHIRI) or [Connectathon 44](http://127.0.0.1:8798/pages/cf-498537691). Its 26 tracks are child pages in FHIR.
- Open the [IG proposal index](http://127.0.0.1:8798/pages/cf-66928708), create a proposal from the imported template and submit its published version to the [FMG tracker](http://127.0.0.1:8798/t/FMG). This local tracker starts empty. Earlier approvals remain in the [imported log](http://127.0.0.1:8798/pages/cf-474742968).
- To simulate publication, open a release page, choose **Linked issues → Create linked issue**, select **FMG** and **Publication request**, then enter the version and evidence. After approval and referral, open a simulated TSC e-vote or record a call decision. The [source cases](docs/fmg-evidence.md) explain which decisions the export documents.
- [Create an issue](docs/workflows.md#create-an-issue) covers editable reporting links, available options and scoped API submissions. [Live agent guide](http://127.0.0.1:8798/llms-full.txt?section=create-issue)
- [Agent instructions](http://127.0.0.1:8798/llms.txt) describe access through the proxy. Keep credentials local.
- Open [Ballots](http://127.0.0.1:8798/ballots) to explore imported feedback and synthetic ballot cycles. On a fresh seed, try Ballot demo · Member A on FHIR-60100 during US Core voting. Member B can follow a submission. Try signup for IPA and IPS, or choose Key contact to designate a representative. Coordinator manages the schedule. The demo uses real time with windows relative to seeding. No action reaches HL7.
- The default local seed covers Jira FHIR, HTA, UP and PSS plus Confluence FHIR-I, FMG, FHIR, BRR, CDS, Argonaut, HDH, TSC and OO. The export has incomplete attachment data and lacks individual ballot records. See the [verification guide](docs/workspace-build.md) for known limitations.
- See [workflows](docs/workflows.md), [permissions](docs/security-model.md), [live synchronization](docs/realtime-design.md) and [agent guides](docs/agent-pivots.md). The client is in `client/`, the proxy in `server.ts` and shared FHIR logic in `src/`.

## Test

The [test workflow](.github/workflows/tests.yml) runs the application tests, native PostgreSQL suite and a Chromium journey in separate jobs. The [documentation workflow](.github/workflows/documentation.yml) checks types, guides and packaging. A plain Bun run skips database tests when there is no test endpoint. Use the disposable database runner for those checks.

```sh
bash scripts/engine-check.sh
bash scripts/engine-check.sh --workspace --browser --wiki
```

For writes, test the resulting resource, retained history, other participants and what the user can do after a failed request. Exercise both refusal before commit and a lost reply after commit. The [editor journey](scripts/engine-wiki.cjs) covers both. Use [the imported capacity rehearsal](docs/engine-capacity.md#publication-and-discard-on-an-imported-database) separately to catch queries that degrade with data size. The standard CI jobs use synthetic fixtures and do not require a copy of the membership directory or a live workspace.

```sh
bun run check:docs
bun run typecheck
CONNECTATHON_DATA="$HOME/hobby/jirafhir/data/connectathon" CONNECTATHON_FHIR=http://127.0.0.1:8196/fhir bun test src client scripts/*.test.ts
```

### Rehearse the end-to-end journeys

Use a separate rehearsal stack on ports 8197 and 18879. From the worktree root, run `scripts/workspace.sh --rehearsal seed` once, then `scripts/workspace.sh --rehearsal serve`. To rebuild an existing disposable rehearsal, stop its proxy and use `scripts/workspace.sh --rehearsal reseed`. That deletes the rehearsal database and index. The shared workspace is separate.

Use Node and Chromium at `/usr/bin/chromium`. In another terminal at the worktree root, run the following commands. The browser dependencies stay in their own scratch directory.

```sh
export TMPDIR="$HOME/hobby/.agent-scratch"
mkdir -p "$TMPDIR"
checks=$(mktemp -d "$TMPDIR/ui.XXXXXX")
npm install --prefix "$checks" --no-audit --no-fund playwright-core@1.66.0 axe-core@4.14.1
export NODE_PATH="$checks/node_modules"
scripts/check-journeys.sh
```

The journey suite exercises the FHIR issue lifecycle, co-editing, scoped agents, attendance, FMG and PSS decisions, ballots and Connectathon 44. Tests consume local issue numbers and leave some examples in the rehearsal copy, including a comment with revision history. Logs stay under `~/hobby/.agent-scratch/`. Run `scripts/workspace.sh --rehearsal check` for a separate read-only import audit. For a full comparison of Jira timestamps and status destinations, run `STOKE_REHEARSAL=1 bun scripts/check-jira-history.ts` when no one is writing to the rehearsal instance. Inserting or deleting records while a scan uses offsets can change page boundaries. The scan fails on duplicate IDs and count mismatches.

With the rehearsal proxy running, `node scripts/check-tab-lifecycle.cjs` opens two tabs and loses one tab’s cleanup requests. Allow up to three minutes for the reconnect window and server sweep. The check verifies that the peer stays subscribed and that navigating away normally releases its subscriptions.

### Check the browser experience

With the regular demo running on port 8798 and the same browser dependencies available, run these read-only checks. The accessibility check covers thirteen routes with four viewport and theme combinations. It exits with an error on browser exceptions, horizontal document overflow or violations detected by the configured axe rules.

```sh
for test in entry layout discovery proportions tree-performance issue-workbench wiki-layout accessibility guide-links
do
  node "scripts/check-$test.cjs" || break
done
```

See the [workspace checks](docs/workspace-build.md) and [load model and measurements](docs/wgm-traffic.md) for scope and limitations.

## License

MIT
