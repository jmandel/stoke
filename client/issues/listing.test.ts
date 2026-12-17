import { expect, test } from "bun:test";
import { issueToTask, taskToIssue, type Tracker } from "../../src/model";
import { csv, names, revisionTable } from "./query";
import { completeSelection, isProjection, listingPath } from "./listing";
import { inScope } from "../../src/ballot/rules";

const path = "Task?status=requested&_count=50&_total=accurate&_maxresults=50";
const tracker = {
  id: "tracker-fhir",
  key: "FHIR",
  states: [
    {
      code: "submitted",
      name: "Submitted",
      category: "new",
      taskStatus: "requested",
    },
  ],
  resolutions: [{ code: "done", name: "Accepted", taskStatus: "completed" }],
  types: [{ code: "change-request", name: "Change request" }],
  fields: [{ key: "specification", type: "text" }],
} as Tracker;
const directory = {
  trackers: [tracker],
  spaces: [],
  users: new Map(),
  me: "p",
};
function full(id: string) {
  return {
    ...issueToTask(
      {
        key: "FHIR-" + id,
        tracker: tracker.id,
        versionId: "3",
        id,
        space: "space-one",
        type: "change-request",
        summary: "Title | punctuation",
        status: "submitted",
        priority: "routine",
        assignee: "p",
        reporter: "q",
        labels: ["urgent"],
        fields: { specification: ["guide"] },
        description: "Original note",
        parent: "parent",
        links: [],
        created: "2026-01-01",
        updated: "2026-02-01",
        done: false,
        due: "2026-03-01",
        resolution: "done",
      },
      tracker,
    ),
    meta: { versionId: "3" },
    executionPeriod: { end: "2026-01-09" },
    text: { div: "Full narrative" },
    input: [{ type: { text: "detail" }, valueString: "input retained" }],
  };
}
function projected(id: string) {
  const keep = new Set(
    new URLSearchParams(listingPath(path, true).split("?")[1])
      .get("_elements")!
      .split(","),
  );
  keep.add("resourceType");
  const resource = Object.fromEntries(
    Object.entries(full(id)).filter(([key]) => keep.has(key)),
  );
  resource.meta = { ...full(id).meta, tag: [{ code: "SUBSETTED" }] };
  return taskToIssue(resource);
}

test("only native list requests receive top-level projection, including branch unions", () => {
  for (const base of [
    path,
    "Task/$or?branch=Task%3Fstatus%3Drequested&_count=25",
  ]) {
    expect(listingPath(base, false)).toBe(base);
    expect(listingPath(base, true).split("&_elements=")[0]).toBe(base);
  }
});

test("all workbench fields, custom columns, ballot scope and revision exports agree", () => {
  const columns = [...Object.keys(names), "field:specification"];
  const labels = { ...names, "field:specification": "Specification" };
  const item = projected("1");
  const source = taskToIssue(full("1"));
  expect(isProjection(item)).toBe(true);
  expect(item.raw.note).toBeUndefined();
  expect(item.raw.text).toBeUndefined();
  expect(item.raw.input).toBeUndefined();
  expect(csv([item], columns, directory, labels)).toEqual(
    csv([source], columns, directory, labels),
  );
  expect(revisionTable([item], columns, directory, labels)).toEqual(
    revisionTable([source], columns, directory, labels),
  );
  expect(
    inScope(
      {
        id: "r",
        phase: "open",
        opens: "",
        ends: "",
        specification: "guide",
        artifacts: [],
        pages: [],
      },
      item,
    ),
  ).toBe(true);
});

test("bulk editing fetches exact revisions in batches and preserves selected order, notes, ancestry and input", async () => {
  const items = Array.from({ length: 51 }, (_, i) => projected(String(i)));
  let reads = 0;
  const result = await completeSelection(items, async (path) => {
    reads++;
    const search = new URLSearchParams(path.split("?")[1]);
    expect(search.has("_elements")).toBe(false);
    return {
      entry: search
        .get("_id")!
        .split(",")
        .reverse()
        .map((id) => ({ resource: full(id) })),
    };
  });
  expect(reads).toBe(2);
  expect(result.map((i) => i.id)).toEqual(items.map((i) => i.id));
  const task = issueToTask({ ...result[0], priority: "stat" }, tracker);
  expect(task.note).toEqual(full("0").note);
  expect(task.partOf).toEqual(full("0").partOf);
  expect(task.input).toEqual(full("0").input);
});

test("missing, duplicate, incorrect, changed and partial revisions block edits", async () => {
  const item = projected("1");
  for (const records of [
    [],
    [full("1"), full("1")],
    [full("2")],
    [{ ...full("1"), identifier: full("2").identifier }],
    [{ ...full("1"), meta: { versionId: "4" } }],
    [item.raw],
  ]) {
    await expect(
      completeSelection([item], async () => ({
        entry: records.map((resource) => ({ resource })),
      })),
    ).rejects.toThrow();
  }
});
