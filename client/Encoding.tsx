import React from "react";
import { schema } from "../src/analytics/presets";
type Row = Record<string, unknown>;
const marks = ["bar", "line", "area", "point", "rect", "tick", "circle", "rule"];
const types = ["nominal", "ordinal", "quantitative", "temporal"];
const channels = ["x", "y", "color", "size"];
function infer(rows: Row[], key: string) {
  const v = rows.find((r) => r[key] != null)?.[key];
  if (typeof v === "number") return "quantitative";
  if (typeof v === "string" && /^\d{4}-\d\d-\d\d(T|$)/.test(v)) return "temporal";
  return "nominal";
}
export function starter(rows: Row[]) {
  const keys = Object.keys(rows[0] || {});
  const x = keys[0],
    y = keys.slice(1).find((k) => infer(rows, k) === "quantitative") || keys[1];
  if (rows.length > 100 || !y)
    return {
      $schema: schema,
      data: { name: "stoke" },
      width: "container",
      height: 240,
      transform: [
        { aggregate: [{ op: "count", as: "row_count" }], groupby: [x] },
        { window: [{ op: "row_number", as: "rank" }], sort: [{ field: "row_count", order: "descending" }] },
        { filter: "datum.rank <= 15" },
      ],
      mark: { type: "bar", tooltip: true },
      encoding: {
        y: { field: x, type: "nominal", sort: "-x", axis: { labelLimit: 110 } },
        x: { field: "row_count", type: "quantitative", title: "Rows · top 15" },
      },
    };
  return {
    $schema: schema,
    data: { name: "stoke" },
    width: "container",
    height: 280,
    mark: { type: "bar", tooltip: { content: "data" } },
    encoding: {
      ...(x ? { x: { field: x, type: infer(rows, x) } } : {}),
      ...(y ? { y: { field: y, type: infer(rows, y) } } : {}),
    },
  };
}
export function Encoding({
  rows,
  source,
  change,
  disabled,
}: {
  rows: Row[];
  source: string;
  change: (s: any) => void;
  disabled: boolean;
}) {
  let s: any;
  try {
    s = JSON.parse(source);
  } catch {}
  const mark = typeof s?.mark === "string" ? s.mark : s?.mark?.type;
  if (!rows.length) return null;
  if (
    !mark ||
    !s.encoding ||
    s.layer ||
    s.facet ||
    s.vconcat ||
    s.hconcat ||
    (s.transform && !s.transform.every((t: any) => t?.filter)) ||
    s.repeat ||
    s.concat ||
    s.encoding.y?.aggregate
  )
    return null;
  const keys = Object.keys(rows[0]);
  function update(channel: string, field: string, type: string) {
    const encoding = { ...s.encoding };
    if (!field) delete encoding[channel];
    else if (encoding[channel]?.field === field) encoding[channel] = { ...encoding[channel], type };
    else encoding[channel] = { field, type };
    change({ ...s, encoding });
  }
  return (
    <details className="ac-fields">
      <summary>
        Fields · {mark} · {s.encoding.x?.field ?? s.encoding.x?.aggregate} × {s.encoding.y?.field ?? s.encoding.y?.aggregate}
      </summary>
      <fieldset className="ac-map" disabled={disabled}>
        <legend>Map SQL columns to Vega-Lite</legend>
        <label>
          Mark
          <select
            value={mark}
            onChange={(e) =>
              change({
                ...s,
                mark: { ...(typeof s.mark === "object" ? s.mark : {}), type: e.target.value, point: undefined },
              })
            }
          >
            {[...new Set([...marks, mark])].map((m) => (
              <option key={m}>{m}</option>
            ))}
          </select>
        </label>
        {channels.map((c) => {
          const cur = s.encoding[c],
            field = cur?.field || "";
          const label = c[0].toUpperCase() + c.slice(1);
          return (
            <div key={c}>
              <label>
                {label}
                <select
                  aria-label={label}
                  value={field}
                  onChange={(e) => update(c, e.target.value, infer(rows, e.target.value))}
                >
                  <option value="">None</option>
                  {field && !keys.includes(field) && <option value={field}>{field} (derived)</option>}
                  {keys.map((k) => (
                    <option key={k}>{k}</option>
                  ))}
                </select>
              </label>
              <select
                aria-label={label + " type"}
                disabled={!field}
                value={field ? cur?.type || infer(rows, field) : ""}
                onChange={(e) => update(c, field, e.target.value)}
              >
                {!field && <option value="">—</option>}
                {types.map((t) => (
                  <option key={t}>{t}</option>
                ))}
              </select>
            </div>
          );
        })}
      </fieldset>
    </details>
  );
}
