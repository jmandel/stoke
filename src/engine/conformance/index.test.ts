import { expect, test } from "bun:test";
import type { SQL } from "bun";
import { readFileSync } from "node:fs";
import { capability } from "../capability";
import { parametersFor } from "../metadata";
import { plan } from "../query";
import { Engine } from "../store";
import { validateResource } from "../wire";
import wire from "../wire/r4.json";
import { facetUrl, workbenchPlan } from "../workbench";
import { bundle, guide, inventory } from "./guide";
import {
  facetFields,
  filterRules,
  taskExpression,
  unionOperation,
} from "./inventory";

test("the reader publishes its wire-valid capability and preserves host operations", async () => {
  const engine = new Engine(null as unknown as SQL, "http://localhost/fhir");
  const response = await engine.handle(new Request(engine.base + "/metadata"), {
    actor: "a",
    epoch: "1",
    scopes: [],
  });
  expect(response.status).toBe(200);
  const actual = await response.json();
  validateResource(actual);
  expect(actual).toEqual(capability());
  const reader = capability().rest[0];
  expect(reader.resource.map((r) => r.type)).toEqual(wire.resources);
  expect(
    reader.resource.flatMap(
      (r) => r.operation?.map((op) => [r.type, op.name]) ?? []
    )
  ).toEqual([["Task", "or"]]);
  expect(reader.interaction).toEqual([{ code: "history-system" }]);
  const extra = {
    name: "transition",
    definition: "https://example.org/transition",
  };
  expect(
    capability([extra])
      .rest[0].resource.find((r) => r.type === "Task")
      ?.operation?.map((o) => o.name)
  ).toEqual(["transition", "or"]);
});

test("each published filter, include and ordinary indexed sort compiles", () => {
  const sample: Record<string, string> = {
    date: "2026",
    number: "12",
    token: "active",
    uri: "urn:test",
    string: "word",
    reference: "a",
    composite: "Practitioner/person$true",
  };
  const hints = inventory();
  const urls = new Set(hints.definitions.map((p) => p.url));
  for (const { type, searchParam, searchInclude } of capability().rest[0]
    .resource) {
    const installed = parametersFor(type);
    expect(searchParam.filter((p) => p.definition).map((p) => p.name)).toEqual(
      installed.map((p) => p.code)
    );
    expect(searchParam.filter((p) => p.name === "_filter")).toHaveLength(1);
    for (const p of searchParam) {
      expect(p.documentation).toBeTruthy();
      const value = p.name === "_filter" ? "_id pr true" : sample[p.type];
      plan(type, new URLSearchParams([[p.name, value]]));
      if (!p.definition) {
        expect(["_filter", "_text", "_content"]).toContain(p.name);
        continue;
      }
      expect(urls.has(p.definition)).toBe(true);
      if (p.type !== "composite")
        plan(type, new URLSearchParams({ _sort: p.name }));
    }
    for (const include of searchInclude ?? [])
      plan(type, new URLSearchParams({ _include: include }));
  }
  plan(
    "Task",
    new URLSearchParams("owner:Practitioner.family=smith&_include=Task:owner")
  );
  plan("Task", new URLSearchParams({ _filter: taskExpression }));
  for (const name of ["_revinclude", "input", "status:contains"])
    expect(() => plan("Task", new URLSearchParams([[name, "x"]]))).toThrow();
});

test("the advertised _filter operators compile for their documented types", () => {
  // Ordinary search equality uses implicit ranges. R4 filters require equal precision.
  for (const _filter of ["modified eq 2026", "rank eq 2.0"])
    expect(() => plan("Task", new URLSearchParams({ _filter }))).toThrow();
  const samples: Record<keyof typeof filterRules, string[]> = {
    "Any noncomposite parameter": ["_source ?", "owner ?"],
    Token: ["status ? requested"],
    String: ['summary ? "search prefixes"'],
    "Date or number": ["modified ? 2026", "rank ? 12"],
    Reference: ["owner ? Practitioner/person"],
  };
  for (const type of Object.keys(filterRules) as (keyof typeof filterRules)[]) {
    for (const op of filterRules[type]) {
      for (const sample of samples[type]) {
        const expression = sample.replace("?", op);
        plan("Task", new URLSearchParams({ _filter: expression }));
      }
    }
  }
});

test("workbench operation, branch cardinality and facet extension match the parser", () => {
  const branch = "Task?status=requested";
  const args = new URLSearchParams({
    branch,
    _sort: "-_lastUpdated",
    _count: "20",
    _offset: "0",
    _summary: "false",
    _total: "accurate",
    _elements: "id,status",
    _facet: facetFields.join(","),
  });
  expect(workbenchPlan(args, true).fields).toEqual(facetFields);
  expect(
    unionOperation.parameter
      .filter((p) => p.use === "in")
      .map((p) => p.name)
      .sort()
  ).toEqual([...args.keys(), "_cursor"].sort());
  const max = Number(
    unionOperation.parameter.find((p) => p.name === "branch")!.max
  );
  const branches = new URLSearchParams();
  for (let i = 0; i < max; i++) branches.append("branch", branch);
  workbenchPlan(branches, true);
  branches.append("branch", branch);
  expect(() => workbenchPlan(branches, true)).toThrow();
  const invalid: Record<string, string>[] = [
    { branch, _include: "Task:owner" },
    { branch, _facet: "summary" },
    { branch: "Task?_count=5" },
  ];
  for (const query of invalid)
    expect(() => workbenchPlan(new URLSearchParams(query), true)).toThrow();
  expect(inventory().facetDefinition.url).toBe(facetUrl);
});

test("generated guide and R4 collection stay current and resolve local definitions", () => {
  expect(readFileSync(new URL("./README.md", import.meta.url), "utf8")).toBe(
    guide()
  );
  const resources = JSON.parse(JSON.stringify(bundle()));
  validateResource(resources);
  const urls = new Set(bundle().entry.map((e) => e.fullUrl));
  expect(urls.size).toBe(bundle().entry.length);
  for (const p of inventory().definitions)
    if (!p.url.startsWith("http://hl7.org/fhir/"))
      expect(urls.has(p.url)).toBe(true);
  expect(urls.has(unionOperation.url)).toBe(true);
  expect(urls.has(facetUrl)).toBe(true);
});
