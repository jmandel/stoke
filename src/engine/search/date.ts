// Both sides are half-open ranges. Partial dates use the engine transaction's
// UTC time zone. PostgreSQL timestamps retain up to six fractional digits.
export function start(value: string) {
  return `(case length(${value}) when 4 then ${value}||'-01-01'
    when 7 then ${value}||'-01' else ${value} end)::timestamptz`;
}

function end(value: string) {
  return `(${start(value)} + case length(${value})
    when 4 then interval '1 year'
    when 7 then interval '1 month'
    when 10 then interval '1 day'
    else interval '1 second' / power(10,least(6,coalesce(length(substring(${value} from '[.]([0-9]+)')),0)))
    end)`;
}

const date =
  /^(eq|ge|gt|le|lt|ne|sa|eb)?((?!0000)\d{4}(?:-(?:0[1-9]|1[0-2])(?:-\d{2}(?:T(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d{1,6})?(?:Z|[+-](?:(?:0\d|1[0-3]):[0-5]\d|14:00)))?)?)?)$/;

export function compareDate(
  value: string,
  field: string,
  bind: (v: string) => string
) {
  const match = date.exec(value);
  if (!match) return;
  const [, prefix, raw] = match;
  if (raw.length >= 10) {
    const day = raw.slice(0, 10);
    const d = new Date(day + "T00:00:00Z");
    if (!Number.isFinite(d.getTime()) || d.toISOString().slice(0, 10) !== day)
      return;
  }
  const q = bind(raw) + "::text";
  // CASE keeps casts away from unrelated rows regardless of SQL predicate order.
  const t = `(case when t.code=${field} then t.value end)`;
  switch (prefix) {
    case "ge":
      return `${end(t)} > ${start(q)}`;
    case "gt":
      return `${end(t)} > ${end(q)}`;
    case "sa":
      return `${start(t)} >= ${end(q)}`;
    case "le":
      return `${start(t)} < ${end(q)}`;
    case "lt":
      return `${start(t)} < ${start(q)}`;
    case "eb":
      return `${end(t)} <= ${start(q)}`;
    default:
      return `${prefix === "ne" ? "not" : ""} (${start(t)} >= ${start(
        q
      )} and ${end(t)} <= ${end(q)})`;
  }
}
