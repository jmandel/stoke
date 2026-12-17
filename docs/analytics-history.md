# Reading activity history

Open [recorded changes](/analytics?report=activity) to inspect the SQL. The `activity` table is its precomputed result. The [combined history](/analytics?report=activity_history) adds hourly open counts. Both use the public data available at the snapshot time.

| Change | Time and evidence |
| --- | --- |
| Issue opened | Task.authoredOn and the Task reference |
| Workflow action | QuestionnaireResponse.authored and the response reference. Creation answers and recognized inferred Jira steps are excluded. |
| Issue edited | Provenance.recorded on a single-target Task update. The version comes from the target when present. |
| Jira ballot link added or removed | Provenance.recorded on the link change. This does not establish a vote. |
| Comment posted | Communication.sent and the completed Communication reference |
| Confluence revision | Verified List entry date, source batch and version prefixed with `cf-` |
| Stoke page published | Official Composition attestation time and a version-specific reference. Repeated storage writes with the same publication time count once. A matching source revision takes precedence. |

`actor` is a reference recorded in the source when available. A reporter or an imported identity can differ from the person who performed the original action. A demo identity can be selected by anyone. A blank actor means no attribution is supplied here. For an investigation, inspect the referenced evidence and retained resource versions. The report cannot establish who read a document or give a complete security history.

```sql
SELECT a.recorded, a.event_kind, a.actor, a.evidence, a.views
FROM activity_history a JOIN issues i ON a.target = 'Task/' || i.id
WHERE i.issue_key = 'FHIR-60100'
ORDER BY a.recorded DESC
```

## Coverage

The timeline covers retained public targets. Missing Confluence revisions have no assigned date. The source inventory distinguishes missing versions from recovered revisions. Unchecked versions have no inventory row. Use `transitions` to inspect replay steps, including those flagged as inferred, and `jira_moves` for preserved source moves.

[Readership](/analytics?report=readership) sums anonymous `view_counts` from MeasureReport batches. The browser can report repeated opens. The counter is optional, delivery is best effort, and older sites may have no observations. Missing months do not establish zero traffic. In `activity_history`, a row with event kind `views` represents one target and UTC hour. Sum its `views` column to count opens. Counting rows would count hours instead. The workgroup calendar excludes opens.
