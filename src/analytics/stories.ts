import { owners } from "./responsibility";
// Both charts keep the slice behind the selected marks in the same result.
// The SQL, editable spec and downloadable recipe describe the entire visual.
const source = {
  $schema: "https://vega.github.io/schema/vega-lite/v6.json",
  data: { name: "stoke" },
};
const total = (field: string, title: string, aggregate = "sum") => ({
  field,
  aggregate,
  title,
  type: "quantitative",
  format: ",",
});

export function ballotCalendar() {
  return {
    title: "Ballot feedback by month",
    help: "Select a month to see daily additions and removals. Blank cells have no recorded changes. One issue can have several ballot links. This tracks link history. Vote totals are separate.",
    sql: `WITH events AS (
 SELECT issue, action, try_cast(left(recorded,10) AS DATE) AS d
 FROM ballot_links WHERE action IN ('add','remove')
), days AS (
 SELECT year(d) AS yr, month(d) AS m, day(d) AS day,
        strftime(d,'%Y-%m') AS period,
        count(*) FILTER (WHERE action='add') AS added,
        count(*) FILTER (WHERE action='remove') AS removed
 FROM events WHERE d IS NOT NULL GROUP BY ALL
), touched AS (
 SELECT strftime(d,'%Y-%m') AS period,count(DISTINCT issue) AS issues
 FROM events WHERE d IS NOT NULL GROUP BY ALL
)
SELECT * FROM days JOIN touched USING (period) ORDER BY period, day`,
    spec: {
      ...source,
      spacing: 24,
      usermeta: { stoke: { story: "feedback" } },
      resolve: { scale: { color: "independent" } },
      vconcat: [
        {
          width: "container",
          height: 234,
          params: [{ name: "period", select: { type: "point", fields: ["period"], toggle: false } }],
          mark: { type: "rect", cornerRadius: 3, cursor: "pointer" },
          encoding: {
            x: {
              field: "m",
              type: "ordinal",
              title: null,
              scale: { domain: [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12] },
              axis: { orient: "top", labelAngle: -45, labelExpr: "monthAbbrevFormat(datum.value - 1)" },
            },
            y: { field: "yr", type: "ordinal", title: null, sort: "descending" },
            color: {
              ...total("added", "Links added"),
              scale: { type: "sqrt", range: ["#c0d8f5", "#6c94eb", "#6556cb", "#a63d73"] },
              legend: { orient: "bottom", gradientLength: 145, format: "~s" },
            },
            stroke: { condition: { param: "period", empty: false, value: "#fd9328" }, value: "transparent" },
            strokeWidth: { value: 2 },
            opacity: { condition: { param: "period", value: 1 }, value: 0.42 },
            tooltip: [
              { field: "period", title: "Month" },
              total("added", "Added"),
              total("removed", "Removed"),
              total("issues", "Distinct issues", "max"),
            ],
          },
        },
        {
          width: "container",
          height: 137,
          title: { text: "Changes by day of month", anchor: "start" },
          transform: [{ filter: { param: "period" } }, { fold: ["added", "removed"], as: ["action", "links"] }],
          mark: { type: "bar", cornerRadiusEnd: 2 },
          encoding: {
            x: {
              field: "day",
              type: "ordinal",
              title: null,
              scale: { domain: Array.from({ length: 31 }, (_, i) => i + 1) },
              axis: { labelAngle: 0, values: [1, 5, 10, 15, 20, 25, 31] },
            },
            y: { ...total("links", "Links"), axis: { format: "~s" } },
            color: {
              field: "action",
              type: "nominal",
              scale: { domain: ["added", "removed"], range: ["#148573", "#e77940"] },
              legend: { title: null, orient: "bottom" },
            },
            tooltip: [
              { field: "day", title: "Day" },
              { field: "action", title: "Action" },
              total("links", "Links"),
            ],
          },
        },
      ],
    },
  };
}

export function queueAge(snapshot: string, community = true) {
  const date = new Date(snapshot).toISOString().slice(0, 10);
  return {
    title: "Age of open FHIR feedback",
    help:
      "Select a work group to see its oldest issues. Showing the 12 groups with the most items at least 1,095 days old. Includes submitted, triaged and waiting for input on " +
      date +
      ". Each issue counts once under its current responsible group.",
    sql: `WITH owners AS (
${owners(community)}
), pending AS (
 SELECT coalesce(team,'Unassigned') AS team, i.issue_key,i.title,
        date_diff('day',try_cast(i.created AS DATE), DATE '${date}') AS days
 FROM issues i LEFT JOIN owners o ON i.id=o.issue_id
 JOIN trackers t ON i.tracker='Basic/'||t.id
 WHERE t.tracker_key='FHIR' AND i.state IN ('submitted','triaged','waiting-for-input')
), ranked AS (
 SELECT team, count(*) AS pending,
        count(*) FILTER (WHERE days >= 1095) AS oldest
 FROM pending GROUP BY team ORDER BY oldest DESC, pending DESC, team LIMIT 12
)
SELECT p.*, CASE WHEN days>=1095 THEN 1 WHEN days>=365 THEN 2 WHEN days>=90 THEN 3 WHEN days>=0 THEN 4 ELSE 5 END AS age_order, r.pending, r.oldest, r.oldest / r.pending AS fraction,
 CASE WHEN days >= 1095 THEN '1,095+'
      WHEN days >= 365 THEN '365–1,094'
      WHEN days >= 90 THEN '90–364'
      WHEN days >= 0 THEN '0–89' ELSE 'Unknown' END AS age_band
FROM pending p JOIN ranked r USING (team) ORDER BY days DESC,issue_key`,
    spec: {
      ...source,
      usermeta: { stoke: { story: "queue" } },
      width: "container",
      height: 320,
      params: [{ name: "queue", select: { type: "point", fields: ["team"], toggle: false } }],
      mark: { type: "bar", cornerRadiusEnd: 2, cursor: "pointer" },
      encoding: {
        y: {
          field: "team",
          type: "nominal",
          title: null,
          sort: { field: "oldest", op: "max", order: "descending" },
          axis: { labelLimit: 116, labelOverlap: false },
        },
        x: {
          aggregate: "count",
          type: "quantitative",
          title: "Issues awaiting a decision",
          axis: { tickCount: 4 },
        },
        color: {
          field: "age_band",
          type: "nominal",
          title: "Age in days",
          scale: {
            domain: ["1,095+", "365–1,094", "90–364", "0–89", "Unknown"],
            range: ["#bf4c38", "#ee9851", "#428d9c", "#9bcac7", "#999"],
          },
          legend: { orient: "bottom", columns: 2, direction: "horizontal" },
        },
        order: { field: "age_order", type: "ordinal" },
        opacity: { condition: { param: "queue", value: 1 }, value: 0.38 },
        tooltip: [
          { field: "team", title: "Work group" },
          { field: "age_band", title: "Days" },
          { aggregate: "count", title: "In this band" },
          total("pending", "Total open", "max"),
          total("oldest", "1,095+ days", "max"),
          { field: "fraction", aggregate: "max", type: "quantitative", title: "1,095+ share", format: ".1%" },
        ],
      },
    },
  };
}
