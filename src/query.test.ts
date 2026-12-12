import { expect, test } from "bun:test";
import { compileQuery, runCompiled } from "./query";
import { CS_STATE, NS, STOKE_WORKFLOW, type Tracker } from "./model";

const SIA: Tracker = { id: "tr-sia", key: "SIA", name: "SMART Imaging Access", counter: 0, readOnly: false, ...STOKE_WORKFLOW };
const FHIR: Tracker = {
  id: "tr-fhir", key: "FHIR", name: "FHIR", counter: 0, readOnly: true, source: "https://jira.hl7.org/projects/FHIR",
  states: [
    { code: "triaged", name: "Triaged", category: "indeterminate", taskStatus: "in-progress", column: "Triaged" },
    { code: "resolved-change-required", name: "Resolved - change required", category: "indeterminate", taskStatus: "in-progress" },
    { code: "published", name: "Published", category: "done", taskStatus: "completed" },
  ],
  resolutions: [{ code: "persuasive", name: "Persuasive", taskStatus: "completed" }],
  types: [{ code: "change-request", name: "Change Request", pickable: true }],
  fields: [{ key: "workgroup", name: "Work Group", type: "choice", multiple: false }, { key: "specification", name: "Specification", type: "choice", multiple: true }],
};
const ctx = {
  me: "u-me", userByName: (s: string) => s, sprintByName: (s: string) => s, issueIdByKey: (k: string) => k.toLowerCase(),
  trackers: [SIA, FHIR], spaceIdByKey: (k: string) => (k.toUpperCase() === "FHIRI" ? "g-fhiri" : k.toUpperCase() === "SIA" ? "g-sia" : undefined),
};
const dec = (s: string) => decodeURIComponent(s);

test("text ~ is full-text search on the issue's narrative (_text); summary ~ stays a substring search", () => {
  expect(dec(compileQuery(`text ~ "kickoff call"`, ctx).query)).toBe("Task?_text=kickoff call&_sort=-_lastUpdated");
  expect(compileQuery(`summary ~ kick`, ctx).query).toBe("Task?summary:contains=kick&_sort=-_lastUpdated");
});

test("tracker and space are separate: tracker = the key prefix's Basic, space = the owning Group", () => {
  expect(compileQuery(`tracker = FHIR`, ctx).query).toBe("Task?tracker=Basic/tr-fhir&_sort=-_lastUpdated");
  expect(compileQuery(`space = FHIRI`, ctx).query).toBe("Task?space=Group/g-fhiri&_sort=-_lastUpdated");
  expect(compileQuery(`space in (FHIRI, SIA)`, ctx).query).toBe("Task?space=Group/g-fhiri,Group/g-sia&_sort=-_lastUpdated");
  expect(() => compileQuery(`project = SIA`, ctx)).toThrow(/project.*gone.*tracker.*space/);
  expect(() => compileQuery(`tracker = NOPE`, ctx)).toThrow(/No tracker “NOPE”/);
  expect(() => compileQuery(`space = NOPE`, ctx)).toThrow(/No space with key/);
});

test("status, resolution and type names resolve in every tracker; done is the category", () => {
  expect(dec(compileQuery(`status = Triaged`, ctx).query)).toBe(`Task?business-status=${CS_STATE}|triaged&_sort=-_lastUpdated`);
  expect(dec(compileQuery(`status != "Resolved - change required"`, ctx).query)).toBe(`Task?business-status:not=${CS_STATE}|resolved-change-required&_sort=-_lastUpdated`);
  expect(dec(compileQuery(`type = "Change Request"`, ctx).query)).toContain("code=");
  expect(dec(compileQuery(`resolution = Persuasive`, ctx).query)).toContain(`resolution=${NS}/CodeSystem/resolution|persuasive`);
  expect(dec(compileQuery(`done = false`, ctx).query)).toBe("Task?status:not=completed,cancelled&_sort=-_lastUpdated");
  expect(() => compileQuery(`status = Nowhere`, ctx)).toThrow(/Unknown status “Nowhere”/);
});

test("custom fields: by key or by name, on the field token", () => {
  const sys = `${NS}/field/workgroup|`;
  expect(dec(compileQuery(`workgroup = "FHIR Infrastructure"`, ctx).query)).toBe(`Task?field=${sys}fhir-infrastructure&_sort=-_lastUpdated`);
  expect(dec(compileQuery(`"Work Group" = fhir-i`, ctx).query)).toBe(`Task?field=${sys}fhir-i&_sort=-_lastUpdated`);
  expect(dec(compileQuery(`tracker = FHIR AND workgroup = "FHIR Infrastructure" AND status != Published`, ctx).query))
    .toBe(`Task?tracker=Basic/tr-fhir&field=${sys}fhir-infrastructure&business-status:not=${CS_STATE}|published&_sort=-_lastUpdated`);
  expect(() => compileQuery(`workgroup is EMPTY`, ctx)).toThrow(/can't be searched/);
  expect(() => compileQuery(`colour = red`, ctx)).toThrow(/a tracker's field: workgroup, specification/);
});

test("text ~ inside OR runs as its own branch (it has no _filter form)", () => {
  const c = compileQuery(`tracker = SIA OR text ~ "DICOMweb"`, ctx);
  expect(c.branches).toEqual(["Task?tracker=Basic/tr-sia", "Task?_text=DICOMweb"]);
  expect(c.fallback).toBeUndefined();
});

test("OR: the branches' ids are merged by one search sent as POST Task/_search, however many there are", async () => {
  const c = compileQuery(`tracker = SIA OR type = Bug ORDER BY key`, ctx);
  const ids = Array.from({ length: 600 }, (_, i) => `00000000-0000-4000-8000-${String(i).padStart(12, "0")}`);
  const posted: [string, string][] = [];
  const r = await runCompiled(c, {
    get: async () => { throw new Error("no GET for the merge"); },
    all: async (p) => (p.includes("tr-sia") ? ids.slice(0, 400) : ids.slice(300)).map((id) => ({ id })),
    search: async (type, params) => { posted.push([type, params]); return { resourceType: "Bundle", total: 600 }; },
  });
  expect(r.merged).toBe(600);
  expect(r.fellBack).toBeUndefined();
  expect(posted[0][0]).toBe("Task");
  expect(new URLSearchParams(posted[0][1]).get("_id")!.split(",").length).toBe(600);
  expect(new URLSearchParams(posted[0][1]).get("_count")).toBe("50");
});

test("OR: a union too long for HAPI's 50 kB search body is not sent (fallback, else a narrow-the-query error)", async () => {
  const c = compileQuery(`tracker = SIA OR type = Bug ORDER BY key`, ctx);
  const ids = Array.from({ length: 3600 }, (_, i) => `jira-fhir-${10000 + i}`); // ~54 kB of ids, under MAX_MERGED_IDS
  const posted: string[] = [];
  const io = { get: async (p: string) => ({ resourceType: "Bundle", total: 1, fellBackTo: p }), all: async () => ids.map((id) => ({ id })), search: async (_t: string, p: string) => { posted.push(p); return {}; } };
  if (c.fallback) expect((await runCompiled(c, io)).fellBack).toBe(true);
  else await expect(runCompiled(c, io)).rejects.toThrow("too many to merge");
  expect(posted.length).toBe(0);
  // 2,500 such ids (40 kB, 45 kB form-encoded) still merge.
  ids.length = 2500;
  expect((await runCompiled(c, io)).merged).toBe(2500);
});
