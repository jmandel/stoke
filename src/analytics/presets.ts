import { activityCalendar } from "./calendar";
export const schema = "https://vega.github.io/schema/vega-lite/v6.json";
const root = { $schema: schema, data: { name: "stoke" } };
const colors = ["#6667dc", "#15a796", "#e4893c", "#cc5781", "#538ed0", "#9b70cf"];
const xMonth = { field: "month", type: "temporal", title: null, axis: { format: "%b %y", tickCount: 6 } };
export function presets(name: string, fields: string[], snapshot?: string) {
  const items: { title: string; help: string; sql: string; spec: any }[] = [];
  if (name === "activity" && snapshot) items.push(activityCalendar(snapshot));
  if (name === "page_editing") {
    items.push({
      title: "Editing calendar",
      help: "Select a work group to isolate its monthly activity below. Double-click to clear.",
      sql: `WITH counts AS (
  SELECT space, month, CAST(sum(publications) AS DOUBLE) AS edits
  FROM page_editing WHERE space IS NOT NULL
  GROUP BY space, month
)
SELECT space, month || '-01' AS month, edits
FROM counts
WHERE month IN (SELECT DISTINCT month FROM counts ORDER BY month DESC LIMIT 30)
AND space IN (SELECT space FROM counts GROUP BY space ORDER BY sum(edits) DESC LIMIT 14)`,
      spec: {
        ...root,
        vconcat: [
          {
            width: "container",
            height: 260,
            params: [{ name: "groupPick", select: { type: "point", fields: ["space"] } }],
            mark: { type: "rect", cornerRadius: 2 },
            encoding: {
              x: {
                field: "month",
                timeUnit: "utcyearmonth",
                type: "ordinal",
                title: null,
                axis: { format: "%b %y", labelAngle: -50, labelOverlap: true },
              },
              y: { field: "space", type: "nominal", sort: "-color", title: null },
              color: {
                field: "edits",
                type: "quantitative",
                scale: { type: "sqrt", scheme: "viridis" },
                legend: { orient: "top", title: "Publications", gradientLength: 110 },
              },
              opacity: { condition: { param: "groupPick", value: 1 }, value: 0.24 },
              tooltip: [{ field: "space" }, { field: "month" }, { field: "edits", format: "," }],
            },
          },
          {
            width: "container",
            height: 110,
            transform: [{ filter: { param: "groupPick" } }],
            mark: {
              type: "area",
              color: colors[0],
              opacity: 0.35,
              line: { color: colors[0] },
              point: true,
              tooltip: true,
            },
            encoding: {
              x: xMonth,
              y: { aggregate: "sum", field: "edits", type: "quantitative", title: "Publications" },
            },
          },
        ],
        resolve: { scale: { x: "independent" } },
      },
    });
  }
  if (name === "issues") {
    items.push({
      title: "Issue landscape",
      help: "Drag across the bubbles to compare selected work groups by issue type below. Double-click to clear.",
      sql: `SELECT replace(workgroup,'Group/','') AS team, issue_type,
  count(*) AS issues, count(DISTINCT assignee) AS assignees,
  count(DISTINCT state) AS states
FROM issues WHERE workgroup IS NOT NULL AND issue_type IS NOT NULL
GROUP BY team, issue_type HAVING count(*) >= 10`,
      spec: {
        ...root,
        vconcat: [
          {
            width: "container",
            height: 255,
            params: [{ name: "brush", select: "interval" }],
            mark: { type: "circle", opacity: 0.8, tooltip: true },
            encoding: {
              x: {
                field: "issues",
                type: "quantitative",
                scale: { type: "log" },
                axis: { values: [10, 100, 1000, 10000, 100000], format: "~s" },
                title: "Issues · log scale",
              },
              y: { field: "assignees", type: "quantitative", title: "Distinct assignees" },
              size: { field: "states", type: "quantitative", scale: { range: [40, 640] }, legend: null },
              color: {
                condition: {
                  param: "brush",
                  field: "issue_type",
                  type: "nominal",
                  scale: { range: colors },
                  legend: null,
                },
                value: "#9298a6",
              },
              tooltip: [
                { field: "team" },
                { field: "issue_type" },
                { field: "issues" },
                { field: "assignees" },
                { field: "states" },
              ],
            },
          },
          {
            width: "container",
            height: 150,
            transform: [{ filter: { param: "brush" } }],
            mark: { type: "bar", tooltip: true },
            encoding: {
              y: { field: "issue_type", type: "nominal", title: null, sort: "-x", axis: { labelLimit: 83 } },
              x: { field: "issues", aggregate: "sum", type: "quantitative", title: "Issues in selection" },
              color: { field: "issue_type", type: "nominal", scale: { range: colors }, legend: null },
            },
          },
        ],
      },
    });
  }
  if (name === "page_history") {
    items.push({
      title: "Revision distribution",
      help: "Compare the distribution of original page version numbers in the largest spaces. Outliers are hidden.",
      sql: `SELECT space, source_version FROM page_history
WHERE space IN (SELECT space FROM page_history GROUP BY space ORDER BY count(*) DESC LIMIT 12)
AND source_version IS NOT NULL`,
      spec: {
        ...root,
        width: "container",
        height: 320,
        mark: { type: "boxplot", outliers: false, size: 15, color: colors[0] },
        encoding: {
          y: { field: "space", type: "nominal", title: null },
          x: { field: "source_version", type: "quantitative", title: "Original version number" },
        },
      },
    });
  }
  if (name === "vote_activity")
    items.push({
      title: "Voting patterns",
      help: "Each point is a month. Select a range of tally volumes to see when contested decisions clustered. A motion can cover several issues.",
      sql: `SELECT month || '-01' AS month, tallies, issues_voted_on, contested,
  round(100.0 * contested / nullif(tallies, 0), 1) AS pct
FROM vote_activity WHERE tallies > 0 AND try_cast(month || '-01' AS DATE) IS NOT NULL`,
      spec: {
        ...root,
        vconcat: [
          {
            width: "container",
            height: 220,
            params: [{ name: "picked", select: { type: "interval", encodings: ["x"] } }],
            mark: { type: "circle", size: 80, tooltip: true },
            encoding: {
              x: { field: "tallies", type: "quantitative", title: "Recorded tallies" },
              y: { field: "pct", type: "quantitative", title: "With opposition (%)" },
              color: { condition: { param: "picked", value: colors[0] }, value: "#a5afc2" },
              tooltip: [
                { field: "month" },
                { field: "tallies" },
                { field: "issues_voted_on" },
                { field: "contested" },
                { field: "pct" },
              ],
            },
          },
          {
            width: "container",
            height: 120,
            transform: [{ filter: { param: "picked" } }],
            mark: { type: "tick", thickness: 3, size: 14, tooltip: true, color: colors[3] },
            encoding: { x: xMonth, y: { field: "contested", type: "quantitative", title: "Contested" } },
          },
        ],
      },
    });
  if (!fields.length) return items;
  const dims = [
    "state",
    "space",
    "workgroup",
    "tracker",
    "issue_type",
    "event_kind",
    "resource",
    "action",
    "type",
    "status",
    "label",
    "role",
    "page_type",
    "priority",
    "availability",
    "target",
    ...fields,
  ].filter((f, i, a) => fields.includes(f) && a.indexOf(f) === i);
  const a = dims[0],
    b = dims[1];
  if (b)
    items.push({
      title: "Category matrix",
      help: "Circle area shows row count. Point at a cell to inspect its categories.",
      sql: `WITH pairs AS (
 SELECT "${a}" AS category, "${b}" AS series, count(*) AS n
 FROM "${name}" WHERE "${a}" IS NOT NULL AND "${b}" IS NOT NULL
 GROUP BY 1,2
)
SELECT * FROM pairs
WHERE category IN (SELECT category FROM pairs GROUP BY 1 ORDER BY sum(n) DESC LIMIT 14)
AND series IN (SELECT series FROM pairs GROUP BY 1 ORDER BY sum(n) DESC LIMIT 10)`,
      spec: {
        ...root,
        width: "container",
        height: 300,
        mark: { type: "circle", tooltip: true, color: colors[1] },
        encoding: {
          x: { field: "series", type: "nominal", axis: { labelLimit: 95, labelAngle: -45 }, title: b },
          y: { field: "category", type: "nominal", title: a, axis: { labelLimit: 95 } },
          size: {
            field: "n",
            type: "quantitative",
            scale: { range: [24, 400] },
            legend: { orient: "top", title: "Rows" },
          },
        },
      },
    });
  items.push({
    title: "Ranked categories",
    help: "Edit the query or the Vega-Lite specification to make this your own.",
    sql: `SELECT "${a}" AS category, count(*) AS n FROM "${name}"
WHERE "${a}" IS NOT NULL GROUP BY 1 ORDER BY n DESC LIMIT 15`,
    spec: {
      ...root,
      width: "container",
      height: 300,
      mark: { type: "bar", cornerRadiusEnd: 4, tooltip: true, color: colors[0] },
      encoding: {
        y: { field: "category", type: "nominal", sort: "-x", title: a, axis: { labelLimit: 95 } },
        x: { field: "n", type: "quantitative", title: "Rows" },
      },
    },
  });
  return items;
}

import { reports } from "./reports";
const builtins = ["page_editing", "issues", "page_history", "vote_activity"].map((name) => {
  const item = presets(name, [])[0];
  return {
    ...item,
    name,
    path: "/analytics?" + (name === "issues" ? "view" : "report") + "=" + name + "#chart=1",
  };
});

// The initial chart for a report uses its original SQL, including any joins.
export function reportSpec(name: string) {
  const frame = { ...root, width: "container", height: 270 };
  if (name === "time_to_resolution")
    return {
      ...frame,
      mark: { type: "line", point: true, tooltip: { content: "data" } },
      encoding: {
        x: { field: "opened", type: "ordinal", title: "Year opened", axis: { labelAngle: -40 } },
        y: { field: "median_days", type: "quantitative", title: "Median days to first resolution" },
      },
    };
  if (name === "readership")
    return {
      ...frame,
      mark: { type: "bar", tooltip: true },
      encoding: {
        x: { field: "month", type: "ordinal", axis: { labelOverlap: true } },
        y: { field: "views", type: "quantitative" },
        color: { field: "resource", type: "nominal", legend: { orient: "bottom" } },
      },
    };
  return {};
}

export const chartExamples = (snapshot: string) => [
  {
    ...activityCalendar(snapshot),
    path: "/analytics?view=activity#chart=1",
    name: "activity",
    inputs: ["activity", "issues", "issue_fields", "pages", "spaces"],
  },
  ...builtins.map((e) => ({ ...e, inputs: [e.name] })),
  ...reports
    .filter((r) => ["time_to_resolution", "readership"].includes(r.name))
    .map((r) => ({
      ...r,
      help: r.description,
      path: "/analytics?report=" + r.name,
      spec: reportSpec(r.name),
      inputs: r.name === "time_to_resolution" ? ["issues", "transitions"] : ["activity", "view_counts"],
    })),
];
