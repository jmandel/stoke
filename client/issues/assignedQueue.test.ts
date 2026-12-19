import { expect, test } from "bun:test";
import { COMMUNITY, EXT, SYS_ISSUE_KEY } from "../../src/model";
import { assignedPage, assignedPath, supportsAssignments } from "./assignedQueue";

const task = { type: "Task", searchParam: [{ name: "responsible-unit", type: "reference" }] };
const group = { type: "Group", searchParam: [{ name: "home-unit", type: "reference" }] };
const metadata = (...resource: unknown[]) => ({
  resourceType: "CapabilityStatement", rest: [{ mode: "server", resource }],
});

test("the server must advertise both reference searches", () => {
  expect(supportsAssignments(metadata(task, group))).toBe(true);
  expect(supportsAssignments(metadata(task))).toBe(false);
  expect(supportsAssignments(metadata(group))).toBe(false);
  expect(supportsAssignments(metadata(group, { type: "Task", searchParam: [{ name: "responsible-unit", type: "token" }] }))).toBe(false);
  const client = metadata(task, group);
  client.rest[0].mode = "client";
  expect(supportsAssignments(client)).toBe(false);
  expect(supportsAssignments(undefined)).toBe(false);
});

test("home organization searches default to open issues", () => {
  const [type, query] = assignedPath("Unit.42").split("?");
  expect(type).toBe("Task");
  expect(Object.fromEntries(new URLSearchParams(query))).toEqual({
    "responsible-unit": "Organization/Unit.42", "status:not": "completed,cancelled", _sort: "-modified", _count: "5",
  });
  expect(() => assignedPath("Unit&space=other")).toThrow();
  expect(() => assignedPath("")).toThrow();
});

const entry = (unit: string, key = "TEST-1") => ({
  resource: {
    resourceType: "Task", id: key, status: "requested",
    identifier: [{ system: SYS_ISSUE_KEY, value: key }],
    description: "Example",
    extension: [
      { url: EXT.issueTracker, valueReference: { reference: "Basic/tracker" } },
      { url: COMMUNITY.responsibleUnit, valueReference: { reference: "Organization/" + unit } },
    ],
  },
});
const bundle = (...entry: unknown[]) => ({ resourceType: "Bundle", type: "searchset", entry });

test("only assigned matches appear, including across trackers, in server order", () => {
  const other = entry("u", "OTHER-2");
  other.resource.extension[0].valueReference.reference = "Basic/another";
  const result = assignedPage(bundle(
    other,
    { ...entry("other"), search: { mode: "include" } },
    entry("u"),
  ), "u");
  expect(result.issues.map(i => i.key)).toEqual(["OTHER-2", "TEST-1"]);
  expect(assignedPage(bundle(), "u").issues).toEqual([]);
});

test("an ignored filter, legacy placement or partial result fails closed", () => {
  const legacy = entry("u");
  legacy.resource.extension.push({ url: EXT.issueSpace, valueReference: { reference: "Group/u" } });
  const partial = { resource: { ...entry("u").resource, meta: { tag: [{ code: "SUBSETTED" }] } } };
  for (const bad of [entry("v"), legacy, partial]) {
    expect(() => assignedPage(bundle(entry("u"), bad), "u")).toThrow();
  }
});

test("only an opaque Task cursor can continue a nonempty page", () => {
  const paged = (url: string) => ({ ...bundle(entry("u")), link: [{ relation: "next", url }] });
  expect(assignedPage(paged("https://example.org/fhir/Task?_cursor=abc"), "u").next).toBe("Task?_cursor=abc");
  for (const url of ["/fhir/Task?_count=500", "Group?_cursor=q", "Task?_cursor=q&space=all"]) {
    expect(() => assignedPage(paged(url), "u")).toThrow();
  }
  expect(() => assignedPage({ ...paged("Task?_cursor=q"), entry: [] }, "u")).toThrow();
});

test("closed issues require explicit inclusion on both request and response", () => {
  const all = { includeClosed: true };
  expect(assignedPath("u", all)).toBe("Task?responsible-unit=Organization/u&_sort=-modified&_count=5");
  for (const status of ["completed", "cancelled"]) {
    const closed = entry("u", "TEST-2");
    closed.resource.status = status;
    const page = bundle(entry("u"), closed);
    expect(() => assignedPage(page, "u")).toThrow("open issue");
    expect(assignedPage(page, "u", all).issues.map(i => i.done)).toEqual([false, true]);
    expect(() => assignedPage(page, "other", all)).toThrow("assignment");
  }
  const incomplete = entry("u");
  incomplete.resource.status = "";
  expect(() => assignedPage(bundle(incomplete), "u")).toThrow("open issue");
});

test("an all-status bootstrap cursor cannot continue the open queue", () => {
  const page = (url: string) => ({
    ...bundle(entry("u")),
    link: [{ relation: "self", url }, { relation: "next", url: "Task?_cursor=next" }],
  });
  const all = { includeClosed: true };
  const bootstrap = page(assignedPath("u", all));
  expect(() => assignedPage(bootstrap, "u")).toThrow("open issue search");
  expect(assignedPage(bootstrap, "u", all).next).toBe("Task?_cursor=next");
  for (const url of [assignedPath("u"), "Task?_cursor=previous"]) {
    expect(assignedPage(page(url), "u").next).toBe("Task?_cursor=next");
  }
});
