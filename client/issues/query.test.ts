import { expect, test } from "bun:test";
import { join, parts, scoped, compile, csv, revisionTable, triagePath, openQuery, queryPeople } from "./query";
const directory = { trackers: [], spaces: [], users: new Map(), me: "id" };
test("ambiguous names and handles require an explicit account, independent of directory order", () => {
  const first = { id: "p-a", name: "Alex Lee", login: "alex" };
  const second = { id: "p-b", name: "Alex Lee", login: "alex" };
  const other = { id: "p-c", name: "Another", login: "p-b" };
  for (const rows of [[first, second, other], [other, second, first]]) {
    const d = { ...directory, users: new Map(rows.map(u => [u.id, u])) };
    for (const f of ["assignee", "reporter", "involves", "commenter", "mentioned"])
      expect(() => compile(f + ' = "aLEX lEE"', d)).toThrow(/Multiple accounts.*p-a, p-b/);
    expect(() => compile("reporter = alex", d)).toThrow(/Multiple accounts/);
    expect(compile("assignee = p-b", d).query).toContain("owner=Practitioner/p-b");
    expect(compile("reporter = another", d).query).toContain("requester=Practitioner/p-c");
    const lookup = queryPeople(d.users);
    const values = lookup("Alex Lee");
    expect(values.map(x => x.label).sort()).toEqual(["p-a", "p-b"]);
    expect(lookup("alex")).toEqual(values);
    expect(lookup("p-a")[0].hint).toContain("Alex Lee");
    const text = 'reporter = "Alex Le';
    const options = suggest(text, text.length, { ...directory, users: [], labels: [], epics: [] }, { values: () => values });
    expect(options.items.length).toBe(2);
    for (const choice of options.items) {
      const q = text.slice(0, options.from) + choice.insert;
      expect(compile(q, d).query).toContain("requester=Practitioner/" + choice.label);
    }
  }
});
test("visual expressions retain nested logic, negation, quoted punctuation and sort", () => {
  const q = 'NOT (labels IN ("High Priority", "AND") OR done = true) AND text ~ "order by date" ORDER BY updated DESC';
  const p = parts(q);
  expect(compile(join(p.terms, p.order), directory)).toEqual(compile(q, directory));
});
test("tracker restriction applies to both parts of a disjunction", () => {
  const q = parts(scoped('summary ~ "one" OR summary ~ "two" ORDER BY key', "FHIR", "FHIRI"));
  expect(q.terms.map((n) => n.kind)).toEqual(["clause", "clause", "or"]);
  expect(q.order[0].field).toBe("key");
});
test("the triage bookmark round-trips as the tracker's open issues plus the independent group filter", () => {
  const url = new URL(triagePath("FHIR"), "https://workspace.invalid");
  expect(url.pathname).toBe("/t/FHIR");
  const query = scoped(url.searchParams.get("q")!, url.pathname.slice(3));
  expect(query).toBe("tracker = FHIR AND triage = true AND " + openQuery);
  const { terms, order } = parts(query);
  expect(join(terms.filter(n => n.kind !== "clause" || n.field !== "done"), order))
    .toBe("tracker = FHIR AND triage = true ORDER BY updated DESC");
  expect(join(terms.filter(n => n.kind !== "clause" || n.field !== "triage"), order))
    .toBe(scoped(openQuery, "FHIR"));
});
test("a frozen export always retains key and version and escapes formulas", () => {
  expect(csv([{ key: "TEST-1", versionId: "5", summary: '=a,"b"' } as any], ["summary"], directory, { summary: "Title" })).toContain(
    `"TEST-1","5","'=a,""b"""`,
  );
});

test("page snapshots retain the Task identity and keep rich field text in a single cell", () => {
  const i = { key: "TEST-1", id: "demo-1", versionId: "5", summary: "A | B\n[link](url)" } as any;
  const table = revisionTable([i], ["summary"], directory, { summary: "Title" });
  expect(table.split("\n")).toEqual([
    "| Issue revision | Title |",
    "| --- | --- |",
    "| [TEST-1 · v5](/browse/TEST-1?revision=Task/demo-1/_history/5) | A \\| B \\[link\\](url) |",
  ]);
  expect(() => revisionTable([{ ...i, versionId: undefined }], [], directory, {})).toThrow("revision");
});

import { inSpace, spaceFilter } from "./query";
test("Space issue search uses the reviewed work group across trackers, not a similarly named project", () => {
  const scope=spaceFilter({id:"cf-cds",key:"CDS",name:"Clinical Decision Support",homeUnit:"unit-cds"});
  expect(scope).toEqual({field:"responsible",value:"CDS"});
  expect(inSpace("done = false OR priority = High ORDER BY updated DESC",scope)).toBe(
    'responsible = CDS AND (done = false OR priority = High) ORDER BY updated DESC');
  expect(spaceFilter({id:"cf-cpf",key:"CPF",name:"CDA"})).toEqual({field:"tracker",value:"CDA"});
  expect(spaceFilter({id:"cf-cda",key:"CDA",name:"CDA Management Group"})).toEqual({field:"space",value:"CDA"});
  expect(spaceFilter({id:"local",key:"CDS",name:"Clinical Decision Support"})).toEqual({field:"space",value:"CDS"});
});

import { COMMUNITY, EXT, taskToIssue, type Space } from "../../src/model";
import { field, listedUnit } from "./query";
import { suggest } from "../../src/querySuggest";
test("the home key takes precedence over a legacy label, even for a projected row", () => {
  const home = {id:"cf-cds",key:"CDS",name:"Decision Support",homeUnit:"unit-42"} as Space;
  const spaces = [home, {id:"project",key:"PROJ",name:"Other"} as Space];
  expect(spaceFilter(home)).toEqual({field:"responsible",value:"CDS"});
  const term = "responsible = ";
  const hints = suggest(term,term.length,{spaces,trackers:[],users:[],labels:[],epics:[]});
  expect(hints.items.filter(x=>x.kind==="value").map(x=>x.label)).toEqual(["CDS"]);
  const link = { url:COMMUNITY.responsibleUnit,valueReference:{reference:"Organization/unit-42"} };
  const task = { resourceType:"Task",id:"1",meta:{tag:[{code:"SUBSETTED"}]},extension:[link] };
  const issue = taskToIssue(task);
  expect(issue.placement).toBeUndefined();
  expect(listedUnit(issue)).toBe("unit-42");
  expect(field(issue,"responsible",{...directory,spaces})).toBe("Decision Support");
  expect(field(issue,"responsible",directory)).toBe("");
  for (const extra of [link, {url:EXT.issueSpace,valueReference:{reference:"Group/other"}}])
    expect(listedUnit(taskToIssue({...task,extension:[link,extra]}))).toBeUndefined();
});

test("Community disposition columns distinguish a suggestion from a formal decision", () => {
  const raw = { resourceType: "Task", meta: { tag: [{ code: "SUBSETTED" }] }, extension: [
    { url: COMMUNITY.responsibleUnit, valueReference: { reference: "Organization/abc" } },
  ] };
  for (const key of ["FHIR", "CDA"]) {
    const tracker = { id: "feedback", key, workflowKey: "fhir-feedback",
      resolutions: [{ code: "persuasive", name: "Persuasive" }] } as any;
    const area = { ...directory, trackers: [tracker] };
    const projected = { ...taskToIssue(raw), tracker: tracker.id, resolution: "persuasive" };
    for (const status of ["submitted", "triaged", "waiting-for-input"]) {
      const issue = { ...projected, status };
      expect(field({ ...issue, raw: undefined }, "resolution", area)).toBe("Proposed · Persuasive");
      expect(field(issue, "resolution", area)).toBe("Proposed · Persuasive");
      expect(field({ ...issue, placement: {} }, "resolution", area)).toBe("Proposed · Persuasive");
    }
    expect(field({ ...projected, status: "resolved-change-required" }, "resolution", area)).toBe("Persuasive");
  }
});

test("ballotQuery is tracker-agnostic so CDA and other spec trackers work too", async () => {
  const { ballotQuery } = await import("./query");
  expect(ballotQuery("BALLOT-123")).toBe('selectedballot = "BALLOT-123" ORDER BY updated DESC');
});
