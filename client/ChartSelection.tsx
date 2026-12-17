import { chartArgs, replaceFragment } from "./analyticsLinks";
import { Link } from "./workspace";

type Story = "feedback" | "queue";
function fieldValue(raw: string | null, field: string) {
  if (!raw) return "";
  try {
    return JSON.parse(raw)?.[0]?.[field] ?? "";
  } catch {
    return raw;
  }
}
const number = (n: number) => n.toLocaleString();
const month = new Intl.DateTimeFormat(undefined, { month: "short", year: "numeric", timeZone: "UTC" });

// The chart, keyboard control and share link all read the same Vega selection.
export function ChartSelection({ story, rows, links = false }: { story: Story; rows: any[]; links?: boolean }) {
  const queue = story === "queue";
  const field = queue ? "team" : "period";
  const key = queue ? "p.queue" : "p.period";
  const args = chartArgs();
  const value = fieldValue(args.get(key), field);
  const choices: string[] = [...new Set(rows.map((r) => r[field]))].sort();
  if (!queue) choices.reverse();
  const selected = choices.includes(value) ? value : "";
  const slice = selected ? rows.filter((r) => r[field] === selected) : rows;
  if (links)
    return (
      queue &&
      selected && (
        <details className="an-oldest" open key={selected}>
          <summary>Five oldest issues in {selected}</summary>
          {slice.slice(0, 5).map((row) => (
            <Link key={row.issue_key} to={"/browse/" + encodeURIComponent(row.issue_key)}>
              <span>{row.issue_key}</span> {row.title} <small>{number(row.days)} days</small>
            </Link>
          ))}
        </details>
      )
    );
  const label = (s: string) => (queue ? s : month.format(new Date(s + "-01T00:00:00Z")));
  function change(next: string) {
    if (!next) args.delete(key);
    else args.set(key, JSON.stringify([{ [field]: next }]));
    replaceFragment(args);
  }
  const old = queue ? slice.filter((r) => r.days >= 1095).length : 0;
  const sum = (key: string) => number(slice.reduce((n, r) => n + r[key], 0));
  return (
    <div className="an-selection">
      <div className="an-selection-line">
        <select
          className="input"
          aria-label={queue ? "Work group" : "Recorded month"}
          value={selected}
          onChange={(e) => change(e.target.value)}
        >
          <option value="">{queue ? "All shown groups" : "All months"}</option>
          {choices.map((s) => (
            <option key={s} value={s}>
              {label(s)}
            </option>
          ))}
        </select>
        {selected && (
          <button className="button small quiet" onClick={() => change("")}>
            Clear selection
          </button>
        )}
      </div>
      <div role="status">
        {queue ? (
          <>
            <b>{number(old)}</b> of {number(slice.length)} open issues ({((100 * old) / slice.length).toFixed(1)}%)
            are at least 1,095 days old.
          </>
        ) : (
          <>
            <b>{sum("added")}</b> added · {sum("removed")} removed
            {selected && " · " + number(slice[0].issues) + " issues"}
          </>
        )}
      </div>
    </div>
  );
}
