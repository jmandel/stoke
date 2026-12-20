import { expect, test } from "bun:test";
import { parseQuery } from "../query";
import { clauses, combine, changeFacet, splitOrder, statusBase, resolvePageQuery } from "./issueQuery";
import { csvCell } from "../csv";

test("scope and filter both constrain an OR query, including on saved and shared links", () => {
  const input = "status = Triaged OR (status = Submitted AND priority != Low) ORDER BY updated DESC, key";
  const constrained = changeFacet(input, "space = FHIRI");
  expect(parseQuery(constrained)).toEqual(parseQuery("(" + splitOrder(input)[0] + ") AND space = FHIRI ORDER BY updated DESC, key"));
  expect(parseQuery(combine("space = FHIRI", input)).root?.kind).toBe("and");
  expect(clauses(splitOrder(constrained)[0])).toHaveLength(2);
  expect(parseQuery(changeFacet(constrained, "", 1))).toEqual(parseQuery(input));
});
test("quoted Boolean words, escaped quotes and literals survive editing", () => {
  const q = 'summary ~ "trade AND x \\" ORDER BY y" AND NOT (label IN ("a,b", "AND") OR due IS EMPTY) ORDER BY created';
  expect(splitOrder(q)[1]).toBe("created");
  expect(parseQuery(changeFacet(q, "", 2))).toEqual(parseQuery(q));
  expect(splitOrder("priority = High ORDER BY")[0]).toEndWith("ORDER BY");
});
test("keep complex clauses when drilling into status, resolve only relative space names", () => {
  expect(statusBase("done = false AND (status = A OR status = B) AND status = C")).toBe("(status = A OR status = B)");
  expect(resolvePageQuery('in this space AND summary ~ "in this space" ORDER BY key', "DEV")).toBe(
    'space = DEV AND summary ~ "in this space" ORDER BY key'
  );
});
test("CSV stays a single cell, including multiline and formula-like values", () => {
  expect(csvCell('1 "2"\n3')).toBe('"1 ""2""\n3"');
  expect(csvCell(" =A1")).toBe("' =A1");
});
