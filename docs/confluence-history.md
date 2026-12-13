# Confluence history backfill

The initial December 2026 community dump keeps one storage body per page. The Confluence downloader expands history for creation metadata and overwrites the current row by page ID. Jira changelogs cover issues. To fetch older wiki text use the Confluence content API. We verified that the HL7 server honors a version number and returns the corresponding storage XHTML.

## Scope

The first run intersects the actual public Stoke inventory with the reviewed release. It includes 31,062 numeric Confluence page IDs in 45 approved spaces. 25,215 of them have source version numbers above one. There are 194,205 candidate earlier version numbers. At a maximum of one request per second, allow at least 54 hours. HTTP 404 means that revision was unavailable. It does not establish why.

## Reproduce or resume privately

Use the same community snapshot that seeded Stoke. Keep the output outside the repository and web root. The browser must already be signed in to Confluence at its local debugging endpoint. The reader uses a dedicated tab, no cookie export, and only GET requests. It needs Node 24 or later with playwright-core available. The inventory command needs the DuckDB CLI and uses the public pages Parquet file.

```sh
set -eu
umask 077
work="$HOME/hobby/.agent-scratch/stoke-history"
mkdir -p "$work"
snapshot="$HOME/hobby/fhir-community-search/exports/confluence/data.db"
origin=https://stoke.exe.xyz
path=$(curl -fsS "$origin/analytics/catalog.json" | jq -er '.views[] | select(.name=="pages") | .parquet')
curl -fsS "$origin$path" -o "$work/pages.parquet"
duckdb -list -noheader -c "SELECT substr(id,4) FROM '$work/pages.parquet' WHERE regexp_full_match(id,'cf-[0-9]+')" >"$work/pageids"
bun scripts/history-scope.ts "$snapshot" "$work/pageids" >"$work/pages.json"
node scripts/export-page-history.cjs "$work/pages.json" "$work/private.db"
```

To resume, repeat only the final command with the same files. Check progress with `sqlite3 -readonly "$work/private.db" 'SELECT status,count(*),count(DISTINCT page) FROM revisions GROUP BY status'`. Each attempted revision is committed independently. Missing versions get status 404. A different space key gets a local 409 marker. Neither stores a body. Only a matching page, version and space yields a 200 row with Zstandard-compressed JSON. The reader backs off on rate limits and server failures. Sign-in loss, invalid results or low disk space stop the run.

## Publication boundary

Even a public page can have old text that someone removed for privacy. This archive stays private. The public demo, its FHIR history, and Parquet snapshots have no dependency on it. Before importing any revision, recheck eligibility, run the conversion and redaction pipeline for that revision, review the output and preserve the source version separately from the HAPI version. Replace inferred events for recovered revisions to avoid double counting. A missing version is a gap and has no reconstructible diff.

## Load verified metadata

Keep the same manifest order and snapshot throughout a run. The first command reads the private archive locally. Only the resulting four fields (page ID, version number, state and timestamp) may be transferred to the demo importer. Never transfer the archive itself.

```sh
node scripts/revision-index.cjs "$work/pages.json" "$snapshot" "$work/private.db" > "$work/index.json"
bun scripts/load-revision-index.ts < "$work/index.json"
```

Run the loader on the matching demo host. It defaults to the local demo. Set ANALYTICS_DB_CONTAINER=stoke-public-db-1 for the public demo. HAPI checks page references. For a smaller demo, filter the metadata to that demo's inventory first. Rerun with a fresh index as retrieval progresses. Supply the last successfully loaded index as the optional fourth argument to revision-index.cjs to keep existing batch offsets stable when the crawler resumes in a different order. Save the new output separately until the load succeeds. Existing List entries must match in order. The loader only appends and refuses to shrink a batch. The next analytics build picks up those Lists. The private downloader never writes to the site.

## Measure what is missing

Run `bun scripts/history-coverage.ts "$work/pages.json" "$work/private.db"` while the reader runs. It reads a consistent SQLite snapshot and reports aggregate counts. Earlier versions exclude the current page. Pending versions have no recorded outcome. Only pages where every earlier ordinal was attempted enter the page classifications.

On December 13, among the first 1,235 completely checked multi-version pages, 793 had every earlier version, 425 had no accessible earlier versions, and 17 lacked only the earliest block of revisions. None had a 404 after an accessible historical version. The reader prioritizes certain spaces and edit dates, so extrapolating this sample to the entire wiki would be unreliable.

For an administrator comparison, select a page in each affected category and compare its version ordinals with a preserved backup, checking migration dates and configured retention. A prefix pattern alone cannot tell us why revisions are inaccessible. Keep any recovered bodies in the private staging area and apply the same public inventory checks before extracting metadata.

For a local rehearsal with the complete reviewed inventory, use `bun scripts/load-revision-index.ts --rehearsal < "$work/index.json"`. The rehearsal HAPI instance listens on loopback port 8197. Repeat with the same index to check that zero batches change.
