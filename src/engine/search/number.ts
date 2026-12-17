const numeric = /^(eq|ne|gt|ge|lt|le|ap|co)?(-?(?:0|[1-9]\d*)(?:\.(\d+))?(?:[Ee]([+-]?\d{1,3}))?)$/;

export function validIndexedNumber(token: string) {
  const parts = numeric.exec(token);
  return !!parts && !parts[1] && token.length <= 128;
}

// Retain the precision of the search literal. 2 and 2.00 have the same
// ordering threshold but their implicit equality intervals differ.
export function compareNumber(
  value: string,
  field: string,
  bind: (v: string) => string,
  strict = false,
  expression = false,
  alias = "t"
) {
  const match = numeric.exec(value);
  if (!match || !validIndexedNumber(match[2])) return;
  const [, prefix, literal, fraction = "", exponent = "0"] = match;
  if (prefix === "co" && !expression) return;
  // PostgreSQL can reorder the predicates on this mixed-type term table.
  // Stored numeric Ranges (e.g. RiskAssessment.prediction.probabilityRange)
  // encode as "low/high" with omitted sides representing open bounds.
  const token = `(case when ${alias}.code=${field} then ${alias}.value end)`;
  const isRange = `(strpos(${token},'/')>0)`;
  const lowTxt = `nullif(split_part(${token},'/',1),'')`;
  const highTxt = `nullif(split_part(${token},'/',2),'')`;
  const sLow = `(case when ${isRange} then ${lowTxt}::numeric else ${token}::numeric end)`;
  const sHigh = `(case when ${isRange} then ${highTxt}::numeric else ${token}::numeric end)`;
  const q = bind(literal) + "::numeric";
  const scale = `(coalesce(length(substring(${token} from '[.]([0-9]+)')),0)
    - coalesce(substring(${token} from '[Ee]([+-]?[0-9]+)$')::int,0))`;
  if (strict) {
    if (prefix) return;
    // Precision is the place of the last significant digit. SQL scale()
    // clamps negative scales to zero, losing e.g. 2e2 versus 200.
    return `(not ${isRange} and ${sLow} = ${q} and ${scale} = ${bind(String(fraction.length - Number(exponent)))}::int)`;
  }
  switch (prefix) {
    case "gt":
      return `(${token} is not null and (${sHigh} is null or ${sHigh} > ${q}))`;
    case "ge":
      return `(${token} is not null and (${sHigh} is null or ${sHigh} >= ${q}))`;
    case "lt":
      return `(${token} is not null and (${sLow} is null or ${sLow} < ${q}))`;
    case "le":
      return `(${token} is not null and (${sLow} is null or ${sLow} <= ${q}))`;
    case "ap": {
      // R4 approximate numeric comparison: ±10%, with a floor of half a unit
      // at the supplied precision. This also defines the tolerance for zero.
      const half =
        bind("5e" + (Number(exponent) - fraction.length - 1)) + "::numeric";
      const tol = `greatest(abs(${q}) * 0.1::numeric, ${half})`;
      return `(${token} is not null and (${sHigh} is null or ${sHigh} >= ${q} - ${tol}) and (${sLow} is null or ${sLow} <= ${q} + ${tol}))`;
    }
    case "co": {
      // R4 _filter containment: query precision interval is contained in stored
      // value's precision interval [s - half_s, s + half_s) or stored Range [sLow, sHigh].
      const halfQ =
        bind("5e" + (Number(exponent) - fraction.length - 1)) + "::numeric";
      const halfS = `(case when ${alias}.code=${field} and not ${isRange} then ('5e' || (-1 - (${scale}))::text)::numeric end)`;
      return `(${token} is not null and (case when ${isRange}
        then (${sLow} is null or ${sLow} <= ${q} - ${halfQ}) and (${sHigh} is null or ${sHigh} >= ${q} + ${halfQ})
        else ${sLow} - ${halfS} <= ${q} - ${halfQ} and ${sHigh} + ${halfS} >= ${q} + ${halfQ} end))`;
    }
    default: {
      const half =
        bind("5e" + (Number(exponent) - fraction.length - 1)) + "::numeric";
      return `(${token} is not null and ${
        prefix === "ne" ? "not " : ""
      }(${sLow} is not null and ${sHigh} is not null and ${sLow} >= ${q} - ${half} and ${sHigh} < ${q} + ${half}))`;
    }
  }
}
