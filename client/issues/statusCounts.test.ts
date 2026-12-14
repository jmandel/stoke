import { expect, test } from "bun:test";
import { NS, CS_STATE, type Tracker } from "../../src/model";
import { statusCounts } from "./statusCounts";
import { type Directory } from "./query";

const d: Directory = {
  trackers: [{
    id: "tfhir", key: "FHIR", name: "FHIR",
    states: [{ name: "Submitted", code: "submitted" }, { name: "Waiting for Input", code: "waiting" }],
  } as Tracker],
  users: new Map(),
  spaces: [],
  me: "chair",
};
function bucket(field: string, code: string, count: number, system?: string) {
  return {
    url: NS + "/StructureDefinition/task-facet",
    extension: [
      { url: "field", valueCode: field },
      { url: "value", valueCoding: { system, code } },
      { url: "count", valueInteger: count },
    ],
  };
}
test("one count over the reduced disjunction keeps nested status clauses and the drill-down sort", async () => {
  const paths: string[] = [];
  const rows = await statusCounts(
    "done = false AND (status = Submitted OR assignee = currentUser()) ORDER BY priority, key DESC", d, undefined, true,
    async (path) => {
      paths.push(path);
      return { total: 10, meta: { extension: [
        bucket("status", "completed", 4), bucket("status", "cancelled", 1), bucket("status", "rejected", 2), bucket("status", "accepted", 3),
      ] } };
    },
  );
  expect(paths).toHaveLength(1);
  const [endpoint, query] = paths[0].split("?");
  const params = new URLSearchParams(query);
  expect(endpoint).toBe("Task/$or");
  expect(params.getAll("branch")).toHaveLength(2);
  const clauses = params.getAll("branch").map((s) => new URLSearchParams(s.slice(5)));
  expect(clauses[0].get("business-status")).toBe(CS_STATE + "|submitted");
  expect(clauses[1].get("owner")).toBe("Practitioner/" + d.me);
  expect(clauses.some((p) => p.has("status:not"))).toBeFalse();
  expect(params.get("_facet")).toBe("status");
  expect(params.get("_summary")).toBe("count");
  expect(params.has("_sort")).toBeFalse();
  expect(rows).toEqual([
    { name: "Open", n: 5, query: "(status = Submitted OR assignee = currentUser()) AND done = false ORDER BY priority, key DESC" },
    { name: "Done", n: 5, query: "(status = Submitted OR assignee = currentUser()) AND done = true ORDER BY priority, key DESC" },
  ]);
});

test("tracker status codes use the workflow system and include zero buckets", async () => {
  const rows = await statusCounts("tracker = FHIR AND status = Submitted", d, "tfhir", true, async (path) => {
    const params = new URLSearchParams(path.split("?")[1]);
    expect(params.get("tracker")).toBe("Basic/tfhir");
    expect(params.get("_facet")).toBe("business-status");
    expect(params.has("business-status")).toBeFalse();
    return { total: 2, meta: { extension: [
      bucket("business-status", "waiting", 2, CS_STATE), bucket("business-status", "waiting", 3, "urn:another"),
      bucket("business-status", "submitted", 1, "urn:another"),
    ] } };
  });
  expect(rows).toEqual([
    { name: "Submitted", n: 0, query: "tracker = FHIR AND status = Submitted" },
    { name: "Waiting for Input", n: 2, query: 'tracker = FHIR AND status = "Waiting for Input"' },
  ]);
});

test("empty result is distinct from missing counts, with no cross-scope retry", async () => {
  const empty = await statusCounts("", d, undefined, true, async () => ({ total: 0 }));
  expect(empty.map((r) => r.n)).toEqual([0, 0]);
  let attempts = 0;
  await expect(statusCounts("", d, undefined, true, async () => {
    attempts++;
    return { total: 10 };
  })).rejects.toThrow("unavailable");
  expect(attempts).toBe(1);
});

test("servers without task facets still use ordinary count searches", async () => {
  const paths: string[] = [];
  const rows = await statusCounts("done = true", d, undefined, false, async (path) => {
    paths.push(path);
    return { total: 10 };
  });
  expect(paths).toHaveLength(2);
  expect(paths.every((p) => p.includes("_summary=count") && !p.includes("_facet"))).toBeTrue();
  expect(rows.map((r) => r.n)).toEqual([10, 10]);
});
