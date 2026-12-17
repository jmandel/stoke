import { numericToken } from "../wire/codec";
import { validIndexedNumber } from "./number";

export const UCUM_SYSTEM = "http://unitsofmeasure.org";

export type UcumUnit = Readonly<{ dimension: string; factor: string; offset?: string }>;

// Convert supported UCUM codes to a common scale per dimension. Multiplying
// absolute temperature in Kelvin by nine avoids rounding Fahrenheit ratios.
const units = new Map<string, UcumUnit>();
function define(dimension: string, factors: Record<string, string>) {
  for (const [code, factor] of Object.entries(factors)) {
    units.set(code, Object.freeze({ dimension, factor }));
  }
}
define("g", { pg: "1e-12", ng: "1e-9", ug: "1e-6", mg: "1e-3", g: "1", kg: "1e3" });
define("m", { mm: "1e-3", cm: "1e-2", m: "1", km: "1e3", "[in_i]": "0.0254", "[ft_i]": "0.3048" });
define("L", { uL: "1e-6", mL: "1e-3", dL: "1e-1", L: "1", m3: "1e3" });
define("s", { ms: "1e-3", s: "1", min: "60", h: "3600", d: "86400", wk: "604800", mo: "2629800", a: "31557600" });
define("g/L", { "ng/mL": "1e-6", "ug/L": "1e-6", "ug/mL": "1e-3", "mg/L": "1e-3", "mg/dL": "0.01", "g/L": "1", "g/dL": "10" });
define("Pa", { Pa: "1", kPa: "1e3", "mm[Hg]": "133.322" });
define("1", { "1": "1", "%": "0.01" });
define("9K", { K: "9" });
units.set("Cel", Object.freeze({ dimension: "9K", factor: "9", offset: "2458.35" }));
units.set("[degF]", Object.freeze({ dimension: "9K", factor: "5", offset: "2298.35" }));

export const supportedUcumUnits: ReadonlyMap<string, UcumUnit> = units;

// Exact decimal arithmetic. Keep the exponent even for zero to preserve
// the query precision. Both input paths apply validIndexedNumber first.
type Decimal = { m: bigint; e: number };
function decimal(token: string): Decimal {
  const [digits, exponent] = token.split(/[eE]/);
  return { m: BigInt(digits.replace(".", "")), e: Number(exponent ?? 0) - (digits.split(".")[1]?.length ?? 0) };
}
function add(a: Decimal, b: Decimal, sign = 1n): Decimal {
  const e = Math.min(a.e, b.e);
  return { m: a.m * 10n ** BigInt(a.e - e) + sign * b.m * 10n ** BigInt(b.e - e), e };
}
const literal = (v: Decimal) => v.m + "e" + v.e;

function formatDecimal(v: Decimal): string {
  if (v.m === 0n) return "0";
  const sign = v.m < 0n ? "-" : "";
  let digits = (v.m < 0n ? -v.m : v.m).toString();
  let e = v.e;
  while (e < 0 && digits.endsWith("0")) {
    digits = digits.slice(0, -1);
    e++;
  }
  if (e >= 0) return e <= 20 ? sign + digits + "0".repeat(e) : sign + digits + "e" + e;
  const point = digits.length + e;
  if (point > 0) return sign + digits.slice(0, point) + "." + digits.slice(point);
  if (-point <= 20) return sign + "0." + "0".repeat(-point) + digits;
  return sign + digits + "e" + e;
}

function measure(token: string, unit?: UcumUnit) {
  const raw = decimal(token), factor = decimal(unit?.factor ?? "1");
  const scaled = { m: raw.m * factor.m, e: raw.e + factor.e };
  const point = unit?.offset ? add(scaled, decimal(unit.offset)) : scaled;
  const half = { m: factor.m * 5n, e: scaled.e - 1 };
  const tenth = { m: scaled.m < 0n ? -scaled.m : scaled.m, e: scaled.e - 1 };
  // Apply ±10% in the stated unit before adding a temperature offset.
  const width = tenth.m > half.m ? tenth : half;
  const around = (t: Decimal) => "[" + literal(add(point, t, -1n)) + "," + literal(add(point, t));
  return { point, precision: () => around(half) + ")", approximate: () => around(width) + "]" };
}

export function convertToUcumCanonical(token: string, code: string): { dimension: string; value: string } | undefined {
  if (!validIndexedNumber(token)) return;
  const unit = units.get(code);
  if (!unit) return;
  return { dimension: unit.dimension, value: formatDecimal(measure(token, unit).point) };
}

function read(q: any) {
  if (!q || typeof q !== "object") return;
  const token = numericToken(q, "value");
  if (!token) return;
  if (!validIndexedNumber(token)) throw Error("Invalid quantity value");
  const { system, code, unit, comparator } = q;
  if ([system, code, unit, comparator].some((v) => v != null && typeof v !== "string"))
    throw Error("Invalid quantity metadata");
  const sys = system || undefined;
  const cd = code || undefined;
  const un = unit || undefined;
  const cmp = comparator || undefined;
  return { token, system: sys, code: cd, unit: un, comparator: cmp, scale: sys === UCUM_SYSTEM && cd ? units.get(cd) : undefined };
}

// PostgreSQL numrange text is generated solely from validated decimals.
// Store one term for the whole interval so both bounds refer to one witness.
export function quantityTerm(v: any, range: boolean): string | undefined {
  const low = read(range ? v.low : v), high = range ? read(v.high) : low;
  const first = low ?? high;
  if (!first) return;
  const { system, code, unit, scale, comparator } = first;
  const mixed = low && high && (low.system !== high.system || low.code !== high.code || (!code && low.unit !== high.unit));
  if (mixed && (!scale || low.scale?.dimension !== high.scale?.dimension)) return;
  if (range && ((v.low && !low) || (v.high && !high) || low?.comparator || high?.comparator)) return;
  function bounds(convert: boolean) {
    if (!range) {
      const scalar = measure(first!.token, convert ? scale : undefined);
      const x = literal(scalar.point);
      switch (comparator) {
        case "<": return "(," + x + ")";
        case "<=": return "(," + x + "]";
        case ">": return "(" + x + ",)";
        case ">=": return "[" + x + ",)";
        case undefined: return "[" + x + "," + x + "]";
        default: return;
      }
    }
    const a = low && measure(low.token, convert ? low.scale : undefined).point;
    const b = high && measure(high.token, convert ? high.scale : undefined).point;
    if (a && b && add(b, a, -1n).m < 0n) return;
    return (a ? "[" + literal(a) : "(") + "," + (b ? literal(b) + "]" : ")");
  }
  const raw = mixed ? undefined : bounds(false);
  const canonical = scale ? bounds(true) : undefined;
  if (!raw && !canonical) return;
  return JSON.stringify({
    raw, canonical, dimension: scale?.dimension, system, code: mixed ? undefined : code,
    unit: low && high && low.unit !== high.unit ? undefined : unit,
  });
}

export function quantityOrder(desc: boolean, alias = "s") {
  const value = "(coalesce(" + alias + ".value::jsonb->>'canonical', " + alias + ".value::jsonb->>'raw'))::numrange";
  return desc ? "upper(" + value + ")" : "lower(" + value + ")";
}

const rangeOps = new Map([
  ["gt", "&&"], ["ge", "&&"], ["lt", "&&"], ["le", "&&"],
  ["sa", ">>"], ["eb", "<<"], ["eq", "="], ["ne", "<>"],
]);

export function compareQuantity(
  parts: string[], field: string, bind: (value: string) => string, operator?: string, alias = "t"
): string | undefined {
  if (parts.length !== 1 && (parts.length !== 3 || !parts[2])) return;
  const [, system, code] = parts;
  const prefix = operator ?? /^(eq|ne|gt|ge|lt|le|sa|eb|ap)/.exec(parts[0])?.[0] ?? "";
  const token = operator ? parts[0] : parts[0].slice(prefix.length);
  if (!validIndexedNumber(token)) return;
  const scale = system === UCUM_SYSTEM ? units.get(code) : undefined;
  const q = measure(token, scale);
  // Guard the cast itself against PostgreSQL reordering mixed term predicates.
  const meta = "(case when " + alias + ".code=" + field + " then " + alias + ".value::jsonb end)";
  const stored = "(" + meta + "->>'" + (scale ? "canonical" : "raw") + "')::numrange";
  let check: string;
  if (prefix === "ap") check = stored + " && " + bind(q.approximate()) + "::numrange";
  else if (!prefix || prefix === "within" || (!operator && (prefix === "eq" || prefix === "ne"))) {
    check = stored + " <@ " + bind(q.precision()) + "::numrange";
    if (prefix === "ne") check = "not (" + check + ")";
  } else {
    const op = rangeOps.get(prefix);
    if (!op) return;
    const x = literal(q.point);
    const target = prefix === "gt" ? "(" + x + ",)" : prefix === "ge" ? "[" + x + ",)"
      : prefix === "lt" ? "(," + x + ")" : prefix === "le" ? "(," + x + "]" : "[" + x + "," + x + "]";
    check = stored + " " + op + " " + bind(target) + "::numrange";
  }
  if (scale) return meta + "->>'dimension'=" + bind(scale.dimension) + " and " + check;
  if (!code) return check;
  const c = bind(code);
  if (!system) return "(" + meta + "->>'code'=" + c + " or " + meta + "->>'unit'=" + c + ") and " + check;
  return meta + "->>'system'=" + bind(system) + " and " + meta + "->>'code'=" + c + " and " + check;
}
