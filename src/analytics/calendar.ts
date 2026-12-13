// A complete year ending yesterday UTC. Zero rows preserve quiet days and hours.
export function activityCalendar(snapshot: string) {
  const end = new Date(snapshot).toISOString().slice(0, 10);
  const weekday = {
    field: "weekday",
    type: "ordinal",
    sort: ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"],
    title: null,
  };
  const total = { field: "events", aggregate: "sum", type: "quantitative", title: "Events" };
  const style = { width: "container", height: 118, mark: { type: "bar", color: "#17856c", tooltip: true } };
  return {
    title: "Workgroup activity calendar",
    help: "Explore a year of issue and page activity by day, weekday and hour in UTC. Excludes views and estimated edit times.",
    sql: `WITH owners AS (
 SELECT 'Task/'||i.id AS target, coalesce(f.wg,s.title) AS wg
 FROM issues i
 LEFT JOIN (SELECT issue_id,min(field_value) AS wg FROM issue_fields
            WHERE field_key='workgroup' GROUP BY issue_id) f ON f.issue_id=i.id
 LEFT JOIN spaces s ON 'Group/'||s.id=i.workgroup AND s.space_key<>'JIRA'
 UNION ALL
 SELECT 'Composition/'||p.id,s.title FROM pages p JOIN spaces s ON 'Group/'||s.id=p.space
), events AS (
 SELECT try_cast(a.recorded AS TIMESTAMPTZ) AS stamp, o.wg
 FROM activity a JOIN owners o ON o.target=a.target
 WHERE a.scenario IN ('source','replay') AND a.event_kind IN
 ('page_publish','page_edit','issue_create','issue_edit','transition','comment')
 AND o.wg IS NOT NULL
), counts AS (
 SELECT wg, stamp::DATE AS d, hour(stamp) AS hr, count(*) AS events FROM events
 WHERE stamp >= DATE '${end}' - 365 AND stamp < DATE '${end}'
 GROUP BY ALL
 UNION ALL
 SELECT NULL, DATE '${end}'-n::INT, (n%24)::INT, 0 FROM range(1,366) t(n)
)
SELECT wg, strftime(d,'%Y-%m-%d') AS day, strftime(d,'%a') AS weekday,
 strftime(date_trunc('week',d),'%Y-%m-%d') AS week, hr AS hour_utc, events
FROM counts ORDER BY day,hour_utc,wg`,
    spec: {
      $schema: "https://vega.github.io/schema/vega-lite/v6.json",
      data: { name: "stoke" },
      params: [
        {
          name: "groupPick",
          value: "FHIR Infrastructure",
          bind: { input: "select", name: "Work group ", options: [] },
        },
      ],
      usermeta: { stoke: { optionsFrom: { groupPick: "wg" } } },
      transform: [{ filter: "datum.wg == null || datum.wg === groupPick" }],
      vconcat: [
        {
          width: "container",
          height: 106,
          title: "Daily activity",
          mark: { type: "rect", cornerRadius: 1 },
          encoding: {
            x: {
              field: "week",
              type: "ordinal",
              title: null,
              axis: {
                orient: "top",
                labelExpr: "utcFormat(toDate(datum.label), '%b')",
                labelAngle: 0,
                labelOverlap: true,
                ticks: false,
                labelSeparation: 14,
                values: monthStarts(end),
              },
            },
            y: weekday,
            color: {
              ...total,
              scale: {
                type: "symlog",
                constant: 3,
                domain: [0, 400],
                clamp: true,
                range: ["#e2e8ef", "#88dabe", "#179576", "#075143"],
                zero: true,
              },
              legend: {
                orient: "bottom",
                gradientLength: 175,
                values: [0, 5, 25, 100, 400],
                labelExpr: "datum.value === 400 ? '400+' : datum.label",
                title: "Events per day",
              },
            },
            tooltip: [{ field: "day", type: "ordinal", title: "Date" }, total],
          },
        },
        { ...style, title: "By weekday", encoding: { x: { ...weekday, axis: { labelAngle: 0 } }, y: total } },
        {
          ...style,
          title: "By hour · UTC",
          encoding: {
            x: { field: "hour_utc", type: "ordinal", title: null, axis: { labelAngle: 0, labelOverlap: true } },
            y: total,
          },
        },
      ],
      resolve: { scale: { x: "independent", y: "independent" } },
    },
  };
}
function monthStarts(end: string) {
  const days = [];
  for (let i = 365; i > 0; i--) {
    const d = new Date(Date.parse(end) - i * 86400000);
    if (d.getUTCDay() === 1 && d.getUTCDate() <= 7) days.push(d.toISOString().slice(0, 10));
  }
  return days;
}
