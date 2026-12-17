import { expect, test } from "bun:test";
import { parseFilter } from "./filter-parser";

test("R4 logical operations associate left unless grouped", () => {
  const a = parseFilter("a eq A"),
    b = parseFilter("b eq B"),
    c = parseFilter("c eq C");
  expect(parseFilter("a eq A or b eq B and c eq C")).toEqual({
    op: "and",
    left: { op: "or", left: a, right: b },
    right: c,
  });
  expect(parseFilter(" a eq A OR (b eq B and NOT ( c eq C )) ")).toEqual({
    op: "or",
    left: a,
    right: { op: "and", left: b, right: { op: "not", child: c } },
  });
});

test("R4 names, literals and JSON strings preserve data", () => {
  for (const v of ["x) ] and y", "a,b|c", "a\\b", 'x"y', "a\nb", "🐝"]) {
    expect(parseFilter("owner.family CO " + JSON.stringify(v))).toEqual({
      op: "test",
      path: "family",
      hops: [{ reference: "owner" }],
      operator: "co",
      value: v,
    });
  }
  for (const v of [
    "http://loinc.org|1-2",
    "2026-04-13T13:00:00-05:00",
    "Practitioner/x",
    "a,b",
    "FHIR-I",
  ])
    expect(parseFilter("_a-1 eq " + v)).toEqual({
      op: "test",
      path: "_a-1",
      operator: "eq",
      value: v,
    });
  expect(parseFilter("not(status pr true)")).toEqual({
    op: "not",
    child: { op: "test", path: "status", operator: "pr", value: "true" },
  });
});

test("reject incomplete syntax and unsupported paths without echoing data", () => {
  for (const input of [
    "",
    "()",
    "x eq",
    "x eq )",
    "_x == y",
    "x eq y and",
    "1a eq b",
    "a..b eq c",
    "x eq y]",
    "a eq b)",
    "(a eq b",
    "x eq y x eq z",
    "not a eq b",
    'a eq "unclosed',
    'x eq "x"junk',
    'x eq "\\q"',
    'x eq "\\u0000"',
    'x eq "\\ud800"',
    "x eq abc xor y eq z",
  ]) {
    expect(() => parseFilter(input)).toThrow(/Invalid _filter/);
  }
  for (const input of ["x[].y eq z", "x[a eq b] eq z", "_has:Task:part-of:",
    "x[a eq b.y eq z"])
    expect(() => parseFilter(input)).toThrow(/Invalid _filter/);
  expect(() => parseFilter("x eq private-value trailing")).toThrow(
    /^((?!private-value).)*$/
  );
});

test("bound parser work for long chains and deep nesting", () => {
  const chain = (n: number) => Array(n).fill("x eq 1").join(" or ");
  const nested = (n: number) => "(".repeat(n) + "x eq 1" + ")".repeat(n);
  expect(parseFilter(chain(64)).op).toBe("or");
  expect(() => parseFilter(chain(65))).toThrow(/too many expressions/);
  expect(parseFilter(nested(16)).op).toBe("test");
  expect(() => parseFilter(nested(17))).toThrow(/nested/);
  expect(() => parseFilter("x eq " + "a".repeat(8192))).toThrow(/8192/);
});

test("typed forward hops bind to the same target as their bracket", () => {
  expect(parseFilter('part-of:Task[status eq requested].owner:Practitioner._text PHRASE "review notes"')).toEqual({
    op: "test", path: "_text", operator: "phrase", value: "review notes",
    hops: [
      { reference: "part-of", target: "Task", where: parseFilter("status eq requested") },
      { reference: "owner", target: "Practitioner" },
    ],
  });
  for (const path of ["owner:.family", "owner:practitioner.family", "owner:Practitioner", "owner::Task.status"])
    expect(() => parseFilter(path + " eq p")).toThrow(/Invalid _filter/);
});
