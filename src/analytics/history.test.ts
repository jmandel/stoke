import { expect, test } from "bun:test";
import { auditRow, auditView, history } from "./history";
import { projector } from "./project";
import { linkProvenance } from "../workflow/ballot-links";
import { EXT, SYS_ISSUE_KEY } from "../model";
import { importSourceExt } from "../connectathon/model";
import { pageComposition, markdownToSections, EXT_PAGE } from "../wiki/model";

const at = "2020-01-01T00:00:00Z";
const clock = Date.parse("2026-01-01T00:00:00Z");
const issue = {
  resourceType: "Task",
  id: "sample",
  authoredOn: at,
  identifier: [{ system: SYS_ISSUE_KEY, value: "TEST-1" }],
  requester: { reference: "Practitioner/do-not-export" },
};
const page = pageComposition({
  id: "cf-123",
  title: "sample",
  space: "a",
  date: at,
  sections: markdownToSections(
    "<!-- Ported from Confluence https://example.org/x (version 4, last edited by do-not-export on 2020-01-01). -->"
  ),
});
page.meta = { versionId: "8" };
const transition = (code: string) => ({
  resourceType: "QuestionnaireResponse",
  id: "step",
  status: "completed",
  authored: at,
  subject: { reference: "Task/sample" },
  extension: [{ url: EXT.transitionRecord, extension: [{ url: "code", valueCode: code }] }],
});
const comment = {
  resourceType: "Communication",
  id: "note",
  status: "completed",
  sent: at,
  partOf: [{ reference: "Composition/cf-123" }],
  payload: [{ contentString: "do-not-export" }],
};
const edit = {
  resourceType: "Provenance",
  id: "revision",
  recorded: at,
  target: [{ reference: "Task/sample/_history/3" }],
  activity: { coding: [{ system: "http://terminology.hl7.org/CodeSystem/v3-DataOperation", code: "UPDATE" }] },
};

test("simulated R4 AuditEvents and fast projection agree with the catalog", () => {
  const project = projector(auditView);
  const ids = new Set();
  for (const r of [issue, transition("resolve-change"), page, comment, edit]) {
    const events = [...history(r, clock)];
    expect(events.length).toBeGreaterThan(0);
    for (const e of events) {
      expect(ids.has(e.id)).toBe(false);
      ids.add(e.id);
      expect(e.resourceType).toBe("AuditEvent");
      expect(e.meta.tag[0].code).toBe("simulated");
      expect(JSON.stringify(e)).not.toContain("do-not-export");
      const record = auditRow(e);
      expect(record.actor).toMatch(/^sim-\d+$/);
      project(e, (row) => expect(row).toEqual(record));
    }
  }
});

test("the timeline is deterministic, as-of bounded and never relies on ingestion times", () => {
  const full = [...history(page, clock)].map(auditRow);
  expect(full).toEqual([...history(page, clock)].map(auditRow));
  expect(full.filter((e) => e.event_kind === "page_edit")).toHaveLength(3);
  expect(full.filter((e) => e.action === "R").length).toBeGreaterThan(0);
  expect(full.filter((e) => e.action === "R").every((e) => e.scenario === "synthetic")).toBe(true);
  const earlier = [...history(page, Date.parse(at))].map(auditRow);
  expect(earlier).toEqual(full.filter((e) => Date.parse(e.recorded!) <= Date.parse(at)));
  const updated = {
    ...page,
    extension: [importSourceExt({ url: "https://example.org/x", lastEdited: at, imported: "2021-02-01" })],
    date: "2022-01-01T00:00:00Z",
  };
  const timeline = [...history(updated, clock)].map(auditRow);
  expect(timeline.filter((e) => e.event_kind === "page_publish")).toHaveLength(2);
  expect(timeline.filter((e) => e.event_kind === "page_edit")).toEqual(
    full.filter((e) => e.event_kind === "page_edit")
  );
  expect([...history({ ...issue, authoredOn: null, meta: { lastUpdated: at } })]).toHaveLength(0);
});

test("exclude drafts, marked resources, duplicate creation answers and batch provenance", () => {
  for (const item of [
    { ...page, status: "preliminary" },
    { ...page, extension: [{ url: EXT_PAGE.draftOf }] },
    { ...issue, meta: { security: [{}] } },
    { ...comment, partOf: [{ reference: "Composition/x-draft" }] },
    transition("create"),
    transition("create-review"),
    { ...edit, target: [...edit.target, { reference: "QuestionnaireResponse/step" }] },
  ])
    expect([...history(item, clock)]).toHaveLength(0);
});

test("ballot link changes remain distinct from votes and issue resolutions", () => {
  for (const action of ["add", "remove"] as const) {
    const link = linkProvenance({ issue: "FHIR-1", history: "123", at, key: "BALLOT-1", action });
    const rows = [...history(link, clock)].map(auditRow);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ action: "U", target: "Task/jira-fhir-1", event_kind: "ballot_link_" + action });
  }
});

import { activityDocument, chunk, events } from "./archive";
test("A stored archive supplies synthetic history once, separately from replay", () => {
  const sources = [issue, page, transition("resolve-change"), comment, edit];
  const seed = sources.flatMap((r) => Array.from(history(r, clock))).filter((e) => e.meta.tag[1].code === "synthetic");
  const archive = chunk(seed.map((e) => JSON.stringify(e)));
  expect([...events(archive)]).toEqual(seed);
  const replay = sources.flatMap((r) => Array.from(history(r, clock, false)));
  expect(replay.every((e) => e.meta.tag[1].code === "replay")).toBe(true);
  expect(new Set([...seed, ...replay].map((e) => e.id)).size).toBe(seed.length + replay.length);
  expect(() => [...events({ ...archive, id: "wrong" })]).toThrow();
});

test("offloaded activity bytes use a verified HAPI version with the same content hash", async () => {
  const event = {resourceType:"AuditEvent",meta:{tag:[{code:"simulated"},{code:"synthetic"}]}};
  const doc = {...chunk([JSON.stringify(event)]), meta:{versionId:"2"}};
  const stub = {...doc,content:[{attachment:{contentType:"application/gzip"}}]};
  expect(await activityDocument(doc,async()=>{throw Error("unexpected read")})).toBe(doc);
  const result = await activityDocument(stub,async path=>{
    expect(path).toBe("DocumentReference/"+doc.id+"/_history/2");
    return doc;
  });
  expect([...events(result)]).toEqual([event]);
  for (const patch of [{status:"superseded"},{meta:{versionId:"3"}},{meta:{versionId:"2",security:[{}]}},{id:"wrong"}]) {
    await expect(activityDocument(stub,async()=>({...doc,...patch}))).rejects.toThrow("Unavailable");
  }
  expect(()=>[...events({...doc,content:chunk(["changed"]).content})]).toThrow("checksum");
});
