# From community exports to Stoke

The community collectors share one private SQLite database, `fhir-community-search/exports/community.db`. It includes pages, Jira issues, revisions, attachment bytes and filter dependencies. Stoke reads a consistent snapshot, applies the [demo publication policy](public-demo.md) and writes FHIR resources. Analytics reads the same revision inventory from FHIR. The community search releases use a separate, narrower policy.

## Run the pipeline

From the Stoke checkout, use Node 24 with playwright-core, Bun and a Chromium session already signed in to Confluence and Jira at the local debugging endpoint on port 9222. Only the first command contacts those services.

```sh
scripts/workspace.sh archive
scripts/workspace.sh coverage
scripts/workspace.sh prepare
```

- **archive** resumes collection. Run it again after an interruption. It gets the approved pages first, then the rest of the eligible source inventory. Attachment selection is limited to the approved page inventory. It never publishes.
- **coverage** reports current counts without changing the archive. A missing response, a missing version in a complete list and a version still waiting for a request are different outcomes.
- **prepare** replaces the private preview under the workspace scratch directory. Inspect coverage.json and the review queues there. This includes source text. Never copy the directory to a web server.

For an existing [isolated rehearsal](workspace-build.md), run `STOKE_SPACES=public scripts/workspace.sh --rehearsal refresh` with the proxy stopped. Use `seed` on an empty stack. Use `reseed` only to discard that stack. Each builds its own frozen input. The last run's counts, input digests, conversion grades and verification status are in `last-seed.json` under the selected workspace scratch directory. A preview never counts as an import.

## Choose what to download

[The attachment policy](../scripts/attachment-policy.json) governs both collection and preparation. To change it locally, copy the JSON file, edit it and export `STOKE_ATTACHMENT_POLICY` with the absolute path before running the commands above. Each request freezes the policy. Rerun archive after a change to reuse verified files and fetch the difference.

- `inlineImages` accepts `all` or `none`. All includes references across approved pages and originals too large for the editor. Unsupported formats and sizes retain source links. External URLs are never crawled.
- `maxFileBytes` caps every individual download, including inline images, at 20,000,000 bytes by default. The worker enforces the frozen limit again before fetching. Files over Stoke’s 5 MiB Binary limit stay in the private archive and retain source links.
- `otherFiles.bytesBelow` selects all ordinary files strictly below 500,000 bytes by default.
- `otherFiles.priorityPerExtension` requests up to eight examples of every filename extension. Small files rotate among spaces. If there are too few, the smallest larger files within the hard cap fill the gap. Inline images follow this first batch, then remaining small files rotate among extensions and spaces. Set both ordinary file settings to zero to collect inline images alone. Inspect attachment-types.json in the preview for counts.

## What crosses the publication boundary

The approved spaces, withheld pages and excluded ancestor trees control which current pages and older versions can appear. An older version uses the current page's public status. Content removed by an editor can therefore become visible again. The importer checks source page ID, space and version, masks recognized credential values and replaces email-based account identifiers with stable aliases before encoding Markdown. It preserves ordinary prose.

The current page is a Composition. Read and compare recovered source versions under **History**. Historical Markdown is a superseded DocumentReference linked to that Composition. Its identifier holds the original page and ordinal. The reader preserves gaps. An older reference can point at a current file. Stoke's own published edits use Composition history.

The same snapshot produces FHIR Lists for the source_revisions ViewDefinition. A refresh reads their existing order from HAPI and appends new rows. Conflicting metadata stops the load. No previous export file is needed.

Jira filters in the original release are supplemented only by globally shared definitions referenced by eligible pages. Unresolved filters retain a link. See [Jira table fidelity](import-query-fidelity.md).

For files, compare pending-review.json and pending-downloads.json with the actual bytes, including embedded metadata. Record approved SHA-256 digests as a JSON array in `.archive/approved-sha256.json`. Rebuild the preview to verify the approved counts. Stoke checks the owning page, attachment version and file digest again during import. Other files retain their source links where available.

The [demo file budget](../scripts/demo-file-budget.json) caps a clean public seed at 100 inline images totaling 24 MiB and 12 downloads totaling 8 MiB. Put preferred hashes first in the approval list. Within each category Stoke keeps approved files for one owning page together when they fit. The budget covers imported payload bytes. Database overhead, existing versions, user uploads and the private collection are separate. Deploy only the selected manifests and their referenced files. The staging directory also holds unapproved candidates.

## Measure historical conversion

Use a frozen copy of the private `prepare` directory on SSD. Run each worker count in a fresh process. The [benchmark](../scripts/source-revisions-bench.ts) reads `pages.json` and `history.db` locally and writes only aggregate statistics to standard output.

```sh
bun --no-env-file scripts/source-revisions-bench.ts "$PREPARED" 1
bun --no-env-file scripts/source-revisions-bench.ts "$PREPARED" 2
```

Each worker decompresses and converts whole page histories with the release converter. The scheduler estimates work from compressed bytes and row counts. It preserves source ordinals across gaps. The SHA-256 covers a JSON array of page IDs and digests in numeric page order. Each inner digest covers that page’s FHIR DocumentReferences, one JSON line per recovered version in ascending order. Compare the digest, page and revision counts and byte totals across runs.

On a Ryzen 5 3600 with Bun 1.4.4 and two logical CPUs available, one warm sample covered 14,767 recovered revisions across 4,891 pages. Input totaled 386,519,349 uncompressed bytes, with a largest revision of 1,390,931 bytes. One worker took 26.92 seconds and peaked at 238 MiB. Two workers took 18.48 seconds and peaked at 342 MiB. Their partitions took 18.37 and 14.47 seconds. Both runs hashed the same 239,664,811 output bytes and wrote no intermediate FHIR files.

This measures conversion after eligibility selection. It uses only page ID and space for reference context. It omits current heads, server lookups, reviewed identity and attachment resolution, database writes and independent source verification. The sample had 176,597 earlier versions still pending collection. The timing cannot establish full rebuild feasibility or parity with a published workspace.
