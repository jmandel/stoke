# Confluence history backfill

The initial December 2026 community dump keeps one storage body per page. The Confluence downloader expands history for creation metadata and overwrites the current row by page ID. Jira changelogs cover issues. To fetch older wiki text use the Confluence content API. We verified that the HL7 server honors a version number and returns the corresponding storage XHTML.

## Scope

The first run intersects the actual public Stoke inventory with the reviewed release. It includes 31,062 numeric Confluence page IDs in 45 approved spaces. 25,215 of them have source version numbers above one. There are 194,205 candidate earlier version numbers. At a maximum of one request per second, allow at least 54 hours. HTTP 404 means that revision was unavailable. It does not establish why.

## Reproduce or resume privately

Use the same community snapshot that seeded Stoke. Keep the output outside the repository and web root. The browser must already be signed in to Confluence at its local debugging endpoint. The reader uses a dedicated tab, no cookie export, and only GET requests. It needs Node 24 or later with playwright-core available. The archive inventory uses all active global spaces in the filtered community export. Board, excluded pages and their descendants stay out. Approved demo spaces take priority.

```sh
set -eu
umask 077
work="$HOME/hobby/.agent-scratch/stoke-history"
mkdir -p "$work"
snapshot="$HOME/hobby/fhir-community-search/exports/confluence/data.db"
bun scripts/history-scope.ts "$snapshot" --archive >"$work/pages.json"
node scripts/export-page-history.cjs "$work/pages.json" "$work/private.db"
```

To resume, repeat only the final command with the same files. Check progress with `sqlite3 -readonly "$work/private.db" 'SELECT status,count(*),count(DISTINCT page) FROM revisions GROUP BY status'`. Each attempted revision is committed independently. Missing versions get status 404. A different space key gets a local 409 marker. Neither stores a body. Only a matching page, version and space yields a 200 row with Zstandard-compressed JSON. The reader backs off on rate limits and server failures. Sign-in loss, invalid results or low disk space stop the run.

## Publication boundary

Keep the raw archive on the import host. A demo seed with `STOKE_HISTORY_DB` reads only versions belonging to eligible current pages in the reviewed port. The current page and its ancestors must pass the normal read checks. The source ID, version and space must match. This applies the current public decision to older versions when historical permissions are unavailable. Removed text may become visible again.

The public converter masks password, passcode, client secret and API key values in recognized fields and links. Email-based account names get stable aliases. Ordinary contact text survives. These rules run before encoding historical Markdown. They cannot identify arbitrary confidential prose.

To add recovered history to existing pages without editing live pages or drafts, set `port` to the reviewed Confluence port directory and run

```sh
STOKE_SPACES=public STOKE_HISTORY_DB="$work/private.db" \
  bun scripts/port-confluence.ts http://127.0.0.1:8196/fhir --history-only --export "$port"
```

Supply the same `--jira-filters` file and reviewed attachment indexes as the original port for consistent links. The importer stores the converted original and its recovered predecessors as superseded DocumentReferences. Open History on the page to read or compare them. Comparisons span the two chosen versions, even across gaps. Historical attachments may resolve to current files. Source ordinals remain separate from Stoke edits in Composition history.

## Load verified metadata

Keep the same manifest order and snapshot throughout a run. The first command reads the private archive locally. For analytics use a separate manifest filtered to the demo. Run `bun scripts/history-scope.ts "$snapshot" "$work/pageids" >"$work/demo.json"` with one numeric Confluence ID per line, then use that manifest below. This index carries page ID, version number, state and timestamp. Never transfer the archive itself.

```sh
node scripts/revision-index.cjs "$work/demo.json" "$snapshot" "$work/private.db" > "$work/index.json"
bun scripts/load-revision-index.ts < "$work/index.json"
```

Run the loader on the matching demo host. It defaults to the local demo. Set ANALYTICS_DB_CONTAINER=stoke-public-db-1 for the public demo. HAPI checks page references. For a smaller demo, filter the metadata to that demo's inventory first. Rerun with a fresh index as retrieval progresses. Supply the last successfully loaded index as the optional fourth argument to revision-index.cjs to keep existing batch offsets stable when the crawler resumes in a different order. Save the new output separately until the load succeeds. Existing List entries must match in order. The loader only appends and refuses to shrink a batch. The next analytics build picks up those Lists. The private downloader never writes to the site.

## Measure what is missing

Run `bun scripts/history-coverage.ts "$work/pages.json" "$work/private.db"` while the reader runs. It reads a consistent SQLite snapshot and reports aggregate counts. Earlier versions exclude the current page. Pending versions have no recorded outcome. Only pages where every earlier ordinal was attempted enter the page classifications.

For an administrator comparison, select a page in each affected category and compare its version ordinals with a preserved backup, checking migration dates and configured retention. A prefix pattern alone cannot tell us why revisions are inaccessible. Keep any recovered bodies in the private staging area and apply the same public inventory checks before extracting metadata.

For a local rehearsal with the complete reviewed inventory, use `bun scripts/load-revision-index.ts --rehearsal < "$work/index.json"`. The rehearsal HAPI instance listens on loopback port 8197. Repeat with the same index to check that zero batches change.
