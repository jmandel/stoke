import { test, expect } from "bun:test";
import { views } from "./catalog";
import { projector } from "./project";
import { EXT, NS, CS_STATE, SYS_ISSUE_KEY, SYS_SPACE_KEY, fieldExtension } from "../model";
import { pageComposition } from "../wiki/model";
import { archivedAs } from "../wiki/archive";
import { responseFor } from "../wiki/attendance-fhir";
import { schedule } from "../wiki/quarters";
import { sourceMoveRecord } from "../workflow/source-move";
import { fieldChangeRecords } from "../workflow/source-field";
import { linkProvenance } from "../workflow/ballot-links";
import { pageInputs } from "../wiki/submission";

const rows = (name: string, r: any) => {
  const out: Record<string, string | null>[] = [];
  const v = views.find((x) => x.name === name)!;
  expect(v.resource).toBe(r.resourceType);
  projector(v)(r, (row) => out.push(row));
  return out;
};
test("Each projection compiles, has a unique name and keeps parent and child columns distinct", () => {
  expect(new Set(views.map((v) => v.name)).size).toBe(views.length);
  for (const v of views) {
    expect(v.name).toMatch(/^[a-z][a-z0-9_]*$/);
    expect(Boolean(v.forEach)).toBe(Boolean(v.child));
    for (const k of Object.keys(v.child || {})) expect(v.columns).not.toHaveProperty(k);
    projector(v);
  }
});

test("Independent issue arrays do not multiply rows or expose narrative values", () => {
  const t = {
    resourceType: "Task",
    id: "t",
    identifier: [{ system: SYS_ISSUE_KEY, value: "FHIR-1" }],
    businessStatus: { coding: [{ system: CS_STATE, code: "triaged" }] },
    description: "Summary",
    note: [{ text: "hidden" }],
    ...pageInputs({ id: "p", version: "8", uri: "Composition/p/_history/8" }),
    extension: [
      { url: EXT.issueTracker, valueReference: { reference: "Basic/fhir" } },
      { url: EXT.issueSpace, valueReference: { reference: "Group/fhiri" } },
      ...["meeting", "agenda"].map((code) => ({ url: EXT.label, valueCoding: { code } })),
      ...["R4", "R5"].map((value) => fieldExtension({ type: "text", key: "raisedinversion" }, value)),
      fieldExtension({ type: "markdown", key: "resolutiondescription" }, "hidden"),
    ],
  };
  expect(rows("issues", t)[0]).toMatchObject({ tracker: "Basic/fhir", workgroup: "Group/fhiri", state: "triaged" });
  expect(rows("issue_labels", t).map((r) => r.label)).toEqual(["meeting", "agenda"]);
  expect(rows("issue_fields", t).map((r) => r.field_value)).toEqual(["R4", "R5"]);
  expect(rows("submitted_pages", t)[0].page_version).toBe("Composition/p/_history/8");
  expect(JSON.stringify(rows("issues", t))).not.toContain("hidden");
});

test("A vote is recorded against its transition and zero is a tally", () => {
  const r = {
    resourceType: "QuestionnaireResponse",
    id: "rec",
    status: "completed",
    subject: { reference: "Task/t" },
    extension: [
      {
        url: EXT.transitionRecord,
        extension: [
          { url: "code", valueCode: "resolve" },
          { url: "from", valueCode: "triaged" },
          { url: "to", valueCode: "resolved" },
        ],
      },
    ],
    item: [
      {
        linkId: "vote",
        item: [
          { linkId: "votefor", answer: [{ valueInteger: 12 }] },
          { linkId: "voteagainst", answer: [{ valueInteger: 0 }] },
        ],
      },
    ],
  };
  expect(rows("transitions", r)[0]).toMatchObject({ action: "resolve", from_state: "triaged", to_state: "resolved" });
  expect(rows("issue_votes", r)[0]).toMatchObject({ votes_for: "12", votes_against: "0", abstentions: null });
  expect(rows("issue_votes", { ...r, status: "in-progress" })).toHaveLength(0);
});

test("Published attendance links and page history exclude drafts, archives and previous titles", () => {
  const p = pageComposition({ id: "p", title: "Meeting", space: "wg", sections: [] });
  p.meta = { versionId: "2" };
  p.section = [{ section: [{ entry: [{ reference: "QuestionnaireResponse/roll-r" }] }] }];
  expect(rows("attendance_snapshots", p)).toEqual([
    { page_id: "p", version_id: "2", roll: "QuestionnaireResponse/roll-r" },
  ]);
  expect(rows("page_versions", p)[0]).not.toHaveProperty("title");
  for (const name of ["pages", "page_versions", "attendance_snapshots"]) {
    expect(rows(name, { ...p, status: "preliminary" })).toHaveLength(0);
    expect(rows(name, archivedAs(p, p.id))).toHaveLength(0);
  }
  const roll = {
    ...responseFor(
      {
        decision: "unrecorded",
        rule: "",
        note: "",
        people: [{ name: "hidden", note: "hidden", role: "member", mark: "partial" }],
      },
      "roll-r",
      false
    ),
    subject: { reference: "Composition/p" },
  };
  const result = rows("attendance", roll);
  expect(result[0]).toMatchObject({ role: "member", mark: "partial", quorum: "unrecorded" });
  expect(JSON.stringify(result)).not.toContain("hidden");
});

test("WGM live marks are grouped by schedule and session without participants or note text", () => {
  const session = "2026-09-14-q1";
  const q = schedule("wgm-test", "wg", "Meeting", [{ id: session, title: "Intro" }]);
  const canonical = q.url + "|1";
  expect(rows("wgm_sessions", q)[0]).toMatchObject({ space: "Group/wg", schedule: canonical, session_id: session });
  expect(rows("form_spaces", q)[0]).toMatchObject({ space: "Group/wg" });
  const r = {
    resourceType: "QuestionnaireResponse",
    status: "in-progress",
    questionnaire: canonical,
    subject: { reference: "Practitioner/hidden" },
    item: [
      {
        linkId: session,
        item: [
          {
            linkId: session + "-mark",
            answer: [{ valueCoding: { system: NS + "/CodeSystem/attendance-mark", code: "present" } }],
          },
          { linkId: session + "-note", answer: [{ valueString: "hidden" }] },
        ],
      },
    ],
  };
  expect(rows("wgm_attendance", r)).toEqual([{ schedule: canonical, session_id: session, mark: "present" }]);
  expect(rows("form_responses", r)).toHaveLength(0);
});

test("Ballot history is scoped to Jira ballot link changes", () => {
  const p = linkProvenance({
    issue: "FHIR-1",
    history: "1",
    at: "2026-01-01T00:00:00Z",
    key: "BALLOT-1",
    action: "remove",
  });
  expect(rows("ballot_links", p)[0]).toMatchObject({
    issue: "Task/jira-fhir-1",
    ballot_key: "BALLOT-1",
    action: "remove",
  });
  expect(rows("ballot_links", { ...p, activity: {} })).toHaveLength(0);
});

test("A space can offer several trackers", () => {
  const r = {
    resourceType: "Group",
    id: "s",
    identifier: [{ system: SYS_SPACE_KEY, value: "S" }],
    extension: ["Basic/a", "Basic/b"].map((reference) => ({ url: EXT.spaceTracker, valueReference: { reference } })),
  };
  expect(rows("space_trackers", r).map((row) => row.tracker)).toEqual(["Basic/a", "Basic/b"]);
});

test("Label rows normalize comma-separated labels and never include links or email addresses", () => {
  const p = pageComposition({ id: "p", title: "Meeting", space: "wg", sections: [] });
  p.extension = [
    {
      url: NS + "/StructureDefinition/page-property",
      extension: [
        { url: "key", valueCode: "labels" },
        { url: "text", valueString: "FMG, action-it, example@example.org, https://example.org/" },
      ],
    },
  ];
  expect(rows("page_labels", p)).toEqual([
    { page_id: "p", label: "fmg" },
    { page_id: "p", label: "action-it" },
  ]);
});

test("Jira source changes preserve original states but omit requesters and field text", () => {
  const change = {
    target: "Task/jira-fhir-1",
    history: "12",
    at: "2026-01-01T00:00:00Z",
    from: "Submitted",
    to: "Triaged",
  };
  expect(rows("jira_moves", sourceMoveRecord(change))[0]).toMatchObject({
    history_id: "12",
    from_state: "Submitted",
    to_state: "Triaged",
  });
  const [record] = fieldChangeRecords(
    change.target,
    { id: change.history, author: { name: "hidden" }, items: [{ field: "Request in-person", toString: "hidden" }] },
    change.at
  );
  const projected = rows("jira_field_changes", record);
  expect(projected[0]).toMatchObject({ history_id: "12", field_code: "11000" });
  expect(JSON.stringify(projected)).not.toContain("hidden");
});

test("Meeting fields expose presence and a date without people or prose",()=>{
 const task={resourceType:"Task",identifier:[{system:SYS_ISSUE_KEY,value:"FHIR-1"}],extension:[
 ...["requestinperson","requestinperson","resolutionvote","resolutiondescription"].map(key=>fieldExtension({type:key==="resolutiondescription"?"markdown":"text",key},"private words")),
 fieldExtension({key:"votedate",type:"date"},"2025-01-02")
 ]};
 const row=rows("issues",task)[0];
 expect(row).toMatchObject({in_person_requested:"true",disposition_text_present:"true",vote_date:"2025-01-02",vote_record_present:"true"});
 expect(JSON.stringify(row)).not.toContain("private words");
 expect(rows("issues",{...task,extension:[]})[0].in_person_requested).toBe("false");
});

test("Conversion quality exports fixed flags from the opening note only", () => {
 const page=(md:string)=>pageComposition({id:"cf-123",space:"wg",title:"test",sections:[{markdown:md}]});
 const hint="<!-- Ported from Confluence https://example.org (version 8, last edited by sample on 2025-02-04). Port: lossy: image:link-only ×2 (lossy); macro:jira-query ×4 (lossy) -->";
 expect(rows("page_imports",page(hint+"\n\nimage:missing"))).toEqual([{page_id:"cf-123",grade:"lossy",linked_image:"true",missing_media:"false",jira_fallback:"true"}]);
 expect(rows("page_imports",page("No hint\n"+hint))).toEqual([]);
 expect(rows("page_imports",page(hint.replace("×4 (lossy)","(approximate)")))[0].jira_fallback).toBe("false");
});
