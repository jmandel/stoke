import { expect, test } from "bun:test";
import { compileQuery, issueSearchPath } from "./query";
import { CS_STATE, NS, joinTracker, type Tracker } from "./model";
import { BASIC } from "./workflow/templates";

const SIA: Tracker = joinTracker({ id: "tr-sia", key: "SIA", name: "SMART Imaging Access", counter: 0, workflow: BASIC.workflow.id, fieldSet: BASIC.fieldSet.id }, BASIC.workflow, BASIC.fieldSet);
const FHIR: Tracker = {
  id: "tr-fhir", key: "FHIR", name: "FHIR", counter: 0, source: "https://jira.hl7.org/projects/FHIR",
  workflow: "wf", fieldSet: "fs", workflowKey: "fhir", workflowName: "FHIR", fieldSetName: "HL7", transitions: [], locked: [],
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
  expect(dec(compileQuery(`text ~ "kickoff call"`, ctx).query)).toBe("Task?_text=kickoff call&_sort=-modified");
  expect(compileQuery(`summary ~ kick`, ctx).query).toBe("Task?summary:contains=kick&_sort=-modified");
});

test("tracker and space are separate: tracker = the key prefix's Basic, space = the owning Group", () => {
  expect(compileQuery(`tracker = FHIR`, ctx).query).toBe("Task?tracker=Basic/tr-fhir&_sort=-modified");
  expect(compileQuery(`space = FHIRI`, ctx).query).toBe("Task?space=Group/g-fhiri&_sort=-modified");
  expect(compileQuery(`space in (FHIRI, SIA)`, ctx).query).toBe("Task?space=Group/g-fhiri,Group/g-sia&_sort=-modified");
  expect(() => compileQuery(`project = SIA`, ctx)).toThrow(/project.*gone.*tracker.*space/);
  expect(() => compileQuery(`tracker = NOPE`, ctx)).toThrow(/No tracker “NOPE”/);
  expect(() => compileQuery(`space = NOPE`, ctx)).toThrow(/No space with key/);
});

test("status, resolution and type names resolve in every tracker; done is the category", () => {
  expect(dec(compileQuery(`status = Triaged`, ctx).query)).toBe(`Task?business-status=${CS_STATE}|triaged&_sort=-modified`);
  expect(dec(compileQuery(`status != "Resolved - change required"`, ctx).query)).toBe(`Task?business-status:not=${CS_STATE}|resolved-change-required&_sort=-modified`);
  expect(dec(compileQuery(`type = "Change Request"`, ctx).query)).toContain("code=");
  expect(dec(compileQuery(`resolution = Persuasive`, ctx).query)).toContain(`resolution=${NS}/CodeSystem/resolution|persuasive`);
  expect(dec(compileQuery(`done = false`, ctx).query)).toBe("Task?status:not=completed,cancelled&_sort=-modified");
  expect(() => compileQuery(`status = Nowhere`, ctx)).toThrow(/Unknown status “Nowhere”/);
});

test("custom fields: by key or by name, on the field token", () => {
  const sys = `${NS}/field/workgroup|`;
  expect(dec(compileQuery(`workgroup = "FHIR Infrastructure"`, ctx).query)).toBe(`Task?field=${sys}fhir-infrastructure&_sort=-modified`);
  expect(dec(compileQuery(`"Work Group" = fhir-i`, ctx).query)).toBe(`Task?field=${sys}fhir-i&_sort=-modified`);
  expect(dec(compileQuery(`tracker = FHIR AND workgroup = "FHIR Infrastructure" AND status != Published`, ctx).query))
    .toBe(`Task?tracker=Basic/tr-fhir&field=${sys}fhir-infrastructure&business-status:not=${CS_STATE}|published&_sort=-modified`);
  expect(() => compileQuery(`colour = red`, ctx)).toThrow(/a tracker's field: workgroup, specification/);
});

test("text ~ inside OR runs as its own branch (it has no _filter form)", () => {
  const c = compileQuery(`tracker = SIA OR text ~ "DICOMweb"`, ctx);
  expect(c.branches).toEqual(["Task?tracker=Basic/tr-sia", "Task?_text=DICOMweb"]);
  expect(c.fallback).toBeUndefined();
});

test("one paging path preserves both branches and requested sort", () => {
  const c=compileQuery("tracker = SIA OR type = Bug ORDER BY key",ctx);
  const path=new URL(issueSearchPath(c,100,20),"http://localhost/fhir/");
  expect(path.pathname).toBe("/fhir/Task/$or");
  expect(path.searchParams.getAll("branch")).toEqual(c.branches!);
  expect(path.searchParams.get("_sort")).toBe("identifier");
  expect(path.searchParams.get("_offset")).toBe("100");
  expect(path.searchParams.get("_count")).toBe("20");
  expect(issueSearchPath(compileQuery("type = Bug",ctx))).toContain("_sort=-modified,_id&");
});

test("field presence scopes the token to a single custom field's system", () => {
  const token = NS + "/field/workgroup|";
  expect(dec(compileQuery("workgroup is empty", ctx).query)).toBe(`Task?field:not=${token}&_sort=-modified`);
  expect(dec(compileQuery("workgroup is not empty", ctx).query)).toBe(`Task?field=${token}&_sort=-modified`);
  expect(compileQuery("workgroup is empty OR workgroup = CDS", ctx).branches?.map(dec))
    .toEqual([`Task?field:not=${token}`, `Task?field=${token}cds`]);
});

test("positive status alternatives become one native search without changing NOT or mixed operators",()=>{
  const native=compileQuery('tracker = FHIR AND status in (Triaged, Published)',ctx);
  expect(compileQuery('tracker = FHIR AND (status = Triaged OR status in (Published, Triaged))',ctx)).toEqual(native);
  expect(compileQuery('status != Triaged OR status = Published',ctx).branches).toHaveLength(2);
  expect(compileQuery('NOT (status = Triaged OR status = Published)',ctx).query).toContain("business-status:not=");
});
test("fall back before expanding a billion combinations during editing",()=>{
  const q=Array.from({length:30},(_,i)=>"(status = Triaged OR labels = test"+i+")").join(" AND ");
  expect(compileQuery(q,ctx).usesFilter).toBe(true);
});

import { filterCodes, suggest } from "./querySuggest";
test("specification completion before ORDER BY preserves the suffix and uses the indexed code", () => {
  const q='done = false AND specification="smar ORDER BY updated DESC';
  const result=suggest(q,q.indexOf(" ORDER"),{trackers:[FHIR],spaces:[],users:[],labels:[],epics:[]},{
    values:f=>f==="specification"?[{label:"FHIR-smart",hint:"SMART on FHIR",insert:"FHIR-smart",kind:"value"}]:[]
  });
  expect(q.slice(0,result.from)+result.items[0].insert+q.slice(result.to)).toBe("done = false AND specification=FHIR-smart ORDER BY updated DESC");
});
test("dependent options respect explicit spec selections during incomplete editing",()=>{
  expect([...filterCodes('specification IN ("FHIR-smart", FHIR-core) AND relatedpages="sm','specification')]).toEqual(["fhir-smart","fhir-core"]);
  expect([...filterCodes('specification != FHIR-core AND text ~ "specification=FHIR-smart"','specification')]).toEqual([]);
});
