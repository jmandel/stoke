# From community exports to Stoke

The source is the read-only Confluence and Jira snapshot in `fhir-community-search/exports`. Its sibling `.archive` adds historical bodies, attachment bytes and saved filter dependencies. Both are private. Stoke reads these inputs locally, applies the [demo publication policy](public-demo.md) and writes FHIR resources. Analytics reads the same revision inventory from FHIR.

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
- `otherFiles.bytesBelow` sets an exclusive byte limit for ordinary downloads. Use 0 to skip them or 1000000 for files under 1 MB. The maximum is 5242881 to fit the 5 MiB import limit.
- `priorityExtensions` ranks lowercase filename extensions across the inventory before size filtering. For each leading extension, the queue takes up to `priorityPerExtension` eligible files, rotating among spaces. Inline images follow this first batch. Remaining eligible downloads rotate among extensions and spaces. Inspect attachment-types.json in the preview for counts.

## What crosses the publication boundary

The approved spaces, withheld pages and excluded ancestor trees control which current pages and older versions can appear. An older version uses the current page's public status. Content removed by an editor can therefore become visible again. The importer checks source page ID, space and version, masks recognized credential values and replaces email-based account identifiers with stable aliases before encoding Markdown. It preserves ordinary prose.

The current page is a Composition. Read and compare recovered source versions under **History**. Historical Markdown is a superseded DocumentReference linked to that Composition. Its identifier holds the original page and ordinal. The reader preserves gaps. An older reference can point at a current file. Stoke's own published edits use Composition history.

The same snapshot produces FHIR Lists for the source_revisions ViewDefinition. A refresh reads their existing order from HAPI and appends new rows. Conflicting metadata stops the load. No previous export file is needed.

Jira filters in the original release are supplemented only by globally shared definitions referenced by eligible pages. Unresolved filters retain a link. See [Jira table fidelity](import-query-fidelity.md).

For files, compare pending-review.json and pending-downloads.json with the actual bytes, including embedded metadata. Record approved SHA-256 digests as a JSON array in `.archive/approved-sha256.json`. Rebuild the preview to verify the approved counts. Stoke checks the owning page, attachment version and file digest again during import. Other files retain their source links where available.
