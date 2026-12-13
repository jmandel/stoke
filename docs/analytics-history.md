# Data behind Activity history

The public demo has original dates for many issue actions and discussions. It lacks historical browser traffic and the bodies of earlier Confluence revisions. Stoke imports a fixed backstory once, independently of the hourly reports. The demo uses fictional actors. **Do not use this dataset to measure actual readership, participation or accountability.**

The seed writes generated R4 AuditEvents to HAPI in compressed FHIR NDJSON attachments. Read `GET /fhir/List/stoke-activity-seed-v1` for the snapshot date and its DocumentReference entries. For each referenced document, decode `content[0].attachment.data` from base64, decompress gzip and parse one JSON resource per line. Each bundle of events is content-addressed and checked before projection. The data can be exported without the analytics database. The individual archived events are not searchable through HAPI's AuditEvent endpoint.

The List is published only after all documents are stored. Re-running the seed with the List present leaves it untouched. Hourly builds read these events and combine them with replay of recorded actions. No fresh traffic is invented by running reports. The activity view carries a scenario column so queries can separate replay and synthetic rows.

The separate view_counts table contains anonymous observed opens aggregated by hour. In activity_history these rows have scenario observed, an empty actor and a numeric views count. In readership use observed_views for these counts and seeded_views for the backstory.

Start with **Activity history** or **Readership by month**. To see an issue alongside its recorded workflow actions, try this query.

```sql
SELECT a.recorded, a.scenario, a.event_kind, a.actor,
       t.action AS workflow_action, t.from_state, t.to_state
FROM activity a
JOIN issues i ON a.target = 'Task/' || i.id
LEFT JOIN transitions t ON a.evidence = 'QuestionnaireResponse/' || t.id
                           AND a.event_kind = 'transition'
WHERE i.issue_key = 'FHIR-60118'
ORDER BY a.recorded, a.event_id
```

Change the issue key to explore another history. For actual workflow analysis use `transitions` directly. One transition can produce several simulated readers. A join that counts every matching row would overcount the decisions.

## Where the dates come from

| Scenario | Event | Clock and interpretation |
| --- | --- | --- |
| replay | issue_create | Task.authoredOn. The corresponding creation form is counted once through the issue. |
| replay | transition | QuestionnaireResponse.authored for a completed or amended workflow step, including steps that leave the status unchanged. |
| replay | issue_edit | Provenance.recorded for single-target Task updates. Some updates come from import maintenance. |
| replay | ballot_link_add, ballot_link_remove | Provenance.recorded for Jira link changes. No voter, position or withdrawal is inferred. |
| replay | comment | Communication.sent. The target is the issue or page under discussion. |
| source | page_edit, page_publish | Verified Confluence version date. Replaces a synthetic edit for the same page and ordinal. No actor is inferred. |
| replay | page_publish | Composition.date and, when available and earlier, the date of the imported publication. |
| synthetic | page_edit | The imported Confluence revision count gives a scale for earlier edits. Times are generated backwards from publication, mostly minutes apart with some gaps of up to two weeks. |
| synthetic | view | Modeled opens around issues, transitions, comments and publications. Some decisions get a burst of readers within three minutes. Some pages continue to receive visits for years. |

Replay means that a timestamp exists in Stoke. Source conversions can themselves include inferred workflow steps. Synthetic rows never imply that an earlier page body or a real access record is available. The import hint is bounded at 1,000 revisions per page. Without a hint, no earlier revisions are invented. The timeline uses current eligible targets, so removed and archived content can disappear from later snapshots. It omits intervening native page versions. Consult `page_versions` for stored versions.

## Field guide

- `action` uses the FHIR AuditEvent codes C, U and R for create, update and read. For a comment, C means someone posted a comment on the target.
- `actor` is always fictional, including on replay rows. A pool of 2,048 synthetic handles makes repeat-visitor analysis possible. These handles have no mapping to people or accounts.
- `target` is a relative Task or Composition reference. `evidence` identifies the source resource that seeded the event. No message or page text is copied.
- `version` uses `hapi-` for a known server version and `cf-` for the original Confluence ordinal, with scenario indicating verified or estimated timing. An unknown version is null.
- `recorded` is UTC. Rows after the snapshot time are excluded. The same input, generator version and cutoff yield the same rows regardless of processing order. Source changes can change the replay rows. Use `event_id` within a snapshot and refresh the simulation as a whole.
