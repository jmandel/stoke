// The writer, predicates and aggregate sorts must agree on which terms
// carry materialized bounds. Changes require a backfill before reader rollout.
export const temporalCodes: readonly string[] = ["date", "modified", "sent"];

// Both sides are half-open ranges. Partial dates use the engine transaction's
// UTC time zone. PostgreSQL timestamps retain up to six fractional digits.
export function start(value: string) {
  return `(case length(${value}) when 4 then ${value}||'-01-01'
    when 7 then ${value}||'-01' else ${value} end)::timestamptz`;
}

export function end(value: string) {
  return `(${start(value)} + case length(${value})
    when 4 then interval '1 year'
    when 7 then interval '1 month'
    when 10 then interval '1 day'
    else case when ${value} ~ 'T[0-9]{2}:[0-9]{2}(?:$|Z|[+-])' then interval '1 minute'
      else interval '1 second' / power(10,least(6,coalesce(length(substring(${value} from '[.]([0-9]+)')),0)))
    end
    end)`;
}

// Stored date terms hold either a primitive FHIR date/dateTime/instant or a
// Period interval encoded as "<start>/<end>" with either side omitted for open
// bounds ("start/" -> +infinity, "/end" -> -infinity).
export function rangeStart(value: string) {
  const left = `split_part(${value},'/',1)`;
  return `(case when strpos(${value},'/')>0 then
    case when ${left}='' then '-infinity'::timestamptz else ${start(left)} end
    else ${start(value)} end)`;
}

export function rangeEnd(value: string) {
  const right = `split_part(${value},'/',2)`;
  return `(case when strpos(${value},'/')>0 then
    case when ${right}='' then 'infinity'::timestamptz else ${end(right)} end
    else ${end(value)} end)`;
}

const date =
  /^(eq|ge|gt|le|lt|ne|sa|eb|po|ap|co)?((?!0000)\d{4}(?:-(?:0[1-9]|1[0-2])(?:-\d{2}(?:T(?:[01]\d|2[0-3]):[0-5]\d(?::[0-5]\d(?:\.\d{1,18})?)?(?:Z|[+-](?:(?:0\d|1[0-3]):[0-5]\d|14:00))?)?)?)?)$/;

const lexicalDate =
  /^((?!0000)\d{4})(?:-(0[1-9]|1[0-2])(?:-(\d{2})(?:T([01]\d|2[0-3]):([0-5]\d)(?::([0-5]\d|60)(?:\.(\d+))?)?(Z|([+-])((?:0\d|1[0-3]):[0-5]\d|14:00))?)?)?)?$/;

// Compute exact UTC half-open [low, high) bounds in microseconds matching
// PostgreSQL start()/end() semantics (including microsecond rounding carry).
// Used by Timing outer-limits extraction to select earliest start and latest end
// across mixed precisions and timezone offsets.
export function dateBoundsMicros(raw: string): { low: bigint; high: bigint } {
  const m = lexicalDate.exec(raw);
  if (!m) throw Error("Invalid FHIR date/dateTime: " + raw);
  const year = Number(m[1]);
  const month = m[2] ? Number(m[2]) : undefined;
  const day = m[3] ? Number(m[3]) : undefined;
  const hour = m[4] ? Number(m[4]) : undefined;
  const minute = m[5] ? Number(m[5]) : undefined;
  const second = m[6] ? Number(m[6]) : undefined;
  const frac = m[7];
  const tz = m[8];
  const tzSign = m[9];
  const tzHm = m[10];

  // Date.UTC interprets 0001–0099 as 1901–1999. Set the full year
  // explicitly so early FHIR dates sort in the same era as PostgreSQL.
  const instant = new Date(0);
  instant.setUTCFullYear(year, (month ?? 1) - 1, day ?? 1);
  if (instant.getUTCDate() !== (day ?? 1)) throw Error("Invalid FHIR calendar date");
  if (hour === undefined) {
    const low = BigInt(instant.getTime()) * 1000n;
    if (month === undefined) instant.setUTCFullYear(year + 1);
    else if (day === undefined) instant.setUTCMonth(month);
    else instant.setUTCDate(day + 1);
    return { low, high: BigInt(instant.getTime()) * 1000n };
  }
  instant.setUTCHours(hour, minute!, second ?? 0);
  let utcSec = BigInt(instant.getTime()) / 1000n;
  if (tz && tz !== "Z" && tzHm) {
    const [oh, om] = tzHm.split(":").map(Number);
    const offsetSec = BigInt(oh * 3600 + om * 60) * (tzSign === "+" ? 1n : -1n);
    utcSec -= offsetSec;
  }
  if (second === undefined) {
    const low = utcSec * 1_000_000n;
    return { low, high: low + 60_000_000n };
  }
  // PostgreSQL rounds fractional seconds to nearest, ties to even.
  const micros = frac ? Number("0." + frac) * 1_000_000 : 0;
  const whole = Math.floor(micros);
  const micro = BigInt(micros - whole === 0.5 && whole % 2 === 0 ? whole : Math.round(micros));
  const low = utcSec * 1_000_000n + micro;
  const scale = Math.min(6, frac ? frac.length : 0);
  const step = 1_000_000n / 10n ** BigInt(scale);
  return { low, high: low + step };
}

// A valid query near either end of the FHIR year range can expand past
// that boundary. Keep the full half-open interval, including offset instants.
function formatMicrosUtc(micros: bigint): string {
  const rem = (micros % 1000n + 1000n) % 1000n;
  const date = new Date(Number((micros - rem) / 1000n));
  const y = date.getUTCFullYear();
  const year = String(y > 0 ? y : 1 - y).padStart(4, "0");
  const rest = date.toISOString().replace(/^[+-]?\d+/, "").slice(0, -1);
  return year + rest + String(rem).padStart(3, "0") + "Z" + (y > 0 ? "" : " BC");
}

export function compareDate(
  value: string,
  field: string,
  bind: (v: string) => string,
  indexed: boolean | "instant" | "interval" = false,
  expression = false,
  now?: Date,
  alias = "t",
  valueExpr?: string
) {
  const match = date.exec(value);
  if (!match) return;
  const [, prefix, raw] = match;
  if ((prefix === "po" || prefix === "co") && !expression) return;
  if (raw.length >= 10) {
    const day = raw.slice(0, 10);
    const d = new Date(day + "T00:00:00Z");
    if (!Number.isFinite(d.getTime()) || d.toISOString().slice(0, 10) !== day)
      return;
  }
  // R4 _filter compares date precision and offset as well as the instant.
  // XML dateTimes have fixed-width fields. Normalize just the UTC spelling.
  // A Period equals a scalar date only when both bounds are present and match.
  if (expression && (prefix === "eq" || prefix === "ne")) {
    const q = bind(raw) + "::text";
    const norm = (expr: string) => `regexp_replace(${expr},'[+-]00:00$','Z')`;
    const target = norm(q);
    if (valueExpr) return `(${norm(valueExpr)}=${target})`;
    return `(case when strpos(${alias}.value,'/')>0
      then ${norm(`split_part(${alias}.value,'/',1)`)}=${target} and ${norm(`split_part(${alias}.value,'/',2)`)}=${target}
      else ${norm(`${alias}.value`)}=${target} end)`;
  }
  // CASE keeps casts away from unrelated rows regardless of SQL predicate order.
  const t = valueExpr ?? `(case when ${alias}.code=${field} then ${alias}.value end)`;
  const low = indexed ? `${alias}.date_low` : rangeStart(t);
  const high = indexed ? `${alias}.date_high` : rangeEnd(t);
  const after = (boundary: string) => {
    if (!indexed || indexed === "interval") return `${high} > ${boundary}`;
    const floor = indexed === "instant" ? boundary : `date_trunc('year', ${boundary})`;
    return `(${low} > ${floor} - interval '1 second' and ${high} > ${boundary})`;
  };
  if (prefix === "ap") {
    // R4 approximate date comparison: expand [qLow, qHigh) by ±10% of the gap
    // between the request clock (now) and the query interval midpoint, then test
    // half-open interval overlap.
    const { low: qLow, high: qHigh } = dateBoundsMicros(raw);
    const qMid = (qLow + qHigh) / 2n;
    const nowMicros = BigInt((now ?? new Date()).getTime()) * 1000n;
    const gap = qMid >= nowMicros ? qMid - nowMicros : nowMicros - qMid;
    const delta = gap / 10n;
    const apLow = `${bind(formatMicrosUtc(qLow - delta))}::timestamptz`;
    const apHigh = `${bind(formatMicrosUtc(qHigh + delta))}::timestamptz`;
    return `${low} < ${apHigh} and ${after(apLow)}`;
  }
  const q = bind(raw) + "::text";
  switch (prefix) {
    case "po":
      return `${low} < ${end(q)} and ${after(start(q))}`;
    case "co":
      // R4 _filter containment: stored precision/Period interval contains query interval.
      return `${low} <= ${start(q)} and ${high} >= ${end(q)}`;
    case "ge":
      return after(start(q));
    case "gt":
      return after(end(q));
    case "sa":
      return `${low} >= ${end(q)}`;
    case "le":
      return `${low} < ${end(q)}`;
    case "lt":
      return `${low} < ${start(q)}`;
    case "eb":
      return `${high} <= ${start(q)}`;
    default:
      return `${prefix === "ne" ? "not" : ""} (${low} >= ${start(
        q
      )} and ${high} <= ${end(q)})`;
  }
}

// Compare Resource._lastUpdated directly against revision (v.recorded + exact
// meta.lastUpdated string) without storing 2.2M+ _lastUpdated rows in indexed_term.
// Coarse bounds on v.recorded are a sound superset (any FHIR instant spans <= 1s)
// so PostgreSQL can leverage revision indexes while exact compareDate preserves
// full R4 sub-second precision, timezone offsets, and _filter lexical eq/ne.
export function compareLastUpdated(
  value: string,
  bind: (v: string) => string,
  expression = false,
  now?: Date,
  alias = "v"
) {
  const match = date.exec(value);
  if (!match) return;
  const [, prefix, raw] = match;
  const valueExpr = `(${alias}.body::jsonb->'meta'->>'lastUpdated')`;
  const exact = compareDate(value, "'_lastUpdated'", bind, false, expression, now, alias, valueExpr);
  if (!exact) return;
  let coarse = "";
  if (prefix === "ge") {
    const q = bind(raw) + "::text";
    coarse = `${alias}.recorded > ${start(q)} - interval '1 second' and `;
  } else if (prefix === "gt" || prefix === "sa") {
    const q = bind(raw) + "::text";
    coarse = `${alias}.recorded > ${end(q)} - interval '1 second' and `;
  } else if (prefix === "le" || prefix === "lt" || prefix === "eb") {
    const q = bind(raw) + "::text";
    coarse = `${alias}.recorded < ${end(q)} + interval '1 microsecond' and `;
  } else if ((!prefix || prefix === "eq") && !expression) {
    const q = bind(raw) + "::text";
    coarse = `${alias}.recorded >= ${start(q)} - interval '1 second' and ${alias}.recorded < ${end(q)} + interval '1 microsecond' and `;
  }
  return `(${valueExpr} is not null and ${coarse}${exact})`;
}
