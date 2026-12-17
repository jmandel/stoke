// https://hl7.org/fhir/R4/search_filter.html
// Parse syntax only. The compiler checks paths and type-specific operators.
export type Hop = { reference: string; target?: string; where?: Expr };
export type Expr =
  | { op: "has"; source: string; reference: string; bracketed?: boolean; child: Expr }
  | { op: "and" | "or"; left: Expr; right: Expr }
  | { op: "not"; child: Expr }
  | { op: "test"; path: string; hops?: Hop[]; operator: string; value: string };

// match and phrase are Stoke's indexed text comparisons. Only the
// search compiler knows which resource fields can accept them.
const operators = new Set(
  "eq ne co sw ew gt lt ge le ap sa eb pr po ss sb in ni re match phrase exact within".split(" ")
);

export function parseFilter(input: string): Expr {
  if (input.length > 8192) throw Error("_filter exceeds 8192 characters");
  let pos = 0;
  let nodes = 0;
  function fail(reason: string): never {
    throw Error(`Invalid _filter at offset ${pos}: ${reason}`);
  }
  function node(expr: Expr): Expr {
    if (++nodes > 127) fail("too many expressions");
    return expr;
  }
  function take(pattern: RegExp): string {
    pattern.lastIndex = pos;
    const match = pattern.exec(input);
    if (!match) return "";
    pos = pattern.lastIndex;
    return match[0];
  }
  function space() {
    if (!take(/[\s\p{White_Space}]+/uy)) fail("expected whitespace");
  }
  function value(): string {
    if (input[pos] !== '"') {
      const token = take(/[^\s\p{White_Space}\]\)]+/uy);
      if (!token) fail("missing value");
      return token;
    }
    const quoted = take(/"(?:[^"\\]|\\[\s\S])*"/y);
    if (!quoted) fail("unterminated string");
    try {
      return JSON.parse(quoted);
    } catch {
      fail("invalid JSON string");
    }
  }
  function primary(depth: number): Expr {
    if (depth > 16) fail("too many nested groups");
    take(/[\s\p{White_Space}]+/uy);
    const negate = take(/not(?=[\s\p{White_Space}]*\()/iuy);
    if (negate) take(/[\s\p{White_Space}]+/uy);
    if (input[pos] === "(") {
      pos++;
      const child = expression(depth + 1);
      if (input[pos] !== ")") fail("expected closing parenthesis");
      pos++;
      return negate ? node({ op: "not", child }) : child;
    }
    const name = () => take(/[a-zA-Z_][a-zA-Z_0-9-]*/y);
    const bracket = () => {
      const child = expression(depth + 1);
      if (!take(/\]/y)) fail("expected closing bracket");
      return child;
    };
    if (take(/_has:/y)) {
      const source = take(/[A-Z][A-Za-z]+/y);
      if (!source || !take(/:/y)) fail("expected reverse resource");
      const reference = name();
      if (!reference) fail("expected reverse reference");
      // R5 compares a single index. Stoke also supports a Boolean
      // expression on a single referring resource in brackets.
      if (take(/\[/y)) return node({ op: "has", source, reference, bracketed: true, child: bracket() });
      if (!take(/:/y)) fail("expected reverse predicate");
      return comparison(name(), [], { source, reference });
    }
    let path = name();
    const hops: Hop[] = [];
    while (input[pos] === "[" || input[pos] === "." || input[pos] === ":") {
      if (!path) fail("expected reference");
      const hop: Hop = { reference: path };
      // Stoke allows the ordinary forward qualifier here. It belongs to
      // the edge even when a bracket constrains the referenced resource.
      if (take(/:/y)) {
        hop.target = take(/[A-Z][a-zA-Z0-9]*/y);
        if (!hop.target) fail("expected reference target type");
      }
      if (take(/\[/y)) hop.where = bracket();
      if (!take(/\./y)) fail("expected chained parameter");
      hops.push(hop);
      path = name();
    }
    return comparison(path, hops);
  }
  function comparison(path: string, hops: Hop[], reverse?: {source: string; reference: string}) {
    if (!path) fail("expected search parameter");
    space();
    const operator = take(/[a-zA-Z]+/y).toLowerCase();
    if (!operators.has(operator)) fail("unknown comparison operator");
    space();
    const literal = value();
    if (literal.includes("\0") || !literal.isWellFormed())
      fail("invalid literal");
    // Presence sees the union of all reachable values. A path with no
    // visible target also satisfies pr false. Keep a bracketed predicate
    // inside its parent edge, so [owner pr false] still requires a child.
    const absent = (reverse || hops.length) && operator === "pr" && literal.toLowerCase() === "false";
    const test = node({ op: "test", path, ...(hops.length ? { hops } : {}),
      operator, value: absent ? "true" : literal });
    const pathTest = reverse ? node({ op: "has", ...reverse, child: test }) : test;
    return absent ? node({ op: "not", child: pathTest }) : pathTest;
  }
  function expression(depth: number): Expr {
    let left = primary(depth);
    // R4 gives AND and OR equal precedence. Build the tree in input order.
    for (;;) {
      const gap = take(/[\s\p{White_Space}]+/uy);
      if (pos === input.length || input[pos] === ")" || input[pos] === "]") return left;
      if (!gap) fail("expected space before logical operator");
      const op = take(/[a-zA-Z]+/y).toLowerCase();
      if (op !== "and" && op !== "or") fail("expected and/or");
      space();
      left = node({ op, left, right: primary(depth) });
    }
  }
  const tree = expression(0);
  if (pos !== input.length) fail("unexpected closing delimiter");
  return tree;
}
