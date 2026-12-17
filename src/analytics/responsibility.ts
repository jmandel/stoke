// A Community Task without a responsible Organization is unassigned. Only
// legacy issues with issue-space can use a historical workgroup label or
// space. Never attribute an issue through someone's home or related space.
export const hasUnits = (views: { name: string }[]) => views.some(v => v.name === "units");
export const ownerTables = (community: boolean) =>
  ["issues", "issue_fields", "spaces", ...(community ? ["units"] : [])];

// One row per issue. Older immutable snapshots have neither the units view
// nor the responsible_unit column, so omit that join from their SQL.
export const owners = (community = true) => `SELECT i.id AS issue_id,
 CASE ${community ? "WHEN i.responsible_unit IS NOT NULL THEN u.title" : ""}
      WHEN i.workgroup IS NOT NULL THEN coalesce(f.team, CASE WHEN s.space_key <> 'JIRA' THEN s.title END)
 END AS team
FROM issues i
${community ? "LEFT JOIN units u ON i.responsible_unit = 'Organization/' || u.id" : ""}
LEFT JOIN spaces s ON i.workgroup = 'Group/' || s.id
LEFT JOIN (SELECT issue_id, min(field_value) AS team FROM issue_fields
           WHERE field_key='workgroup' GROUP BY issue_id) f ON f.issue_id=i.id`;
