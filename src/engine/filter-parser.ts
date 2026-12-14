// https://hl7.org/fhir/R4/search_filter.html
// Parse syntax only. The compiler checks paths and type-specific operators.
export type Expr =
  | { op: "and" | "or"; left: Expr; right: Expr }
  | { op: "not"; child: Expr }
  | { op: "test"; path: string; operator: string; value: string };

const operators = new Set(
  "eq ne co sw ew gt lt ge le ap sa eb pr po ss sb in ni re".split(" ")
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
    const path = take(/[a-zA-Z_][a-zA-Z_0-9-]*(?:\.[a-zA-Z_][a-zA-Z_0-9-]*)*/y);
    if (!path) fail("expected search parameter");
    if (input[pos] === "[") fail("bracketed paths are unsupported");
    space();
    const operator = take(/[a-zA-Z]+/y).toLowerCase();
    if (!operators.has(operator)) fail("unknown comparison operator");
    space();
    const literal = value();
    if (literal.includes("\0") || !literal.isWellFormed())
      fail("invalid literal");
    return node({ op: "test", path, operator, value: literal });
  }
  function expression(depth: number): Expr {
    let left = primary(depth);
    // R4 gives AND and OR equal precedence. Build the tree in input order.
    for (;;) {
      const gap = take(/[\s\p{White_Space}]+/uy);
      if (pos === input.length || input[pos] === ")") return left;
      if (!gap) fail("expected space before logical operator");
      const op = take(/[a-zA-Z]+/y).toLowerCase();
      if (op !== "and" && op !== "or") fail("expected and/or");
      space();
      left = node({ op, left, right: primary(depth) });
    }
  }
  const tree = expression(0);
  if (pos !== input.length) fail("unexpected closing parenthesis");
  return tree;
}
