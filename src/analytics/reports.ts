export const reports = [
  {
    name: "workload",
    title: "Work by group and state",
    description: "Current issues by responsible space and tracker. States belong to each workflow.",
    sql: `SELECT s.space_key AS workgroup, t.tracker_key AS tracker, i.state, count(*) AS issues
FROM issues i
LEFT JOIN spaces s ON i.workgroup = 'Group/' || s.id
LEFT JOIN trackers t ON i.tracker = 'Basic/' || t.id
GROUP BY ALL ORDER BY issues DESC`,
  },
  {
    name: "reopens",
    title: "Reopened issues",
    description: "Count distinct reopened issues separately from repeated actions. Grouped by current workgroup.",
    sql: `SELECT s.space_key AS workgroup, count(*) AS reopenings,
       count(DISTINCT i.id) AS issues_reopened
FROM transitions t JOIN issues i ON t.issue = 'Task/' || i.id
LEFT JOIN spaces s ON i.workgroup = 'Group/' || s.id
WHERE t.action = 'reopen'
GROUP BY ALL ORDER BY reopenings DESC`,
  },
  {
    name: "workflow_activity",
    title: "Workflow actions by month",
    description:
      "Uses recorded action time, including imported replay. Some actions leave the issue in the same state.",
    sql: `SELECT left(authored, 7) AS month, action, count(*) AS actions,
       count(*) FILTER (WHERE from_state = to_state) AS same_state
FROM transitions WHERE authored IS NOT NULL
GROUP BY ALL ORDER BY month DESC, actions DESC`,
  },
  {
    name: "page_history",
    title: "Page revision history",
    description:
      "Which pages changed most? Source numbers include gaps. Confirmed counts include the import snapshot. Stoke versions include maintenance. Pending revisions have not been checked.",
    sql: `WITH inventory AS (
  SELECT target, max(CAST(source_version AS INTEGER)) AS source_version,
    count(edited) AS confirmed, count(*) FILTER (WHERE availability='missing') AS unavailable,
    max(CAST(source_version AS INTEGER))-count(*) AS pending,
    min(CAST(source_version AS INTEGER)) FILTER (WHERE edited IS NOT NULL) AS earliest_version,
    min(edited) AS first_known, max(edited) AS latest_known
  FROM source_revisions GROUP BY target
), revisions AS (
  SELECT page_id, count(*) AS stoke_versions, count(DISTINCT published) AS publication_dates
  FROM page_versions GROUP BY page_id
)
SELECT p.title, s.space_key AS space, i.source_version, i.confirmed, i.unavailable, i.pending,
       i.earliest_version, r.stoke_versions, r.publication_dates, i.first_known, i.latest_known,
       'Composition/'||p.id AS target
FROM pages p JOIN revisions r ON r.page_id=p.id
LEFT JOIN inventory i ON i.target='Composition/'||p.id
LEFT JOIN spaces s ON p.space='Group/'||s.id
WHERE p.page_type='wiki-page'
ORDER BY confirmed DESC NULLS LAST, stoke_versions DESC, target`,
  },
  {
    name: "page_editing",
    title: "Page editing by month",
    description:
      "Recorded publication dates by work group. Counts each confirmed Confluence revision once and later Stoke publications once per page and timestamp. Earlier coverage varies as history is recovered.",
    sql: `WITH publications AS (
  SELECT target, edited AS stamp, 'Confluence' AS origin FROM source_revisions WHERE edited IS NOT NULL
  UNION ALL
  SELECT DISTINCT 'Composition/'||v.page_id, v.published, 'Stoke'
  FROM page_versions v LEFT JOIN source_revisions r
    ON r.target='Composition/'||v.page_id AND r.availability='snapshot'
  WHERE v.published IS NOT NULL AND (r.target IS NULL OR CAST(v.published AS TIMESTAMPTZ)>CAST(r.edited AS TIMESTAMPTZ))
)
SELECT left(stamp,7) AS month, s.space_key AS space, origin,
       count(*) AS publications, count(DISTINCT target) AS pages_edited,
       count(*)-count(DISTINCT target) AS repeat_edits
FROM publications a JOIN pages p ON a.target='Composition/'||p.id
LEFT JOIN spaces s ON p.space='Group/'||s.id
WHERE p.page_type='wiki-page'
GROUP BY ALL ORDER BY month DESC, publications DESC, space`,
  },
  {
    name: "page_activity",
    title: "Page discussions",
    description: "Published pages with the most discussion entries and dates of recent activity.",
    sql: `SELECT p.title, s.space_key AS space, count(*) AS comments, max(c.sent) AS latest
FROM pages p JOIN comments c ON c.about = 'Composition/' || p.id
LEFT JOIN spaces s ON p.space = 'Group/' || s.id
GROUP BY p.id,p.title,s.space_key ORDER BY comments DESC`,
  },
  {
    name: "time_to_resolution",
    title: "Time to first resolution",
    description:
      "Median calendar days from creation to the first recorded change or no-change decision. Excludes unresolved issues and inverted dates. Grouped by year opened.",
    sql: `WITH decisions AS (
  SELECT issue, min(try_cast(authored AS TIMESTAMPTZ)) AS decision
  FROM transitions WHERE action IN ('resolve-change', 'resolve-no-change')
  GROUP BY issue
), elapsed AS (
  SELECT left(i.created,4) AS opened, date_diff('day',try_cast(i.created AS TIMESTAMPTZ),d.decision) AS days
  FROM issues i JOIN decisions d ON d.issue = 'Task/' || i.id
)
SELECT opened, count(*) AS resolved, median(days) AS median_days
FROM elapsed WHERE days >= 0 GROUP BY opened ORDER BY opened DESC`,
  },
  {
    name: "vote_activity",
    title: "Workgroup voting by month",
    description: "Counts issues with recorded vote tallies. A single motion can decide multiple issues.",
    sql: `SELECT left(coalesce(vote_date,authored),7) AS month,
       count(DISTINCT issue) AS issues_voted_on, count(*) AS tallies,
       count(*) FILTER (WHERE try_cast(votes_against AS INTEGER) > 0) AS contested
FROM issue_votes GROUP BY ALL ORDER BY month DESC`,
  },
  {
    name: "ballot_activity",
    title: "Ballot links over time",
    description:
      "Changes to Jira ballot links, grouped by recorded month. These are neither vote counts nor evidence of a current ballot.",
    sql: `SELECT left(recorded,7) AS month,
       count(*) FILTER (WHERE action = 'add') AS links_added,
       count(*) FILTER (WHERE action = 'remove') AS links_removed,
       count(DISTINCT issue) AS issues
FROM ballot_links GROUP BY ALL ORDER BY month DESC`,
  },
  {
    name: "specifications",
    title: "Issues by specification",
    description: "Current issues with a specification value. Each issue counts once per distinct specification.",
    sql: `SELECT field_value AS specification, count(DISTINCT issue_id) AS issues
FROM issue_fields WHERE field_key = 'specification' AND field_value IS NOT NULL
GROUP BY field_value ORDER BY issues DESC`,
  },
  {
    name: "readership",
    title: "Readership by month",
    description: "Monthly opens of pages and issues, broken down by data source.",
    sql: `WITH totals AS (
  SELECT left(recorded,7) AS month, split_part(target,'/',1) AS resource,
         count(*) AS seeded_views, 0 AS observed_views
  FROM activity WHERE action = 'R' GROUP BY ALL
  UNION ALL
  SELECT left(hour,7), split_part(target,'/',1), 0, sum(CAST(views AS BIGINT))
  FROM view_counts GROUP BY ALL
)
SELECT month, resource, sum(seeded_views + observed_views) AS views,
       sum(observed_views) AS observed_views, sum(seeded_views) AS seeded_views
FROM totals GROUP BY ALL ORDER BY month DESC, resource`,
  },
  {
    name: "activity_history",
    title: "Activity history",
    description: "Explore changes and views in time order. Select a target to see its history.",
    sql: `SELECT recorded, event_kind, scenario, actor, target, version, evidence,
       CASE WHEN action='R' THEN 1 ELSE 0 END AS views
FROM activity
UNION ALL
SELECT hour, 'views', 'observed', NULL, target, NULL, NULL, sum(CAST(views AS BIGINT))
FROM view_counts GROUP BY hour, target
ORDER BY recorded DESC, target`,
  },
];
