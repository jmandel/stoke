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
