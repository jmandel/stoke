import { expect, test } from "bun:test";
import { compileQuery, issueSearchPath } from "./query";
import { CS_STATE, NS, SYS_ISSUE_KEY, joinTracker, type Tracker } from "./model";
import { issueFields } from "./querySuggest";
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
  fields: [{ key: "reviewteam", name: "Review Team", type: "choice", multiple: false }, { key: "specification", name: "Specification", type: "choice", multiple: true }],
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
  const sys = `${NS}/field/reviewteam|`;
  expect(dec(compileQuery(`reviewteam = "FHIR Infrastructure"`, ctx).query)).toBe(`Task?field=${sys}fhir-infrastructure&_sort=-modified`);
  expect(dec(compileQuery(`"Review Team" = fhir-i`, ctx).query)).toBe(`Task?field=${sys}fhir-i&_sort=-modified`);
  expect(dec(compileQuery(`tracker = FHIR AND reviewteam = "FHIR Infrastructure" AND status != Published`, ctx).query))
    .toBe(`Task?tracker=Basic/tr-fhir&field=${sys}fhir-infrastructure&business-status:not=${CS_STATE}|published&_sort=-modified`);
  expect(() => compileQuery(`colour = red`, ctx)).toThrow(/a tracker's field: reviewteam, specification/);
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
  const token = NS + "/field/reviewteam|";
  expect(dec(compileQuery("reviewteam is empty", ctx).query)).toBe(`Task?field:not=${token}&_sort=-modified`);
  expect(dec(compileQuery("reviewteam is not empty", ctx).query)).toBe(`Task?field=${token}&_sort=-modified`);
  expect(compileQuery("reviewteam is empty OR reviewteam = CDS", ctx).branches?.map(dec))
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

test("embedded issue previews can opt out of a full result snapshot", () => {
  const recent = compileQuery("ORDER BY updated DESC", ctx);
  expect(issueSearchPath(recent, 0, 8, true)).toBe("Task?_sort=-modified,_id&_count=8&_offset=0&_total=none&_maxresults=8");
  expect(issueSearchPath(recent, 0, 8)).toEndWith("_total=accurate");
  expect(issueSearchPath(recent, 8, 8, false, true)).toEndWith("_offset=8&_total=accurate&_maxresults=8");
  expect(issueSearchPath(recent, 8, 8, true)).toEndWith("_total=accurate");
});

test("negotiated filters keep token systems, ranges, references and correlated child expressions", () => {
  const native = { ...ctx, nativeFilter: true };
  expect(() => compileQuery("resolved >= 2026-01-01", native)).toThrow(/resolution date/);
  expect(compileQuery("resolved >= 2026-01-01", ctx).query).toContain("period=ge2026-01-01");
  const query = [
    "(status = Triaged OR assignee = currentUser())",
    "(labels != blocked OR created = 2026-02-01)",
    "(reviewteam IS EMPTY OR tracker = FHIR)",
    "(space = FHIRI OR commenter = josh)",
    "(done = false OR text ~ quorum)",
  ].join(" AND ");
  const result = compileQuery(query, native);
  expect(result.usesFilter).toBe(true);
  expect(result.branches).toBeUndefined();
  expect(result.filter).toContain("business-status exact " + CS_STATE + "|triaged");
  expect(result.filter).toContain("not (label exact " + NS + "/CodeSystem/label|blocked)");
  expect(result.filter).toContain("authored-on within 2026-02-01");
  expect(result.filter).toContain("owner re Practitioner/u-me");
  expect(result.filter).toContain("tracker re Basic/tr-fhir");
  expect(result.filter).toContain("space re Group/g-fhiri");
  expect(result.filter).toContain("not (field exact " + NS + "/field/reviewteam|)");
  expect(result.filter).toContain("_has:Communication:part-of:sender re Practitioner/josh");
  expect(result.filter).toContain("_text match quorum");
  expect(() => compileQuery(query, ctx)).toThrow(/HAPI/);
  const child = 'hasChild = "done = false AND (assignee IS EMPTY OR summary ~ quorum)" OR tracker = SIA';
  expect(compileQuery(child, native).filter).toBe(
    "_has:Task:part-of[not (status exact completed or status exact cancelled) and (owner pr false or summary co quorum)] or tracker re Basic/tr-sia"
  );
  expect(() => compileQuery(child, ctx)).toThrow();
  expect(() => compileQuery('hasChild = "hasChild = foo"', native)).toThrow();
  expect(() => compileQuery('hasChild = "done = false ORDER BY key"', native)).toThrow();
});

test("native Boolean token literals retain a pipe in the label code", () => {
  const result = compileQuery('labels = "a|b" OR hasChild = "summary ~ release"', {...ctx, nativeFilter:true});
  expect(result.filter).toContain("label exact " + JSON.stringify(NS + "/CodeSystem/label|a\\|b"));
});

test("group aliases use only the canonical assignment and its visible home", () => {
  const stale = { ...FHIR, fields: ["workgroup", "accelerator"].map(key => ({...FHIR.fields[0],key,name:key})) };
  const trackers = [stale];
  const homes = [{ key: "FHIRI", name: "FHIR Infrastructure", homeUnit: "unit-fhiri" }];
  const native = { ...ctx, trackers, homes, nativeFilter: true };
  const vocab = {trackers, spaces:homes, users:[], labels:[], epics:[]};
  const fields = issueFields(trackers).map(f => f.name);
  expect(fields).not.toContain("workgroup");
  expect(fields).not.toContain("accelerator");
  for (const field of ["workGroup", '"Work Group"', "accelerator"]) {
    expect(compileQuery(field + ' = "FHIR Infrastructure"', native)).toEqual(compileQuery("responsible = FHIRI", native));
    expect(compileQuery(field + " IS EMPTY", native)).toEqual(compileQuery("responsible IS EMPTY", native));
    expect(() => compileQuery(field + " = hidden", native)).toThrow(/visible official group/);
  }
  for (const prefix of ["workgroup = ", "accelerator = "])
    expect(suggest(prefix, prefix.length, vocab).items[0].insert).toBe("FHIRI");
});

test("workflow lookups distinguish status codes and tracker-specific categories", () => {
  const tracker = (key:string, category:"new"|"indeterminate") => ({...FHIR,key,id:key.toLowerCase(),states:[
    { code:"submitted",name:"Submitted",category,taskStatus:"requested" },
    ...FHIR.states,
  ]});
  const native = { ...ctx, trackers:[tracker("FHIR","indeterminate"),tracker("FMG","new")],nativeFilter:true };
  const query = (q:string) => compileQuery(q, native);
  expect(query('statusCode = resolved-change-required')).toEqual(query('status = "Resolved - change required"'));
  expect(() => query('statusCode = "Resolved - change required"')).toThrow(/Unknown status code/);
  expect(query("statusCategory = done")).toEqual(query("done = true"));
  expect(query("statusCategory != Done")).toEqual(query("done = false"));
  expect(query('statusCategory = "To do"')).toEqual(query("statusCategory = new"));
  expect(dec(query("statusCategory = new").query)).toContain("tracker=Basic/fmg");
  const progress = query('statusCategory = "In progress"');
  expect(progress.filter).toContain("tracker re Basic/fhir");
  expect(progress.filter).not.toContain("Basic/fmg");
  expect(progress.filter).toContain("|submitted");
  expect(progress.filter).toContain("|triaged");
  expect(progress.branches).toBeUndefined();
  expect(query("statusCategory IN (New, indeterminate)").query).toContain("business-status=");
  expect(() => query("statusCategory = Closed")).toThrow(/In progress/);
  expect(query('hasChild = "statusCategory = new"').filter).toContain("tracker re Basic/fmg");
});

test("triage checks Community placement even without a profile, a visible home or a tracker filter", () => {
  const native = { ...ctx, nativeFilter: true };
  const q = (query: string) => dec(compileQuery(query, native).query);
  expect(q("triage = true")).toBe(`Task?identifier=${SYS_ISSUE_KEY}|&tracker:missing=false&space:missing=true&group-identifier:missing=true&responsible-unit:missing=true&_sort=-modified`);
  expect(q('hasChild = "triage = true"')).toContain(
    `(identifier exact ${SYS_ISSUE_KEY}| and tracker pr true and space pr false and group-identifier pr false and responsible-unit pr false)`
  );
  // Searching broadly for a missing unit is still possible outside the triage queue.
  expect(q("responsible is EMPTY")).toBe("Task?responsible-unit:missing=true&_sort=-modified");
  expect(() => compileQuery("triage = true", ctx)).toThrow(/Community/);
  for (const query of ["triage = false", "triage is EMPTY", "NOT triage = true"])
    expect(() => q(query)).toThrow(/triage = true/);
});

test("responsible follows an official home across trackers and also works inside native filters", () => {
  const homes = [{ key: "FHIRI", name: "FHIR Infrastructure", homeUnit: "Unit-42" }, { key: "OO", name: "Orders and Observations", homeUnit: "orders" }, { key: "SIA" }];
  const context = { ...ctx, nativeFilter: true, homes, thisSpace: "FHIRI" };
  const q = (text: string) => dec(compileQuery(text, context).query);
  expect(q("responsible = fhiri")).toContain("responsible-unit=Organization/Unit-42");
  expect(q('responsible = "FHIR Infrastructure"')).toBe(q("responsible = FHIRI"));
  expect(q('responsible IN ("Orders & Observations", FHIRI)')).toBe(q("responsible IN (OO, FHIRI)"));
  expect(() => compileQuery('responsible = "FHIR Infrastructure"', {...context, homes:[...homes,
    {key:"AMB", name:"FHIR Infrastructure", homeUnit:"other"}]})).toThrow(/official group home/);
  expect(q("in this space")).toBe(q("responsible = FHIRI"));
  expect(q("space = FHIRI")).toContain("space=Group/g-fhiri");
  expect(q("responsible = OO OR responsible = FHIRI")).toContain("responsible-unit=Organization/orders,Organization/Unit-42");
  expect(q("responsible != OO AND tracker = FHIR")).toContain("responsible-unit:not=Organization/orders");
  expect(q('hasChild = "responsible = OO"')).toContain("responsible-unit re Organization/orders");
  for (const value of ["SIA", "unknown", "Unit-42"])
    expect(() => q("responsible = " + value)).toThrow(/official group home/);
  for (const duplicate of [{key:"OO",homeUnit:"other"}, {key:"OTHER",homeUnit:"orders"}])
    expect(() => compileQuery("responsible = OO", {...context, homes:[...homes,duplicate]})).toThrow(/official group home/);
  expect(() => compileQuery("responsible = OO", {...ctx,homes})).toThrow(/Community/);
});

test("native issue searches apply shared constraints once across independent alternatives", () => {
  const q = 'tracker = FHIR AND status = Triaged AND (specification = FHIR-core OR labels = urgent) ' +
    'AND (reviewteam IS EMPTY OR (reviewteam IS NOT EMPTY AND reviewteam NOT IN (blocked, deferred))) ORDER BY priority DESC';
  const native = compileQuery(q, { ...ctx, nativeFilter: true });
  const url = new URL(issueSearchPath(native), "https://example.org/fhir/");
  expect(url.pathname).toBe("/fhir/Task");
  expect(url.searchParams.getAll("tracker")).toEqual(["Basic/tr-fhir"]);
  expect(url.searchParams.get("_filter")).toContain(") and (");
  expect(url.searchParams.get("_filter")).toContain("fhir-core");
  expect(url.searchParams.get("_filter")).toContain("deferred");
  expect(url.searchParams.get("_sort")).toBe("-priority-order,_id");
  expect(compileQuery(q, ctx).branches).toHaveLength(4);
});
