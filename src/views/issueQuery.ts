// Keep one query, including its ordering. Graphical controls edit only the outer
// conjunction. Nested OR/NOT expressions stay atomic until edited in Query.
import { parseQuery, type Node } from "../query";

export function splitOrder(q: string): [string, string] {
  // ORDER BY inside a quoted value is text. Keep malformed clauses intact for
  // the real compiler to reject, including a trailing ORDER BY with no field.
  const tokens = /"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|\bORDER\s+BY\s+(?=\S)/gi;
  for (const m of q.matchAll(tokens)) {
    if (/^order/i.test(m[0])) return [q.slice(0, m.index).trim(), q.slice(m.index! + m[0].length).trim()];
  }
  return [q.trim(), ""];
}

export function literal(v: string) {
  return /^(?:[a-z0-9_@.-]+|[a-z]+\(\))$/i.test(v) && !/^(and|or|not|order)$/i.test(v) ? v
    : '"' + v.replaceAll("\\", "\\\\").replaceAll('"', '\\"') + '"';
}

export function expression(n: Node, space?: string): string {
  if (n.kind === "not") return "NOT (" + expression(n.item, space) + ")";
  if (n.kind !== "clause") {
    const joined = n.items.map((x) => expression(x, space)).join(" " + n.kind.toUpperCase() + " ");
    return n.kind === "or" ? "(" + joined + ")" : joined;
  }
  const values = n.values.map((v) => literal(n.field === "space" && space && v === "this space" ? space : v));
  const op = n.op.toUpperCase();
  return [literal(n.field), op, op.endsWith("IN") ? "(" + values.join(", ") + ")" : values[0]].filter(Boolean).join(" ");
}

export function conjunction(where: string): Node[] {
  const { root } = parseQuery(where);
  const flatten = (n: Node): Node[] => n.kind === "and" ? n.items.flatMap(flatten) : [n];
  return root ? flatten(root) : [];
}

export function clauses(where: string): string[] {
  try { return conjunction(where).map((n) => expression(n)); }
  catch { return where ? [where] : []; }
}

export const withOrder = (parts: string[], order: string) =>
  [parts.filter(Boolean).join(" AND "), order && "ORDER BY " + order].filter(Boolean).join(" ");

export function combine(scope: string, terms: string): string {
  const [where, order] = splitOrder(terms);
  const parts = [scope.trim(), where].filter(Boolean);
  // Avoid changing ordinary queries (including invalid query drafts).
  if (parts.length < 2) return withOrder(parts, order);
  return withOrder(parts.map((p) => {
    try { return parseQuery(p).root?.kind === "or" ? "(" + p + ")" : p; }
    catch { return p; }
  }), order);
}

export function resolvePageQuery(q: string, space?: string): string {
  if (!space) return q;
  const [where, order] = splitOrder(q);
  try { return withOrder(conjunction(where).map((n) => expression(n, space)), order); }
  catch { return q; }
}

export function statusBase(where: string): string {
  return conjunction(where).filter((n) => n.kind !== "clause" || !["status", "done"].includes(n.field)).map((n) => expression(n)).join(" AND ");
}

export function changeFacet(terms: string, clause: string, index?: number): string {
  const [where, order] = splitOrder(terms);
  const nodes = conjunction(where);
  const parts = nodes.map((n) => expression(n));
  if (index == null) parts.push(clause);
  else parts.splice(index, 1, clause);
  return withOrder(parts, order);
}

export function csvCell(input: unknown): string {
  const v = String(input ?? "");
  const safe = /^\s*[=+@-]/.test(v) ? "'" + v : v;
  return /[",\r\n]/.test(safe) ? '"' + safe.replaceAll('"', '""') + '"' : safe;
}
