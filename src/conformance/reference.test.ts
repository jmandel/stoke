import { expect, test } from "bun:test";
import { check } from "../../scripts/reference";
import { catalog, shipped } from "./catalog";
import { definitions } from "./definitions";
import { reference } from "./reference";
import { NS } from "../model";

const get = (path: string, method = "GET") => reference(new Request("https://local/reference" + path, { method }));

test("all bundled artifacts validate, round-trip and have a readable HTML page", async () => {
  const c = catalog();
  check(c);
  const index = (await get("/index.json").json()) as typeof c.entries;
  expect(index).toEqual(c.entries);
  const response = get("/definitions.json");
  expect(response.headers.get("content-type")).toContain("application/fhir+json");
  const bundle = (await response.json()) as typeof c.bundle;
  expect(bundle.type).toBe("collection");
  expect(new Set(bundle.entry.map((x) => x.fullUrl)).size).toBe(index.length);
  const indexHtml = await get("").text();
  for (const [n, entry] of index.entries()) {
    expect(indexHtml).toContain('href="' + entry.href + '"');
    const html = await get("/" + entry.path).text();
    expect(html).toContain(entry.canonical);
    expect(await get("/" + entry.path + ".json").json()).toEqual(bundle.entry[n].resource);
    expect(bundle.entry[n].fullUrl).toBe(NS + "/" + entry.path);
  }
});

test("the reference includes both directions of a binding and the associated search parameter", async () => {
  expect(await get("?q=Task.businessStatus").text()).toContain("/reference/StructureDefinition/issue");
  const profile = await get("/StructureDefinition/issue").text();
  expect(profile).toContain("Task.businessStatus");
  expect(profile).toContain('href="/reference/ValueSet/workflow-state"');
  const ext = await get("/StructureDefinition/issue-tracker").text();
  expect(ext).toContain('/reference/StructureDefinition/issue"');
  expect(ext).toContain('/reference/SearchParameter/task-tracker"');
  const results = await get("?base=Composition&kind=SearchParameter&q=parent").text();
  expect(results).toContain("/reference/SearchParameter/composition-parent-page");
  expect(results).not.toContain("/reference/SearchParameter/task-tracker");
});

test("the offline reference excludes observed labels and publishes the attendance choices in wiki updates", () => {
  const observed = definitions([], { labelsInUse: new Set(["only-on-instance"]) });
  expect(observed.find((r) => r.id === "label" && r.resourceType === "CodeSystem").concept[0].code).toBe(
    "only-on-instance"
  );
  expect(JSON.stringify(shipped())).not.toContain("only-on-instance");
  const wiki = definitions([], { wikiOnly: true });
  for (const id of ["attendance-decision", "attendance-role", "attendance-mark"]) {
    expect(wiki.filter((r) => r.id === id).map((r) => r.resourceType)).toEqual(["CodeSystem", "ValueSet"]);
  }
  expect(definitions([], { workflowsOnly: true }).some((r) => r.id === "attendance-role")).toBe(false);
});

test("validation rejects missing bindings, duplicate artifacts and unreadable search expressions", () => {
  const resources = shipped();
  expect(() =>
    check(catalog(resources.filter((r) => r.resourceType !== "ValueSet" || r.id !== "workflow-state")))
  ).toThrow("unresolved");
  expect(() => check(catalog([...resources, resources[0]]))).toThrow("duplicate identity");
  resources.find((r) => r.resourceType === "SearchParameter").expression = "Task.extension(";
  expect(() => check(catalog(resources))).toThrow();
});

test("read-only endpoints reject unknown resources and escape reflected search text", async () => {
  expect(get("/StructureDefinition/issue", "POST").status).toBe(405);
  expect(await get("", "HEAD").text()).toBe("");
  expect(get("/Task/example").status).toBe(404);
  const page = await get("?q=" + encodeURIComponent('"><script>boom()</script>')).text();
  expect(page).not.toContain("<script>");
  expect(page).toContain("&lt;script&gt;");
});
