import { owners, ownerTables } from "./responsibility";
import { ballotCalendar, queueAge } from "./stories";
import { activityCalendar } from "./calendar";
export const schema = "https://vega.github.io/schema/vega-lite/v6.json";
const root = { $schema: schema, data: { name: "stoke" } };
const colors = ["#6875df", "#149b87"];
const xMonth = {
  field: "month",
  type: "temporal",
  scale: { type: "utc" },
  title: null,
  axis: { format: "%b %y", tickCount: 6 },
};
export function presets(name: string, snapshot?: string, community = true) {
  const items: { title: string; help: string; sql: string; spec: any }[] = [];
  if (name === "activity" && snapshot) items.push(activityCalendar(snapshot, community));
  if (name === "page_editing") {
    items.push({
      title: "Editing calendar",
      help: "Select a space to see its publications over 30 months. Missing history can lower counts.",
      sql: `WITH counts AS (
 SELECT space,month,CAST(sum(publications) AS DOUBLE) AS edits
 FROM page_editing WHERE space IS NOT NULL AND month IS NOT NULL
 GROUP BY space,month
), recent AS (
 SELECT * FROM counts WHERE month IN (SELECT DISTINCT month FROM counts ORDER BY month DESC LIMIT 30)
)
SELECT groups.space, dates.month || '-01' AS month, coalesce(c.edits,0) AS edits
FROM (SELECT DISTINCT month FROM recent) dates
CROSS JOIN (SELECT space FROM recent GROUP BY space ORDER BY sum(edits) DESC,space LIMIT 14) groups
LEFT JOIN recent c ON c.space=groups.space AND c.month=dates.month
ORDER BY dates.month,groups.space`,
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
                axis: {
                  format: "%b %y",
                  labelAngle: -60,
                  labelExpr: "utcmonth(toDate(datum.value)) % 3 === 0 ? datum.label : ''",
                },
              },
              y: { field: "space", type: "nominal", sort: "-color", title: null },
              color: {
                field: "edits",
                type: "quantitative",
                scale: { type: "sqrt", scheme: "viridis", zero: true },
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
  if (name === "issues")
    items.push({
      title: "Proposals in the FHIR queue",
      help: "Each point is a responsible work group with at least ten open issues. Brush a range to see the largest proposal queues below. Waiting for input is open but excluded from proposals.",
      sql: `WITH groups AS (
${owners(community)}
), queues AS (
 SELECT team, count(*) AS pending,
 count(*) FILTER (WHERE state <> 'waiting-for-input' AND resolution IS NOT NULL) AS proposals
 FROM issues i JOIN groups g ON g.issue_id=i.id
 JOIN trackers t ON i.tracker='Basic/'||t.id
 WHERE t.tracker_key='FHIR' AND state IN ('submitted','triaged','waiting-for-input') AND team IS NOT NULL
 GROUP BY team HAVING count(*) >= 10
)
SELECT *,proposals/pending AS share FROM queues ORDER BY proposals DESC,team`,
      spec: {
        ...root,
        vconcat: [
          {
            width: "container",
            height: 225,
            params: [{ name: "brush", select: "interval" }],
            mark: { type: "circle", size: 100, opacity: 0.85 },
            encoding: {
              x: {
                field: "pending",
                type: "quantitative",
                title: "Open issues · log scale",
                scale: { type: "log", nice: false, padding: 8 },
                axis: { values: [10, 20, 50, 100, 200, 500, 1000], labelOverlap: true },
              },
              y: {
                field: "share",
                type: "quantitative",
                title: "With proposals",
                axis: { format: ".0%", labelLimit: 105 },
              },
              color: { condition: { param: "brush", value: colors[0] }, value: "#9298a6" },
              tooltip: [
                { field: "team", title: "Group" },
                { field: "pending", title: "Open" },
                { field: "proposals", title: "Proposed" },
                { field: "share", type: "quantitative", title: "Share", format: ".1%" },
              ],
            },
          },
          {
            width: "container",
            height: 220,
            transform: [
              { filter: { param: "brush" } },
              {
                window: [{ op: "row_number", as: "rank" }],
                sort: [
                  { field: "proposals", order: "descending" },
                  { field: "team", order: "ascending" },
                ],
              },
              { filter: "datum.rank<=8" },
            ],
            mark: { type: "bar", color: colors[1], tooltip: { content: "data" }, height: 16 },
            encoding: {
              y: {
                field: "team",
                type: "nominal",
                sort: { field: "rank", order: "ascending" },
                axis: { labelLimit: 115 },
                title: null,
              },
              x: {
                field: "proposals",
                type: "quantitative",
                title: "Proposals · top eight",
                axis: { tickCount: 4, tickMinStep: 1 },
              },
            },
          },
        ],
      },
    });
  if (name === "vote_activity") {
    const year = { field: "year", type: "ordinal", title: null, axis: { labelAngle: -55 } };
    const tooltip = [
      { field: "year", title: "Year" },
      { field: "tallies", title: "Recorded tallies" },
      { field: "contested", title: "With opposition" },
      { field: "share", type: "quantitative", format: ".2%", title: "Share" },
    ];
    items.push({
      title: "Opposition in recorded votes",
      help: "How often did a tally include votes against? Compare the share with the volume recorded each year. One motion can cover several issues. Tallies can be sparse in early years. The latest year may be incomplete.",
      sql: `SELECT left(month,4) AS year,sum(tallies) AS tallies,sum(contested) AS contested,
       sum(contested)/sum(tallies) AS share
FROM vote_activity WHERE tallies>0 AND try_cast(month||'-01' AS DATE) IS NOT NULL
GROUP BY year ORDER BY year`,
      spec: {
        ...root,
        vconcat: [
          {
            width: "container",
            height: 175,
            mark: { type: "line", point: { filled: true, size: 66, color: "#df8353" }, color: "#df8353" },
            encoding: {
              x: { ...year, axis: null },
              y: {
                field: "share",
                type: "quantitative",
                title: "With opposition",
                axis: { format: ".1%", tickCount: 5 },
              },
              tooltip,
            },
          },
          {
            width: "container",
            height: 130,
            mark: { type: "bar", color: colors[0] },
            encoding: {
              x: year,
              y: {
                field: "tallies",
                type: "quantitative",
                title: "Tallies",
                axis: { tickCount: 4, format: ",d" },
              },
              tooltip,
            },
          },
        ],
        resolve: { scale: { x: "shared", y: "independent" } },
      },
    });
  }
  if (name === "ballot_links") items.push(ballotCalendar());
  if (name === "issues" && snapshot) items.push(queueAge(snapshot, community));
  return items;
}
import { reports } from "./reports";
const builtins = (community: boolean) => ["page_editing", "issues", "vote_activity"].map((name) => ({
  ...presets(name, undefined, community)[0],
  name,
  path: "/analytics?" + (name === "issues" ? "view" : "report") + "=" + name + "#chart=1",
  inputs: name === "issues" ? [...ownerTables(community), "trackers"] : [name],
}));
export function reportSpec(name: string) {
  if (name !== "time_to_resolution") return {};
  return {
    ...root,
    width: "container",
    height: 250,
    transform: [{ filter: "toNumber(datum.opened) >= 2020" }],
    mark: {
      type: "line",
      point: { filled: true, size: 62, color: colors[0] },
      color: colors[0],
      tooltip: { content: "data" },
    },
    encoding: {
      x: { field: "opened", type: "ordinal", title: "Year opened", axis: { labelAngle: -50 } },
      y: {
        field: "median_days",
        type: "quantitative",
        title: "Median days to first resolution",
        axis: { tickMinStep: 1 },
      },
    },
  };
}
const resolution = reports.find((r) => r.name === "time_to_resolution")!;
export const chartExamples = (snapshot: string, community = true) => [
  {
    ...activityCalendar(snapshot, community),
    path: "/analytics?report=activity#chart=1",
    name: "activity",
    inputs: ["activity", ...ownerTables(community), "pages"],
  },
  { ...ballotCalendar(), path: "/analytics?view=ballot_links#chart=1", name:"ballot_links",inputs:["ballot_links"] },
  { ...queueAge(snapshot, community), path: "/analytics?view=issues#chart=2", name:"issues",inputs:[...ownerTables(community), "trackers"] },
  ...builtins(community),
  {
    ...resolution,
    help: "Compare median days to a first decision by year opened. Unresolved issues are excluded, so recent years favor faster decisions.",
    path: "/analytics?report=time_to_resolution",
    spec: reportSpec(resolution.name),
    inputs: ["issues", "transitions"],
  },
];
