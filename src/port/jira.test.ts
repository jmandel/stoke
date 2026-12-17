// bun test src/port/jira.test.ts
import { jiraSearchResolver } from "./jiraSearchLinks";
import { rewriteJiraSearches } from "./links";
import { describe, expect, test } from "bun:test";
import { jiraToMarkdown } from "./jira";
import { jqlColumns, translateJql } from "./jql";
import { HL7_FIELDS, UTG } from "../workflow/hl7";
import type { Tracker } from "../model";

describe("Jira markup", () => {
  test("plain prose still resolves bare links and normalizes line breaks", () => {
    expect(jiraToMarkdown("  Agenda\r\n\r\n\r\nNotes.  ")).toBe("Agenda\n\nNotes.");
    expect(jiraToMarkdown("Read https://confluence.hl7.org/display/FHIRI/Home", {
      links: { page: () => ({ path: "/pages/1", title: "Home" }), issue: () => false },
    })).toBe("Read [[Home]]");
    expect(jiraToMarkdown("  h2. Agenda\n  bq. Notes.")).toBe("## Agenda\n> Notes.");
    expect(jiraToMarkdown("text }}")).toBe("text `");
  });
  test("headings, emphasis, code, links, mentions, lists", () => {
    const md = jiraToMarkdown("h2. Proposal\nUse *bold* and _italic_ and {{Patient.name}}.\n* one\n** nested\n# first\nSee [the spec|https://hl7.org/fhir] or [https://x.org].\n[~grahamegrieve] agrees.", { user: (u) => (u === "grahamegrieve" ? "jira-grahamegrieve" : undefined) });
    expect(md).toBe("## Proposal\nUse **bold** and *italic* and `Patient.name`.\n- one\n  - nested\n1. first\nSee [the spec](https://hl7.org/fhir) or <https://x.org>.\n@jira-grahamegrieve agrees.");
  });
  test("code and noformat blocks are fenced and left alone", () => {
    expect(jiraToMarkdown("Before\n{code:json}\n{ \"a\": *1* }\n{code}\nAfter")).toBe("Before\n\n```json\n{ \"a\": *1* }\n```\n\nAfter");
    expect(jiraToMarkdown("{noformat}x_y_z{noformat}")).toBe("```\nx_y_z\n```");
  });
  test("a link whose text has code, and nothing of the converter's own left behind", () => {
    const md = jiraToMarkdown("add \"GTIN\" to UniversalIDType ([{{v2-0203}}|https://terminology.hl7.org/CodeSystem-v2-0203.html])");
    expect(md).toBe("add \"GTIN\" to UniversalIDType ([`v2-0203`](https://terminology.hl7.org/CodeSystem-v2-0203.html))");
    expect(md.includes("\u0000")).toBe(false);
  });
  test("quotes and empty input", () => {
    expect(jiraToMarkdown("{quote}said this\nand that{quote}")).toBe("> said this\n> and that");
    expect(jiraToMarkdown(null)).toBe("");
  });
});

const FHIR: Tracker = {
  id: "tracker-fhir", key: "FHIR", name: "FHIR Specification Feedback", counter: 0, workflow: "workflow-fhir-feedback", fieldSet: "fields-hl7-jira", source: "https://jira.hl7.org/projects/FHIR",
  workflowKey: "fhir-feedback", workflowName: "FHIR specification feedback", fieldSetName: "HL7 Jira fields", transitions: [], locked: [],
  states: ["Submitted", "Triaged", "Waiting for Input", "Resolved - change required", "Applied", "Published", "Deferred"].map((n, k) => ({ code: n.toLowerCase().replace(/[^a-z0-9]+/g, "-"), name: n, category: k < 4 ? "indeterminate" : "done", taskStatus: k < 4 ? "in-progress" : "completed" })),
  resolutions: [{ code: "persuasive", name: "Persuasive", taskStatus: "completed" }],
  types: ["Change Request", "Comment", "Question", "Technical Correction"].map((n) => ({ code: n.toLowerCase().replace(/ /g, "-"), name: n, pickable: true })),
  fields: [
    { key: "workgroup", name: "Work Group", type: "choice", multiple: false }, { key: "specification", name: "Specification", type: "choice", multiple: true },
    { key: "grouping", name: "Grouping", type: "choice", multiple: true }, { key: "relatedpages", name: "Related Page(s)", type: "choice", multiple: true },
    { key: "raisedinversion", name: "Raised in Version", type: "choice", multiple: true },
  ],
};
const ctx = { trackers: [FHIR], user: (u: string) => (u === "marco_visser" ? "jira-marco-visser" : undefined), filter: (id: string) => (id === "1" ? `project = FHIR AND status = Triaged` : undefined) };
const ok = (jql: string) => { const r = translateJql(jql, ctx); if ("error" in r) throw new Error(r.error); return r; };

describe("JQL", () => {
  test("project, work group and status", () => {
    expect(ok(`project = FHIR AND "Work Group" = "FHIR Infrastructure" AND status != Applied`).query).toBe(`tracker = FHIR AND responsible = "FHIR Infrastructure" AND status != Applied`);
    expect(ok(`project = "FHIR Specification Feedback" AND Specification = "SMART on FHIR (FHIR) [FHIR-smart]" AND status = Triaged`).query).toBe("tracker = FHIR AND specification = FHIR-smart AND status = Triaged");
  });
  test("lists, custom field ids, ORDER BY (with what has no Stoke form dropped)", () => {
    const r = ok(`project = FHIR AND issuetype in ("Change Request", Comment, Question, "Technical Correction") AND status in (Submitted, Triaged, "Resolved - change required", "Waiting for Input", Deferred) AND Grouping = Block AND "Related Page(s)" = "FHIRPath (fluentpath): core [FHIR-core-fluentpath]" ORDER BY cf[11402] ASC, status DESC`);
    expect(r.query).toBe(`tracker = FHIR AND type IN ("Change Request", Comment, Question, "Technical Correction") AND status IN (Submitted, Triaged, "Resolved - change required", "Waiting for Input", Deferred) AND grouping = Block AND relatedpages = FHIR-core-fluentpath`);
    expect(r.order).toBe("ORDER BY status DESC");
    expect(r.dropped).toEqual(["ORDER BY cf[11402]"]);
    expect(ok(`cf[11402] = SWM-BV1`).query).toBe("grouping = SWM-BV1");
    expect(ok(`reporter = marco_visser AND "Raised in Version" = "R4B"`).query).toBe("reporter = jira-marco-visser AND raisedinversion = R4B");
    expect(ok(`project = FHIR AND description ~FHIRPath AND Grouping = Incubator`).query).toBe("tracker = FHIR AND text ~ FHIRPath AND grouping = Incubator");
  });
  test("Unresolved, saved filters, and what does not translate", () => {
    expect(ok(`project = FHIR AND resolution = Unresolved`).query).toBe("tracker = FHIR AND resolution IS EMPTY");
    expect(ok(`filter = 1`).query).toBe("(tracker = FHIR AND status = Triaged)");
    const bad = (jql: string) => (translateJql(jql, ctx) as any).error as string;
    expect(bad("filter=23033")).toMatch(/saved Jira filter/);
    expect(bad(`project = PSS AND status = Consensus-Review`)).toMatch(/project PSS is not mirrored/);
    expect(bad(`issueFunction in inBallot("2024-Jan - FHIR R6 Comment")`)).toMatch(/no Stoke field/);
    expect(bad(`cf[99999] = block-vote-3`)).toMatch(/no Stoke field/);
    expect(bad(`status = Nope`)).toMatch(/not a status/);
  });
  test("columns", () => {
    expect(jqlColumns("key,summary,type,created,updated,due,assignee,reporter,priority,status,resolution", [FHIR]).show).toEqual(["key", "summary", "type", "created", "updated", "due", "assignee", "reporter", "priority", "status", "resolution"]);
    expect(jqlColumns("key,summary,Work Group,customfield_99", [FHIR])).toEqual({ show: ["key", "summary", "responsible"], dropped: ["customfield_99"] });
  });
});

test("Jira category, work group codes, and issue order follow the mirrored tracker", () => {
  expect(ok('cf[11400] = "[brr]" AND statusCategory != Done ORDER BY issue').query)
    .toBe('responsible = "Biomedical Research & Regulation" AND done = false');
  expect(ok('statusCategory = Done ORDER BY issuekey DESC').order).toBe("ORDER BY key DESC");
  expect(ok('cf[11400] = "FHIR Infrastructure [fhir-i]"').query).toBe('responsible = "FHIR Infrastructure"');
  expect(jqlColumns("key,customfield_11400,cf[11402]", [FHIR]).show).toEqual(["key", "responsible", "Grouping"]);
  expect(ok("statusCategory = New").query).toBe('statusCategory = "To do"');
  expect(translateJql("statusCategory = Other", ctx)).toHaveProperty("error");
});

test("Jira negative field tests exclude missing values unless explicitly requested", () => {
  expect(ok('Grouping NOT IN(Block, "Alpha (beta)") OR Grouping IS EMPTY').query)
    .toBe('(grouping IS NOT EMPTY AND grouping NOT IN (Block, "Alpha (beta)")) OR grouping IS EMPTY');
  expect(translateJql("Grouping in unknownFunction()", ctx)).toHaveProperty("error");
});

test("a standalone saved filter contributes its sort unless explicitly overridden", () => {
  const local = { ...ctx, filter: () => "project = FHIR ORDER BY issue DESC" };
  expect(translateJql("filter=1", local)).toMatchObject({ order: "ORDER BY key DESC" });
  expect(translateJql("filter=1 ORDER BY updated", local)).toMatchObject({ order: "ORDER BY updated" });
});

test("UP consensus review retains unanswered and negative voter checks and reports unsupported sorting", () => {
  const up = { ...FHIR, key: "UP", fields: UTG.fieldSet.fields, states: UTG.workflow.states };
  const result = translateJql("filter = 14287", {
    trackers: [up],
    filter: () => 'project = UP AND status = Consensus-Review AND (cf[12600] IS EMPTY OR "OSGVoter Requirement Met" = No) ORDER BY "Proposal Type"',
  });
  expect(result).toMatchObject({
    query: '(tracker = UP AND status = "Consensus Review" AND (osgvoterrequirementmet IS EMPTY OR osgvoterrequirementmet = No))',
    dropped: ["ORDER BY Proposal Type"],
  });
});

test("scheduling and requests are distinct from grouping, including combined queries and table columns", () => {
  const trackers = [{ ...FHIR, fields: HL7_FIELDS.fields }];
  expect(translateJql('project = FHIR AND cf[11401] = week-1 AND "Request in-person" IS NOT EMPTY', { trackers }))
    .toMatchObject({ query: "tracker = FHIR AND scheduling = week-1 AND requestinperson IS NOT EMPTY" });
  expect(translateJql("cf[11000] = someuser", { trackers })).toHaveProperty("error");
  expect(jqlColumns("customfield_11000,cf[11401],Grouping", trackers).show)
    .toEqual(["Request in-person", "Scheduling", "Grouping"]);
});

test("saved filter failures reveal neither the saved query nor nested diagnostics on imported pages", () => {
  for (const filter of [
    () => "reporter = privateUser",
    (id: string) => id === "1" ? "filter = 2" : "project = privateProject",
    () => "filter = 1",
  ]) {
    expect(translateJql("filter = 1", { ...ctx, filter }))
      .toEqual({ error: "Stoke cannot reproduce this saved Jira filter" });
  }
});

test("checkboxes in Jira tables and lists use Markdown", () => {
  expect(jiraToMarkdown("|☑|☐|")).toBe("|[x]|[ ]|");
  expect(jiraToMarkdown("| ☑ | ☐ Next |\n* ☑ Done\nSymbol ☑ here")).toBe("| [x] | [ ] Next |\n- [x] Done\nSymbol ☑ here");
});

describe("Jira navigator links in imported Markdown", () => {
  const resolver = jiraSearchResolver({ ...ctx, homes: [
    { key: "FHIRI", name: "FHIR Infrastructure", homeUnit: "8e9eabfd-d05d-47e2-99da-1ce795a71265" }
  ] });
  const rewrite = (md: string) => rewriteJiraSearches(md, resolver);
  const link = (q: string) => "[Read](https://jira.hl7.org/issues/?" + q + ")";
  const jql = (q: string) => link("jql=" + encodeURIComponent(q));
  test("uses the native tracker and expands saved searches once", () => {
    expect(rewrite("[FHIR](https://jira.hl7.org/projects/FHIR)")).toBe("[FHIR](/t/FHIR)");
    const saved = rewrite(link("filter=1"));
    expect(decodeURIComponent(saved)).toBe("[Read](/issues?q=(tracker = FHIR AND status = Triaged))");
    expect(rewrite(saved)).toBe(saved);
    const direct = rewrite(jql('project in (FHIR) AND "Work Group" = "FHIR Infrastructure" ORDER BY assignee'));
    expect(decodeURIComponent(direct)).toContain('responsible = "FHIR Infrastructure"&jiraSort=partial');
    expect(ok("Grouping = EMPTY").query).toBe("grouping IS EMPTY");
  });
  test("leaves examples, unknown filters, ambiguous or unsupported searches alone", () => {
    for (const md of [link("filter=2"), link("filter=1&jql=project%3DFHIR"), "`"+link("filter=1")+"`",
      "![image](https://jira.hl7.org/issues/?filter=1)", jql("project in (FHIR"), jql("project in (FHIR FHIR)"),
      jql("project = FHIR AND status CHANGED"), jql("comment ~ FHIR"), jql('cf[11400] = "missing group"'),
      jql('project = FHIR AND Grouping IN (Empty, Urgent)'), jql('project = "FHIR')]) {
      expect(rewrite(md)).toBe(md);
    }
  });
});
