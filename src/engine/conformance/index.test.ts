import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { capability } from "../capability";
import { parametersFor } from "../metadata";
import { plan } from "../query";
import { compareQuantity, UCUM_SYSTEM } from "../search/quantity";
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

test("the reader capability is wire-valid and preserves host operations", () => {
  validateResource(capability());
  const reader = capability().rest[0];
  expect(reader.resource.map((r) => r.type)).toEqual(wire.resources);
  expect(
    reader.resource.flatMap(
      (r) => r.operation?.map((op) => [r.type, op.name]) ?? []
    )
  ).toEqual([["Task", "or"]]);
  expect(reader.interaction).toEqual([
    { code: "history-system" },
    { code: "batch" },
    { code: "search-system" },
  ]);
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
    quantity: "5|http://unitsofmeasure.org|mg",
    token: "active",
    uri: "urn:test",
    string: "word",
    reference: "a",
    composite: "Practitioner/person$true",
    special: "40.44|-80.00|10|km",
  };
  const hints = inventory();
  const urls = new Set(hints.definitions.map((p) => p.url));
  const builtIns = new Set(["_filter", "_text", "_content", "payload-text", "issue-discovery"]);
  for (const { type, searchParam, searchInclude, searchRevInclude } of capability().rest[0]
    .resource) {
    const installed = parametersFor(type);
    expect(
      searchParam.filter((p) => !builtIns.has(p.name)).map((p) => p.name)
    ).toEqual(installed.map((p) => p.code));
    const filters = searchParam.filter((p) => p.name === "_filter");
    expect(filters).toHaveLength(1);
    expect(filters[0].type).toBe("special");
    expect(filters[0].definition).toBe("http://hl7.org/fhir/SearchParameter/filter");
    for (const p of searchParam) {
      expect(p.documentation).toBeTruthy();
      const value = p.name === "_filter" ? "_id pr true" : sample[p.type];
      plan(type, new URLSearchParams([[p.name, value]]));
      if (builtIns.has(p.name)) continue;
      expect(p.definition && urls.has(p.definition)).toBe(true);
      if (p.type !== "composite" && p.type !== "special")
        plan(type, new URLSearchParams({ _sort: p.name }));
    }
    if (type === "MeasureReport")
      expect(searchInclude ?? []).not.toContain("MeasureReport:measure");
    if (type === "Measure")
      expect(searchRevInclude ?? []).not.toContain("MeasureReport:measure");
    if (type === "Task")
      expect(searchParam.some((p) => p.name === "issue-discovery")).toBe(true);
    for (const include of searchInclude ?? [])
      plan(type, new URLSearchParams({ _include: include }));
    for (const reverse of searchRevInclude ?? [])
      plan(type, new URLSearchParams({ _revinclude: reverse }));
  }
  plan(
    "Task",
    new URLSearchParams("owner:Practitioner.family=smith&_include=Task:owner")
  );
  plan("Task", new URLSearchParams({ _filter: taskExpression }));
  for (const name of ["_revinclude:invalid", "input", "status:contains"])
    expect(() => plan("Task", new URLSearchParams([[name, "x"]]))).toThrow();
});

test("the advertised _filter operators compile for their documented types", () => {
  // Ordinary search equality uses implicit ranges. R4 filters require equal precision.
  for (const _filter of ["status within completed", "owner exact Practitioner/p", "rank within gt1", "modified within ge2026", "status exact x|y|z", "status exact |", "rank ne NaN", "rank eq gt2.0", "rank eq 1e9999"])
    expect(() => plan("Task", new URLSearchParams({ _filter }))).toThrow();
  const samples: Record<keyof typeof filterRules, string[]> = {
    "Any noncomposite parameter": ["_source ?", "owner ?"],
    Token: ["status ? requested"],
    String: ['summary ? "search prefixes"'],
    URI: ['_source ? "urn:example:src"'],
    Date: ["modified ? 2026"],
    Number: ["rank ? 12"],
    Quantity: ['context-quantity ? "5.4|ucum|mg"'],
    Reference: ["owner ? Practitioner/person"],
    "Full text (Stoke)": ['_text ? "review notes"', '_has:Communication:part-of[_content ? "ballot review"]'],
  };
  const quantityHost = capability().rest[0].resource
    .flatMap((r) => r.searchParam.filter((p) => p.type === "quantity").map((p) => ({ type: r.type, code: p.name })))[0];
  for (const type of Object.keys(filterRules) as (keyof typeof filterRules)[]) {
    for (const op of filterRules[type]) {
      if (type === "Quantity" && !quantityHost) {
        let slot = 0;
        const sql = compareQuantity(["5.4", UCUM_SYSTEM, "mg"], "$0", () => "$" + ++slot, op);
        expect(sql, op).toBeTruthy();
        continue;
      }
      const candidates =
        type === "Token" && (op === "ss" || op === "sb")
          ? ['code ? "http://example.org/cs|requested"']
          : type === "Token" && (op === "in" || op === "ni")
          ? ['code ? "http://example.org/vs/open"']
          : type === "Quantity" && quantityHost
          ? [`${quantityHost.code} ? "5.4|ucum|mg"`]
          : samples[type];
      for (const sample of candidates) {
        const expression = sample.replace("?", op);
        plan(type === "Quantity" && quantityHost ? quantityHost.type : "Task", new URLSearchParams({ _filter: expression }), undefined, false, {collectTerminology:true});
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
  workbenchPlan(new URLSearchParams({ branch: "Task?_list=triage" }), true);
  const invalid: Record<string, string>[] = [
    { branch, _list: "triage" },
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

test("only advertise token :text for display-bearing sources", () => {
  const resources = capability().rest[0].resource;
  const check = (kind: string, name: string, eligible: boolean) => {
    const field = resources.find(r => r.type === kind)?.searchParam?.find(p => p.name === name);
    expect(field?.documentation?.includes(":text"), kind + "." + name).toBe(eligible);
  };
  for (const field of ["code", "business-status", "identifier", "label", "field", "_tag"])
    check("Task", field, true);
  for (const field of ["status", "intent", "priority", "_id"]) check("Task", field, false);
  check("Questionnaire", "version", false);
  check("Composition", "action-done", false);
  check("Composition", "action-owner-done", true);
  check("Composition", "property", true);
});

test("local terminology documentation matches the supported token sources", () => {
  for (const resource of capability().rest[0].resource) {
    for (const parameter of resource.searchParam ?? []) {
      if (parameter.type !== "token") continue;
      const advertised = parameter.documentation?.includes("Supports :in, :not-in, :above and :below");
      for (const [modifier, operand] of [["in", "urn:test:vs"], ["below", "urn:test:cs|X"]]) {
        const params = new URLSearchParams([[parameter.name + ":" + modifier, operand]]);
        const collect = () => plan(resource.type, params, undefined, false, { collectTerminology: true });
        if (advertised) expect(collect).not.toThrow();
        else expect(collect).toThrow();
      }
    }
  }
});
