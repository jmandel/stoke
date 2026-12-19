import { owners, ownerTables } from "./responsibility";
import { schema } from "./presets";
// All dashboard inputs are raw snapshot views. No dependence on SQL-run,
// saved reports, local time or a secondary analytics API.
export const dashboards = {
  agenda: "Meeting preparation",
  flow: "Decision flow",
  delivery: "Changes to apply",
} as const;
export type Dashboard = keyof typeof dashboards;
export const tables = (community = true) => [...ownerTables(community), "transitions", "comments", "trackers"];
export const literal = (s: string) => "'" + s.replaceAll("'", "''") + "'";
const open = "('submitted','triaged','waiting-for-input')";
export const allGroups = "All work groups";
export const defaultGroup = "FHIR Infrastructure";
export const baseSQL = (community = true) => `WITH fields AS (
 SELECT issue_id,
   string_agg(field_value, ', ') FILTER (WHERE field_key='specification') AS spec,
   string_agg(field_value, ', ') FILTER (WHERE field_key='scheduling') AS scheduling,
   string_agg(field_value, ', ') FILTER (WHERE field_key='appliedforversion') AS target_version,
   max(field_value) FILTER (WHERE field_key='changeimpact') AS impact
 FROM (SELECT issue_id, field_key, field_value FROM issue_fields
 WHERE field_key IN ('specification','scheduling','appliedforversion','changeimpact')
 ORDER BY field_value) GROUP BY issue_id
)
SELECT i.id, i.issue_key, i.title, i.state, i.issue_type, i.created, i.assignee,
       i.resolution, i.in_person_requested, i.disposition_text_present, i.vote_date,
       coalesce(o.team,'No work group') AS wg,
       coalesce(f.spec,'No specification') AS spec, f.scheduling, f.target_version, f.impact
FROM issues i JOIN trackers t ON i.tracker='Basic/'||t.id
LEFT JOIN fields f ON f.issue_id=i.id
JOIN (
${owners(community)}
) o ON o.issue_id=i.id
WHERE t.tracker_key='FHIR'`;

export function reportSQL(kind: Dashboard, snapshot: string, group: string, spec: string) {
  const asOf = `DATE '${new Date(snapshot).toISOString().slice(0, 10)}'`;
  const scope = `WITH cohort AS (
 SELECT * FROM feedback
 WHERE ${group === allGroups ? "true" : "wg=" + literal(group)}${spec ? " AND spec=" + literal(spec) : ""}
)`;
  // Count crossings of the three open states. Internal moves and proposals
  // cannot change queue size. Use authoredOn for openings, even without a QR.
  if (kind === "flow")
    return (
      scope +
      `, movements AS (
 SELECT id, try_cast(created AS TIMESTAMP) AS ts, 'Opened' AS kind, 'create' AS action FROM cohort
 UNION ALL
 SELECT i.id, try_cast(t.authored AS TIMESTAMP),
    CASE WHEN t.to_state IN ${open} THEN 'Returned'
         WHEN t.action IN ('resolve-change','resolve-no-change','auto-approve','will-fix','reject-fix','answer-question','acknowledge-comment') THEN 'Decided'
         ELSE 'Other exit' END, t.action
 FROM transitions t JOIN cohort i ON t.issue='Task/'||i.id
 WHERE t.from_state IS NOT NULL AND t.to_state IS NOT NULL
   AND (t.from_state IN ${open}) <> (t.to_state IN ${open})
)
SELECT i.issue_key, i.title, i.spec, i.wg, i.state, m.kind, m.action,
       strftime(m.ts,'%Y-%m-%d') AS event_day,
       floor(date_diff('day',${asOf}-84, (m.ts)::DATE)/7)::INTEGER AS week
FROM movements m JOIN cohort i ON m.id=i.id
WHERE (m.ts)::DATE >= ${asOf}-84 AND (m.ts)::DATE < ${asOf}
ORDER BY m.ts DESC,i.issue_key`
    );
  const delivery = kind === "delivery";
  return (
    scope +
    `, active AS (
 SELECT * FROM cohort WHERE state ${delivery ? "= 'resolved-change-required'" : "IN " + open}
), clocks AS (
 SELECT i.id, max(try_cast(t.authored AS TIMESTAMP)) FILTER (
   WHERE t.to_state=i.state AND t.from_state IS DISTINCT FROM t.to_state) AS entered,
   max(try_cast(t.authored AS TIMESTAMP)) FILTER (WHERE t.action='reopen') AS reopened
 FROM active i JOIN transitions t ON t.issue='Task/'||i.id GROUP BY i.id
), discussion AS (
 SELECT i.id, max(try_cast(c.sent AS TIMESTAMP)) AS last_comment,
   count(*) FILTER (WHERE try_cast(c.sent AS TIMESTAMP)>k.entered) AS comments_since
 FROM active i JOIN comments c ON c.about='Task/'||i.id LEFT JOIN clocks k ON i.id=k.id GROUP BY i.id
)
SELECT i.* EXCLUDE(id,created), strftime(k.entered,'%Y-%m-%d') AS entered,
 date_diff('day',(k.entered)::DATE,${asOf})::INTEGER AS days,
 strftime(d.last_comment,'%Y-%m-%d') AS last_comment,
 coalesce(d.comments_since,0)::INTEGER AS comments_since, k.reopened IS NOT NULL AS reopened,
 ${
   delivery
     ? `CASE WHEN i.assignee IS NULL THEN 'Unassigned' ELSE 'Assigned' END`
     : `CASE WHEN i.state='waiting-for-input' THEN 'Waiting for input'
      WHEN i.resolution IS NOT NULL THEN 'Proposed'
      WHEN i.state='submitted' THEN 'Submitted' ELSE 'Triaged' END`
 } AS kind
FROM active i LEFT JOIN clocks k ON k.id=i.id LEFT JOIN discussion d ON i.id=d.id
ORDER BY days DESC NULLS LAST,i.issue_key`
  );
}
export const standalone = (sql: string, community = true) =>
  "WITH feedback AS (\n" + baseSQL(community) + "\n)\n" + sql.replace(/^WITH /, ", ");

export const kinds = {
  agenda: ["Submitted", "Triaged", "Proposed", "Waiting for input"],
  delivery: ["Assigned", "Unassigned"],
  flow: ["Opened", "Returned", "Decided", "Other exit"],
};
export const chartHelp = {
  flow: "Above zero, issues enter the decision queue. Below zero, they leave it. Each date starts a seven-day UTC week.",
  agenda: "How long have open issues waited in their current state? Proposed dispositions still need a decision.",
  delivery: "How long have changes waited for implementation? Each bar separates assigned and unassigned work.",
};
export function visual(mode: Dashboard, end: string) {
  const frame = { $schema: schema, data: { name: "stoke" }, width: "container" };
  const color = {
    field: "kind",
    type: "nominal",
    legend: { orient: "bottom", columns: 2, title: null, labelLimit: 125 },
    scale: {
      domain: kinds[mode],
      range:
        mode === "flow"
          ? ["#6875df", "#af99ed", "#109c87", "#ed9349"]
          : mode === "delivery"
            ? ["#149b87", "#ed9349"]
            : ["#6875df", "#ad91df", "#109c87", "#ed9349"],
    },
  };
  if (mode !== "flow") {
    const order = ["0–29", "30–89", "90–179", "180+", "Unknown"];
    return {
      ...frame,
      height: 195,
      transform: [
        {
          calculate:
            "!isValid(datum.days) || datum.days < 0 ? 'Unknown' : datum.days < 30 ? '0–29' : datum.days < 90 ? '30–89' : datum.days < 180 ? '90–179' : '180+'",
          as: "age",
        },
      ],
      mark: { type: "bar", height: 24 },
      encoding: {
        y: { field: "age", type: "ordinal", scale: { domain: order }, sort: order, title: null },
        x: {
          aggregate: "count",
          type: "quantitative",
          axis: { tickMinStep: 1, tickCount: 4 },
          title: "Issues by days in state",
        },
        color,
        tooltip: [
          { field: "age", title: "Days" },
          { field: "kind", title: "Status" },
          { aggregate: "count", title: "Issues", type: "quantitative" },
        ],
      },
    };
  }
  const weeks = Array.from({ length: 12 }, (_, i) =>
    new Date(Date.parse(end.slice(0, 10)) - (84 - i * 7) * 86400000).toISOString().slice(0, 10)
  );
  const y = {
    type: "quantitative",
    scale: { nice: false },
    axis: { tickCount: 6, tickMinStep: 1 },
    title: "Queue change",
  };
  return {
    ...frame,
    height: 260,
    transform: [
      { aggregate: [{ op: "count", as: "events" }], groupby: ["week", "kind"] },
      { calculate: JSON.stringify(weeks) + "[datum.week]", as: "start" },
      { calculate: "datum.kind === 'Opened' || datum.kind === 'Returned' ? 1 : -1", as: "direction" },
      { calculate: "datum.events * datum.direction", as: "change" },
      { joinaggregate: [{ op: "sum", field: "events", as: "subtotal" }], groupby: ["week", "direction"] },
      { joinaggregate: [{ op: "max", field: "subtotal", as: "peak" }] },
      { calculate: "-datum.peak", as: "low" },
    ],
    layer: [
      // The two limits keep the zero line centered even when one side dominates.
      {
        mark: { type: "rule", opacity: 0, aria: false },
        encoding: { y: { ...y, field: "peak" }, y2: { field: "low" } },
      },
      {
        mark: { type: "bar" },
        encoding: {
          x: {
            field: "start",
            type: "ordinal",
            scale: { domain: weeks },
            axis: { labelExpr: "slice(datum.label,5)", labelAngle: -55 },
            title: "Week starting · UTC",
          },
          y: { ...y, field: "change", stack: "zero" },
          color,
          tooltip: [
            { field: "start", title: "Week of" },
            { field: "kind", title: "Movement" },
            { field: "events", title: "Events", type: "quantitative" },
          ],
        },
      },
      { mark: { type: "rule", color: "#8996aa", strokeWidth: 1.5 }, encoding: { y: { datum: 0 } } },
    ],
  };
}
