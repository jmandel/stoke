// Each branch names the resource that supplies the timestamp. A source revision
// and its imported Composition can describe the same publication.
export function activityReport(snapshot: string) {
  const cutoff = new Date(snapshot).toISOString();
  return {
    name: "activity",
    title: "Recorded changes",
    description:
      "Changes with a recorded time and supporting resource. Actor is the recorded reference where available. Coverage depends on retained history.",
    sql: `WITH revisions AS (
  SELECT target, source_version, edited, availability, batch
  FROM source_revisions
  WHERE availability IN ('snapshot','recovered') AND edited IS NOT NULL
  QUALIFY row_number() OVER (PARTITION BY target, source_version ORDER BY batch) = 1
), publications AS (
  SELECT 'Composition/'||v.page_id AS target, v.published, v.version_id
  FROM page_versions v JOIN pages p ON v.page_id = p.id
  WHERE p.page_type = 'wiki-page'
  QUALIFY row_number() OVER (PARTITION BY v.page_id, try_cast(v.published AS TIMESTAMPTZ)
                             ORDER BY try_cast(v.version_id AS BIGINT), v.version_id) = 1
), changes (recorded, event_kind, target, actor, version, evidence) AS (
  SELECT created, 'issue_create', 'Task/'||id, reporter, NULL, 'Task/'||id FROM issues
  UNION ALL
  SELECT authored, 'transition', issue, actor, NULL, 'QuestionnaireResponse/'||id
  FROM transitions WHERE action IS NOT NULL AND NOT regexp_matches(action, '^create($|-)')
    AND inferred = 'false'
  UNION ALL
  SELECT recorded, 'issue_edit', issue, actor, nullif(split_part(revision,'/_history/',2),''), 'Provenance/'||id
  FROM issue_edits
  UNION ALL
  SELECT recorded, 'ballot_link_'||action, split_part(issue,'/_history/',1), NULL, NULL, 'Provenance/'||id
  FROM ballot_links
  UNION ALL
  SELECT sent, 'comment', about, author, NULL, 'Communication/'||id FROM comments
  UNION ALL
  SELECT edited, CASE WHEN availability='snapshot' THEN 'page_publish' ELSE 'page_edit' END,
         target, NULL, 'cf-'||source_version, 'List/'||batch FROM revisions
  UNION ALL
  SELECT published, 'page_publish', target, NULL, version_id, target||'/_history/'||version_id
  FROM publications p WHERE NOT EXISTS (
    SELECT 1 FROM revisions r WHERE r.target = p.target
    AND try_cast(r.edited AS TIMESTAMPTZ) = try_cast(p.published AS TIMESTAMPTZ)
  )
)
SELECT recorded, event_kind, target, actor, version, evidence
FROM changes WHERE try_cast(recorded AS TIMESTAMPTZ) <= TIMESTAMPTZ '${cutoff}'`,
  };
}
