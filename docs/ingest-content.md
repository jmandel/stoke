# Reviewing imported pages, issues and comments

The [ingestion configuration](../deploy/ingestion.json) sets the content policy shared by both sites. The import machine also needs the private decisions file named in `content.decisions`. Restore that file with the reviewed input archive before starting a fresh import. A missing or malformed file stops selection. Keep the file and each reviewed revision under the ignored `reconciliation/content/` directory and back them up with the source exports. Neither the running server nor a prebuilt database needs the file.

## Select the corpus

* `content.confluence.spaces` lists approved Confluence keys, grouped for review. Keys retain source case. The source must also mark the space current, global, included and nonempty. The importer checks restrictions, ancestors, parents and attachment and comment ownership before porting. `excludedSpaces` denies a space regardless of case. `demoSpaces` selects the smaller local workspace fixture.
* `content.jira.projects` identifies trackers for import and verification. Configure a new public tracker here and check its workflow and form mappings. Coverage still examines every eligible source issue so an unconfigured public tracker is visible. `mirrorDefaults` controls a standalone mirror run without an explicit project list.
* Raw Jira security and export restrictions remain binding. Only a specific comment with matching role visibility can receive an exception. `content.jira.roleCommentExceptions` lists roles eligible for such review. Adding a role alone publishes no comments.

## Replay decisions

The following synthetic example shows the complete version 1 format. Use source IDs as strings. The private file for the current export contains two withheld page roots, no withheld issues and nine approved comments.

```json
{
  "version": 1,
  "withheldPageRoots": ["990099"],
  "withheldIssues": ["FHIR-9999998"],
  "approvedRoleComments": [
    { "issue": "FHIR-9999999", "comment": "999998", "role": "Submitters" }
  ]
}
```

A withheld root removes the whole page subtree from publication. A withheld Jira key removes the issue. The [comment policy](../src/port/jiraCommentPolicy.ts) checks issue key, source comment ID and exact role on the raw revision. Another comment on the same issue needs its own decision. Export evidence checks still compare the flattened record with raw author, timestamp and body. Test imports can specify a separate decisions file via `STOKE_CONTENT_DECISIONS`. Leave it unset for release imports.

## Review a new export

From the repository root, save the baseline report privately before changing an export or decisions. Use a new filename for every report.

```sh
umask 077
review=reconciliation/content
bun scripts/review-content.ts /path/to/old/community.db > "$review/baseline.json"
bun scripts/review-content.ts /path/to/new/community.db "$review/baseline.json" > "$review/candidate.json"
jq '{counts, missing, changes}' "$review/candidate.json"
```

The [review command](../scripts/review-content.ts) opens the database read-only and checks the real release page tree and raw Jira evidence. It prints counts to stderr and a private inventory and optional diff to stdout. Inventories use stable keys and omit bodies and names. Compare page and issue additions and removals, newly seen spaces and projects, unapproved role or group visibility, blocked Communications and stale decisions. An unchanged identifier with edited content is outside this diff. Rebuild and run [coverage verification](engine-preview-reset.md#verify-public-issue-and-comment-coverage) after applying decisions. Only a reviewer edits the private decisions file or approved configuration.
