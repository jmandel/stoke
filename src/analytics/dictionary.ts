// The catalog owns the schema. These are editorial groupings and navigation hints.
const domains: Record<string, string[]> = {
  "Issues and decisions": [
    "issues",
    "transitions",
    "issue_votes",
    "issue_fields",
    "issue_labels",
    "issue_links",
    "comments",
    "submitted_pages",
  ],
  "Pages and publishing": [
    "pages",
    "page_versions",
    "page_imports",
    "source_revisions",
    "page_actions",
    "page_properties",
    "page_labels",
    "page_links",
  ],
  "Spaces and workflow configuration": [
    "units",
    "spaces",
    "membership",
    "space_trackers",
    "trackers",
    "workflows",
    "workflow_states",
    "workflow_actions",
    "field_definitions",
  ],
  "Forms and Connectathons": ["forms", "form_spaces", "form_responses", "track_leads", "track_participation"],
  "Minutes and attendance": ["attendance", "attendance_snapshots", "wgm_sessions", "wgm_attendance"],
  "Balloting and Jira history": [
    "ballot_rounds",
    "ballot_feedback",
    "ballot_links",
    "jira_moves",
    "jira_field_changes",
  ],
  "Activity and readership": ["view_counts", "issue_edits"],
};
export function sections<T extends { name: string }>(views: T[]) {
  const all = Object.entries(domains).map(([title, names]) => ({
    title,
    items: views.filter((v) => names.includes(v.name)).sort((a, b) => names.indexOf(a.name) - names.indexOf(b.name)),
  }));
  const more = views.filter((v) => !all.some((d) => d.items.includes(v)));
  return [...all, { title: "Other views", items: more }].filter((d) => d.items.length);
}

type Join = [string, string, string];
const joins: Join[] = [];
function related(left: string, right: string, key: string, id = "id", prefix = "") {
  joins.push([left, right, left + "." + key + " = " + (prefix ? "'" + prefix + "/' || " : "") + right + "." + id]);
}
for (const t of ["issue_labels", "issue_links", "issue_fields", "submitted_pages"]) related(t, "issues", "issue_id");
for (const t of [
  "transitions",
  "issue_edits",
  "issue_votes",
  "form_responses",
  "jira_moves",
  "jira_field_changes",
  "ballot_links",
  "ballot_feedback",
])
  related(t, "issues", "issue", "id", "Task");
for (const t of [
  "page_labels",
  "page_links",
  "page_actions",
  "page_properties",
  "page_versions",
    "page_imports",
  "attendance_snapshots",
])
  related(t, "pages", "page_id");
for (const t of ["comments", "view_counts", "source_revisions"]) {
  const field = t === "comments" ? "about" : "target";
  related(t, "pages", field, "id", "Composition");
  if (t !== "source_revisions") related(t, "issues", field, "id", "Task");
}
related("issues", "units", "responsible_unit", "id", "Organization");
related("issues", "spaces", "workgroup", "id", "Group");
related("issues", "trackers", "tracker", "id", "Basic");
related("issue_votes", "transitions", "transition_id");
for (const t of ["pages", "form_spaces", "wgm_sessions"]) related(t, "spaces", "space", "id", "Group");
for (const t of ["space_trackers", "membership"]) related(t, "spaces", "space_id");
related("space_trackers", "trackers", "tracker", "id", "Basic");
for (const t of ["trackers", "forms", "transitions"]) related(t, "workflows", "workflow", "id", "Basic");
for (const t of ["workflow_states", "workflow_actions"]) related(t, "workflows", "workflow_id");
related("trackers", "field_definitions", "field_set", "field_set_id", "Basic");
related("track_leads", "pages", "track_id");
related("track_participation", "pages", "track", "id", "Composition");
related("form_spaces", "forms", "form_id");
related("wgm_sessions", "forms", "form_id");
related("attendance_snapshots", "attendance", "roll", "roll_id", "QuestionnaireResponse");
related("attendance", "pages", "page", "id", "Composition");
related("ballot_feedback", "ballot_rounds", "round_ref", "round_ref");
joins.push([
  "wgm_attendance",
  "wgm_sessions",
  "wgm_attendance.schedule = wgm_sessions.schedule AND wgm_attendance.session_id = wgm_sessions.session_id",
]);
for (const t of ["form_responses", "transitions", "track_participation"])
  joins.push([t, "forms", t + ".questionnaire = forms.canonical_url || '|' || forms.form_version"]);
export function connections(name: string) {
  return joins.filter(([a, b]) => a === name || b === name).map(([a, b, on]) => ({ table: a === name ? b : a, on }));
}

const dimensions: Record<string, string> = {
  issues: "state, issue_type",
  transitions: "action, from_state, to_state",
  pages: "space, page_type",
  issue_labels: "label",
  issue_links: "relation",
  page_labels: "label",
  page_links: "relation",
  page_actions: "done",
  page_properties: "property_key, property_type",
  comments: "left(sent,7) AS month",
  units: "kind",
  spaces: "space_key",
  space_trackers: "tracker",
  membership: "role",
  trackers: "workflow",
  workflows: "workflow_key",
  workflow_states: "category, task_status",
  workflow_actions: "role",
  field_definitions: "field_type, repeating",
  issue_fields: "field_key",
  submitted_pages: "page",
  page_versions: "page_id",
  page_imports:"grade, linked_image, jira_fallback",
  track_leads: "event",
  track_participation: "track",
  forms: "status, role",
  form_spaces: "space",
  form_responses: "questionnaire, status",
  attendance_snapshots: "page_id",
  attendance: "role, mark",
  wgm_sessions: "schedule",
  wgm_attendance: "schedule, mark",
  jira_moves: "from_state, to_state",
  jira_field_changes: "field_code",
  ballot_links: "action",
  ballot_rounds: "phase",
  ballot_feedback: "round_ref, at_close",
  source_revisions: "availability",
  issue_edits: "actor",
};
export function sampleSql(name: string) {
  if (!/^[a-z][a-z0-9_]*$/.test(name)) throw Error("Invalid view name");
  if (name === "view_counts")
    return "SELECT target, sum(CAST(views AS BIGINT)) AS opens\nFROM view_counts\nGROUP BY target ORDER BY opens DESC LIMIT 15";
  if (name === "issue_votes")
    return "SELECT left(vote_date, 7) AS month, count(*) AS tallies,\n  count(DISTINCT issue) AS issues\nFROM issue_votes WHERE vote_date IS NOT NULL\nGROUP BY month ORDER BY month DESC LIMIT 15";
  if (!Object.hasOwn(dimensions, name)) return 'SELECT * FROM "' + name + '" LIMIT 15';
  return (
    "SELECT " +
    dimensions[name] +
    ', count(*) AS records\nFROM "' +
    name +
    '"\nGROUP BY ALL ORDER BY records DESC LIMIT 15'
  );
}
