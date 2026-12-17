import { beforeAll, describe, expect, test } from "bun:test";
import { capability } from "../capability";
import { inventory } from "../conformance/guide";
import { plan } from "../query";
import { seed, type Access } from "../store";
import { validateResource } from "../wire";
import { filterBoundaryUrl, filterExtensions, type FilterExtension } from "./filter-profile";
import { base, filterQuery, idsOf, searchFixture } from "./search-fixture";

const prefer = "filter-profile=r4";
const publicGrant: Access = { actor: "reader", epoch: "1", scopes: ["public"] };
const cases: [string, string, FilterExtension][] = [
  ["Task", "owner:Practitioner.family sw Man", "typed-hop"],
  ["Task", "_has:Communication:part-of:sender re Practitioner/p", "reverse-predicate"],
  ["Task", "_has:Communication:part-of[sender re Practitioner/p]", "bracketed-reverse"],
  ["Task", '_source eq "https://example.org/app"', "uri-comparison"],
  ["Task", "status exact requested", "exact"],
  ["Task", "authored-on within 2026-01", "within"],
  ["Task", '_text match "ballot review"', "match"],
  ["Task", '_text phrase "ballot review"', "phrase"],
  ["Communication", '_content co "quorum"', "content-substring"],
  ["Communication", 'payload-text co "quorum"', "content-substring"],
];

test("CapabilityStatement, inventory and executable examples cover the same filter extensions", () => {
  const cap = capability();
  validateResource(cap);
  const features = cap.rest[0].extension.find(e => e.url === filterBoundaryUrl)!.extension;
  expect(features).toContainEqual({ url: "negotiation", valueString: "Prefer: " + prefer });
  const codes = Object.keys(filterExtensions);
  expect(features.flatMap(e => e.url === "feature" && "valueCode" in e ? [e.valueCode] : [])).toEqual(codes);
  expect(codes).toEqual([...new Set(cases.map(c => c[2]))]);
  expect(inventory().filterExtensions).toEqual(filterExtensions);
});

test("compiler checks nested paths and repetition operators without parsing literals as syntax", () => {
  const feature = (kind: string, _filter: string) =>
    plan(kind, new URLSearchParams({ _filter })).filterExtension;
  expect(feature("Task", 'summary co "exact match" or _source pr true')).toBeUndefined();
  expect(feature("Task", "part-of[status eq requested].owner pr true")).toBeUndefined();
  expect(feature("Task", "not (part-of[status exact requested].owner pr true)")).toBe("exact");
  expect(feature("Task", "part-of._source sw urn:foo")).toBe("uri-comparison");
  expect(feature("Group", "characteristic[code eq eligible].value eq true")).toBeUndefined();
  expect(feature("Group", "characteristic[code exact eligible].value eq true")).toBe("exact");
  expect(feature("Group", "characteristic[code eq eligible].value exact true")).toBe("exact");
});

describe.skipIf(!process.env.ENGINE_TEST_DB)("R4-306 filter profile", () => {
  const reader = searchFixture();
  beforeAll(async () => {
    const task = {
      resourceType: "Task", status: "requested", intent: "order", authoredOn: "2026-01-15",
      owner: { reference: "Practitioner/p" }, meta: { source: "https://example.org/app" },
      text: { status: "generated", div: '<div xmlns="http://www.w3.org/1999/xhtml">ballot review</div>' },
    };
    await seed(reader.db, [
      { scope: "public", resource: { resourceType: "Practitioner", id: "p", name: [{ family: "Mandel" }] } },
      { scope: "public", resource: { ...task, id: "a" } },
      { scope: "public", resource: { ...task, id: "b" } },
      { scope: "private", resource: { ...task, id: "hidden" } },
      { scope: "public", resource: {
        resourceType: "Communication", id: "c", status: "completed",
        partOf: [{ reference: "Task/a" }], sender: { reference: "Practitioner/p" },
        payload: [{ contentString: "quorum achieved" }],
      } },
    ]);
  });

  test("default extensions match normally and negotiated GET and POST reject each extension", async () => {
    for (const [kind, expression, code] of cases) {
      const query = filterQuery(expression);
      const ids = await reader.matchIds(publicGrant, kind, query);
      expect(ids, expression).toEqual(kind === "Communication" ? ["c"] : expression.startsWith("_has") ? ["a"] : ["a", "b"]);
      for (const method of ["GET", "POST"] as const) {
        const result = await reader.req(publicGrant, method, kind, query, prefer);
        expect(result.status, expression).toBe(400);
        expect(result.body.resourceType).toBe("OperationOutcome");
        expect(result.body.issue[0].diagnostics).toContain(code);
      }
    }
  });

  test("preferences compose, apply to every filter and survive paging with the original visibility", async () => {
    const headers = 'foo="x,y", handling=lenient, FILTER-PROFILE="R4"';
    const page = (op: string) => filterQuery("status " + op + " requested", "_sort=_id&_count=1");
    for (const method of ["GET", "POST"] as const) {
      const first = await reader.req(publicGrant, method, "Task", page("eq") + "&unknown=1", headers);
      expect(first.status).toBe(200);
      expect(first.headers.get("preference-applied")).toBe("handling=lenient, " + prefer);
      expect(first.body.total).toBe(2);
      expect(idsOf(first.body)).toEqual(["a"]);
      expect(first.body.entry.some((e: any) => e.search.mode === "outcome")).toBe(true);
      const next = first.body.link.find((l: any) => l.relation === "next").url;
      const second = await reader.engine.handle(new Request(next, {headers: {prefer}}), publicGrant);
      expect(second.headers.get("preference-applied")).toBe(prefer);
      expect(idsOf(await second.json())).toEqual(["b"]);
      const many = page("eq") + "&_filter=status+exact+requested&unknown=1";
      expect((await reader.req(publicGrant, method, "Task", many, headers)).status).toBe(400);
    }
    const facet = await reader.req(publicGrant, "GET", "Task",
      filterQuery("status exact requested", "_count=0&_facet=status"), prefer);
    expect(facet.status).toBe(400);
    expect(facet.body.issue[0].diagnostics).toContain("exact");
    const defaultPage = await reader.req(publicGrant, "GET", "Task", page("exact"));
    const next = defaultPage.body.link.find((l: any) => l.relation === "next").url;
    expect((await reader.engine.handle(new Request(next, {headers: {prefer}}), publicGrant)).status).toBe(400);
    expect(idsOf(await (await reader.engine.handle(new Request(next), publicGrant)).json())).toEqual(["b"]);
    const unrecognized = await reader.req(publicGrant, "GET", "Task", page("exact"), "filter-profile=other");
    expect(unrecognized.headers.get("preference-applied")).toBeNull();
  });

  test("batch acknowledgements leave failures local to each entry", async () => {
    const response = await reader.engine.handle(new Request(base, {
      method: "POST", headers: { "content-type": "application/fhir+json", prefer },
      body: JSON.stringify({ resourceType: "Bundle", type: "batch", entry: ["eq", "exact"].map(op => ({
        request: { method: "GET", url: "Task?" + filterQuery("status " + op + " requested") },
      })) }),
    }), publicGrant);
    expect(response.headers.get("preference-applied")).toBe(prefer);
    const { entry } = await response.json() as any;
    expect(idsOf(entry[0].resource)).toEqual(["a", "b"]);
    expect(entry[1].response.status).toBe("400");
    expect(entry[1].response.outcome.issue[0].diagnostics).toContain("exact");
  });
});
