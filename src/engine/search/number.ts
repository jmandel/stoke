// Retain the precision of the search literal. 2 and 2.00 have the same
// ordering threshold but their implicit equality intervals differ.
export function compareNumber(
  value: string,
  field: string,
  bind: (v: string) => string
) {
  const match =
    /^(eq|ne|gt|ge|lt|le)?(-?(?:0|[1-9]\d*)(?:\.(\d+))?(?:[Ee]([+-]?\d{1,3}))?)$/.exec(
      value
    );
  if (!match || value.length > 128) return;
  const [, prefix, literal, fraction = "", exponent = "0"] = match;
  // PostgreSQL can reorder the predicates on this mixed-type term table.
  const n = `(case when t.code=${field} then t.value::numeric end)`;
  const q = bind(literal) + "::numeric";
  switch (prefix) {
    case "gt":
      return `${n} > ${q}`;
    case "ge":
      return `${n} >= ${q}`;
    case "lt":
      return `${n} < ${q}`;
    case "le":
      return `${n} <= ${q}`;
    default: {
      const half =
        bind("5e" + (Number(exponent) - fraction.length - 1)) + "::numeric";
      return `${
        prefix === "ne" ? "not " : ""
      }(${n} >= ${q} - ${half} and ${n} < ${q} + ${half})`;
    }
  }
}
