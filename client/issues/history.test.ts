import { expect, test } from "bun:test";
import { EXT } from "../../src/model";
import type { QuestionnaireResponse } from "../../src/forms/model";
import { issueHistory } from "./history";

test("one bulk Task version holds multiple replay records, separate from a subsequent live action", () => {
  const target = "Task/jira-fhir-35153";
  function form(id: string, code: string, to: string, authored: string, note?: string): QuestionnaireResponse {
    return {
      resourceType: "QuestionnaireResponse",
      id,
      status: "completed",
      subject: { reference: target },
      authored,
      extension: [
        {
          url: EXT.transitionRecord,
          extension: [
            { url: "code", valueCode: code },
            { url: "to", valueCode: to },
          ],
        },
      ],
      item: note ? [{ linkId: "note", answer: [{ valueString: note }] }] : [],
    };
  }
  const first = form("jr-a", "create", "submitted", "2022-01-07T23:22:54Z");
  const next = form("jr-b", "triage", "triaged", "2022-01-19T22:30:01Z");
  const live = form("local", "reopen", "triaged", "2026-12-01T10:00:00Z");
  const changes = [first, next, live].map((r) => ({
    target: [
      { reference: target + "/_history/" + (r === live ? "2" : "1") },
      { reference: "QuestionnaireResponse/" + r.id + "/_history/1" },
    ],
  }));
  const records = issueHistory(target, changes, [
    first,
    next,
    live,
    { ...next, id: "jr-other", subject: { reference: "Task/other" } },
  ]);
  expect(records.imported.map((x) => x.code)).toEqual(["triage", "create"]);
  expect(records.native.has("1")).toBeFalse();
  expect(records.native.get("2")?.form).toBe(live);
  const bridge = form(
    "jr-bridge",
    "apply",
    "applied",
    "2020-04-13T18:53:06.819Z",
    "Bridging Jira's move Triaged -> Applied",
  );
  expect(issueHistory(target, [], [bridge]).imported[0].inferred).toBeTrue();
});

import { ballotLinks, linkProvenance } from "../../src/workflow/ballot-links";
test("Jira links retain additions and removals independently of selection and workflow", () => {
  const issue = {
    key: "FHIR-1",
    changelog: {
      histories: [
        {
          id: "12",
          created: "2026-01-01T00:00:00Z",
          items: [
            { field: "Selected Ballot", toString: "BALLOT-3" },
            { field: "Link", toString: "This issue is voted on by BALLOT-1" },
            { field: "Link", toString: "This issue is voted on by BALLOT-2" },
          ],
        },
        {
          id: "13",
          created: "2026-01-02T00:00:00Z",
          items: [{ field: "Link", fromString: "This issue is voted on by BALLOT-1" }],
        },
      ],
    },
  };
  const events = [...ballotLinks(issue, new Set(["BALLOT-2"]))];
  expect(events.map((e) => e.key)).toEqual(["BALLOT-1", "BALLOT-1"]);
  expect([...ballotLinks(issue, new Set(["FHIR-1"]))]).toHaveLength(0);
  const log = events.map(linkProvenance);
  const timeline = issueHistory("Task/jira-fhir-1", log, []);
  expect(timeline.links).toEqual(events.reverse());
  expect(timeline.native.size).toBe(0);
  expect(issueHistory("Task/jira-fhir-2", log, []).links).toHaveLength(0);
});

import { sourceMoveRecord } from "../../src/workflow/source-move";
test("an original Jira move can remain visible even if the active workflow lacks its state", () => {
  const move = {
    target: "Task/jira-fhir-25281",
    at: "2019-12-06T00:58:06.050Z",
    history: "123",
    from: "To Do",
    to: "Submitted",
  };
  const records = issueHistory(move.target, [sourceMoveRecord(move)], []);
  expect(records.timeline).toEqual([{ at: move.at, original: move }]);
  expect(records.imported.length).toBe(0);
});

import { fieldChangeRecords, readFieldChange } from "../../src/workflow/source-field";

test("Jira meeting preparation changes retain their source, skip empty writes and stay out of workflow actions", () => {
  const at = "2026-01-01T00:00:00.000Z",
    target = "Task/jira-fhir-123";
  const h = {
    id: "178",
    author: { name: "Example Chair" },
    items: [
      { field: "Scheduling", fromString: null, toString: "" },
      { field: "Scheduling", fromString: "None", toString: "q1" },
      { field: "Request in-person", fromString: "Member", toString: "" },
      { field: "Scheduling", fromString: "q1", toString: "q2" },
      { field: "Grouping", fromString: "abc", toString: "def" },
    ],
  };
  const rows = fieldChangeRecords(target, h, at);
  expect(rows).toHaveLength(3);
  expect(new Set(rows.map((r: any) => r.id)).size).toBe(3);
  expect(readFieldChange(rows[0])).toMatchObject({
    target,
    at,
    field: "Scheduling",
    author: "Example Chair",
    text: "Set to q1",
  });
  expect(readFieldChange(rows[1])).toMatchObject({ field: "Request in-person", text: "Cleared Member" });
  expect(readFieldChange(rows[2])).toMatchObject({ field: "Scheduling", text: "q1 → q2" });
  const history = issueHistory(target, [...rows, ...fieldChangeRecords("Task/jira-fhir-124", h, at)], []);
  expect(history.timeline).toHaveLength(3);
  expect(history.imported).toHaveLength(0);
  expect(history.native.size).toBe(0);
});

test("a version written by the Jira importer is attributable even when the Task keeps its previous editor", () => {
  const target = "Task/jira-fhir-123";
  const recorded = "2026-01-01T00:00:00Z";
  const provenance = {
    recorded,
    target: [{ reference: "Task/jira-fhir-124/_history/4" }, { reference: target + "/_history/7" }],
    agent: [{ who: { display: "HL7 Jira mirror" } }],
    reason: [{ text: "Imported meeting fields" }],
  };
  const history = issueHistory(target, [provenance], []);
  expect(history.native.get("7")).toMatchObject({systemAgent:"HL7 Jira mirror", recorded, label:"Imported meeting fields"});
  expect(history.native.has("4")).toBeFalse();
});

test("a delete and the last edit remain separate regardless of record order", () => {
  const target = "Task/ex";
  const ref = [{reference: target + "/_history/7"}];
  const edit = {target: ref, activity: {text: "Revised"}};
  const removed = {
    id: "delete", target: ref, recorded: "2026-12-01T04:00:00Z",
    activity: {coding: [{system: "http://terminology.hl7.org/CodeSystem/v3-DataOperation", code: "DELETE"}]},
    agent: [{type: {coding: [{system: "http://terminology.hl7.org/CodeSystem/provenance-participant-type", code: "author"}]},
      who: {reference: "Practitioner/actor"}}],
  };
  for (const changes of [[edit, removed], [removed, edit]]) {
    const { native, timeline } = issueHistory(target, changes, []);
    expect(native.get("7")?.label).toBe("Revised");
    expect(timeline).toMatchObject([{at: removed.recorded, deletion: {author: "actor", version: "7"}}]);
  }
});
